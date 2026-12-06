/*
 * Queries over a synthesized CloudFormation template.
 *
 * Kept separate from synth.ts (which owns the synthesis fixture) and from the
 * test files (which own the assertions) because the same three questions come up
 * in every suite and getting one of them subtly wrong makes a security test pass
 * for the wrong reason:
 *
 *   - "what does this reference actually point at?" — a Ref, a GetAtt or an
 *     Fn::ImportValue that has to be followed across a stack boundary;
 *   - "what can reach this security group?" — ingress lives in TWO places, inline
 *     on the group and as a standalone resource, and CDK emits the standalone
 *     form for every group-to-group rule;
 *   - "what is this role allowed to do?" — statements live on separate
 *     AWS::IAM::Policy resources that name the role in `Roles`, not on the role.
 *
 * Not a test file: the runner globs dist/test/*.test.js, so this compiles
 * alongside the suites without being run as one.
 */
import { strict as assert } from "node:assert";
import type { EnvName } from "../config/environments";
import { allResources, type CfnResource, type StackComponent } from "./synth";

export interface PolicyStatement {
  readonly Sid?: string;
  readonly Effect?: string;
  readonly Action?: string | string[];
  readonly Resource?: unknown;
  readonly Principal?: unknown;
}

export interface TagPair {
  readonly Key?: string;
  readonly Value?: unknown;
}

/** CloudFormation accepts a scalar wherever it accepts a list; normalise both. */
export function asList<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

export function actionsOf(statement: PolicyStatement): string[] {
  return asList(statement.Action);
}

export function resourcesOf(statement: PolicyStatement): unknown[] {
  return asList(statement.Resource);
}

export function tagsOf(resource: CfnResource): TagPair[] {
  const tags = resource.Properties?.Tags;
  return Array.isArray(tags) ? (tags as TagPair[]) : [];
}

export function tagValue(resource: CfnResource, key: string): unknown {
  return tagsOf(resource).find((tag) => tag.Key === key)?.Value;
}

/** The subnet tier CDK stamps on every subnet it creates: public, app or data. */
export function subnetTier(resource: CfnResource): unknown {
  return tagValue(resource, "aws-cdk:subnet-name");
}

/** The logical id inside a `{ Ref }` or `{ Fn::GetAtt }`; undefined for anything else. */
export function referencedLogicalId(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const node = value as Record<string, unknown>;
  if (typeof node.Ref === "string") return node.Ref;
  const getAtt = node["Fn::GetAtt"];
  if (Array.isArray(getAtt) && typeof getAtt[0] === "string") return getAtt[0];
  return undefined;
}

/** "prod" -> "Xaviour-Prod-Data". The stack a resource of that environment lives in. */
export function stackNameFor(envName: EnvName, component: string): string {
  return `Xaviour-${envName.charAt(0).toUpperCase()}${envName.slice(1)}-${component}`;
}

/** The logical id of the one IAM role in `component` whose physical name is `roleName`. */
export function roleLogicalId(envName: EnvName, component: StackComponent, roleName: string): string {
  const match = Object.entries(allResources(envName, component)).find(
    ([, resource]) => resource.Type === "AWS::IAM::Role" && resource.Properties?.RoleName === roleName,
  );
  assert.ok(match, `${envName}: no IAM role named ${roleName} in the ${component} stack`);
  return match[0];
}

/**
 * Every statement attached to one role.
 *
 * Read from the AWS::IAM::Policy resources that name the role in `Roles` rather
 * than from the role itself: CDK puts `addToPrincipalPolicy` grants on a separate
 * default policy, so a check that only reads the role's inline `Policies` sees an
 * empty list and passes.
 */
export function statementsForRoleId(
  envName: EnvName,
  component: StackComponent,
  roleId: string,
): PolicyStatement[] {
  const statements: PolicyStatement[] = [];
  for (const resource of Object.values(allResources(envName, component))) {
    if (resource.Type !== "AWS::IAM::Policy") continue;
    const roles = (resource.Properties?.Roles ?? []) as Array<{ Ref?: string }>;
    if (!roles.some((role) => role.Ref === roleId)) continue;
    const document = (resource.Properties?.PolicyDocument ?? {}) as { Statement?: PolicyStatement[] };
    statements.push(...(document.Statement ?? []));
  }
  return statements;
}

/** Security group logical ids in one environment's network stack, keyed by physical name. */
export function securityGroupIdsByName(envName: EnvName): Map<string, string> {
  const byName = new Map<string, string>();
  for (const [logicalId, resource] of Object.entries(allResources(envName, "Network"))) {
    if (resource.Type !== "AWS::EC2::SecurityGroup") continue;
    const name = resource.Properties?.GroupName;
    if (typeof name === "string") byName.set(name, logicalId);
  }
  return byName;
}

export interface IngressRule {
  /** Where the rule was declared, for a legible failure message. */
  readonly source: string;
  /** The security group the rule lets traffic INTO. */
  readonly targetGroup: string | undefined;
  readonly properties: Record<string, unknown>;
}

/**
 * Every ingress rule in one environment's network stack, from BOTH places
 * CloudFormation can express one. Missing the standalone form is how a rule
 * added later escapes a check that only reads the inline list.
 */
export function everyIngressRule(envName: EnvName): IngressRule[] {
  const rules: IngressRule[] = [];
  for (const [logicalId, resource] of Object.entries(allResources(envName, "Network"))) {
    if (resource.Type === "AWS::EC2::SecurityGroup") {
      const inline = (resource.Properties?.SecurityGroupIngress ?? []) as Array<Record<string, unknown>>;
      for (const properties of inline) {
        rules.push({ source: `${logicalId} (inline)`, targetGroup: logicalId, properties });
      }
    }
    if (resource.Type === "AWS::EC2::SecurityGroupIngress") {
      const properties = (resource.Properties ?? {}) as Record<string, unknown>;
      rules.push({ source: logicalId, targetGroup: referencedLogicalId(properties.GroupId), properties });
    }
  }
  return rules;
}

/**
 * Template JSON as a scannable string with the CDK analytics resource removed.
 * `AWS::CDK::Metadata` is a base64 blob nobody wrote; a chance substring inside
 * it would make a text scan fail at random — the worst property for a guard.
 */
export function scannable(template: { Resources?: Record<string, CfnResource> }): string {
  const clone = JSON.parse(JSON.stringify(template)) as { Resources?: Record<string, { Type?: string }> };
  for (const [logicalId, resource] of Object.entries(clone.Resources ?? {})) {
    if (resource?.Type === "AWS::CDK::Metadata") delete clone.Resources?.[logicalId];
  }
  return JSON.stringify(clone);
}
