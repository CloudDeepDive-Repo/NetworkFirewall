import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as nfw from 'aws-cdk-lib/aws-networkfirewall';
import * as cr from 'aws-cdk-lib/custom-resources';

export interface NfwProxyLabStackProps extends cdk.StackProps {
  /** Availability Zone name, for example us-west-2b. Default: the first AZ in the region. */
  readonly az?: string;
}

const PROJECT = 'nfw-proxy-lab';
const PROJECT_TAG = [{ Key: 'Project', Value: PROJECT }];

const NAMES = {
  ruleGroup: 'px-egress-rules',
  policy: 'px-egress-policy',
  firewall: 'px-egress-firewall',
  alertLogGroup: '/px-egress-firewall/alert',
  flowLogGroup: '/px-egress-firewall/flow',
};

/**
 * Allow list used in the video: default action DROP, and two checks per allowed domain
 * (the DNS query and the TLS SNI). Allowed: github.com and *.amazonaws.com. Everything else is dropped.
 */
export const RULES = [
  'accept:hook udp:all $HOME_NET any -> $EXTERNAL_NET 53 (msg:"DNS over UDP reaches the DNS check"; app-layer-protocol:dns; flow:to_server; sid:1;)',
  'accept:flow dns:<request_complete $HOME_NET any -> $EXTERNAL_NET 53 (msg:"DNS github.com"; dns.query; content:"github.com"; startswith; endswith; nocase; flow:to_server; sid:2;)',
  'accept:flow dns:<request_complete $HOME_NET any -> $EXTERNAL_NET 53 (msg:"DNS .amazonaws.com"; dns.query; content:".amazonaws.com"; endswith; nocase; flow:to_server; sid:3;)',
  'accept:hook tcp:all $HOME_NET any -> $EXTERNAL_NET 443 (flow:to_server,not_established; sid:4;)',
  'accept:hook tcp:all $EXTERNAL_NET 443 -> $HOME_NET any (flow:to_client,not_established; sid:5;)',
  'accept:hook tcp:all $HOME_NET any -> $EXTERNAL_NET 443 (app-layer-protocol:tls; sid:6;)',
  'accept:flow tls:<client_hello $HOME_NET any -> $EXTERNAL_NET 443 (msg:"TLS github.com"; tls.sni; content:"github.com"; startswith; endswith; nocase; sid:7;)',
  'accept:flow tls:<client_hello $HOME_NET any -> $EXTERNAL_NET 443 (msg:"TLS .amazonaws.com"; tls.sni; content:".amazonaws.com"; endswith; nocase; sid:8;)',
].join('\n') + '\n';

export class NfwProxyLabStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: NfwProxyLabStackProps = {}) {
    super(scope, id, props);

    const az = props.az ?? cdk.Fn.select(0, cdk.Fn.getAzs());

    // ============================================================ egress-vpc 10.100.0.0/16 (IGW, NAT subnet, firewall endpoint subnet)
    const egress = this.vpc('EgressVpc', 'egress-vpc', '10.100.0.0/16');
    const igw = new ec2.CfnInternetGateway(this, 'EgressIgw', { tags: [{ key: 'Name', value: 'egress-vpc' }] });
    const igwAttach = new ec2.CfnVPCGatewayAttachment(this, 'EgressIgwAttach', { vpcId: egress.ref, internetGatewayId: igw.ref });

    const natSubnet = this.subnet('NatSubnet', 'nat-subnet-a', egress, '10.100.1.0/24', az);
    const fweSubnet = this.subnet('FirewallEndpointSubnet', 'firewall-endpoint-subnet-a', egress, '10.100.0.0/28', az);
    const natRt = this.routeTable('EgressNatRt', 'egress-nat-rt', egress, [natSubnet]);
    const natDefault = new ec2.CfnRoute(this, 'EgressNatDefaultRoute', {
      routeTableId: natRt.ref, destinationCidrBlock: '0.0.0.0/0', gatewayId: igw.ref,
    });
    natDefault.addResourceDependency(igwAttach);
    this.routeTable('EgressFweRt', 'egress-firewall-endpoint-rt', egress, [fweSubnet]);

    const eip = new ec2.CfnEIP(this, 'NatEip', { domain: 'vpc', tags: [{ key: 'Name', value: 'px-nat-eip' }] });

    // ============================================================ app-vpc 10.10.0.0/16 (no IGW, no NAT)
    const app = this.vpc('AppVpc', 'app-vpc', '10.10.0.0/16');
    const appSubnet = this.subnet('AppSubnet', 'app-subnet-a', app, '10.10.1.0/24', az);
    const routedSubnet = this.subnet('RoutedSubnet', 'routed-subnet-a', app, '10.10.2.0/24', az);
    const appAssocSubnet = this.subnet('AppAssocSubnet', 'app-firewall-endpoint-a', app, '10.10.0.0/28', az);
    this.routeTable('AppRt', 'app-subnet-rt', app, [appSubnet]);              // local route only: the proxy client
    const routedRt = this.routeTable('RoutedRt', 'app-routed-rt', app, [routedSubnet]);
    this.routeTable('AppAssocRt', 'app-firewall-endpoint-rt', app, [appAssocSubnet]);
    const appEndpoints = this.ssmEndpoints('App', app, appSubnet);

    // ============================================================ app2-vpc 10.10.0.0/16 (same CIDR as app-vpc)
    const app2 = this.vpc('App2Vpc', 'app2-vpc', '10.10.0.0/16');
    const app2Subnet = this.subnet('App2Subnet', 'app2-subnet-a', app2, '10.10.1.0/24', az);
    const app2AssocSubnet = this.subnet('App2AssocSubnet', 'app2-firewall-endpoint-a', app2, '10.10.0.0/28', az);
    this.routeTable('App2Rt', 'app2-subnet-rt', app2, [app2Subnet]);
    this.routeTable('App2AssocRt', 'app2-firewall-endpoint-rt', app2, [app2AssocSubnet]);
    const app2Endpoints = this.ssmEndpoints('App2', app2, app2Subnet);

    // ============================================================ EC2 test servers (no public IP, Session Manager only)
    const role = new iam.Role(this, 'ServerRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    const profile = new iam.CfnInstanceProfile(this, 'ServerProfile', { roles: [role.roleName] });
    const ami = ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }).getImage(this).imageId;

    const appSg = this.serverSg('AppServerSg', 'app-servers', app);
    const app2Sg = this.serverSg('App2ServerSg', 'app2-servers', app2);
    const appServer = this.server('AppServer', 'app-server', appSubnet, '10.10.1.10', appSg, profile, ami, appEndpoints);
    const routedServer = this.server('RoutedServer', 'routed-server', routedSubnet, '10.10.2.10', appSg, profile, ami, appEndpoints);
    const app2Server = this.server('App2Server', 'app2-server', app2Subnet, '10.10.1.10', app2Sg, profile, ami, app2Endpoints);

    // ============================================================ custom resources (Network Firewall features CloudFormation lacks)
    const provider = this.nfwProvider();

    const ruleGroup = new cdk.CustomResource(this, 'RuleGroup', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::NfwFirewallRuleGroup',
      properties: {
        Kind: 'RuleGroup', Name: NAMES.ruleGroup, Capacity: 100, RulesString: RULES,
        Description: 'Egress allow list: github.com and .amazonaws.com (DNS + TLS SNI)', Tags: PROJECT_TAG,
      },
    });

    const policy = new cdk.CustomResource(this, 'FirewallPolicyV2', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::NfwFirewallPolicyV2',
      properties: {
        Kind: 'FirewallPolicyV2', Name: NAMES.policy, RuleGroupArn: ruleGroup.getAttString('Arn'),
        PolicyMode: 'ENFORCE', FirewallDefaultAction: 'DROP', StreamExceptionPolicy: 'REJECT',
        // HOME_NET must include the client VPCs: the proxy's DNS lookup carries the client IP.
        HomeNet: ['10.10.0.0/16', '10.100.0.0/16'],
        Tags: PROJECT_TAG,
      },
    });

    // On delete: waits until the firewall's NAT gateway is gone. The firewall depends on this, and this
    // depends on the EIP, so CloudFormation deletes: firewall -> this wait -> EIP.
    const natWait = new cdk.CustomResource(this, 'NatGatewayWait', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::NatGatewayWait',
      properties: { Kind: 'NatGatewayWait', VpcId: egress.ref, AllocationId: eip.attrAllocationId },
    });
    natWait.node.addDependency(eip, natDefault, natSubnet);

    // ============================================================ the NAT/proxy firewall (native CloudFormation)
    const firewall = new nfw.CfnFirewall(this, 'Firewall', {
      firewallName: NAMES.firewall,
      firewallPolicyArn: policy.getAttString('Arn'),
      description: 'NAT and proxy firewall (lab)',
      vpcEndpoint: {
        vpcId: egress.ref,
        subnetMappings: [{ subnetId: fweSubnet.ref, ipAddressType: 'IPV4' }],
      },
      natGatewayCreateMappings: [{
        subnetId: natSubnet.ref, allocationIds: [eip.attrAllocationId], privateIps: ['10.100.1.10'],
      }],
      proxySettings: {
        listenerProperties: [{ port: 3128, type: 'HTTP' }, { port: 8443, type: 'HTTPS' }],
      },
      transparentFilteringNatScope: 'NAT_ALL',
      deleteProtection: false,
      deleteAssociatedNatGateways: true, // the firewall delete also deletes the NAT gateway it created
    });
    firewall.node.addDependency(natWait);

    const alertLg = new logs.LogGroup(this, 'AlertLogs', {
      logGroupName: NAMES.alertLogGroup, retention: logs.RetentionDays.ONE_DAY, removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const flowLg = new logs.LogGroup(this, 'FlowLogs', {
      logGroupName: NAMES.flowLogGroup, retention: logs.RetentionDays.ONE_DAY, removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const logging = new nfw.CfnLoggingConfiguration(this, 'FirewallLogging', {
      firewallArn: firewall.attrFirewallArn,
      loggingConfiguration: {
        logDestinationConfigs: [
          { logType: 'ALERT', logDestinationType: 'CloudWatchLogs', logDestination: { logGroup: alertLg.logGroupName } },
          { logType: 'FLOW', logDestinationType: 'CloudWatchLogs', logDestination: { logGroup: flowLg.logGroupName } },
        ],
      },
    });

    // ============================================================ VPC endpoint associations (native CloudFormation)
    // Created one after the other (and after logging) so the firewall is never updated twice at once.
    const appAssoc = new nfw.CfnVpcEndpointAssociation(this, 'AppVpcAssociation', {
      firewallArn: firewall.attrFirewallArn,
      vpcId: app.ref,
      subnetMapping: { subnetId: appAssocSubnet.ref, ipAddressType: 'IPV4' },
      description: 'app-vpc association',
    });
    appAssoc.addResourceDependency(logging);
    const app2Assoc = new nfw.CfnVpcEndpointAssociation(this, 'App2VpcAssociation', {
      firewallArn: firewall.attrFirewallArn,
      vpcId: app2.ref,
      subnetMapping: { subnetId: app2AssocSubnet.ref, ipAddressType: 'IPV4' },
      description: 'app2-vpc association',
    });
    app2Assoc.addResourceDependency(appAssoc);

    // routed-server: 0.0.0.0/0 -> the app-vpc association endpoint (routed traffic, no proxy settings).
    new ec2.CfnRoute(this, 'RoutedDefaultRoute', {
      routeTableId: routedRt.ref, destinationCidrBlock: '0.0.0.0/0', vpcEndpointId: appAssoc.attrEndpointId,
    });

    // ============================================================ outputs (read by scripts/test.sh and scripts/destroy.sh)
    const out = (k: string, v: string) => new cdk.CfnOutput(this, k, { value: v });
    out('FirewallArn', firewall.attrFirewallArn);
    out('FirewallName', NAMES.firewall);
    out('NatEipAddress', eip.attrPublicIp);
    out('NatEipAllocationId', eip.attrAllocationId);
    out('AppServerId', appServer.ref);
    out('RoutedServerId', routedServer.ref);
    out('App2ServerId', app2Server.ref);
    out('EgressVpcId', egress.ref);
    out('AppVpcId', app.ref);
    out('App2VpcId', app2.ref);
    out('AppAssociationEndpointId', appAssoc.attrEndpointId);
    out('App2AssociationEndpointId', app2Assoc.attrEndpointId);
  }

  // ------------------------------------------------------------------ helpers
  private vpc(id: string, name: string, cidr: string) {
    return new ec2.CfnVPC(this, id, {
      cidrBlock: cidr, enableDnsHostnames: true, enableDnsSupport: true, tags: [{ key: 'Name', value: name }],
    });
  }

  private subnet(id: string, name: string, vpc: ec2.CfnVPC, cidr: string, az: string) {
    return new ec2.CfnSubnet(this, id, {
      vpcId: vpc.ref, cidrBlock: cidr, availabilityZone: az, mapPublicIpOnLaunch: false,
      tags: [{ key: 'Name', value: name }],
    });
  }

  private routeTable(id: string, name: string, vpc: ec2.CfnVPC, subnets: ec2.CfnSubnet[]) {
    const rt = new ec2.CfnRouteTable(this, id, { vpcId: vpc.ref, tags: [{ key: 'Name', value: name }] });
    subnets.forEach((s, i) => new ec2.CfnSubnetRouteTableAssociation(this, `${id}Assoc${i}`, {
      routeTableId: rt.ref, subnetId: s.ref,
    }));
    return rt;
  }

  private serverSg(id: string, name: string, vpc: ec2.CfnVPC) {
    // No inbound rules. Outbound: all (the firewall decides what leaves).
    return new ec2.CfnSecurityGroup(this, id, {
      vpcId: vpc.ref, groupDescription: `${name} (no inbound)`, groupName: name,
      securityGroupEgress: [{ ipProtocol: '-1', cidrIp: '0.0.0.0/0', description: 'all outbound' }],
      tags: [{ key: 'Name', value: name }],
    });
  }

  /** Session Manager / Run Command interface endpoints, so the servers need no public IP. */
  private ssmEndpoints(prefix: string, vpc: ec2.CfnVPC, subnet: ec2.CfnSubnet) {
    const sg = new ec2.CfnSecurityGroup(this, `${prefix}EndpointSg`, {
      vpcId: vpc.ref, groupDescription: 'SSM interface endpoints: HTTPS from the VPC',
      securityGroupIngress: [{ ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: '10.10.0.0/16' }],
      tags: [{ key: 'Name', value: `${prefix.toLowerCase()}-ssm-endpoints` }],
    });
    return ['ssm', 'ssmmessages', 'ec2messages'].map((svc) => new ec2.CfnVPCEndpoint(this, `${prefix}${svc}Endpoint`, {
      vpcId: vpc.ref, vpcEndpointType: 'Interface', serviceName: `com.amazonaws.${cdk.Aws.REGION}.${svc}`,
      subnetIds: [subnet.ref], securityGroupIds: [sg.ref], privateDnsEnabled: true,
    }));
  }

  private server(id: string, name: string, subnet: ec2.CfnSubnet, ip: string, sg: ec2.CfnSecurityGroup,
    profile: iam.CfnInstanceProfile, ami: string, deps: cdk.CfnResource[]) {
    const i = new ec2.CfnInstance(this, id, {
      imageId: ami,
      instanceType: 't4g.micro',
      iamInstanceProfile: profile.ref,
      networkInterfaces: [{
        deviceIndex: '0', subnetId: subnet.ref, privateIpAddress: ip, groupSet: [sg.ref], associatePublicIpAddress: false,
      }],
      metadataOptions: { httpTokens: 'required', httpEndpoint: 'enabled' },
      tags: [{ key: 'Name', value: name }],
    });
    deps.forEach((d) => i.addResourceDependency(d));
    return i;
  }

  /** Lambda-backed provider (onEvent + isComplete) for the custom resources. */
  private nfwProvider() {
    const fnLogs = new logs.LogGroup(this, 'CustomResourceLogs', {
      retention: logs.RetentionDays.ONE_DAY, removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const common: lambdaNode.NodejsFunctionProps = {
      entry: path.join(__dirname, 'lambda', 'nfw-resource.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: cdk.Duration.minutes(2),
      memorySize: 256,
      logGroup: fnLogs,
      // Bundle the AWS SDK: these Network Firewall APIs are newer than the SDK in the Lambda runtime.
      bundling: { externalModules: [], minify: true, sourceMap: false, target: 'node22' },
    };
    const onEvent = new lambdaNode.NodejsFunction(this, 'NfwOnEvent', { ...common, handler: 'onEvent' });
    const isComplete = new lambdaNode.NodejsFunction(this, 'NfwIsComplete', { ...common, handler: 'isComplete' });

    const arnPrefix = `arn:${cdk.Aws.PARTITION}:network-firewall:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}`;
    const nfwStatement = new iam.PolicyStatement({
      actions: [
        'network-firewall:CreateRuleGroup', 'network-firewall:DescribeRuleGroup', 'network-firewall:UpdateRuleGroup',
        'network-firewall:DeleteRuleGroup', 'network-firewall:CreateFirewallPolicyV2',
        'network-firewall:DescribeFirewallPolicyV2', 'network-firewall:UpdateFirewallPolicyV2',
        'network-firewall:DeleteFirewallPolicyV2', 'network-firewall:TagResource', 'network-firewall:ListTagsForResource',
      ],
      resources: [`${arnPrefix}:firewall-rulegroup/${NAMES.ruleGroup}`, `${arnPrefix}:firewall-policy-v2/${NAMES.policy}`,
        `${arnPrefix}:firewall-policy/${NAMES.policy}`],
    });
    // CreateFirewallPolicyV2 also checks read access to the rule groups it references (ListRuleGroups etc.).
    const nfwReadStatement = new iam.PolicyStatement({
      actions: ['network-firewall:List*', 'network-firewall:Describe*'],
      resources: [`${arnPrefix}:*`],
    });
    const natStatements = [
      nfwReadStatement,
      new iam.PolicyStatement({ actions: ['ec2:DescribeNatGateways'], resources: ['*'] }),
      new iam.PolicyStatement({
        actions: ['ec2:DeleteNatGateway'],
        resources: [`arn:${cdk.Aws.PARTITION}:ec2:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:natgateway/*`],
      }),
    ];
    for (const fn of [onEvent, isComplete]) {
      fn.addToRolePolicy(nfwStatement);
      natStatements.forEach((s) => fn.addToRolePolicy(s));
    }

    return new cr.Provider(this, 'NfwProvider', {
      onEventHandler: onEvent,
      isCompleteHandler: isComplete,
      queryInterval: cdk.Duration.seconds(15),
      totalTimeout: cdk.Duration.minutes(60),
      logGroup: fnLogs,
    });
  }
}
