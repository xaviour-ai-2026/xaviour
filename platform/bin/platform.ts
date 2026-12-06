/*
 * Xaviour product platform — CDK app entry point.
 *
 * ONE AWS ACCOUNT, ONE REGION. Every stack is pinned to an EXPLICIT account and
 * to eu-west-1. Environment-agnostic stacks are avoided on purpose: they resolve
 * their target from whichever credentials happen to be in the shell, which is
 * exactly how infrastructure lands in the wrong place — and this account is
 * shared with an unrelated workload, so "the wrong place" is not hypothetical.
 *
 * The account id is never in source. It comes from `-c accountId=…` or
 * XAVIOUR_ACCOUNT_ID, and when neither is supplied every stack is pinned to an
 * impossible id so a deploy fails on account mismatch rather than succeeding
 * somewhere unintended.
 *
 * Stack order and why: Network (security groups on the REUSED VPC) -> Security
 * (keys, identities, secrets) -> Data (the one stateful resource) -> Foundation
 * (repository, cluster, log group). Each dependency below is a real reference,
 * not just sequencing.
 *
 * Phase 4C deploys these four. There is deliberately no Compute stack: the
 * connected product has no container image yet, and scaffolding a service around
 * an image that does not exist would look like infrastructure without being any.
 */
import * as cdk from "aws-cdk-lib";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import {
  availabilityZoneContext,
  loadEnvironments,
  resolvePlatformInputs,
  type PlatformEnvironment,
  type PlatformInputs,
} from "../config/environments";
import { RegionGuard, assertNoForbiddenReferences } from "../config/guardrails";
import { stackName } from "../config/naming";
import { applyMandatoryTags } from "../config/tags";
import { NetworkStack } from "../lib/network-stack";
import { SecurityStack } from "../lib/security-stack";
import { DataStack } from "../lib/data-stack";
import { FoundationStack } from "../lib/foundation-stack";
import { AppStack } from "../lib/app-stack";
import type { XaviourStack } from "../lib/xaviour-stack";

export interface BuildOptions {
  /** Tests pass fixtures; the CLI path resolves these from context and the environment. */
  readonly inputs?: PlatformInputs;
  readonly environments?: PlatformEnvironment[];
}

export function buildPlatformApp(options: BuildOptions = {}): cdk.App {
  // Created first and empty, because resolving the account needs a context
  // reader and seeding the availability-zone context needs the account. `App`
  // adds no children in its constructor, so setContext below is still legal.
  const app = new cdk.App();

  const inputs = options.inputs ?? resolvePlatformInputs(app.node);
  const environments = options.environments ?? loadEnvironments(inputs);

  // Seeded before any construct is created, so synthesis never calls AWS.
  for (const [key, value] of Object.entries(availabilityZoneContext(inputs.account, environments))) {
    app.node.setContext(key, value);
  }

  /**
   * The catch-all region guard. XaviourStack already asserts its own region in
   * its constructor; this Aspect re-checks EVERY stack in the tree, including
   * one that extended `cdk.Stack` directly and so never ran that assertion.
   * It throws rather than annotating, because a warning still writes a template.
   */
  cdk.Aspects.of(app).add(new RegionGuard());

  for (const environment of environments) {
    const env = { account: inputs.account.accountId, region: environment.region };
    const name = (component: string) => stackName(environment.envName, component);

    const network = new NetworkStack(app, name("Network"), {
      env,
      environment,
      description: "Xaviour platform: VPC, subnet tiers, NAT, S3 endpoint, security groups",
    });

    const security = new SecurityStack(app, name("Security"), {
      env,
      environment,
      invitedEmailsMigration: inputs.invitedEmailsMigration,
      description: "Xaviour platform: KMS keys, secret placeholders, application and migration roles",
    });

    const data = new DataStack(app, name("Data"), {
      env,
      environment,
      network,
      security,
      description: "Xaviour platform: RDS PostgreSQL 17, private data subnets, TLS enforced",
    });

    /**
     * The compute FOUNDATION, not the compute. Phase 4C stops at the repository,
     * the cluster and the log group because `apps/web` has no deployable image
     * yet — see lib/foundation-stack.ts. The service, task definition, target
     * group and DNS record arrive in Phase 5 with the artifact.
     */
    const foundation = new FoundationStack(app, name("Foundation"), {
      env,
      environment,
      network,
      security,
      description: "Xaviour platform: container repository, ECS cluster, application log group",
    });

    // Explicit even where a token reference already implies it — the deploy order
    // is part of the design and should not depend on CDK inferring it.
    data.addStackDependency(network);
    data.addStackDependency(security);
    foundation.addStackDependency(security);

    /**
     * Phase 5: the running application — built ONLY when both the image digest
     * and the app-routing inputs are supplied together. Supplying exactly one
     * of them is a mistake, and refusing beats guessing which half was meant.
     */
    const stacks: XaviourStack[] = [network, security, data, foundation];
    if (inputs.imageTag !== undefined || inputs.appRouting !== undefined) {
      if (inputs.imageTag === undefined || inputs.appRouting === undefined) {
        throw new Error(
          "The app stack needs BOTH an image digest (imageTag) AND the app-routing inputs. " +
            "Supply both, or neither (foundation-only synth).",
        );
      }
      const appStack = new AppStack(app, name("App"), {
        env,
        environment,
        network,
        security,
        data,
        foundation,
        imageDigest: inputs.imageTag,
        routing: inputs.appRouting,
        description: "Xaviour platform: Fargate service, target group, ALB rule, app.xaviour.ai alias",
      });
      appStack.addStackDependency(foundation);
      appStack.addStackDependency(data);
      stacks.push(appStack);
    }

    for (const stack of stacks) {
      applyMandatoryTags(stack, environment);
      if (!inputs.account.resolved) {
        cdk.Annotations.of(stack).addWarningV2(
          "xaviour:unresolved-account",
          `No AWS account id was supplied (source: ${inputs.account.source}). Every stack is pinned to the ` +
            "impossible id 000000000000, so a deploy will fail on account mismatch. This is fine for synth, " +
            "typecheck and review; supply the real id before deploying.",
        );
      }
    }
  }

  return app;
}

/**
 * Synthesize and then re-check the OUTPUT.
 *
 * The region guard can only see a stack's region. This second pass reads the
 * rendered templates and refuses anything that names the other workload's region
 * or resources — a co-tenant ARN in an IAM policy, a co-tenant cluster in an environment
 * variable — none of which would change a stack's region. Throwing here exits
 * non-zero, so `cdk synth` fails rather than writing the template out.
 */
export function synthesizePlatform(options: BuildOptions = {}): CloudAssembly {
  const assembly = buildPlatformApp(options).synth();
  assertNoForbiddenReferences(assembly);
  return assembly;
}

// Only synthesize when the CDK CLI runs this file; importing it from a test must not.
if (require.main === module) {
  synthesizePlatform();
}
