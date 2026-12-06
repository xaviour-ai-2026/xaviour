/*
 * XaviourStack — the base class every stack in this app extends.
 *
 * WHY A BASE CLASS RATHER THAN A HELPER FUNCTION: a helper has to be called, and
 * the failure mode of a guard you have to remember to call is that one day
 * somebody does not. Putting the assertion in the constructor means a Xaviour
 * stack cannot come into existence in the wrong region — there is no code path
 * that creates one and skips the check, because creating one IS the check.
 *
 * A base class still has one hole: someone can extend `cdk.Stack` directly. That
 * hole is closed by the RegionGuard Aspect in config/guardrails.ts, which
 * re-checks every stack in the tree at synth time regardless of its class. The
 * two layers exist because they fail in different ways, not because one is
 * insufficient.
 *
 * This class deliberately holds nothing else. It is a guard, not a framework: no
 * shared constructs, no shared naming, no hooks. Everything a stack needs it
 * asks for explicitly through its own props.
 */
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import type { PlatformEnvironment } from "../config/environments";
import { assertRegionAllowed } from "../config/guardrails";

export interface XaviourStackProps extends cdk.StackProps {
  readonly environment: PlatformEnvironment;
  /**
   * Required, and required to be complete. `cdk.StackProps.env` is optional and
   * an absent one produces an environment-agnostic stack that resolves its
   * target from whichever credentials are in the shell — the single most common
   * way a deploy lands in the wrong account. Narrowing the type here makes that
   * a compile error rather than a runtime surprise.
   */
  readonly env: Required<Pick<cdk.Environment, "account" | "region">>;
}

export abstract class XaviourStack extends cdk.Stack {
  /**
   * Named `platformEnvironment`, not `environment`: `cdk.Stack` already has an
   * `environment` property (the "aws://account/region" string), and shadowing it
   * would break every consumer that reads a stack's target.
   */
  readonly platformEnvironment: PlatformEnvironment;

  protected constructor(scope: Construct, id: string, props: XaviourStackProps) {
    super(scope, id, props);
    this.platformEnvironment = props.environment;

    // Checked against the DECLARED region, before any construct in this stack is
    // created, so a wrong region fails on the first stack rather than after a
    // full synthesis has already produced templates.
    assertRegionAllowed(`Stack "${id}"`, props.env.region);

    // Belt and braces: the environment's own region has to agree with the one the
    // stack was given. They come from the same config today; a future refactor
    // that lets them drift silently would deploy an eu-west-1 config somewhere else.
    if (props.environment.region !== props.env.region) {
      throw new Error(
        `Stack "${id}": environment "${props.environment.envName}" is configured for ` +
          `${props.environment.region} but the stack was given ${props.env.region}.`,
      );
    }
  }
}
