#!/usr/bin/env bash
# Runs the video's checks on the three lab servers with SSM Run Command and prints PASS / FAIL lines.
#
#   app-server    (proxy client, app-vpc)   : github.com via the HTTP proxy -> 200, example.org blocked, checkip = NAT EIP
#   routed-server (routed, app-vpc)         : github.com -> 200, example.org blocked (no proxy settings), checkip = NAT EIP
#   app2-server   (proxy client, app2-vpc)  : same proxy checks as app-server
#
# Usage:  scripts/test.sh            (uses your normal AWS credentials; set AWS_PROFILE to pick a profile)
#         REGION=eu-west-1 scripts/test.sh
set -uo pipefail

STACK="${STACK:-NfwNatProxyLab}"
REGION="${REGION:-${AWS_REGION:-us-west-2}}"
AWS=(aws --region "$REGION" --output text)

# The proxy hostname comes from a describe-firewall field added with the NAT and proxy firewall (Nov 2026).
if ! "${AWS[@]}" network-firewall list-firewall-policies-v2 --max-results 1 >/dev/null 2>&1; then
  echo "Your AWS CLI is too old for the Network Firewall NAT and proxy APIs (no list-firewall-policies-v2)."
  echo "Update the AWS CLI (aws --version) and run this again."; exit 2
fi

out() { "${AWS[@]}" cloudformation describe-stacks --stack-name "$STACK" \
          --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue"; }

FW_ARN=$(out FirewallArn)
EIP=$(out NatEipAddress)
APP=$(out AppServerId)
ROUTED=$(out RoutedServerId)
APP2=$(out App2ServerId)
if [[ -z "$FW_ARN" || -z "$APP" ]]; then
  echo "Stack $STACK not found in $REGION (deploy it first)"; exit 2
fi

# The proxy hostname: the same name in every associated VPC; it resolves to the endpoint in the client's own VPC.
PROXY=$("${AWS[@]}" network-firewall describe-firewall --firewall-arn "$FW_ARN" \
          --query 'values(FirewallStatus.SyncStates)[0].Attachment.DnsName')
if [[ -z "$PROXY" || "$PROXY" == "None" ]]; then
  echo "Could not read the proxy hostname from describe-firewall"; exit 2
fi
echo "Region:          $REGION"
echo "Proxy hostname:  $PROXY  (HTTP listener 3128)"
echo "NAT gateway EIP: $EIP"
echo

# Wait until all three SSM agents are online (a fresh deploy can take a few minutes).
for i in $(seq 1 60); do
  n=$("${AWS[@]}" ssm describe-instance-information \
        --filters "Key=InstanceIds,Values=$APP,$ROUTED,$APP2" \
        --query "length(InstanceInformationList[?PingStatus=='Online'])")
  [[ "$n" == "3" ]] && break
  [[ $i == 1 ]] && echo "Waiting for the SSM agents to come online..."
  sleep 10
done

# run <instance-id> <shell command>  ->  prints the command's stdout
run() {
  local esc cmd_id status
  esc=${2//\\/\\\\}; esc=${esc//\"/\\\"}          # JSON-escape backslashes and double quotes
  cmd_id=$("${AWS[@]}" ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript \
             --parameters "{\"commands\":[\"$esc\"],\"executionTimeout\":[\"90\"]}" \
             --query Command.CommandId)
  for _ in $(seq 1 60); do
    sleep 3
    status=$("${AWS[@]}" ssm get-command-invocation --command-id "$cmd_id" --instance-id "$1" --query Status 2>/dev/null)
    case "$status" in Pending|InProgress|Delayed|"") continue ;; *) break ;; esac
  done
  "${AWS[@]}" ssm get-command-invocation --command-id "$cmd_id" --instance-id "$1" --query StandardOutputContent | tr -d '\r'
}

PASS=0; FAIL=0
check() {   # check <name> <got> <expected-regex>
  if [[ "$2" =~ $3 ]]; then echo "PASS  $1  ($2)"; PASS=$((PASS+1))
  else echo "FAIL  $1  (got: '$2', want: /$3/)"; FAIL=$((FAIL+1)); fi
}

CODE='-s -o /dev/null -w %{http_code} -m 20'
PX="export https_proxy=http://$PROXY:3128 no_proxy=169.254.169.254,localhost;"

proxy_checks() {   # proxy_checks <label> <instance-id>
  local r
  r=$(run "$2" "$PX curl $CODE https://github.com; true")
  check "$1: github.com through the proxy returns 200" "$r" '^200$'
  r=$(run "$2" "$PX curl $CODE https://example.org; echo \" rc=\$?\"")
  check "$1: example.org through the proxy is blocked" "$r" '^(000|403|502|503) rc=[1-9][0-9]*$'
  r=$(run "$2" "$PX curl -s -m 20 https://checkip.amazonaws.com; true")
  check "$1: checkip shows the NAT gateway EIP" "$(echo "$r" | tr -d '[:space:]')" "^${EIP//./\\.}$"
  r=$(run "$2" "curl $CODE -m 8 https://github.com; echo \" rc=\$?\"")
  check "$1: github.com WITHOUT the proxy fails (no route out)" "$r" '^000 rc=[1-9][0-9]*$'
}

echo "== app-server (app-vpc, proxy client)"
proxy_checks "app-server" "$APP"
echo
echo "== routed-server (app-vpc, 0.0.0.0/0 -> association endpoint, no proxy settings)"
r=$(run "$ROUTED" "curl $CODE https://github.com; true")
check "routed-server: github.com returns 200" "$r" '^200$'
r=$(run "$ROUTED" "curl $CODE https://example.org; echo \" rc=\$?\"")
check "routed-server: example.org is blocked" "$r" '^000 rc=[1-9][0-9]*$'
r=$(run "$ROUTED" "curl -s -m 20 https://checkip.amazonaws.com; true")
check "routed-server: checkip shows the NAT gateway EIP" "$(echo "$r" | tr -d '[:space:]')" "^${EIP//./\\.}$"
echo
echo "== app2-server (app2-vpc, same 10.10.0.0/16 CIDR, proxy client)"
proxy_checks "app2-server" "$APP2"
echo
echo "RESULT: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
