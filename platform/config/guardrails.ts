/*
 * Structural guardrails for the single-account Xaviour platform.
 *
 * The account this app deploys into is SHARED with an unrelated workload
 * (the "co-tenant", described in config/cotenant.ts) that lives in another region. Region separation is not an AWS security
 * boundary, so it is not claimed as one — but a Xaviour stack accidentally
 * pointed at the co-tenant's region, or a Xaviour template that names one of its resources,
 * is a real and preventable accident. Both are refused here, at synth time.
 *
 * Three layers, deliberately overlapping, because each one alone has a way to
 * be forgotten:
 *   1. XaviourStack's constructor asserts its own region (see lib/xaviour-stack.ts).
 *      Catches the common case at the moment the stack is created.
 *   2. RegionGuard, an Aspect applied to the App, re-checks EVERY stack in the
 *      tree. Catches a plain `cdk.Stack` added by someone who did not use the
 *      base class — the exact bypass a helper-function guard cannot survive.
 *   3. assertNoForbiddenReferences() scans the SYNTHESIZED templates. Catches a
 *      co-tenant ARN or region string that reached a policy, an environment variable
 *      or an imported resource without ever being a stack's own region.
 *
 * Global services (IAM, Route 53, CloudFront, ACM-in-us-east-1) are the
 * documented exception to "eu-west-1 only". They are region-less RESOURCES
 * declared inside an eu-west-1 stack, and this guard only ever inspects a
 * STACK's region — never a resource type — so they cannot trip it.
 */
import * as cdk from "aws-cdk-lib";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import type { IConstruct } from "constructs";
import { COTENANT } from "./cotenant";

/** The one region new Xaviour connected-product infrastructure may target. */
export const HOME_REGION = "eu-west-1";

/** Allowlist, not a denylist: adding a region has to be a deliberate edit here. */
export const PERMITTED_REGIONS: readonly string[] = [HOME_REGION];

/** Home region of the unrelated co-tenant workload in this account. Out of scope, permanently. */
export const COTENANT_REGION = COTENANT.region;

/**
 * Named separately from "not permitted" so the error message can say WHY.
 * "us-east-1 is not permitted" is a typo; "this region belongs to another
 * workload" is someone about to do damage to a system they do not own.
 */
export const FORBIDDEN_REGIONS: readonly string[] = [COTENANT_REGION];

/**
 * Identifiers of co-tenant-owned GLOBAL resources, verified against the live account
 * on 2026-08-24 and kept in the private co-tenant file. Global resources have no region,
 * so the region checks above cannot see them — these are the only way a template naming the
 * co-tenant's CloudFront distribution, its public hosted zone or its us-east-1 certificate gets caught.
 */
export const COTENANT_GLOBAL_RESOURCE_IDS: readonly string[] = COTENANT.globalResourceIds.map((entry) => entry.id);

/** Substrings that must never appear in a synthesized Xaviour template. */
const FORBIDDEN_TEMPLATE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: `the ${COTENANT.name} region "${COTENANT_REGION}"`, pattern: new RegExp(COTENANT_REGION, "i") },
  // Matches the co-tenant's name alone or as a prefix (name-something, name_prod) … but not a word merely containing it.
  { label: `a ${COTENANT.name} resource name (matched /${COTENANT.resourceNamePattern}/i)`, pattern: new RegExp(COTENANT.resourceNamePattern, "i") },
  /**
   * The co-tenant's own public domain — CONFIRMED in Phase 4B from its live
   * CloudFront distribution. The name pattern above deliberately does NOT match
   * it (the spelling differs), so without this entry a Xaviour template could
   * name the co-tenant's domain, hosted zone or certificate and pass the scan
   * clean. That was a real hole, not a hypothetical.
   */
  { label: `the ${COTENANT.name} domain "${COTENANT.domain}"`, pattern: new RegExp(COTENANT.domainPattern, "i") },
  ...COTENANT_GLOBAL_RESOURCE_IDS.map((id) => ({
    label: `a ${COTENANT.name} global resource id (${id})`,
    pattern: new RegExp(id, "i"),
  })),
];

/**
 * The single assertion every layer funnels through.
 *
 * `where` is a human label (a stack name, a construct path) used only to make
 * the failure legible — the caller always knows more about the location than
 * this function can work out for itself.
 */
export function assertRegionAllowed(where: string, region: string | undefined): void {
  if (region === undefined || region === "" || cdk.Token.isUnresolved(region)) {
    throw new Error(
      `${where}: no explicit region. Environment-agnostic stacks resolve their target from whichever ` +
        `credentials happen to be in the shell, which is how a deploy lands in the wrong place. ` +
        `Pass env: { account, region: "${HOME_REGION}" }.`,
    );
  }
  if (FORBIDDEN_REGIONS.includes(region)) {
    throw new Error(
      `${where}: region "${region}" is FORBIDDEN. It is the home region of the unrelated ${COTENANT.name} workload ` +
        `that shares this AWS account. Nothing in this app may create, modify, import or reference ` +
        `anything there. Xaviour deploys to ${HOME_REGION}.`,
    );
  }
  if (!PERMITTED_REGIONS.includes(region)) {
    throw new Error(
      `${where}: region "${region}" is not permitted. Xaviour connected-product infrastructure targets ` +
        `${PERMITTED_REGIONS.join(", ")} only. Global services (IAM, Route 53, CloudFront) are the ` +
        `documented exception and are declared inside an ${HOME_REGION} stack, not in a stack of their own.`,
    );
  }
}

/**
 * App-scoped Aspect. Re-asserts the region of every stack in the tree, so a
 * stack that skipped the XaviourStack base class is still refused.
 *
 * Throwing from an Aspect aborts synthesis, which is the point: a warning
 * annotation would still write a deployable template.
 */
export class RegionGuard implements cdk.IAspect {
  public visit(node: IConstruct): void {
    if (!cdk.Stack.isStack(node)) return;
    assertRegionAllowed(`Stack "${node.stackName}"`, node.region);
  }
}

/**
 * Renders a template for scanning with the CDK analytics resource removed.
 *
 * `AWS::CDK::Metadata` carries a compressed, base64-encoded list of construct
 * types. It is machine-generated noise that no human wrote, and a chance
 * substring inside it would make the scan below fail at random — the worst
 * possible property for a guard whose whole job is to be trusted.
 */
function scannableTemplate(template: unknown): string {
  const clone = JSON.parse(JSON.stringify(template ?? {})) as { Resources?: Record<string, { Type?: string }> };
  for (const [logicalId, resource] of Object.entries(clone.Resources ?? {})) {
    if (resource?.Type === "AWS::CDK::Metadata") delete clone.Resources?.[logicalId];
  }
  return JSON.stringify(clone);
}

/**
 * Post-synthesis scan of the rendered templates.
 *
 * This is the layer that catches what a region check cannot: a hardcoded ARN
 * for a co-tenant bucket in an IAM policy, a co-tenant cluster name in a container
 * environment variable, an imported log group from the other project. None of
 * those change a stack's region, and all of them would be a scope violation.
 *
 * Called by bin/platform.ts after synth and by the test fixture, so `cdk synth`
 * exits non-zero rather than writing a template that references the co-tenant.
 */
export function assertNoForbiddenReferences(assembly: CloudAssembly): void {
  const violations: string[] = [];
  for (const artifact of assembly.stacksRecursively) {
    const rendered = scannableTemplate(artifact.template);
    for (const { label, pattern } of FORBIDDEN_TEMPLATE_PATTERNS) {
      if (pattern.test(rendered)) {
        violations.push(`${artifact.stackName} references ${label}`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Out-of-scope references found in synthesized templates:\n  - ${violations.join("\n  - ")}\n` +
        `The ${COTENANT.name} workload shares this AWS account and is out of scope: it must not be modified, ` +
        `migrated, retagged, imported into Xaviour CDK, or referenced as a CDK resource.`,
    );
  }
}

/**
 * An ALB can only use an ACM certificate from its OWN region. Because the
 * certificate arrives as an injected ARN rather than as a resource this app
 * creates, nothing else would notice a us-east-1 ARN pasted in by mistake until
 * the deploy failed — so it is checked here instead.
 */
export function assertCertificateUsableFrom(certificateArn: string, region: string): void {
  const parts = certificateArn.split(":");
  const [prefix, , service, certificateRegion] = parts;
  if (prefix !== "arn" || service !== "acm" || parts.length < 6) {
    throw new Error(`certificateArn "${certificateArn}" is not an ACM certificate ARN.`);
  }
  if (certificateRegion !== region) {
    throw new Error(
      `certificateArn is in "${certificateRegion}" but the load balancer is in "${region}". ` +
        "An ALB can only present a certificate issued in its own region.",
    );
  }
}
