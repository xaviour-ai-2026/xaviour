/**
 * Safety tests for mobile Situation actions: version binding (stale → 409), the authority boundary
 * (only projected actions run; anything else → 403/404), real undo, idempotent replay (a retried
 * tap never acts twice), the learn follow-up bound to the recorded verdict, Gmail writes refused
 * without a connected account, and per-user isolation (one user can never act on another's card).
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AuthenticatedUser } from "../identity";
import { _getSnapshotForTests, _setSnapshotForTests, getSnapshot } from "../pipeline/store";
import { projectSituations, publicId } from "./situations";
import { MobileActionError, performMobileAction, _resetMobileActionReplayForTests, type MobileActionContext } from "./situationActions";
import { NOW, connected, decision, handledNone, review, snapshot, waiting } from "./situationsFixtures";
import { idKeyFor } from "./situationsService";
import { injectKekForTests } from "../crypto";
import { randomBytes } from "node:crypto";

process.env.XAVIOUR_STATE = "json"; // no Postgres: in-memory pipeline state only
const alice: AuthenticatedUser = { tenantId: "t-mob-a", userId: "u-mob-a", sessionId: "s-a" };
const bob: AuthenticatedUser = { tenantId: "t-mob-b", userId: "u-mob-b", sessionId: "s-b" };

const keyOf = (user: AuthenticatedUser) => `${user.tenantId}:${user.userId}`;
/** The opaque id the phone would hold for a store record. */
const pid = (user: AuthenticatedUser, prefix: "t" | "d" | "w" | "l", raw: string) => publicId(keyOf(user), prefix, raw);

function contextFor(user: AuthenticatedUser, calls?: { n: number }): MobileActionContext {
  return {
    user, ctx: null, idKey: keyOf(user),
    project: async () => {
      if (calls) calls.n++;
      const snap = _getSnapshotForTests(user)!;
      return { snapshot: snap, projection: projectSituations({ snapshot: snap, connection: connected, tidyJob: null, draftFor: () => undefined, now: NOW, idKey: keyOf(user), handled: handledNone }) };
    },
  };
}
const versionOf = async (user: AuthenticatedUser, id: string) => {
  const { projection } = await contextFor(user).project();
  return projection.sections.flatMap((s) => s.situations).find((s) => s.situationId === id)!.version;
};
const rejects = (p: Promise<unknown>, status: number, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof MobileActionError && e.status === status && e.code === code);

async function seed(user: AuthenticatedUser) {
  await getSnapshot(user, null); // initialise the per-user env
  _setSnapshotForTests(user, snapshot({ decisions: [decision("d-1")], review: [review("r-1", { learnable: true })], waiting: [waiting("w-1")] }));
}

describe("mobile situation actions", () => {
  before(async () => { await seed(alice); await seed(bob); _resetMobileActionReplayForTests(); });

  it("refuses a stale version, an unknown Situation and an action it did not offer", async () => {
    const c = contextFor(alice);
    const d1 = pid(alice, "t", "d-1");
    await rejects(performMobileAction(c, d1, "choose:resolved", { version: "000000000000" }), 409, "stale");
    await rejects(performMobileAction(c, pid(alice, "t", "d-404"), "choose:resolved", { version: "x" }), 404, "gone");
    await rejects(performMobileAction(c, "t:d-1", "choose:resolved", { version: "x" }), 400, "invalid_request");
    const v = await versionOf(alice, d1);
    await rejects(performMobileAction(c, d1, "choose:ignored", { version: v }), 403, "not_offered");
    await rejects(performMobileAction(c, d1, "tidy_start", { version: v }), 403, "not_offered");
    await rejects(performMobileAction(c, d1, "DROP TABLE", { version: v }), 400, "invalid_request");
    assert.equal(_getSnapshotForTests(alice)!.decisions[0]!.state, "pending", "nothing changed");
  });

  it("performs a projected choice, returns a real undo and the refreshed projection", async () => {
    const c = contextFor(alice);
    const d1 = pid(alice, "t", "d-1");
    const r = await performMobileAction(c, d1, "choose:resolved", { version: await versionOf(alice, d1) });
    assert.equal(r.undo?.action.actionId, "undo:choose");
    assert.equal(r.undo?.situationId, d1, "the undo handle carries the opaque id");
    assert.equal(_getSnapshotForTests(alice)!.decisions.find((d) => d.decisionId === "d-1")!.state, "decided");
    assert.ok(!r.situations.sections[0]!.situations.some((s) => s.situationId === d1), "it left Today");
    await performMobileAction(c, d1, "undo:choose", {});
    assert.equal(_getSnapshotForTests(alice)!.decisions.find((d) => d.decisionId === "d-1")!.state, "pending");
  });

  it("replays a retried request instead of acting twice", async () => {
    const c = contextFor(alice);
    const d1 = pid(alice, "t", "d-1");
    const key = "retry-key-0001";
    const first = await performMobileAction(c, d1, "defer", { version: await versionOf(alice, d1), idempotencyKey: key });
    await performMobileAction(c, d1, "undo:defer", {});
    const again = await performMobileAction(c, d1, "defer", { version: "anything", idempotencyKey: key });
    assert.deepEqual([again.doneLabel, again.undo], [first.doneLabel, first.undo], "the same answer, replayed");
    assert.equal(_getSnapshotForTests(alice)!.decisions.find((d) => d.decisionId === "d-1")!.state, "pending", "not deferred a second time");
    await rejects(performMobileAction(c, d1, "choose:resolved", { version: "anything", idempotencyKey: key }), 409, "key_reused");
    // Same key, same action, different reviewed text is a different request — never a silent replay.
    await rejects(performMobileAction(c, d1, "defer", { version: "anything", idempotencyKey: key, input: { draftText: "edited" } }), 409, "key_reused");
  });

  it("the id key is a per-user secret: stable for one user, different across users", async () => {
    injectKekForTests(randomBytes(32));
    assert.equal(await idKeyFor(alice), await idKeyFor(alice));
    assert.notEqual(await idKeyFor(alice), await idKeyFor(bob));
    assert.ok(!(await idKeyFor(alice)).includes(alice.userId), "the user id is not readable from it");
  });

  it("a retry that arrives while the first attempt is still running waits for it instead of acting again", async () => {
    const calls = { n: 0 };
    const c = contextFor(alice, calls);
    const d1 = pid(alice, "t", "d-1");
    const version = await versionOf(alice, d1);
    const key = "inflight-key-0001";
    const [a, b] = await Promise.all([
      performMobileAction(c, d1, "defer", { version, idempotencyKey: key }),
      performMobileAction(c, d1, "defer", { version, idempotencyKey: key }),
    ]);
    assert.equal(a.doneLabel, b.doneLabel);
    // One run (1 read) + one refreshed projection per response (2) — a second run would add a read.
    assert.equal(calls.n, 3);
    await performMobileAction(c, d1, "undo:defer", {});
  });

  it("an answer hands back the learn confirmation; learning is bound to the recorded verdict", async () => {
    const c = contextFor(alice);
    const r1 = pid(alice, "d", "r-1");
    const r = await performMobileAction(c, r1, "answer:claim", { version: await versionOf(alice, r1) });
    assert.equal(r.followUp?.action.actionId, "learn:claim");
    assert.equal(r.followUp?.situationId, r1);
    assert.ok(r.followUp?.action.confirm, "learning is an explicit second confirmation");
    await rejects(performMobileAction(c, r1, "learn:skip", {}), 409, "stale");
  });

  it("a Gmail write needs a connected account", async () => {
    const c = contextFor(alice);
    const w1 = pid(alice, "w", "w-1");
    await rejects(performMobileAction(c, w1, "save_nudge", { version: await versionOf(alice, w1), input: { draftText: "Hi Jonas" } }), 409, "reconnect_required");
  });

  it("one user can never see or act on another user's Situations", async () => {
    _setSnapshotForTests(bob, snapshot({ decisions: [decision("d-bob")] }));
    const aliceView = JSON.stringify((await contextFor(alice).project()).projection);
    assert.ok(!aliceView.includes(pid(bob, "t", "d-bob")));
    // Bob's own id, replayed by Alice's session, resolves to nothing in Alice's state.
    await rejects(performMobileAction(contextFor(alice), pid(bob, "t", "d-bob"), "choose:resolved", { version: await versionOf(bob, pid(bob, "t", "d-bob")) }), 404, "gone");
    assert.equal(_getSnapshotForTests(bob)!.decisions[0]!.state, "pending");
  });
});
