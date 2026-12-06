/**
 * Matter reconciliation pilot, application side (2026-11-12): who the switch is on for, and how the two clients word
 * the one new reason. The engine's behaviour is covered in vnext/tests/reconcile.test.ts.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { reconcileFor } from "./gate.ts";

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "vnext", "web");
const OWNER = { tenantId: "t-owner", userId: "u-owner" };

describe("reconcileFor: one named user, the same rule in every environment", () => {
  it("is off unless exactly this (tenant, user) pair is named", () => {
    assert.equal(reconcileFor(OWNER, {}), false);
    assert.equal(reconcileFor(OWNER, { XAVIOUR_VNEXT_RECONCILE_USER: "" }), false);
    assert.equal(reconcileFor(OWNER, { XAVIOUR_VNEXT_RECONCILE_USER: "t-owner:u-owner" }), true);
    assert.equal(reconcileFor(OWNER, { XAVIOUR_VNEXT_RECONCILE_USER: " t-owner:u-owner " }), true);
    assert.equal(reconcileFor({ tenantId: "t-owner", userId: "u-other" }, { XAVIOUR_VNEXT_RECONCILE_USER: "t-owner:u-owner" }), false);
    assert.equal(reconcileFor({ tenantId: "t-other", userId: "u-owner" }, { XAVIOUR_VNEXT_RECONCILE_USER: "t-owner:u-owner" }), false);
  });
  it("never widens: a list, a bare user id, a wildcard or 'true' is off for everyone", () => {
    for (const v of ["t-owner:u-owner,t-b:u-b", "u-owner", "*", "true", "t-owner:*", "t-owner:u-owner:extra"]) assert.equal(reconcileFor(OWNER, { XAVIOUR_VNEXT_RECONCILE_USER: v }), false, v);
  });
  it("production follows the same rule: off when unset, on for the one named pair only, never widened", () => {
    const prod = { XAVIOUR_ENV: "production" };
    const named = { ...prod, XAVIOUR_VNEXT_RECONCILE_USER: "t-owner:u-owner" };
    assert.equal(reconcileFor(OWNER, prod), false);
    assert.equal(reconcileFor(OWNER, named), true);
    assert.equal(reconcileFor({ tenantId: "t-owner", userId: "u-other" }, named), false);
    assert.equal(reconcileFor({ tenantId: "t-other", userId: "u-owner" }, named), false);
    for (const v of ["t-owner:u-owner,t-b:u-b", "*", "true", "t-owner:*"]) assert.equal(reconcileFor(OWNER, { ...prod, XAVIOUR_VNEXT_RECONCILE_USER: v }), false, v);
    assert.equal(reconcileFor(OWNER, { XAVIOUR_VNEXT_RECONCILE_USER: "t-owner:u-owner", XAVIOUR_ENV: "development" }), true);
  });
  it("every place that builds a user's engine asks the same function", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const f of ["stateData.ts", "data.ts", "ingest.ts"]) assert.match(readFileSync(path.join(dir, f), "utf8"), /reconcile: reconcileFor\(user\)/, f);
  });
});

describe("the delivery-failure reason reads plainly in both clients", () => {
  it("Dock: says what happened and what to do", () => {
    const mod = createRequire(import.meta.url)(path.join(WEB, "dock", "dock-brief.js"));
    const Br = mod.brief ? mod : (globalThis as unknown as { DockBrief: typeof mod }).DockBrief;
    const card = { candidateSection: "NOW", reasonCode: "DELIVERY_FAILED", party: { display: "hirecar.example" }, title: "Undeliverable: Question", dueAt: null, reason: "Your message was not delivered. Check the address and send it again.", freshness: { sourceState: "current", asOf: "2026-11-01T00:00:00Z" } };
    assert.deepEqual(Br.outcome(card), { owner: "you", text: "Your message did not arrive: check the address and send it again" });
    assert.equal(Br.headline(card), "Your message was not delivered");
  });
  it("web canvas: has its own line for the reason", () => {
    assert.match(readFileSync(path.join(WEB, "app.js"), "utf8"), /case 'DELIVERY_FAILED':r\.move='Your message did not arrive\./);
  });
});
