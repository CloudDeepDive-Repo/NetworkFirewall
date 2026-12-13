# AWS Network Firewall: NAT and proxy firewall lab (AWS CDK)

> [!WARNING]
> **COST WARNING: this lab bills by the hour from the moment it is deployed.**
>
> | What | Rough price (us-west-2) |
> |---|---|
> | Network Firewall endpoint (1) | about $0.395 / hour |
> | Network Firewall VPC endpoint associations (2) | about $0.16 / hour each (secondary endpoint rate) |
> | NAT gateway (1, created by the firewall) | $0.045 / hour (may be waived when it is used with the firewall) |
> | Interface VPC endpoints for Session Manager (6) | about $0.01 / hour each |
> | EC2 t4g.micro (3) and the public IPv4 address (1) | about $0.03 / hour together |
> | **Total (estimate)** | **about $0.85 to $1.35 per hour**, plus data processing per GB |
>
> **This is an estimate**, not a quote. Prices change and differ by Region; the new proxy mode has its own rates. Check
> [Network Firewall pricing](https://aws.com/network-firewall/pricing/),
> [VPC pricing (NAT gateway, public IPv4)](https://aws.com/vpc/pricing/),
> [AWS PrivateLink pricing (interface endpoints)](https://aws.com/privatelink/pricing/) and
> [EC2 On-Demand pricing](https://aws.com/ec2/pricing/on-demand/).
>
> **Delete it the same day** with `npm run destroy` (see [Delete the lab](#delete-the-lab)).

This repo deploys the lab from the video **AWS Network Firewall: NAT and proxy firewall**: https://www.youtube.com/@clouddeepdive (video link added when it is published)

It is one AWS CDK (TypeScript) app. `cdk deploy` builds everything; `cdk destroy` removes everything.

## What it builds

One Availability Zone, three VPCs, one NAT and proxy firewall.

```
                                   Internet
                                      ^
                                      | Elastic IP (the only public address)
 egress-vpc 10.100.0.0/16  +----------+-----------------------------------------------+
                           | Internet gateway                                         |
                           | nat-subnet-a 10.100.1.0/24   (route 0.0.0.0/0 -> IGW)     |
                           |    NAT gateway 10.100.1.10   (created and managed by the |
                           |                               firewall)                  |
                           | firewall-endpoint-subnet-a 10.100.0.0/28                 |
                           |    px-egress-firewall: proxy :3128 (HTTP) :8443 (HTTPS), |
                           |    NAT_ALL, policy px-egress-policy -> px-egress-rules   |
                           +---------------^----------------------------^-------------+
                                           | VPC endpoint association   | VPC endpoint association
 app-vpc 10.10.0.0/16 (no IGW, no NAT)     |                            |   app2-vpc 10.10.0.0/16 (same CIDR)
 +-----------------------------------------+---------+   +--------------+---------------------------+
 | app-firewall-endpoint-a 10.10.0.0/28 (endpoint)   |   | app2-firewall-endpoint-a 10.10.0.0/28    |
 | app-server    10.10.1.10  proxy client,           |   | app2-server 10.10.1.10  proxy client,    |
 |               local route only                    |   |             local route only             |
 | routed-server 10.10.2.10  0.0.0.0/0 -> endpoint   |   | SSM interface endpoints                  |
 | SSM interface endpoints                           |   +------------------------------------------+
 +---------------------------------------------------+
```

- **egress-vpc** (10.100.0.0/16): internet gateway, NAT subnet 10.100.1.0/24 (0.0.0.0/0 to the internet gateway),
  firewall endpoint subnet 10.100.0.0/28, and one Elastic IP.
- **app-vpc** (10.10.0.0/16, no internet gateway, no NAT gateway):
  - `app-server` 10.10.1.10 uses the firewall as an explicit proxy. Its route table has only the local route.
  - `routed-server` 10.10.2.10 has no proxy settings. Its route table sends 0.0.0.0/0 to the app-vpc association endpoint.
  - association subnet 10.10.0.0/28, and SSM interface endpoints (ssm, ssmmessages, ec2messages).
- **app2-vpc** (also 10.10.0.0/16): `app2-server` 10.10.1.10, an association subnet, and SSM interface endpoints.
  The same CIDR on purpose: overlapping VPCs can share one firewall.
- **Network Firewall**:
  - rule group `px-egress-rules` (Next Generation, type FIREWALL): allows `github.com` and `*.amazonaws.com`,
    with a DNS check and a TLS SNI check for each.
  - policy `px-egress-policy` (FirewallPolicyV2): ENFORCE, default action DROP, stream exception policy REJECT,
    `HOME_NET` = 10.10.0.0/16 and 10.100.0.0/16.
  - firewall `px-egress-firewall` (NAT and proxy): listeners HTTP 3128 and HTTPS 8443, transparent traffic NAT scope
    `NAT_ALL`, a NAT gateway with the Elastic IP and private IP 10.100.1.10, delete protection off.
  - alert and flow logs to CloudWatch Logs: `/px-egress-firewall/alert`, `/px-egress-firewall/flow` (1 day retention).
  - VPC endpoint associations in app-vpc and app2-vpc.
- Everything is tagged `Project=nfw-proxy-lab`.

**No public inbound access.** No server has a public IP address. The security groups of the servers have no inbound
rules. You connect with Session Manager through the interface endpoints. The only public address is the NAT
gateway's Elastic IP, and it is used for outbound traffic only.

### Native CloudFormation or custom resource

| Resource | How |
|---|---|
| VPCs, subnets, route tables, routes, internet gateway, Elastic IP, security groups, interface endpoints, EC2, IAM, log groups | native |
| Firewall with `ProxySettings`, `NatGatewayCreateMappings`, `TransparentFilteringNatScope`, `DeleteAssociatedNatGateways` | native (`AWS::NetworkFirewall::Firewall`) |
| Logging configuration | native (`AWS::NetworkFirewall::LoggingConfiguration`) |
| VPC endpoint associations | native (`AWS::NetworkFirewall::VpcEndpointAssociation`) |
| Route to the association endpoint | native (`AWS::EC2::Route` with `VpcEndpointId`) |
| Rule group of type `FIREWALL` | custom resource (CloudFormation's RuleGroup accepts only STATELESS and STATEFUL) |
| FirewallPolicyV2 | custom resource (no CloudFormation type yet) |
| Wait for the NAT gateway to be deleted before the Elastic IP is released | custom resource |

The custom resources use one small Lambda function (`lib/lambda/nfw-resource.ts`) behind the CDK Provider framework.
It waits until a resource is ACTIVE on create, and until it is gone on delete. The Lambda bundles its own AWS SDK,
because these APIs are newer than the SDK in the Lambda runtime.

Delete order (CloudFormation follows the dependencies): route, then the associations, then logging, then the firewall
(it deletes its NAT gateway too), then the NAT gateway wait, then the Elastic IP, the policy and the rule group,
then the rest.

## Prerequisites

- [Node.js](https://nodejs.org/) 20 or later, and npm.
- AWS CDK v2 (installed by `npm install`; run it with `npx cdk`).
- A recent AWS CLI v2 (one that has `aws network-firewall list-firewall-policies-v2`; the scripts need the NAT and
  proxy firewall APIs from November 2026), and AWS credentials for the account you want to use (for example `aws configure`, or
  `export AWS_PROFILE=<your-profile>`). You need permissions to create VPCs, EC2, IAM roles, Lambda, Step Functions,
  CloudWatch Logs and Network Firewall resources.
- `cdk bootstrap` once per account and Region:

  ```bash
  npx cdk bootstrap aws://<ACCOUNT_ID>/us-west-2
  ```

## Deploy

```bash
git clone https://github.com/CloudDeepDive-Repo/NetworkFirewall.git
cd NetworkFirewall/nat-proxy-firewall
```

```bash
npm install
npx cdk deploy                  # us-west-2, first AZ in the Region
```

Options:

```bash
npx cdk deploy -c region=eu-west-1            # another Region
npx cdk deploy -c az=us-west-2b               # another Availability Zone (default: the first one)
```

The deploy takes about 15 minutes (13 minutes in our test). Most of it is the firewall (about 7 minutes) and the two
associations (about 3 to 4 minutes each).

## Test

```bash
npm test                        # same as: bash scripts/test.sh
REGION=eu-west-1 npm test       # if you deployed to another Region
```

The script reads the stack outputs, finds the proxy hostname with `describe-firewall`, and runs the checks from the
video on each server with SSM Run Command. Each check prints `PASS` or `FAIL`:

| Server | Check | Expected |
|---|---|---|
| app-server | `curl https://github.com` with `https_proxy=http://<proxy-hostname>:3128` | 200 |
| app-server | `curl https://example.org` through the proxy | blocked |
| app-server | `curl https://checkip.amazonaws.com` through the proxy | the NAT gateway's Elastic IP |
| app-server | `curl https://github.com` without the proxy | fails (there is no route out) |
| routed-server | `curl https://github.com`, no proxy settings | 200 |
| routed-server | `curl https://example.org` | blocked |
| routed-server | `curl https://checkip.amazonaws.com` | the NAT gateway's Elastic IP |
| app2-server | the same four checks as app-server | same |

### Try it yourself with Session Manager

1. Open the EC2 console, select **app-server**, choose **Connect**,
   then **Session Manager**, then **Connect**. (Or: `aws ssm start-session --target <AppServerId>` with the
   Session Manager plugin for the AWS CLI installed.)
2. Get the proxy hostname: Network Firewall console, firewall **px-egress-firewall**, or

   ```bash
   aws network-firewall describe-firewall --firewall-name px-egress-firewall \
     --query 'values(FirewallStatus.SyncStates)[0].Attachment.DnsName' --output text
   ```

3. On the server:

   ```bash
   export https_proxy=http://<proxy-hostname>:3128
   curl -s -o /dev/null -w '%{http_code}\n' https://github.com     # 200
   curl -m 20 https://example.org                                  # blocked
   curl https://checkip.amazonaws.com                              # the NAT gateway Elastic IP
   dig <proxy-hostname>         # resolves to the endpoint in this VPC (install bind-utils first, see below)
   ```

   `dnf` works through the proxy too, because the Amazon Linux repositories are on `.amazonaws.com`:
   `sudo dnf -y --setopt=proxy=http://<proxy-hostname>:3128 install bind-utils`.
4. On **routed-server**, run the same `curl` commands without `https_proxy`. The route table sends the traffic to the
   association endpoint, and the firewall applies the same rules.
5. Look at the logs in CloudWatch Logs: `/px-egress-firewall/alert` shows the dropped example.org lookups.

## Delete the lab

Do this the same day. Step by step:

1. Close any open Session Manager sessions.
2. Run:

   ```bash
   npm run destroy                # same as: bash scripts/destroy.sh
   ```

   This runs `cdk destroy`, which takes about 10 to 15 minutes (10 minutes in our test), and then a leftover check. It ends with
   `CLEAN: nothing from the lab is left` or a list of what is left. Without the script: `npx cdk destroy --force`.
   If you deployed to another Region, use `REGION=<region> npm run destroy`.
3. Check in the console (in the Region you used):
   - **VPC** console > Your VPCs: no `egress-vpc`, `app-vpc` or `app2-vpc`.
   - **VPC** console > Network Firewall > Firewalls, Firewall policies, Network Firewall rule groups:
     no `px-egress-firewall`, `px-egress-policy` or `px-egress-rules`.
   - **VPC** console > NAT gateways: the firewall's NAT gateway is `Deleted`.
   - **VPC** console > Elastic IPs: no `px-nat-eip`.
   - **CloudWatch** console > Log groups: no `/px-egress-firewall/alert` or `/px-egress-firewall/flow`.
   - **CloudFormation** console: no `NfwNatProxyLab` stack.
4. The `CDKToolkit` stack from `cdk bootstrap` stays. It costs almost nothing; delete it only if you don't use CDK
   in that account and Region.

### If destroy fails

- Run `npm run destroy` again. Most failures are a dependency that was still deleting; a second run usually finishes.
- In the CloudFormation console, open the `NfwNatProxyLab` stack, **Events** tab, and find the first
  `DELETE_FAILED` event. It names the resource and the reason.
- Common reasons:
  - **A VPC or subnet can't be deleted** because of a network interface: a NAT gateway or a firewall endpoint is
    still deleting. Wait 5 minutes and run destroy again.
  - **The Elastic IP can't be released**: the NAT gateway is still deleting. Check **VPC > NAT gateways**, wait until
    it is `Deleted`, then run destroy again.
  - **You changed something by hand** (for example added a route or a resource in a lab VPC). Delete what you added,
    then run destroy again.
- Last resort, delete by hand in this order: the route `0.0.0.0/0` in `app-routed-rt`, the two VPC endpoint
  associations, the firewall `px-egress-firewall` (choose to delete its NAT gateways too), the Elastic IP, the policy
  `px-egress-policy`, the rule group `px-egress-rules`, then delete the stack again (choose to retain resources that
  are already gone).
- Run `bash scripts/destroy.sh --check` at any time to see what is left.

## Repository layout

```
bin/app.ts                         CDK app (region and AZ context)
lib/nfw-proxy-lab-stack.ts         the stack
lib/lambda/nfw-resource.ts         custom resource handler (rule group, FirewallPolicyV2, NAT gateway wait)
scripts/test.sh                    checks from the video over SSM Run Command
scripts/destroy.sh                 cdk destroy + leftover check
```

## License

MIT-0. See [LICENSE](../LICENSE).
