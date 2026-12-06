/*
 * Naming convention for the Xaviour product platform.
 *
 * THE RULE INVERTED FROM THE EARLIER DRAFT: physical resource names now DO
 * carry the environment. Under the abandoned account-per-environment proposal
 * the environment was the account boundary, so "xaviour-app-prod" was redundant.
 * With one shared account, an unqualified name is not redundant — it is a
 * collision waiting for the day someone deploys staging. Every physical name
 * this file produces is therefore `xaviour-<env>-…`.
 *
 * The shared account also holds an unrelated workload, so the `xaviour-` prefix
 * is doing real work: it is what makes a console listing, a cost report or an
 * access review filterable without recognising resources by eye.
 *
 * A second, less obvious job: some names must be DETERMINISTIC because one stack
 * writes a policy referencing a resource another stack owns. Constructing that
 * ARN from a shared helper is what stops the two stacks from depending on each
 * other in both directions (a CloudFormation deadlock).
 */
import type { EnvName } from "./environments";

/** Lowercase prefix for physical names. */
export const PROJECT = "xaviour";

/** Capitalised form, used for the Project tag and for stack names. */
export const PROJECT_TAG = "Xaviour";

/** "Xaviour-Prod-Network" — unique per environment so `cdk deploy` can target one. */
export function stackName(envName: EnvName, component: string): string {
  const env = envName.charAt(0).toUpperCase() + envName.slice(1);
  return `${PROJECT_TAG}-${env}-${component}`;
}

/** "xaviour-prod-app", "xaviour-prod-db-migration" — environment-qualified, see file header. */
export function resourceName(envName: EnvName, kind: string, qualifier?: string): string {
  const base = `${PROJECT}-${envName}-${kind}`;
  return qualifier ? `${base}-${qualifier}` : base;
}

/**
 * "xaviour-prod-cluster" — the ECS cluster, named here rather than only in the
 * compute stack because the SECURITY stack has to name it too.
 *
 * WHY: the three task roles trust `ecs-tasks.amazonaws.com` scoped to a
 * `aws:SourceArn` that pins them to tasks in THIS cluster. `aws:SourceAccount`
 * alone is not a control in a shared account — the other workload runs ECS in the
 * same account, so anyone who can register and run a task there, and who holds
 * iam:PassRole for a Xaviour role, could otherwise start a task in THEIR cluster
 * that assumes the Xaviour application role and reads the token vault.
 *
 * The cluster lives in the compute stack and the roles live in the security
 * stack. Deriving the ARN from the cluster OBJECT would make each stack need the
 * other's outputs — a CloudFormation deadlock — so it is derived from config,
 * which is deterministic and needs nothing deployed.
 */
export function clusterName(envName: EnvName): string {
  return resourceName(envName, "cluster");
}

/**
 * "arn:aws:ecs:eu-west-1:<account>:task/xaviour-prod-cluster/*" — every task
 * in this environment's cluster, and no task anywhere else.
 *
 * Assumes the LONG ECS ARN format, which carries the cluster name. It has been
 * the only format for accounts and resources created since 2021; an account still
 * opted out of it would produce task ARNs without the cluster segment, and this
 * condition would then refuse every AssumeRole rather than allow too much.
 */
export function ecsClusterTaskArn(envName: EnvName, region: string, account: string, partition = "aws"): string {
  return `arn:${partition}:ecs:${region}:${account}:task/${clusterName(envName)}/*`;
}

/** "/xaviour/prod/app" — a flat, predictable namespace so retention and KMS policy can be set by prefix. */
/**
 * The Xaviour-owned container repository. Deliberately NOT the landing page's
 * `xaviour-web`: a shared keep-N lifecycle rule would expire the digest this
 * service is pinned to (see compute-stack for the full reasoning).
 */
export function ecrRepositoryName(envName: EnvName): string {
  return `xaviour-${envName}-app`;
}

export function logGroupName(envName: EnvName, kind: string): string {
  return `/${PROJECT}/${envName}/${kind}`;
}

/**
 * RDS publishes exported logs to this exact, AWS-chosen path. Creating the group
 * ourselves (rather than letting RDS create it on first write) is the only way
 * to give it a retention period and a customer-managed key in IaC.
 */
export function rdsLogGroupName(instanceIdentifier: string, logType: string): string {
  return `/aws/rds/instance/${instanceIdentifier}/${logType}`;
}

/**
 * Secrets Manager names are deterministic because the security stack grants read
 * access to the database secrets, which the data stack creates. Granting by
 * constructed ARN (the name is known, the 6-character suffix is not) keeps the
 * dependency one-directional: data -> security, never both ways.
 *
 * TWO database secrets, and the split is the point:
 *   - master:  the owning role. Owns the schema, bypasses RLS where migrations
 *              require it. Readable ONLY by the migration role.
 *   - runtime: the application login. NOBYPASSRLS, no DDL. Readable ONLY by the
 *              application role. Created empty by CDK and populated out of band
 *              once the first migration has created the role.
 * The application therefore has no credential that can bypass row-level security.
 */
export function dbMasterSecretName(envName: EnvName): string {
  return `${PROJECT}/${envName}/db/master`;
}

export function dbRuntimeSecretName(envName: EnvName): string {
  return `${PROJECT}/${envName}/db/runtime`;
}

/** SSM parameter holding the Early Access allowlist — a JSON array of lowercase Google emails. */
export function invitedEmailsParamName(envName: EnvName): string {
  return `/xaviour/${envName}/invited_emails`;
}

export function appSecretName(envName: EnvName): string {
  return `${PROJECT}/${envName}/app/runtime`;
}

/**
 * The OpenAI credential, deliberately its OWN secret rather than a key inside
 * the app-runtime blob. Least privilege is the reason: a single-purpose secret
 * can be granted on its own ARN, whereas a key inside `app/runtime` would force
 * any reader of the OpenAI key to be able to read every other app setting too.
 *
 * Transcription only. Xaviour's reasoning runs on Bedrock and never touches it.
 */
export function openAiSecretName(envName: EnvName): string {
  return `${PROJECT}/${envName}/openai`;
}

/**
 * Encryption-context contract for the token-vault CMK.
 *
 * ENCRYPTION CONTEXT APPEARS IN CLOUDTRAIL IN CLEARTEXT. It must therefore never
 * carry a Google email address, the Google `sub`, any other PII, or any message
 * content. `accountRef` is an OPAQUE internal identifier — our own UUID primary
 * key for a connected account and nothing else.
 *
 * That rule is enforced, not merely written down: the key policy pins the value
 * to a UUID shape, so an email address or a numeric Google `sub` is rejected by
 * KMS before it can be written into a CloudTrail record.
 */
export const TOKEN_VAULT_PURPOSE = `${PROJECT}-token-vault`;
export const TOKEN_VAULT_PURPOSE_CONTEXT_KEY = "purpose";
export const TOKEN_VAULT_ACCOUNT_REF_CONTEXT_KEY = "accountRef";

/** 8-4-4-4-12 with IAM's single-character wildcard. Matches a UUID and essentially nothing else. */
export const TOKEN_VAULT_ACCOUNT_REF_PATTERN = "????????-????-????-????-????????????";

/** "alias/xaviour-prod-token-vault" */
export function kmsAlias(envName: EnvName, kind: "token-vault" | "data"): string {
  return `alias/${PROJECT}-${envName}-${kind}`;
}
