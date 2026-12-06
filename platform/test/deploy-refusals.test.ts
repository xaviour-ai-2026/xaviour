/*
 * The failure paths, exercised end to end through the real entry point.
 *
 * config/guardrails.test.ts already tests the guard FUNCTIONS in isolation. That
 * proves the function refuses; it does not prove the app calls it. These tests go
 * through `synthesizePlatform` — the same function `cdk synth` runs — and assert
 * that a production synth aimed anywhere but eu-west-1 fails, rather than
 * emitting a deployable template with a warning nobody reads.
 *
 * Phase 4C narrowed this file to the REGION refusals. See the note at the end
 * for the three compute-stack refusals that were removed with their subject.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { COTENANT } from "../config/cotenant";
import { COTENANT_REGION, HOME_REGION } from "../config/guardrails";
import { synthesizeProdVariant } from "./synth";

describe("deploy refusals: region", () => {
  it("a production synth aimed at the co-tenant region fails, and says whose region it is", () => {
    assert.throws(
      () => synthesizeProdVariant({ region: COTENANT_REGION }),
      new RegExp(`FORBIDDEN[\\s\\S]*${COTENANT.name}`),
      "the message must identify the other workload, not merely refuse",
    );
  });

  it("a production synth aimed at any other region fails", () => {
    for (const region of ["us-east-1", "eu-central-1", "eu-west-2"]) {
      assert.throws(() => synthesizeProdVariant({ region }), /not permitted/, `${region} was accepted`);
    }
  });

  it("the same synth aimed at eu-west-1 succeeds, so the guard is not refusing everything", () => {
    assert.doesNotThrow(() => synthesizeProdVariant({ region: HOME_REGION }));
  });
});

/*
 * WHAT USED TO BE HERE, and why it is not.
 *
 * This file also asserted three compute-stack refusals: an ACM certificate from
 * the wrong region, `createDnsRecord` with no hosted zone id, and a mutable
 * image tag. Phase 4C removed the compute stack — the connected product has no
 * container artifact yet — so all three lost their subject. They are deleted
 * rather than skipped, because a skipped test reads as coverage.
 *
 * The guard FUNCTIONS survive and are still tested in isolation by
 * guardrails.test.ts: `assertCertificateUsableFrom` is exercised there and is
 * deliberately kept in config/guardrails.ts, uncalled, because Phase 5 wires the
 * ALB listener that needs it. When that lands, the end-to-end refusals belong
 * back here — testing that the app CALLS the guard, not merely that the guard
 * refuses.
 */

/*
 * Reused-network refusals: the injected subnet lists are the only thing
 * standing between the database and a public subnet, so malformed lists must
 * refuse the synth — not dedupe, not warn.
 */
import { resolvePlatformInputs } from "../config/environments";

/** Placeholder VPC id, built at run time so no id-shaped literal sits in source. */
const FAKE_VPC_ID = `vpc-${"1".repeat(8)}`;

const NETWORK_CONTEXT: Record<string, string> = {
  vpcId: FAKE_VPC_ID,
  vpcCidr: "172.31.0.0/16",
  publicSubnetIds: "subnet-pub-a,subnet-pub-b",
  dataSubnetIds: "subnet-data-a,subnet-data-b",
  albSecurityGroupId: `sg-${"1".repeat(8)}`,
};

const withNetwork = (overrides: Record<string, string>) => ({
  tryGetContext: (key: string) => ({ ...NETWORK_CONTEXT, ...overrides })[key],
});

describe("deploy refusals: reused network", () => {
  it("a well-formed network resolves (the guard is not refusing everything)", () => {
    const net = resolvePlatformInputs(withNetwork({})).network;
    assert.deepEqual(net?.dataSubnetIds, ["subnet-data-a", "subnet-data-b"]);
  });

  it("a public subnet id in the data list is refused — the database must never sit behind an internet route", () => {
    assert.throws(
      () => resolvePlatformInputs(withNetwork({ dataSubnetIds: "subnet-pub-a,subnet-data-b" })),
      /BOTH publicSubnetIds and dataSubnetIds[\s\S]*never hold the database/,
    );
  });

  it("full overlap (same lists twice) is refused, and the message names every offending subnet", () => {
    assert.throws(
      () => resolvePlatformInputs(withNetwork({ dataSubnetIds: NETWORK_CONTEXT.publicSubnetIds as string })),
      /subnet-pub-a, subnet-pub-b/,
    );
  });

  it("the same subnet listed twice is refused, not silently deduped", () => {
    assert.throws(
      () => resolvePlatformInputs(withNetwork({ dataSubnetIds: "subnet-data-a,subnet-data-a" })),
      /more than once/,
    );
    assert.throws(
      () => resolvePlatformInputs(withNetwork({ publicSubnetIds: "subnet-pub-a,subnet-pub-a" })),
      /more than once/,
    );
  });

  it("a partial network is still refused (the pre-existing all-or-nothing guard)", () => {
    assert.throws(
      () => resolvePlatformInputs({ tryGetContext: (key) => (key === "vpcId" ? FAKE_VPC_ID : undefined) }),
      /incomplete/,
    );
  });
});
