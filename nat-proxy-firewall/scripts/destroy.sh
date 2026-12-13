#!/usr/bin/env bash
# Deletes the lab (cdk destroy), then checks that nothing is left behind:
#   - nothing tagged Project=nfw-proxy-lab that still exists
#   - no px-egress-* firewall, firewall policy or rule group
#   - no NAT gateway, ENI or VPC left from the lab VPCs, and the Elastic IP is released
#   - no /px-egress-firewall/* log groups
#
# Usage:  scripts/destroy.sh            (uses your normal AWS credentials; set AWS_PROFILE to pick a profile)
#         REGION=eu-west-1 scripts/destroy.sh
#         scripts/destroy.sh --check    (only run the leftover check)
set -uo pipefail

STACK="${STACK:-NfwNatProxyLab}"
REGION="${REGION:-${AWS_REGION:-us-west-2}}"
TAG_KEY=Project TAG_VALUE=nfw-proxy-lab
AWS=(aws --region "$REGION" --output text)
cd "$(dirname "$0")/.."

out() { "${AWS[@]}" cloudformation describe-stacks --stack-name "$STACK" \
          --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" 2>/dev/null; }

# Remember the IDs before the stack is gone, so the check can look for them afterwards.
STATE=.destroy-ids
if out EgressVpcId >/dev/null && [[ -n "$(out EgressVpcId)" ]]; then
  { echo "VPCS='$(out EgressVpcId) $(out AppVpcId) $(out App2VpcId)'"; echo "EIP_ALLOC='$(out NatEipAllocationId)'"; } > "$STATE"
fi
VPCS=""; EIP_ALLOC=""
[[ -f "$STATE" ]] && source "$STATE"

if [[ "${1:-}" != "--check" ]]; then
  echo "== cdk destroy $STACK ($REGION)"
  t0=$(date +%s)
  npx cdk destroy "$STACK" --force -c region="$REGION" || { echo "cdk destroy FAILED - see README 'If destroy fails'"; exit 1; }
  echo "cdk destroy took $(( $(date +%s) - t0 )) s"
fi

echo
echo "== leftover check ($REGION)"
LEFT=0
report() {   # report <what> <list>
  local v; v=$(echo "$2" | tr '\t' ' ' | xargs)
  if [[ -z "$v" || "$v" == "None" ]]; then echo "OK    $1: none"
  else echo "LEFT  $1: $v"; LEFT=$((LEFT+1)); fi
}

st=$("${AWS[@]}" cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].StackStatus' 2>/dev/null)
report "CloudFormation stack $STACK" "$st"

report "firewalls px-egress-*" "$("${AWS[@]}" network-firewall list-firewalls --query "Firewalls[?starts_with(FirewallName,'px-egress')].FirewallName")"
if "${AWS[@]}" network-firewall list-firewall-policies-v2 --max-results 1 >/dev/null 2>&1; then
  report "firewall policies (v2) px-egress-*" "$("${AWS[@]}" network-firewall list-firewall-policies-v2 --query "FirewallPoliciesV2[?starts_with(Name,'px-egress')].Name")"
else
  report "firewall policies (v2) px-egress-*" "UNKNOWN: AWS CLI too old for list-firewall-policies-v2, update it and run: scripts/destroy.sh --check"
fi
report "firewall policies px-egress-*" "$("${AWS[@]}" network-firewall list-firewall-policies --query "FirewallPolicies[?starts_with(Name,'px-egress')].Name")"
rg=""
for t in FIREWALL STATEFUL STATELESS; do
  rg+=" $("${AWS[@]}" network-firewall list-rule-groups --scope ACCOUNT --type $t --query "RuleGroups[?starts_with(Name,'px-egress')].Name" 2>/dev/null)"
done
report "rule groups px-egress-*" "$rg"
report "log groups /px-egress-firewall/*" "$("${AWS[@]}" logs describe-log-groups --log-group-name-prefix /px-egress-firewall --query 'logGroups[].logGroupName')"

F="Name=tag:$TAG_KEY,Values=$TAG_VALUE"
report "VPCs tagged $TAG_KEY=$TAG_VALUE" "$("${AWS[@]}" ec2 describe-vpcs --filters "$F" --query 'Vpcs[].VpcId')"
report "instances tagged (not terminated)" "$("${AWS[@]}" ec2 describe-instances --filters "$F" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" --query 'Reservations[].Instances[].InstanceId')"
report "Elastic IPs tagged" "$("${AWS[@]}" ec2 describe-addresses --filters "$F" --query 'Addresses[].AllocationId')"
report "NAT gateways tagged (not deleted)" "$("${AWS[@]}" ec2 describe-nat-gateways --filter "$F" --query "NatGateways[?State!='deleted'].NatGatewayId")"
if [[ -n "$EIP_ALLOC" ]]; then
  report "Elastic IP $EIP_ALLOC" "$("${AWS[@]}" ec2 describe-addresses --allocation-ids "$EIP_ALLOC" --query 'Addresses[].AllocationId' 2>/dev/null)"
fi
for v in $VPCS; do
  report "VPC $v" "$("${AWS[@]}" ec2 describe-vpcs --vpc-ids "$v" --query 'Vpcs[].VpcId' 2>/dev/null)"
  report "NAT gateways in $v (not deleted)" "$("${AWS[@]}" ec2 describe-nat-gateways --filter "Name=vpc-id,Values=$v" --query "NatGateways[?State!='deleted'].NatGatewayId")"
  report "ENIs in $v" "$("${AWS[@]}" ec2 describe-network-interfaces --filters "Name=vpc-id,Values=$v" --query 'NetworkInterfaces[].NetworkInterfaceId')"
  report "VPC endpoints in $v (not deleted)" "$("${AWS[@]}" ec2 describe-vpc-endpoints --filters "Name=vpc-id,Values=$v" --query "VpcEndpoints[?State!='deleted' && State!='Deleted'].VpcEndpointId")"
done

# Everything the Resource Groups Tagging API still lists with the tag. That index lags behind deletes,
# so each ARN is checked against its own service before it counts as left over.
exists() {
  local arn=$1 svc type id s
  svc=$(cut -d: -f3 <<<"$arn"); type=$(cut -d: -f6- <<<"$arn" | cut -d/ -f1); id=$(cut -d/ -f2- <<<"$arn")
  case "$svc:$type" in
    ec2:vpc)               "${AWS[@]}" ec2 describe-vpcs --vpc-ids "$id" >/dev/null 2>&1 ;;
    ec2:subnet)            "${AWS[@]}" ec2 describe-subnets --subnet-ids "$id" >/dev/null 2>&1 ;;
    ec2:route-table)       "${AWS[@]}" ec2 describe-route-tables --route-table-ids "$id" >/dev/null 2>&1 ;;
    ec2:security-group)    "${AWS[@]}" ec2 describe-security-groups --group-ids "$id" >/dev/null 2>&1 ;;
    ec2:internet-gateway)  "${AWS[@]}" ec2 describe-internet-gateways --internet-gateway-ids "$id" >/dev/null 2>&1 ;;
    ec2:elastic-ip)        "${AWS[@]}" ec2 describe-addresses --allocation-ids "$id" >/dev/null 2>&1 ;;
    ec2:instance)          [[ "$("${AWS[@]}" ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0].State.Name' 2>/dev/null)" =~ ^(pending|running|stopping|stopped|shutting-down)$ ]] ;;
    ec2:natgateway)        [[ "$("${AWS[@]}" ec2 describe-nat-gateways --nat-gateway-ids "$id" --query 'NatGateways[0].State' 2>/dev/null)" =~ ^(pending|available|deleting|failed)$ ]] ;;
    ec2:vpc-endpoint)      s=$("${AWS[@]}" ec2 describe-vpc-endpoints --vpc-endpoint-ids "$id" --query 'VpcEndpoints[0].State' 2>/dev/null); [[ -n "$s" && "$s" != None && ! "$s" =~ ^[Dd]eleted$ ]] ;;
    ec2:volume)            "${AWS[@]}" ec2 describe-volumes --volume-ids "$id" >/dev/null 2>&1 ;;
    ec2:network-interface) "${AWS[@]}" ec2 describe-network-interfaces --network-interface-ids "$id" >/dev/null 2>&1 ;;
    network-firewall:firewall) "${AWS[@]}" network-firewall describe-firewall --firewall-arn "$arn" >/dev/null 2>&1 ;;
    network-firewall:firewall-rulegroup) "${AWS[@]}" network-firewall describe-rule-group --rule-group-arn "$arn" >/dev/null 2>&1 ;;
    network-firewall:firewall-policy-v2) "${AWS[@]}" network-firewall describe-firewall-policy-v2 --firewall-policy-v2-arn "$arn" >/dev/null 2>&1 ;;
    network-firewall:vpc-endpoint-association) "${AWS[@]}" network-firewall describe-vpc-endpoint-association --vpc-endpoint-association-arn "$arn" >/dev/null 2>&1 ;;
    logs:log-group)        [[ -n "$("${AWS[@]}" logs describe-log-groups --log-group-name-prefix "$(cut -d: -f7 <<<"$arn")" --query 'logGroups[0].logGroupName' | grep -v None)" ]] ;;
    lambda:function)       "${AWS[@]}" lambda get-function --function-name "$arn" >/dev/null 2>&1 ;;
    states:stateMachine)   "${AWS[@]}" stepfunctions describe-state-machine --state-machine-arn "$arn" >/dev/null 2>&1 ;;
    *) return 0 ;;   # unknown type: count it, so a human looks at it
  esac
}
live=""
for arn in $("${AWS[@]}" resourcegroupstaggingapi get-resources --tag-filters "Key=$TAG_KEY,Values=$TAG_VALUE" --query 'ResourceTagMappingList[].ResourceARN'); do
  exists "$arn" && live+=" $arn"
done
report "anything else tagged $TAG_KEY=$TAG_VALUE (Tagging API, verified)" "$live"
report "IAM roles of the stack" "$(aws iam list-roles --query "Roles[?starts_with(RoleName,'$STACK-')].RoleName" --output text)"

echo
if [[ $LEFT -eq 0 ]]; then
  echo "CLEAN: nothing from the lab is left in $REGION."
  rm -f "$STATE"
else
  echo "NOT CLEAN: $LEFT item(s) left. See README 'If destroy fails'."
  exit 1
fi
