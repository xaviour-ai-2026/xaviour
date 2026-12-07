/**
 * Guard (security audit 2026-12-07): the legacy operator Tidy batch methods kept every user's prepared batch in one
 * shared file with no owner, so /api/data must never dispatch them again. This reads the route source: if someone
 * re-adds one of these method names as a case, the test fails and points here.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const route = readFileSync(join(process.cwd(), "app/api/data/route.ts"), "utf8");
const REMOVED = ["tidyPrepareBatch", "tidyPendingBatch", "tidyPrepareReceiptCanary", "tidyReconcile", "tidyPrepareScaleBatch", "tidyPrepareCanary"];

describe("/api/data legacy shared Tidy batch methods", () => {
  for (const name of REMOVED) {
    it(`does not dispatch ${name}`, () => assert.ok(!route.includes(`case "${name}"`), `${name} is back in /api/data`));
  }
  it("does not call the shared-file batch functions", () => assert.ok(!/\btidy\.(prepareBatch|getPendingBatch|prepareCanary|prepareReceiptCanary|prepareScaleBatch|reconcileExecuted)\(/.test(route)));
});
