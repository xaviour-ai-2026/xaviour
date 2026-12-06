/*
 * Shared synthesis fixture for the platform tests.
 *
 * The whole app is synthesized ONCE against the impossible account id, a fixed
 * image tag and fake-but-well-formed injected identifiers, and every test then
 * asserts against the resulting CloudFormation. Assertions run on the
 * synthesized template rather than on the construct objects on purpose: the
 * template is what CloudFormation acts on, so a property that a construct sets
 * but does not emit would pass a construct-level check and still ship the wrong
 * thing.
 *
 * BOTH environments are synthesized here even though `cdk synth` produces only
 * prod by default. That is what makes the "two environments can coexist in one
 * account" assertions possible — the collision they guard against is invisible
 * if you only ever render one of them.
 *
 * The fixture also runs the post-synth co-tenant scan, so every test run exercises
 * that guard rather than trusting it.
 */
import { Template } from "aws-cdk-lib/assertions";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import { synthesizePlatform } from "../bin/platform";
import {
  ALL_ENV_NAMES,
  UNRESOLVED_ACCOUNT_ID,
  fixtureInputs,
  loadEnvironment,
  loadEnvironments,
  type EnvName,
  type PlatformEnvironment,
  type PlatformInputs,
} from "../config/environments";
import { stackName } from "../config/naming";

/** A digest-shaped pin standing in for a real image; never resolved anywhere. */
export const TEST_IMAGE_DIGEST = "sha256:" + "0".repeat(64);

/** Placeholder id segment, built at run time so no id-shaped literal sits in source. */
const ZEROS_16 = "0".repeat(16);

/** Fake but well-formed, so the HTTPS listener path is exercised by the tests. */
export const TEST_CERTIFICATE_ARN =
  `arn:aws:acm:eu-west-1:${UNRESOLVED_ACCOUNT_ID}:certificate/00000000-0000-0000-0000-000000000000`;

/** Fake but well-formed, so the imported-zone path is exercised by the tests. */
export const TEST_HOSTED_ZONE_ID = "Z0000000000000000000";

/** Fake but well-formed routing for the EXISTING ALB + zone the app attaches to. */
export const TEST_APP_ROUTING = {
  albArn: `arn:aws:elasticloadbalancing:eu-west-1:${UNRESOLVED_ACCOUNT_ID}:loadbalancer/app/xaviour/${ZEROS_16}`,
  albDnsName: "xaviour-000000000.eu-west-1.elb.amazonaws.com",
  albCanonicalZoneId: "Z32O12XQLNTSW2",
  httpsListenerArn:
    `arn:aws:elasticloadbalancing:eu-west-1:${UNRESOLVED_ACCOUNT_ID}:listener/app/xaviour/${ZEROS_16}/${ZEROS_16}`,
  hostedZoneId: "Z0000000000000000000",
  zoneName: "xaviour.ai",
} as const;

export const STACK_COMPONENTS = ["Network", "Security", "Data", "Foundation", "App"] as const;
export type StackComponent = (typeof STACK_COMPONENTS)[number];

export interface CfnResource {
  readonly Type: string;
  readonly Properties?: Record<string, unknown>;
  readonly DeletionPolicy?: string;
  readonly UpdateReplacePolicy?: string;
}

export const TEST_INPUTS = fixtureInputs({
  imageTag: TEST_IMAGE_DIGEST,
  certificateArn: TEST_CERTIFICATE_ARN,
  hostedZoneId: TEST_HOSTED_ZONE_ID,
  appRouting: TEST_APP_ROUTING,
  // On, so the imported hosted zone and alias record are covered rather than skipped.
  createDnsRecord: true,
  envNames: ALL_ENV_NAMES,
});

export const assembly = synthesizePlatform({
  inputs: TEST_INPUTS,
  environments: loadEnvironments(TEST_INPUTS),
});

/** Rebuilt from the assembly rather than kept from the App, so tests read what was written out. */
const templatesByName = new Map<string, Template>(
  assembly.stacksRecursively.map((artifact) => [artifact.stackName, Template.fromJSON(artifact.template)]),
);

export const stackNames: string[] = [...templatesByName.keys()];

export function templateFor(envName: EnvName, component: StackComponent): Template {
  const name = stackName(envName, component);
  const template = templatesByName.get(name);
  if (!template) throw new Error(`No synthesized stack named ${name}`);
  return template;
}

/** The account/region a stack artifact was pinned to, as CloudFormation will see it. */
export function environmentOf(name: string): { account: string; region: string } {
  const artifact = assembly.stacksRecursively.find((candidate) => candidate.stackName === name);
  if (!artifact) throw new Error(`No synthesized stack named ${name}`);
  return { account: artifact.environment.account, region: artifact.environment.region };
}

/** [stackName, Template] for every stack, so a rule can be asserted platform-wide. */
export function allTemplates(): Array<[string, Template]> {
  return [...templatesByName.entries()];
}

/** Every resource of a given CloudFormation type across the whole app, with its stack and logical id. */
export function resourcesOfType(type: string): Array<{ stack: string; logicalId: string; resource: CfnResource }> {
  const found: Array<{ stack: string; logicalId: string; resource: CfnResource }> = [];
  for (const [name, template] of templatesByName) {
    for (const [logicalId, resource] of Object.entries(template.findResources(type))) {
      found.push({ stack: name, logicalId, resource: resource as CfnResource });
    }
  }
  return found;
}

/** All resources in one stack, keyed by logical id. */
export function allResources(envName: EnvName, component: StackComponent): Record<string, CfnResource> {
  const json = templateFor(envName, component).toJSON() as { Resources?: Record<string, CfnResource> };
  return json.Resources ?? {};
}

/** Every resource in one environment's four stacks, so a rule can be asserted per environment. */
export function allResourcesForEnv(envName: EnvName): CfnResource[] {
  return STACK_COMPONENTS.flatMap((component) => Object.values(allResources(envName, component)));
}

/*
 * ── raw templates and cross-stack resolution ──
 *
 * The assertions library is fine for "does a resource with these properties
 * exist", but several of the security properties are only true if a REFERENCE
 * points where it claims to. "The database uses a customer-managed key" is
 * satisfied by any KmsKeyId; "the database uses the Xaviour data CMK and not the
 * token-vault key" needs the Fn::ImportValue followed to the resource it names.
 * The helpers below do that following, so those assertions are about identity
 * rather than about shape.
 */

export interface CfnOutput {
  readonly Value?: unknown;
  readonly Export?: { readonly Name?: string };
}

export interface CfnTemplate {
  readonly Resources?: Record<string, CfnResource>;
  readonly Outputs?: Record<string, CfnOutput>;
  readonly Parameters?: Record<string, Record<string, unknown>>;
}

/** Raw template JSON for every stack in an assembly, keyed by stack name. */
export function templatesOf(target: CloudAssembly): Map<string, CfnTemplate> {
  return new Map(target.stacksRecursively.map((artifact) => [artifact.stackName, artifact.template as CfnTemplate]));
}

const rawTemplatesByName = templatesOf(assembly);

export function rawTemplate(envName: EnvName, component: StackComponent): CfnTemplate {
  const name = stackName(envName, component);
  const template = rawTemplatesByName.get(name);
  if (!template) throw new Error(`No synthesized stack named ${name}`);
  return template;
}

/** [stackName, raw template] for every stack in the default fixture assembly. */
export function allRawTemplates(): Array<[string, CfnTemplate]> {
  return [...rawTemplatesByName.entries()];
}

/** A resolved reference: the stack that declares the resource, and its logical id. */
export interface ResolvedReference {
  readonly stack: string;
  readonly logicalId: string;
  readonly resource: CfnResource;
}

/**
 * Follows `{ Ref }`, `{ Fn::GetAtt }` and `{ Fn::ImportValue }` to the resource
 * actually named, across stack boundaries.
 *
 * An Fn::ImportValue carries only an export NAME, so the exporting stack's
 * Outputs section is searched for it and the underlying Ref/GetAtt is then
 * resolved in that stack. Returns undefined for anything that is not a
 * reference (a literal, an Fn::Join, an intrinsic this does not model) — the
 * caller asserts on that, because "could not resolve" is a test failure, not a
 * pass.
 */
export function resolveReference(
  value: unknown,
  ownerStack: string,
  templates: Map<string, CfnTemplate> = rawTemplatesByName,
): ResolvedReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const node = value as Record<string, unknown>;

  const local = (logicalId: unknown): ResolvedReference | undefined => {
    if (typeof logicalId !== "string") return undefined;
    const resource = templates.get(ownerStack)?.Resources?.[logicalId];
    return resource ? { stack: ownerStack, logicalId, resource } : undefined;
  };

  if (typeof node.Ref === "string") return local(node.Ref);

  const getAtt = node["Fn::GetAtt"];
  if (Array.isArray(getAtt)) return local(getAtt[0]);

  const importName = node["Fn::ImportValue"];
  if (typeof importName === "string") {
    for (const [name, template] of templates) {
      for (const output of Object.values(template.Outputs ?? {})) {
        if (output.Export?.Name !== importName) continue;
        return resolveReference(output.Value, name, templates);
      }
    }
  }
  return undefined;
}

/**
 * A one-off assembly built from the fixture inputs with the prod environment
 * adjusted — the only way to assert on code paths the approved default switches
 * OFF (the ALB access-log bucket, VPC flow logs) without turning them on for
 * everyone. Built on demand rather than at module load, so a test file that does
 * not need one does not pay for it.
 */
export function synthesizeProdVariant(
  environmentOverrides: Partial<PlatformEnvironment> = {},
  inputOverrides: Partial<PlatformInputs> = {},
): CloudAssembly {
  const inputs: PlatformInputs = { ...TEST_INPUTS, ...inputOverrides, envNames: ["prod"] };
  return synthesizePlatform({
    inputs,
    environments: [{ ...loadEnvironment("prod", inputs), ...environmentOverrides }],
  });
}
