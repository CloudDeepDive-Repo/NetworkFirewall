#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NfwProxyLabStack } from '../lib/nfw-proxy-lab-stack';

const app = new cdk.App();

// Region: `cdk deploy -c region=eu-west-1` (default us-west-2, set in cdk.json).
// AZ:     `cdk deploy -c az=us-west-2b`   (default: the first AZ in the region).
// The account comes from your AWS credentials; nothing account-specific is hard-coded.
const region: string = app.node.tryGetContext('region') ?? 'us-west-2';
const az: string | undefined = app.node.tryGetContext('az');

const stack = new NfwProxyLabStack(app, 'NfwNatProxyLab', {
  env: { region },
  az,
  description: 'Lab: AWS Network Firewall NAT and proxy firewall with VPC endpoint associations (billed hourly - delete the same day)',
});

cdk.Tags.of(stack).add('Project', 'nfw-proxy-lab');
