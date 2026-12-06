/*
 * Xaviour CDK app — one AWS account, eu-west-1 (approved 2026-08-22). The account id comes from the environment
 * (lib/deploy-inputs.ts), never from source.
 * Stacks: Base (network/SG/ECR/logs) → Db (ONE shared RDS, dev+prod databases) → App (ALB/ACM/ECS/DNS).
 */
import * as cdk from "aws-cdk-lib";
import { XaviourBase } from "../lib/base";
import { XaviourDb } from "../lib/db";
import { XaviourApp } from "../lib/app";
import { infraInputs } from "../lib/deploy-inputs";

const app = new cdk.App();
const env = { account: infraInputs().accountId, region: "eu-west-1" };

/*
 * Phase 4B: the mandatory tag set, matching platform/config/tags.ts so the two CDK
 * apps attribute cost and ownership the same way. This account is SHARED with an
 * unrelated workload and the `Project` cost-allocation tag was activated in Phase 4B,
 * so untagged resources are simply missing from the breakdown.
 *
 * NOT DEPLOYED IN PHASE 4B. These stacks carry known drift from CLI-applied changes
 * (task definitions, DNS, SES/ECS-Exec IAM), so a `cdk deploy` here would reconcile
 * the live Early Access page against source — a real interruption risk for a cosmetic
 * gain. The tags land whenever each stack is next deployed deliberately.
 */
cdk.Tags.of(app).add("Project", "Xaviour");
cdk.Tags.of(app).add("Owner", "xaviour-platform");
cdk.Tags.of(app).add("ManagedBy", "CDK");
cdk.Tags.of(app).add("CostCenter", "Xaviour-landing");
/*
 * Termination protection is DECLARED here, not just set once by hand.
 * The CDK manifest carries terminationProtection for every stack, and the CLI reconciles it on
 * every deploy — so a flag enabled only through the console or the CLI is silently switched back
 * OFF by the next `cdk deploy`. Phase 4B enabled it out of band; this is what makes it stick.
 */
const stackDefaults = { env, terminationProtection: true };

const base = new XaviourBase(app, "XaviourBase", { ...stackDefaults, description: "Xaviour shared network, security groups, ECR, logs" });
const db = new XaviourDb(app, "XaviourDb", base, { ...stackDefaults, description: "Xaviour shared RDS PostgreSQL (xaviour_dev + xaviour_prod databases), private subnets, per-env Secrets Manager credentials" });
const application = new XaviourApp(app, "XaviourApp", base, db, { ...stackDefaults, description: "Xaviour ALB, ACM, ECS Fargate dev (rolling) + prod (blue/green), DNS" });
application.addDependency(db);
// XaviourCi (roles xaviour-gha-deploy / xaviour-gha-ecr-push) was destroyed 2026-12-03: never used since creation and
// trusted a repo with an outside collaborator. Restore from git history (infra/lib/ci.ts) only together with a real CI workflow.
