/*
 * Typed configuration for the Xaviour product platform (Phase 4, final shape).
 *
 * ONE AWS ACCOUNT. The earlier account-per-environment proposal is gone: the
 * founder chose to keep the existing single account and pay operational
 * simplicity instead of landing-zone complexity. Environments are therefore
 * distinguished by NAME, CIDR and SIZING — never by account boundary — and
 * every physical resource name carries its environment (see naming.ts), because
 * two environments in one account will otherwise collide on the first deploy.
 *
 * Three properties this file exists to guarantee:
 *   1. The account id is never in source. It is resolved DELIBERATELY at synth
 *      time from CDK context (-c accountId=…) or XAVIOUR_ACCOUNT_ID, and when
 *      neither is supplied the app pins every stack to an impossible id so a
 *      deploy fails on account mismatch rather than landing somewhere unintended.
 *   2. Assets that already exist in the account (Route 53 zone, ACM certificate,
 *      ECR repository, SES identity) are INPUTS, not resources. Creating a
 *      second hosted zone or a second certificate is a defect, so there is no
 *      code path that can.
 *   3. Every knob the design review argued over — NAT count, instance class,
 *      retention, scaling floor and ceiling, which optional controls are ON —
 *      is DATA. Changing one is a reviewable one-line config diff.
 *
 * Region: eu-west-1 only, enforced structurally in config/guardrails.ts.
 */
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import { Duration } from "aws-cdk-lib";
import { HOME_REGION } from "./guardrails";

/**
 * Environments live side by side in ONE account. `staging` is defined but not
 * synthesized by default (see DEFAULT_ENV_NAMES) — it is a shape we have agreed
 * on, not infrastructure anyone has agreed to pay for.
 */
export type EnvName = "prod" | "staging";

export const ALL_ENV_NAMES = ["prod", "staging"] as const satisfies readonly EnvName[];

/** What `cdk synth` produces with no arguments: the V1 target and nothing else. */
export const DEFAULT_ENV_NAMES = ["prod"] as const satisfies readonly EnvName[];

/** Anything that can answer a CDK context lookup — in practice, the App. */
export interface ContextReader {
  tryGetContext(key: string): unknown;
}

/**
 * Controls that are BUILT but switched off until the cost is approved. Keeping
 * them as explicit `false` rather than deleting the code means turning one on is
 * a reviewable config change, not new construct code written under pressure.
 */
export interface PendingApprovalToggles {
  /** VPC flow logs to CloudWatch. Off: ingest cost is unbudgeted at Early Access volume. */
  readonly flowLogs: boolean;
  /** ALB access logs to a dedicated S3 bucket — the ONLY bucket this app can create. See README. */
  readonly albAccessLogs: boolean;
  /** ECS Container Insights. Off: per-metric CloudWatch cost on a pre-revenue service. */
  readonly containerInsights: boolean;
  /**
   * Route 53 Resolver DNS Firewall: a domain ALLOWLIST on the VPC's resolver.
   *
   * Off. Egress at V1 is unrestricted HTTPS (see network-stack.ts and the README's
   * honest statement about what that does and does not constrain), and this is the
   * one narrowing that adds no fleet to run: no proxy, no Network Firewall, no new
   * data path — a rule group associated with the VPC, evaluated by the resolver
   * every task already uses.
   *
   * It is BUILT and OFF rather than absent so that turning it on is a reviewable
   * config diff instead of new construct code written the week it is needed.
   * Before turning it on, read the caveat in the README: DNS filtering constrains
   * name resolution, not routing — a hardcoded IP address never asks the resolver.
   */
  readonly dnsFirewall: boolean;
}

export interface DatabaseConfig {
  readonly instanceType: ec2.InstanceType;
  /** Pinned. VERIFY before first deploy: aws rds describe-db-engine-versions --engine postgres --region eu-west-1 */
  readonly engineVersion: rds.PostgresEngineVersion;
  readonly allocatedStorageGb: number;
  /** Storage autoscaling ceiling — a full disk is an outage, and gp3 growth is cheap. */
  readonly maxAllocatedStorageGb: number;
  /** Single-AZ for Early Access per the approved design; Multi-AZ is the documented upgrade. */
  readonly multiAz: boolean;
  readonly backupRetention: Duration;
  readonly deletionProtection: boolean;
}

export interface ServiceConfig {
  /** Start at ONE task. Autoscaling makes 1 -> N a metric change, not a deploy. */
  readonly minCount: number;
  readonly maxCount: number;
  /** Target-tracking setpoint for CPU. Conservative: scale out before latency moves. */
  readonly cpuTargetPercent: number;
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly containerPort: number;
  /** Must exist in the image before first deploy or the service never reaches steady state. */
  readonly healthCheckPath: string;
  /**
   * uid:gid the container runs as. NOT root, and the image must actually define
   * this user — a uid with no matching entry starts but cannot read its own
   * application files. Next.js standalone images conventionally use 1001.
   */
  readonly runAsUser: string;
}

/**
 * The network Xaviour REUSES rather than creates.
 *
 * Phase 4C compared the options with live eu-west-1 pricing and chose reuse:
 * a dedicated VPC would have required a NAT gateway ($35.04/mo) or interface
 * endpoints ($8.03/mo each per AZ) to give Fargate any egress at all, and
 * PrivateLink cannot carry the Google API traffic that is the product's whole
 * purpose. The existing default VPC already has the shape needed — public
 * subnets for the load balancer and tasks, and two subnets whose route table
 * holds ONLY the local route, which is where the database goes.
 *
 * Every id is INJECTED, never hardcoded: this file must stay free of
 * account-specific identifiers, and a wrong id should fail the deploy rather
 * than quietly build in the wrong network.
 */
export interface ReusedNetwork {
  readonly vpcId: string;
  /** The VPC's CIDR. Needed for the DNS egress rule — the resolver sits at base + 2. */
  readonly vpcCidr: string;
  /** Subnets whose route table has a default route to the internet gateway. */
  readonly publicSubnetIds: readonly string[];
  /** Subnets whose route table has ONLY the local route. The database lives here. */
  readonly dataSubnetIds: readonly string[];
  /** The existing ALB's security group. Task ingress is allowed from this and nothing else. */
  readonly albSecurityGroupId: string;
}

/** Existing account assets this app reuses. Every one of these is imported, never created. */
export interface ReusedAssets {
  /** Verified SES domain identity (production access already granted). Scopes ses:SendEmail. */
  readonly sesIdentityDomain: string;
  /** Existing public hosted zone. Imported by id + name; a second zone would be a defect. */
  readonly hostedZoneName: string;
  /** Injected: -c hostedZoneId=… / XAVIOUR_HOSTED_ZONE_ID. Absent -> no DNS record is even possible. */
  readonly hostedZoneId?: string;
  /** Injected: -c certificateArn=… / XAVIOUR_CERTIFICATE_ARN. Absent -> no HTTPS listener. */
  readonly certificateArn?: string;
}

export interface PlatformEnvironment {
  readonly envName: EnvName;
  readonly region: string;
  /**
   * AZs are listed explicitly rather than derived. Deriving them makes CDK call
   * the availability-zone context provider, which needs live AWS credentials and
   * writes a machine-specific cdk.context.json — this app must synth offline and
   * identically on any machine.
   */
  readonly availabilityZones: string[];
  /** Non-overlapping with the legacy default VPC (172.31.0.0/16) and with each other. */
  readonly vpcCidr: string;
  /** Approved design: ONE NAT gateway for Early Access, one per AZ as the documented upgrade. */
  readonly natGatewayPerAz: boolean;
  readonly logRetention: logs.RetentionDays;
  readonly database: DatabaseConfig;
  readonly service: ServiceConfig;
  readonly assets: ReusedAssets;
  /** Absent means "not supplied"; the network stack refuses to synthesize rather than inventing one. */
  readonly network?: ReusedNetwork;
  /** Public hostname this environment will eventually answer on. */
  readonly hostname: string;
  /**
   * DNS is NOT being cut over in this phase. The alias record is therefore an
   * explicit opt-in (-c createDnsRecord=true), so `cdk deploy` cannot repoint
   * app.xaviour.ai at a brand-new ALB as a side effect of an infrastructure change.
   */
  readonly createDnsRecord: boolean;
  /**
   * Bedrock models the application role may invoke, as foundation-model id
   * patterns inside eu-west-1. Cross-region inference profiles are deliberately
   * NOT used: they route inference to other regions, which conflicts with the
   * eu-west-1-only rule. Pin exact ids here once the model choice is locked.
   */
  readonly bedrockModelIdPatterns: readonly string[];
  /**
   * The allowlist the DNS firewall applies WHEN `pendingApproval.dnsFirewall` is
   * on. Data, not code, so widening it is a one-line diff someone reviews.
   */
  readonly dnsFirewallAllowedDomains: readonly string[];
  /**
   * IAM users or roles that run `cdk deploy` for this environment.
   *
   * WHY THIS IS AN INPUT AND NOT A CONSTANT: the KMS key policies and the secret
   * resource policies in this app no longer delegate authorization to IAM by
   * granting the account root — in a SHARED account that delegation hands every
   * admin and every unrelated CI role the ability to decrypt the token vault.
   * Removing it means the deploying identity has to be NAMED, because
   * CloudFormation genuinely needs it: creating a CMK-encrypted secret needs
   * kms:GenerateDataKey through Secrets Manager, creating an encrypted RDS
   * instance needs kms:CreateGrant through RDS, and attaching the generated
   * credential to the instance needs secretsmanager:GetSecretValue.
   *
   * Empty is the default and it FAILS CLOSED: synth and review work exactly as
   * before, and the first deploy is refused by KMS and Secrets Manager rather
   * than quietly running as whoever happened to hold broad permissions.
   */
  readonly deploymentPrincipalArns: readonly string[];
  readonly dataClassification: "confidential" | "internal";
  readonly pendingApproval: PendingApprovalToggles;
}

/** Resolved once per synth and shared by every stack. */
export interface PlatformAccount {
  readonly accountId: string;
  /** False when the impossible id below is in use — stacks warn and cannot deploy. */
  readonly resolved: boolean;
  /** Where the id came from, quoted back in the warning so it can be corrected. */
  readonly source: string;
}

export interface PlatformInputs {
  readonly account: PlatformAccount;
  /**
   * TEMPORARY one-off: synthesize the allowlist-migration role + task
   * (runtime secret → SSM parameter). On for exactly one deploy + run, then
   * off again so the extra read path on the runtime secret disappears.
   * -c invitedEmailsMigration=true / XAVIOUR_INVITED_EMAILS_MIGRATION=true
   */
  readonly invitedEmailsMigration: boolean;
  /** Immutable tag or sha256: digest. Absent makes the compute stack fail synth. */
  readonly imageTag?: string;
  readonly certificateArn?: string;
  readonly hostedZoneId?: string;
  readonly createDnsRecord: boolean;
  /** See PlatformEnvironment.deploymentPrincipalArns. Empty by default, and fails closed. */
  readonly deploymentPrincipalArns: readonly string[];
  /** See ReusedNetwork. Absent by default so synth and review work with no account access. */
  readonly network?: ReusedNetwork;
  /** See AppRouting. Absent (with imageTag absent) skips the app stack entirely. */
  readonly appRouting?: AppRouting;
  readonly envNames: readonly EnvName[];
}

/**
 * The EXISTING edge this app attaches to: the landing page's ALB and the
 * xaviour.ai hosted zone. Injected together or not at all, same discipline as
 * ReusedNetwork — half a routing config is how a listener rule lands on the
 * wrong listener.
 */
export interface AppRouting {
  readonly albArn: string;
  readonly albDnsName: string;
  readonly albCanonicalZoneId: string;
  readonly httpsListenerArn: string;
  readonly hostedZoneId: string;
  readonly zoneName: string;
}

/** All-or-nothing resolver for AppRouting (context/env, like the network). */
function resolveAppRouting(context?: ContextReader): AppRouting | undefined {
  const albArn = contextString(context, "albArn", "XAVIOUR_ALB_ARN");
  const albDnsName = contextString(context, "albDnsName", "XAVIOUR_ALB_DNS_NAME");
  const albCanonicalZoneId = contextString(context, "albCanonicalZoneId", "XAVIOUR_ALB_CANONICAL_ZONE_ID");
  const httpsListenerArn = contextString(context, "albHttpsListenerArn", "XAVIOUR_ALB_HTTPS_LISTENER_ARN");
  const hostedZoneId = contextString(context, "hostedZoneId", "XAVIOUR_HOSTED_ZONE_ID");
  const zoneName = contextString(context, "zoneName", "XAVIOUR_ZONE_NAME") ?? "xaviour.ai";
  const supplied = [albArn, albDnsName, albCanonicalZoneId, httpsListenerArn, hostedZoneId].filter(
    (v) => v !== undefined,
  );
  if (supplied.length === 0) return undefined;
  if (supplied.length < 5) {
    throw new Error(
      "App-routing inputs are incomplete. Supply ALL of albArn, albDnsName, albCanonicalZoneId, " +
        "albHttpsListenerArn and hostedZoneId, or none of them.",
    );
  }
  return {
    albArn: albArn as string,
    albDnsName: albDnsName as string,
    albCanonicalZoneId: albCanonicalZoneId as string,
    httpsListenerArn: httpsListenerArn as string,
    hostedZoneId: hostedZoneId as string,
    zoneName,
  };
}

/**
 * Not a real account id and never will be: AWS does not issue 000000000000.
 * A template pinned to it is refused by CloudFormation on account mismatch,
 * which is the intended outcome of forgetting to supply the real one.
 */
export const UNRESOLVED_ACCOUNT_ID = "000000000000";

export const ACCOUNT_CONTEXT_KEY = "accountId";
export const ACCOUNT_ENV_VAR = "XAVIOUR_ACCOUNT_ID";

export const DEPLOYMENT_PRINCIPAL_CONTEXT_KEY = "deploymentPrincipalArn";
export const DEPLOYMENT_PRINCIPAL_ENV_VAR = "XAVIOUR_DEPLOYMENT_PRINCIPAL_ARN";

/** An IAM user or role ARN. `:root` is deliberately unmatchable — see resolveDeploymentPrincipals(). */
const IAM_PRINCIPAL_ARN = /^arn:aws[a-z-]*:iam::(\d{12}):(?:user|role)\/[\w+=,.@\-/]+$/;

function contextString(context: ContextReader | undefined, key: string, envVar: string): string | undefined {
  const fromContext = context?.tryGetContext(key);
  if (typeof fromContext === "string" && fromContext.trim() !== "") return fromContext.trim();
  const fromEnv = process.env[envVar]?.trim();
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined;
}

function contextFlag(context: ContextReader | undefined, key: string, envVar: string): boolean {
  const raw = context?.tryGetContext(key) ?? process.env[envVar];
  return raw === true || raw === "true" || raw === "1";
}

/**
 * ONE account, resolved deliberately. Order: CDK context first (it is the
 * explicit, per-invocation choice), then the environment variable (the CI
 * choice), then the impossible id. There is no third source and no file on
 * disk — a value that is not on the command line or in the environment is not a
 * value anyone chose for this synth.
 */
export function resolveAccount(context?: ContextReader): PlatformAccount {
  const candidates: Array<[string, string | undefined]> = [
    [`context ${ACCOUNT_CONTEXT_KEY}`, (context?.tryGetContext(ACCOUNT_CONTEXT_KEY) as string | undefined)?.trim()],
    [ACCOUNT_ENV_VAR, process.env[ACCOUNT_ENV_VAR]?.trim()],
  ];
  for (const [source, value] of candidates) {
    if (value === undefined || value === "") continue;
    if (!/^\d{12}$/.test(value)) {
      throw new Error(`Invalid AWS account id from ${source}: expected 12 digits, got "${value}".`);
    }
    if (value === UNRESOLVED_ACCOUNT_ID) {
      throw new Error(`${source} is the reserved placeholder id ${UNRESOLVED_ACCOUNT_ID}. Supply the real account id.`);
    }
    return { accountId: value, resolved: true, source };
  }
  return {
    accountId: UNRESOLVED_ACCOUNT_ID,
    resolved: false,
    source: `none (set -c ${ACCOUNT_CONTEXT_KEY}=… or ${ACCOUNT_ENV_VAR})`,
  };
}

/**
 * The identities named in the KMS key policies and the secret resource policies
 * as allowed to CREATE those resources. Comma-separated, and validated hard:
 *
 *   - `:root` is REFUSED. Naming the account root would restore exactly the
 *     delegate-everything-to-IAM behaviour these policies exist to remove, and it
 *     would do it silently, in a config value nobody reads twice.
 *   - an ARN from another account is REFUSED once the account is known. In a
 *     shared account a foreign principal in a key policy is not a typo anyone
 *     spots; it is a standing grant to somebody else's identity.
 */
function resolveDeploymentPrincipals(
  context: ContextReader | undefined,
  account: PlatformAccount,
): readonly string[] {
  const raw = contextString(context, DEPLOYMENT_PRINCIPAL_CONTEXT_KEY, DEPLOYMENT_PRINCIPAL_ENV_VAR);
  if (raw === undefined) return [];

  const arns = raw.split(",").map((part) => part.trim()).filter((part) => part !== "");
  for (const arn of arns) {
    if (/^arn:aws[a-z-]*:iam::\d{12}:root$/.test(arn)) {
      throw new Error(
        `${DEPLOYMENT_PRINCIPAL_CONTEXT_KEY} "${arn}" is the account root. The key and secret policies name a ` +
          "deploying identity precisely so that authorization is NOT delegated to every identity in this shared " +
          "account. Name the deploy role or user instead.",
      );
    }
    const match = IAM_PRINCIPAL_ARN.exec(arn);
    if (!match) {
      throw new Error(
        `${DEPLOYMENT_PRINCIPAL_CONTEXT_KEY} "${arn}" is not an IAM user or role ARN ` +
          "(expected arn:aws:iam::<12-digit-account>:role/<name>).",
      );
    }
    if (account.resolved && match[1] !== account.accountId) {
      throw new Error(
        `${DEPLOYMENT_PRINCIPAL_CONTEXT_KEY} "${arn}" belongs to account ${String(match[1])}, but this synth ` +
          `targets ${account.accountId}. A principal from another account in a key policy is a standing grant ` +
          "to an identity nobody here controls.",
      );
    }
  }
  return arns;
}

/**
 * The reused-network ids, injected together or not at all.
 *
 * Partial injection is refused rather than defaulted: half a network is the
 * shape of a deploy that lands the database in a public subnet. Absent entirely
 * is fine — synth, typecheck and review all work without it, and only the
 * network stack's constructor complains.
 */
function resolveReusedNetwork(context?: ContextReader): ReusedNetwork | undefined {
  const vpcId = contextString(context, "vpcId", "XAVIOUR_VPC_ID");
  const vpcCidr = contextString(context, "vpcCidr", "XAVIOUR_VPC_CIDR");
  const pub = contextString(context, "publicSubnetIds", "XAVIOUR_PUBLIC_SUBNET_IDS");
  const data = contextString(context, "dataSubnetIds", "XAVIOUR_DATA_SUBNET_IDS");
  const albSg = contextString(context, "albSecurityGroupId", "XAVIOUR_ALB_SECURITY_GROUP_ID");
  const supplied = [vpcId, vpcCidr, pub, data, albSg].filter((v) => v !== undefined);
  if (supplied.length === 0) return undefined;
  if (supplied.length < 5) {
    throw new Error(
      "Reused-network inputs are incomplete. Supply ALL of vpcId, vpcCidr, publicSubnetIds, " +
        "dataSubnetIds and albSecurityGroupId, or none of them. A partially supplied network is how " +
        "a database ends up in a subnet with a route to the internet.",
    );
  }
  const split = (raw: string): string[] => raw.split(",").map((x) => x.trim()).filter((x) => x !== "");
  const dataSubnetIds = split(data as string);
  const publicSubnetIds = split(pub as string);
  if (dataSubnetIds.length < 2) {
    throw new Error("dataSubnetIds needs at least two subnets in different AZs — RDS requires it.");
  }
  if (publicSubnetIds.length < 2) {
    throw new Error("publicSubnetIds needs at least two subnets in different AZs.");
  }
  // Duplicates and overlap are refused, not deduped: a public subnet id in the
  // data list is exactly the "database behind an internet route" failure this
  // function's incompleteness error warns about — fail the synth, loudly.
  for (const [label, ids] of [["dataSubnetIds", dataSubnetIds], ["publicSubnetIds", publicSubnetIds]] as const) {
    if (new Set(ids).size !== ids.length) {
      throw new Error(`${label} contains the same subnet more than once — RDS needs distinct subnets in different AZs.`);
    }
  }
  const overlap = dataSubnetIds.filter((id) => publicSubnetIds.includes(id));
  if (overlap.length > 0) {
    throw new Error(
      `Subnet(s) ${overlap.join(", ")} appear in BOTH publicSubnetIds and dataSubnetIds. A public subnet ` +
        "routes to the internet gateway; it must never hold the database. Fix the injected subnet lists.",
    );
  }
  return {
    vpcId: vpcId as string,
    vpcCidr: vpcCidr as string,
    publicSubnetIds,
    dataSubnetIds,
    albSecurityGroupId: albSg as string,
  };
}

/** Which environments this synth should produce. Default is prod alone. */
function resolveEnvNames(context?: ContextReader): readonly EnvName[] {
  const raw = contextString(context, "environments", "XAVIOUR_ENVIRONMENTS");
  if (raw === undefined) return DEFAULT_ENV_NAMES;
  const requested = raw.split(",").map((part) => part.trim()).filter((part) => part !== "");
  const unknown = requested.filter((name): name is string => !ALL_ENV_NAMES.includes(name as EnvName));
  if (unknown.length > 0) {
    throw new Error(`Unknown environment(s): ${unknown.join(", ")}. Known: ${ALL_ENV_NAMES.join(", ")}.`);
  }
  return requested as EnvName[];
}

/** Everything injected from outside source control, gathered in one place. */
export function resolvePlatformInputs(context?: ContextReader): PlatformInputs {
  const account = resolveAccount(context);
  return {
    account,
    imageTag: contextString(context, "imageTag", "XAVIOUR_IMAGE_TAG"),
    certificateArn: contextString(context, "certificateArn", "XAVIOUR_CERTIFICATE_ARN"),
    hostedZoneId: contextString(context, "hostedZoneId", "XAVIOUR_HOSTED_ZONE_ID"),
    createDnsRecord: contextFlag(context, "createDnsRecord", "XAVIOUR_CREATE_DNS_RECORD"),
    deploymentPrincipalArns: resolveDeploymentPrincipals(context, account),
    network: resolveReusedNetwork(context),
    appRouting: resolveAppRouting(context),
    envNames: resolveEnvNames(context),
    invitedEmailsMigration: contextFlag(context, "invitedEmailsMigration", "XAVIOUR_INVITED_EMAILS_MIGRATION"),
  };
}

const AVAILABILITY_ZONES = ["eu-west-1a", "eu-west-1b"];
const ROOT_DOMAIN = "xaviour.ai";

/**
 * What the application resolves when the DNS firewall is on: Google (the product's
 * whole reason to leave the VPC) and AWS service endpoints (ECR, CloudWatch Logs,
 * Secrets Manager, Bedrock, SES).
 *
 * The wildcard forms are not decoration. DNS Firewall matches the name as given,
 * so `googleapis.com` allows exactly that name and nothing under it —
 * `www.googleapis.com` would be blocked. `oauth2.googleapis.com` is listed by name
 * anyway because it is the token endpoint every connected account depends on, and
 * a list that names it cannot lose it to a careless edit of the wildcard.
 */
export const DNS_FIREWALL_ALLOWED_DOMAINS: readonly string[] = [
  "googleapis.com",
  "*.googleapis.com",
  "oauth2.googleapis.com",
  "amazonaws.com",
  "*.amazonaws.com",
];

export function loadEnvironment(envName: EnvName, inputs: PlatformInputs): PlatformEnvironment {
  const isProd = envName === "prod";
  return {
    envName,
    region: HOME_REGION,
    availabilityZones: AVAILABILITY_ZONES,
    vpcCidr: isProd ? "10.20.0.0/16" : "10.30.0.0/16",
    natGatewayPerAz: false,
    logRetention: isProd ? logs.RetentionDays.SIX_MONTHS : logs.RetentionDays.ONE_MONTH,
    database: {
      /**
       * MICRO in both environments, decided on measured price rather than habit.
       * Phase 4C queried the AWS Pricing API: db.t4g.micro is $0.017/hr ($12.41/mo)
       * against db.t4g.small at $0.035/hr ($25.55/mo). 1 GiB gives PostgreSQL about
       * 110 max_connections, and Early Access is one Fargate task with a pool of ten.
       * Doubling the instance for headroom nobody has measured is $13.14/mo of
       * nothing. Raising it later is this one line and a short reboot.
       */
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.BURSTABLE4_GRAVITON, ec2.InstanceSize.MICRO),
      engineVersion: rds.PostgresEngineVersion.VER_17_6,
      allocatedStorageGb: 20,
      maxAllocatedStorageGb: isProd ? 200 : 50,
      multiAz: false,
      backupRetention: isProd ? Duration.days(14) : Duration.days(1),
      // ON in both. The default must never be the one where a stack delete
      // silently takes a database with it.
      deletionProtection: true,
    },
    service: {
      minCount: 1,
      maxCount: isProd ? 4 : 2,
      cpuTargetPercent: 60,
      // Frugal single-task baseline (ARM64): scale up on evidence, not habit.
      cpu: 256,
      memoryMiB: 512,
      // The Next standalone server listens on 3000; /api/ready is READINESS
      // (database answers), which is what a target-group check should gate on.
      containerPort: 3000,
      healthCheckPath: "/api/ready",
      runAsUser: "1000:1000",
    },
    assets: {
      sesIdentityDomain: ROOT_DOMAIN,
      // The repository that already exists, with the posture we would have asked
      // for anyway. Importing it is cheaper AND safer than creating a second one.
      hostedZoneName: ROOT_DOMAIN,
      hostedZoneId: inputs.hostedZoneId,
      certificateArn: inputs.certificateArn,
    },
    hostname: isProd ? `app.${ROOT_DOMAIN}` : `app-staging.${ROOT_DOMAIN}`,
    createDnsRecord: inputs.createDnsRecord,
    // Vendor-and-family scoped rather than Resource "*". Pin exact model ids
    // (and drop the wildcard) once the model choice is locked.
    bedrockModelIdPatterns: ["anthropic.claude-*"],
    dnsFirewallAllowedDomains: DNS_FIREWALL_ALLOWED_DOMAINS,
    deploymentPrincipalArns: inputs.deploymentPrincipalArns,
    network: inputs.network,
    dataClassification: isProd ? "confidential" : "internal",
    pendingApproval: { flowLogs: false, albAccessLogs: false, containerInsights: false, dnsFirewall: false },
  };
}

export function loadEnvironments(inputs: PlatformInputs): PlatformEnvironment[] {
  return inputs.envNames.map((envName) => loadEnvironment(envName, inputs));
}

/**
 * Pre-seeded CDK context so synthesis never has to ask AWS which AZs exist.
 *
 * WHY: `ec2.Vpc` reads the stack's availability zones during construction even
 * when an explicit AZ list is supplied, and reading them on an account-pinned
 * stack triggers the availability-zone context provider — live credentials, and
 * a machine-specific cdk.context.json. Supplying the answer up front is the same
 * mechanism cdk.context.json uses, except the values are in version control.
 *
 * The key format is CDK's own: `availability-zones:account=<id>:region=<region>`.
 */
export function availabilityZoneContext(
  account: PlatformAccount,
  environments: readonly PlatformEnvironment[],
): Record<string, string[]> {
  const context: Record<string, string[]> = {};
  for (const env of environments) {
    context[`availability-zones:account=${account.accountId}:region=${env.region}`] = env.availabilityZones;
  }
  return context;
}

/**
 * Fake but well-formed reused-network ids for tests.
 *
 * Deliberately NOT the real ones: this tree must stay free of account-specific
 * identifiers, and a test that pins the live subnet ids would start failing the
 * day the network is rebuilt for a reason that has nothing to do with the test.
 * The SHAPE is what matters — two data subnets, two public subnets, one ALB group.
 */
/** A 17-digit placeholder id tail ("000…0n"), built at run time so no id-shaped literal sits in source. */
function fakeHexId(n: number): string {
  return String(n).padStart(17, "0");
}

export const FIXTURE_NETWORK: ReusedNetwork = {
  vpcId: `vpc-${fakeHexId(0)}`,
  vpcCidr: "172.31.0.0/16",
  publicSubnetIds: [`subnet-${fakeHexId(1)}`, `subnet-${fakeHexId(2)}`],
  dataSubnetIds: [`subnet-${fakeHexId(3)}`, `subnet-${fakeHexId(4)}`],
  albSecurityGroupId: `sg-${fakeHexId(1)}`,
};

/** Test/CI helper: fully-formed inputs with the impossible account and no context or env reads. */
export function fixtureInputs(overrides: Partial<PlatformInputs> = {}): PlatformInputs {
  return {
    account: { accountId: UNRESOLVED_ACCOUNT_ID, resolved: false, source: "fixture" },
    createDnsRecord: false,
    network: FIXTURE_NETWORK,
    // Empty on purpose: the default fixture asserts the FAIL-CLOSED shape, where
    // no principal outside the two Xaviour task roles appears in a key or secret policy.
    deploymentPrincipalArns: [],
    envNames: ALL_ENV_NAMES,
    invitedEmailsMigration: false,
    ...overrides,
  };
}

export function fixtureEnvironment(envName: EnvName, inputs: PlatformInputs = fixtureInputs()): PlatformEnvironment {
  return loadEnvironment(envName, inputs);
}
