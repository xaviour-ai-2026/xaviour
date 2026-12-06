/*
 * Account-specific deploy inputs for this CDK app. No account id, network id, hosted-zone id or mailbox address
 * lives in source: they are read from environment variables, which the operator sets by sourcing a private
 * deploy-env file (see platform/deploy-env.example.sh for the names and placeholder values).
 * A missing value stops synthesis with the variable's name, so a deploy can never run on a guess.
 */

/** Reads one required variable; fails loudly with its name so the operator knows what to set. */
function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. Source your private deploy-env file first (see platform/deploy-env.example.sh).`);
  return value;
}

/** Splits a comma-separated list of ids, dropping blanks. */
function list(name: string): string[] {
  return required(name).split(",").map((s) => s.trim()).filter(Boolean);
}

export interface InfraInputs {
  accountId: string;
  vpcId: string;
  /** The existing public subnets, in availability-zone order a, b, c. */
  publicSubnetIds: string[];
  hostedZoneId: string;
  /** Optional mailbox that exists as its own SES address identity (SES authorizes against the most specific one). */
  sesAddressIdentity?: string;
}

/** Collects every input once, so all stacks see the same values. */
export function infraInputs(): InfraInputs {
  return {
    accountId: required("XAVIOUR_ACCOUNT_ID"),
    vpcId: required("XAVIOUR_VPC_ID"),
    publicSubnetIds: list("XAVIOUR_INFRA_PUBLIC_SUBNET_IDS"),
    hostedZoneId: required("XAVIOUR_HOSTED_ZONE_ID"),
    sesAddressIdentity: process.env.XAVIOUR_SES_ADDRESS_IDENTITY?.trim() || undefined,
  };
}
