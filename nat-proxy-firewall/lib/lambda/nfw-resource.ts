/**
 * Custom resource handler for the parts of the lab that CloudFormation does not support yet.
 *
 * Kinds (ResourceProperties.Kind):
 *   RuleGroup        - a Next Generation (Type FIREWALL) rule group. CloudFormation's
 *                      AWS::NetworkFirewall::RuleGroup only accepts STATELESS / STATEFUL.
 *   FirewallPolicyV2 - a FirewallPolicyV2 (no CloudFormation resource type yet).
 *   NatGatewayWait   - no API object. On delete it waits until every NAT gateway in the egress VPC
 *                      is gone, so the Elastic IP is released only after the firewall's NAT gateway.
 *
 * It runs behind the CDK Provider framework: onEvent starts the work, isComplete is polled
 * until the resource is ACTIVE (create/update) or gone (delete).
 *
 * The AWS SDK is bundled with the function (not taken from the Lambda runtime), because these
 * APIs are newer than the SDK in the runtime.
 */
import {
  NetworkFirewallClient,
  CreateRuleGroupCommand,
  DescribeRuleGroupCommand,
  UpdateRuleGroupCommand,
  DeleteRuleGroupCommand,
  CreateFirewallPolicyV2Command,
  DescribeFirewallPolicyV2Command,
  UpdateFirewallPolicyV2Command,
  DeleteFirewallPolicyV2Command,
  ResourceNotFoundException,
} from '@aws-sdk/client-network-firewall';
import { EC2Client, DescribeNatGatewaysCommand, DeleteNatGatewayCommand } from '@aws-sdk/client-ec2';

const nfw = new NetworkFirewallClient({});
const ec2 = new EC2Client({});

interface CfnEvent {
  RequestType: 'Create' | 'Update' | 'Delete';
  PhysicalResourceId?: string;
  ResourceProperties: Record<string, any>;
  OldResourceProperties?: Record<string, any>;
}

const log = (...a: unknown[]) => console.log(JSON.stringify(a));
const isNotFound = (e: any) => e instanceof ResourceNotFoundException || e?.name === 'ResourceNotFoundException';

// ---------------------------------------------------------------- onEvent
export async function onEvent(event: CfnEvent) {
  const p = event.ResourceProperties;
  log('onEvent', event.RequestType, p.Kind, event.PhysicalResourceId);
  switch (p.Kind) {
    case 'RuleGroup':
      return ruleGroup(event);
    case 'FirewallPolicyV2':
      return policy(event);
    case 'NatGatewayWait':
      return natWait(event);
    default:
      throw new Error(`unknown Kind ${p.Kind}`);
  }
}

// ---------------------------------------------------------------- isComplete
export async function isComplete(event: CfnEvent & { PhysicalResourceId: string; Data?: Record<string, string> }) {
  const p = event.ResourceProperties;
  const id = event.PhysicalResourceId;
  if (p.Kind === 'NatGatewayWait') {
    if (event.RequestType !== 'Delete') return { IsComplete: true };
    const left = await liveNatGateways(p.VpcId);
    log('NAT gateways still in the VPC', left.map((g) => `${g.NatGatewayId}:${g.State}`));
    // NAT gateways created by the firewall: start their delete if the firewall left one behind.
    for (const g of left.filter((x) => x.State === 'available' || x.State === 'failed')) {
      await ec2.send(new DeleteNatGatewayCommand({ NatGatewayId: g.NatGatewayId })).catch((e) => log('delete NAT', e.name));
    }
    return { IsComplete: left.length === 0 };
  }

  if (!id || !id.startsWith('arn:')) return { IsComplete: true }; // create failed before an ARN existed

  if (event.RequestType === 'Delete') {
    try {
      const status = await describeStatus(p.Kind, id);
      log('still exists', id, status);
      if (status !== 'DELETING') await tryDelete(p.Kind, id); // e.g. "in use" until the firewall is fully gone
      return { IsComplete: false };
    } catch (e) {
      if (isNotFound(e)) return { IsComplete: true };
      throw e;
    }
  }

  const status = await describeStatus(p.Kind, id);
  log('status', id, status);
  if (status === 'ERROR') throw new Error(`${p.Kind} ${id} is in ERROR`);
  return { IsComplete: status === 'ACTIVE' };
}

// ---------------------------------------------------------------- RuleGroup (Type FIREWALL)
async function ruleGroup(event: CfnEvent) {
  const p = event.ResourceProperties;
  const body = { RulesSource: { RulesString: p.RulesString } };

  if (event.RequestType === 'Create' || replaceNeeded(event, ['Name', 'Capacity'])) {
    const r = await nfw.send(new CreateRuleGroupCommand({
      RuleGroupName: p.Name,
      Type: 'FIREWALL',
      Capacity: Number(p.Capacity),
      Description: p.Description,
      FirewallRuleGroup: body,
      Tags: p.Tags,
    }));
    const arn = r.RuleGroupResponse!.RuleGroupArn!;
    return { PhysicalResourceId: arn, Data: { Arn: arn, Name: p.Name } };
  }
  if (event.RequestType === 'Update') {
    const arn = event.PhysicalResourceId!;
    const d = await nfw.send(new DescribeRuleGroupCommand({ RuleGroupArn: arn }));
    await nfw.send(new UpdateRuleGroupCommand({
      RuleGroupArn: arn, UpdateToken: d.UpdateToken, Type: 'FIREWALL', FirewallRuleGroup: body, Description: p.Description,
    }));
    return { PhysicalResourceId: arn, Data: { Arn: arn, Name: p.Name } };
  }
  await tryDelete('RuleGroup', event.PhysicalResourceId);
  return { PhysicalResourceId: event.PhysicalResourceId };
}

// ---------------------------------------------------------------- FirewallPolicyV2
async function policy(event: CfnEvent) {
  const p = event.ResourceProperties;
  const body = {
    FirewallRuleGroupEntries: [{ Priority: 1, ResourceArn: p.RuleGroupArn }],
    PolicyMode: p.PolicyMode,
    FirewallDefaultAction: p.FirewallDefaultAction,
    StatefulEngineOptions: { StreamExceptionPolicy: p.StreamExceptionPolicy },
    PolicyVariables: { RuleVariables: { HOME_NET: { Definition: p.HomeNet as string[] } } },
  } as any;

  if (event.RequestType === 'Create' || replaceNeeded(event, ['Name'])) {
    const r = await nfw.send(new CreateFirewallPolicyV2Command({
      FirewallPolicyV2Name: p.Name, FirewallPolicyV2: body, Description: p.Description, Tags: p.Tags,
    }));
    const arn = r.FirewallPolicyV2Response!.FirewallPolicyV2Arn!;
    return { PhysicalResourceId: arn, Data: { Arn: arn, Name: p.Name } };
  }
  if (event.RequestType === 'Update') {
    const arn = event.PhysicalResourceId!;
    const d = await nfw.send(new DescribeFirewallPolicyV2Command({ FirewallPolicyV2Arn: arn }));
    await nfw.send(new UpdateFirewallPolicyV2Command({
      FirewallPolicyV2Arn: arn, UpdateToken: d.UpdateToken, FirewallPolicyV2: body, Description: p.Description,
    } as any));
    return { PhysicalResourceId: arn, Data: { Arn: arn, Name: p.Name } };
  }
  await tryDelete('FirewallPolicyV2', event.PhysicalResourceId);
  return { PhysicalResourceId: event.PhysicalResourceId };
}

// ---------------------------------------------------------------- NatGatewayWait
async function natWait(event: CfnEvent) {
  return { PhysicalResourceId: event.PhysicalResourceId ?? `nat-gateway-wait-${event.ResourceProperties.VpcId}` };
}

async function liveNatGateways(vpcId: string) {
  const r = await ec2.send(new DescribeNatGatewaysCommand({ Filter: [{ Name: 'vpc-id', Values: [vpcId] }] }));
  return (r.NatGateways ?? []).filter((g) => g.State !== 'deleted');
}

// ---------------------------------------------------------------- helpers
function replaceNeeded(event: CfnEvent, keys: string[]) {
  if (event.RequestType !== 'Update') return false;
  return keys.some((k) => String(event.ResourceProperties[k]) !== String(event.OldResourceProperties?.[k]));
}

async function describeStatus(kind: string, arn: string): Promise<string | undefined> {
  if (kind === 'RuleGroup') {
    const d = await nfw.send(new DescribeRuleGroupCommand({ RuleGroupArn: arn }));
    return d.RuleGroupResponse?.RuleGroupStatus;
  }
  const d = await nfw.send(new DescribeFirewallPolicyV2Command({ FirewallPolicyV2Arn: arn }));
  return d.FirewallPolicyV2Response?.FirewallPolicyV2Status;
}

/** Start a delete. Errors such as "in use" are logged and retried by isComplete. */
async function tryDelete(kind: string, arn?: string) {
  if (!arn || !arn.startsWith('arn:')) return;
  try {
    if (kind === 'RuleGroup') await nfw.send(new DeleteRuleGroupCommand({ RuleGroupArn: arn }));
    else await nfw.send(new DeleteFirewallPolicyV2Command({ FirewallPolicyV2Arn: arn }));
    log('delete started', arn);
  } catch (e: any) {
    if (isNotFound(e)) return;
    log('delete not accepted yet', arn, e?.name, String(e?.message).slice(0, 200));
  }
}
