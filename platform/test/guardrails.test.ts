/*
 * The guards themselves, tested as behaviour rather than as intent.
 *
 * A guardrail nobody has watched fail is a comment. Every assertion here builds
 * something that SHOULD be refused and checks that it is — including the two
 * bypasses that matter:
 *
 *   - a stack that extends `cdk.Stack` directly and therefore never runs
 *     XaviourStack's constructor assertion (caught by the Aspect);
 *   - a template that names the other workload without any stack ever having
 *     the wrong region (caught by the post-synth scan).
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import * as cdk from "aws-cdk-lib";
import { synthesizePlatform } from "../bin/platform";
import {
  UNRESOLVED_ACCOUNT_ID,
  fixtureInputs,
  loadEnvironment,
  loadEnvironments,
  resolveAccount,
  type PlatformEnvironment,
} from "../config/environments";
import {
  COTENANT_REGION,
  HOME_REGION,
  RegionGuard,
  assertCertificateUsableFrom,
  COTENANT_GLOBAL_RESOURCE_IDS,
  assertNoForbiddenReferences,
  assertRegionAllowed,
} from "../config/guardrails";
import { COTENANT } from "../config/cotenant";
import { NetworkStack } from "../lib/network-stack";
import { assembly } from "./synth";

/** An app carrying the same Aspect the real entry point applies. */
function guardedApp(): cdk.App {
  const app = new cdk.App();
  cdk.Aspects.of(app).add(new RegionGuard());
  return app;
}

/**
 * The smallest thing assertNoForbiddenReferences() will accept: one stack artifact
 * whose rendered template contains `needle`. Building a real CDK app for this would
 * test CDK, not the scan.
 */
function assemblyNaming(needle: string): never extends never ? any : never {
  return {
    stacksRecursively: [
      // Named after a stack the app actually produces. The name is cosmetic — it
      // only reaches the violation message — but a fixture naming a stack that
      // no longer exists reads as stale the next time someone debugs a failure.
      { stackName: "Xaviour-Prod-Network", template: { Resources: { X: { Type: "AWS::S3::Bucket", Properties: { BucketName: needle } } } } },
    ],
  };
}

function environmentIn(region: string): PlatformEnvironment {
  return { ...loadEnvironment("prod", fixtureInputs()), region };
}

describe("region guard", () => {
  it("refuses the co-tenant region by name, and says why", () => {
    assert.throws(
      () => assertRegionAllowed("test", COTENANT_REGION),
      new RegExp(`FORBIDDEN[\\s\\S]*${COTENANT.name}`),
      "the message must identify the other workload, not just say 'not permitted'",
    );
  });

  it("refuses any region that is not the home region", () => {
    for (const region of ["us-east-1", "eu-central-1", "eu-west-2"]) {
      assert.throws(() => assertRegionAllowed("test", region), /not permitted/);
    }
  });

  it("refuses an environment-agnostic stack", () => {
    assert.throws(() => assertRegionAllowed("test", undefined), /no explicit region/);
    assert.throws(() => assertRegionAllowed("test", cdk.Aws.REGION), /no explicit region/);
  });

  it("permits the home region", () => {
    assert.doesNotThrow(() => assertRegionAllowed("test", HOME_REGION));
  });

  it("a Xaviour stack cannot be constructed outside the home region", () => {
    // The base-class layer: it fails at construction, before a template exists.
    assert.throws(
      () =>
        new NetworkStack(guardedApp(), "Bad", {
          env: { account: UNRESOLVED_ACCOUNT_ID, region: COTENANT_REGION },
          environment: environmentIn(COTENANT_REGION),
        }),
      /FORBIDDEN/,
    );
  });

  it("a stack whose config and target region disagree is refused", () => {
    assert.throws(
      () =>
        new NetworkStack(guardedApp(), "Drifted", {
          env: { account: UNRESOLVED_ACCOUNT_ID, region: HOME_REGION },
          environment: environmentIn("us-east-1"),
        }),
      /is configured for us-east-1/,
    );
  });

  it("the Aspect catches a plain cdk.Stack that skipped the base class", () => {
    // The bypass a helper-function guard cannot survive: nobody called anything.
    const app = guardedApp();
    new cdk.Stack(app, "Sneaky", { env: { account: UNRESOLVED_ACCOUNT_ID, region: COTENANT_REGION } });
    assert.throws(() => app.synth(), /FORBIDDEN/);
  });

  it("the Aspect catches an environment-agnostic stack added by hand", () => {
    const app = guardedApp();
    new cdk.Stack(app, "Agnostic");
    assert.throws(() => app.synth(), /no explicit region/);
  });
});

describe("co-tenant guard", () => {
  it("refuses a template that names the co-tenant region", () => {
    const app = guardedApp();
    const stack = new cdk.Stack(app, "Leaky", { env: { account: UNRESOLVED_ACCOUNT_ID, region: HOME_REGION } });
    // A perfectly legal eu-west-1 stack that reaches into the other region: no
    // region check anywhere would catch this, which is why the scan exists.
    new cdk.CfnOutput(stack, "CrossRegion", { value: `arn:aws:s3:${COTENANT_REGION}::example-bucket` });
    assert.throws(() => assertNoForbiddenReferences(app.synth()), new RegExp(`${COTENANT.name} region`));
  });

  it("refuses a template that names a co-tenant resource", () => {
    const app = guardedApp();
    const stack = new cdk.Stack(app, "Borrowed", { env: { account: UNRESOLVED_ACCOUNT_ID, region: HOME_REGION } });
    new cdk.CfnOutput(stack, "OtherProject", { value: COTENANT.exampleResourceName });
    assert.throws(() => assertNoForbiddenReferences(app.synth()), new RegExp(`${COTENANT.name} resource name`));
  });

  it("the real platform templates are clean", () => {
    // A scan over zero templates passes trivially, which would make this test a
    // comment. Pinned as a precondition rather than as a count, because the
    // number of stacks is another test's business and this one only needs the
    // scan to have had something to read.
    assert.ok(assembly.stacksRecursively.length > 0, "precondition: the fixture assembly must contain stacks");
    // The fixture assembly, re-scanned so a failure reads as "the co-tenant scan
    // tripped on real output" rather than as an unrelated fixture error.
    assert.doesNotThrow(() => assertNoForbiddenReferences(assembly));
  });

  /*
   * Phase 4C made this end-to-end case matter. The platform now runs inside the
   * shared account's own network and names the deploying identity explicitly in
   * the KMS key and secret resource policies, so an operator ARN is a free-form
   * string that a human types and that lands in a real policy document. Typing
   * the co-tenant's deploy role there is the most plausible way a co-tenant reference
   * gets into a Xaviour template today — and unlike the fabricated artifacts
   * above, this proves the scan is actually wired into the synth path.
   *
   * The reused vpc/subnet/security-group ids are NOT testable the same way: they
   * are opaque hex, so no pattern can tell a co-tenant subnet from a Xaviour one. That
   * gap is closed by review of the injected inputs, not by this guard.
   */
  it("a co-tenant IAM role pasted in as the deploy principal is refused at synth", () => {
    const inputs = fixtureInputs({
      envNames: ["prod"],
      deploymentPrincipalArns: [`arn:aws:iam::${UNRESOLVED_ACCOUNT_ID}:role/${COTENANT.exampleRoleName}`],
    });
    assert.throws(
      () => synthesizePlatform({ inputs, environments: loadEnvironments(inputs) }),
      new RegExp(`Out-of-scope references[\\s\\S]*${COTENANT.name} resource name`),
      "the ARN is a well-formed IAM principal, so only the template scan can catch it",
    );
  });
});

describe("account resolution", () => {
  it("prefers CDK context over the environment variable", () => {
    const account = resolveAccount({ tryGetContext: (key) => (key === "accountId" ? "123456789012" : undefined) });
    assert.equal(account.accountId, "123456789012");
    assert.equal(account.resolved, true);
    assert.match(account.source, /context accountId/);
  });

  it("rejects an account id that is not 12 digits", () => {
    assert.throws(
      () => resolveAccount({ tryGetContext: (key) => (key === "accountId" ? "12345" : undefined) }),
      /expected 12 digits/,
    );
  });

  it("rejects the reserved placeholder supplied on purpose", () => {
    assert.throws(
      () => resolveAccount({ tryGetContext: (key) => (key === "accountId" ? UNRESOLVED_ACCOUNT_ID : undefined) }),
      /reserved placeholder/,
    );
  });

  it("falls back to an id AWS can never issue, and says so", () => {
    const account = resolveAccount({ tryGetContext: () => undefined });
    // Only meaningful when the shell has no XAVIOUR_ACCOUNT_ID set, which is the
    // state every CI run and every offline synth is in.
    if (process.env.XAVIOUR_ACCOUNT_ID) return;
    assert.equal(account.accountId, UNRESOLVED_ACCOUNT_ID);
    assert.equal(account.resolved, false);
    assert.match(account.source, /none/);
  });
});

/*
 * The certificate guard is currently UNWIRED: Phase 4C deleted the compute stack,
 * and nothing else consumes `certificateArn`, so no stack calls this function
 * today. It is tested at the unit level anyway rather than deleted, because the
 * property it enforces is a fact about ACM and ALBs that does not depend on when
 * the listener comes back — and an untested guard that sits idle for a phase is
 * exactly the one that has quietly rotted by the time Phase 5 wires it up.
 */
describe("certificate guard", () => {
  it("refuses a certificate from another region", () => {
    assert.throws(
      () =>
        assertCertificateUsableFrom(
          `arn:aws:acm:us-east-1:${UNRESOLVED_ACCOUNT_ID}:certificate/00000000-0000-0000-0000-000000000000`,
          HOME_REGION,
        ),
      /only present a certificate issued in its own region/,
    );
  });

  it("refuses something that is not an ACM ARN", () => {
    assert.throws(() => assertCertificateUsableFrom("not-an-arn", HOME_REGION), /not an ACM certificate ARN/);
  });
});

/*
 * Phase 4B additions. Both pin holes that were found against the LIVE account on
 * 2026-08-24, not hypotheticals: the co-tenant's public domain is spelled differently
 * from its resource names, so the name pattern deliberately does not match it, and its CloudFront
 * distribution, hosted zone, certificate and web ACL are GLOBAL resources that no
 * region check can ever see.
 */
describe("co-tenant global-resource scan (Phase 4B)", () => {
  it("refuses a template naming the co-tenant domain, which the name pattern does not match", () => {
    assert.equal(new RegExp(COTENANT.resourceNamePattern, "i").test(COTENANT.domain), false,
      "precondition: the original pattern must NOT match the co-tenant domain — that is why the second pattern exists");
    assert.throws(
      () => assertNoForbiddenReferences(assemblyNaming(COTENANT.domain)),
      new RegExp(COTENANT.domain.replace(/\./g, "\\.")),
      "a template naming the co-tenant's own domain must be refused",
    );
  });

  it("refuses a template naming any co-tenant global resource id", () => {
    for (const id of COTENANT_GLOBAL_RESOURCE_IDS) {
      assert.throws(
        () => assertNoForbiddenReferences(assemblyNaming(id)),
        new RegExp(id),
        `a template naming the co-tenant global resource ${id} must be refused`,
      );
    }
  });
});
