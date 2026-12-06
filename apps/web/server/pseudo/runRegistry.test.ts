/**
 * Pseudonym-run isolation tests: mappings are scoped to (tenant, user, run);
 * nothing rehydrates across runs, users, or tenants, and unknown tokens
 * never resolve.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AuthenticatedUser } from "../identity";
import { createPseudoRun, destroyPseudoRun, getPseudoRun, rehydrateForRun } from "./runRegistry";

const userA: AuthenticatedUser = { tenantId: "t1", userId: "u-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: "t1", userId: "u-b", sessionId: "s" };
const userOtherTenant: AuthenticatedUser = { tenantId: "t2", userId: "u-a", sessionId: "s" };

const alice = { name: "Alice Byrne", email: "alice@example.com" };
const bob = { name: "Bob Keane", email: "bob@example.com" };

describe("pseudonym run isolation", () => {
  it("concurrent A/B runs cannot resolve each other's placeholders", () => {
    const runA = createPseudoRun(userA);
    const runB = createPseudoRun(userB);
    const tokenA = runA.pseudo.tokenFor(alice); // PERSON_1 in run A
    const tokenB = runB.pseudo.tokenFor(bob);   // PERSON_1 in run B — same NAME, different mapping
    assert.equal(tokenA, tokenB); // token names collide by design...
    // ...but each run resolves ONLY its own person:
    assert.equal(rehydrateForRun(userA, runA.runId, `Say hi to ${tokenA}`), "Say hi to Alice Byrne");
    assert.equal(rehydrateForRun(userB, runB.runId, `Say hi to ${tokenB}`), "Say hi to Bob Keane");
    // B cannot use A's runId at all (ownership check):
    assert.equal(rehydrateForRun(userB, runA.runId, `Say hi to ${tokenA}`), `Say hi to ${tokenA}`);
  });

  it("unknown token does not rehydrate", () => {
    const run = createPseudoRun(userA);
    run.pseudo.tokenFor(alice);
    assert.equal(rehydrateForRun(userA, run.runId, "PERSON_99 owes money"), "PERSON_99 owes money");
  });

  it("a token from run 1 cannot be rehydrated in run 2 (same user)", () => {
    const run1 = createPseudoRun(userA);
    const token = run1.pseudo.tokenFor(alice);
    const run2 = createPseudoRun(userA);
    assert.equal(rehydrateForRun(userA, run2.runId, `Hi ${token}`), `Hi ${token}`); // unresolved
    // Greeting position rehydrates to the first name by design ("Hi Alice").
    assert.equal(rehydrateForRun(userA, run1.runId, `Hi ${token}`), "Hi Alice");
  });

  it("same placeholder name in separate tenants resolves only within its own run", () => {
    const runT1 = createPseudoRun(userA);
    const runT2 = createPseudoRun(userOtherTenant);
    const t1 = runT1.pseudo.tokenFor(alice);
    const t2 = runT2.pseudo.tokenFor(bob);
    assert.equal(t1, t2);
    assert.equal(rehydrateForRun(userOtherTenant, runT1.runId, t1), t1); // cross-tenant: nothing
    assert.equal(rehydrateForRun(userOtherTenant, runT2.runId, t2), "Bob Keane");
  });

  it("destroyed runs rehydrate nothing; foreign users cannot fetch a run object", () => {
    const run = createPseudoRun(userA);
    const token = run.pseudo.tokenFor(alice);
    assert.equal(getPseudoRun(userB, run.runId), null);
    destroyPseudoRun(userA, run.runId);
    assert.equal(getPseudoRun(userA, run.runId), null);
    assert.equal(rehydrateForRun(userA, run.runId, token), token);
  });
});
