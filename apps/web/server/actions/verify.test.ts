/**
 * Post-write verification: a success is "verified" only when live metadata shows every executed id in the
 * expected state (archive: out of INBOX with the Xaviour label; undo: back in INBOX without it); anything
 * else is ambiguous → UNKNOWN_NEEDS_RECONCILE; a failed re-read (after one retry) is "unverified", never
 * verified. Bounded: two read attempts, no loop.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GoogleAccountContext } from "../google/accountContext";
import type { ExecutionRecord } from "./repository";
import { verifyExecution, VERIFY_MAX_IDS, type VerifyDeps } from "./verify";

const user = { tenantId: "t", userId: "u", sessionId: "s" };
const ctx = { account: { id: "acc", email: "me@example.com" } } as unknown as GoogleAccountContext;
const exec = (type: "ARCHIVE_MESSAGE" | "UNARCHIVE_MESSAGE", ids: string[], extra: Partial<ExecutionRecord> = {}): ExecutionRecord => ({
  id: "exec-1", proposalId: "p-1", actionType: type, idempotencyKey: "k", state: "SUCCEEDED", result: { executedIds: ids }, errorClass: null,
  googleResourceRef: { labelId: "L-tidy", label: "Xaviour/Tidy-7d" }, reversalOf: null, reversedBy: null, attempts: 1, createdAt: "2026-10-06T00:00:00Z", completedAt: "2026-10-06T00:00:01Z",
  verification: null, verifiedAt: null, ...extra,
});

function deps(metadata: VerifyDeps["metadata"]) {
  const recorded: string[] = []; const reconcile: string[] = [];
  const d: VerifyDeps = {
    labelId: async () => "L-tidy", metadata, sleep: async () => {},
    record: async (_u, id, v) => { recorded.push(`${id}:${v}`); },
    markForReconcile: async (_u, id) => { reconcile.push(id); return true; },
  };
  return { d, recorded, reconcile };
}
const meta = (id: string, inInbox: boolean, labels: string[]) => ({ id, inInbox, labelIds: labels });

describe("post-write verification", () => {
  it("archive: every id out of INBOX and carrying the label → verified", async () => {
    const { d, recorded, reconcile } = deps(async (_c, ids) => ids.map((id) => meta(id, false, ["L-tidy"])));
    const r = await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a", "b"]), d);
    assert.equal(r?.verification, "verified");
    assert.deepEqual(recorded, ["exec-1:verified"]);
    assert.deepEqual(reconcile, []);
  });

  it("archive: an id still in INBOX, or without the label, is ambiguous → handed to reconcile, never claimed", async () => {
    const { d, recorded, reconcile } = deps(async () => [meta("a", false, ["L-tidy"]), meta("b", true, []), meta("c", false, [])]);
    const r = await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a", "b", "c"]), d);
    assert.equal(r?.verification, "ambiguous");
    assert.deepEqual(r?.applied, ["a"]);
    assert.deepEqual(r?.notApplied.sort(), ["b", "c"]);
    assert.deepEqual(recorded, ["exec-1:ambiguous"]);
    assert.deepEqual(reconcile, ["exec-1"]);
  });

  it("a message that vanished counts as missing → ambiguous (do not guess)", async () => {
    const { d } = deps(async () => [meta("a", false, ["L-tidy"])]);
    const r = await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a", "gone"]), d);
    assert.equal(r?.verification, "ambiguous");
    assert.deepEqual(r?.missing, ["gone"]);
  });

  it("undo: back in INBOX without the label → verified; label still on → ambiguous", async () => {
    const ok = deps(async (_c, ids) => ids.map((id) => meta(id, true, ["INBOX"])));
    assert.equal((await verifyExecution(user, ctx, exec("UNARCHIVE_MESSAGE", ["a"], { reversalOf: "orig" }), ok.d))?.verification, "verified");
    const bad = deps(async () => [meta("a", true, ["INBOX", "L-tidy"])]);
    assert.equal((await verifyExecution(user, ctx, exec("UNARCHIVE_MESSAGE", ["a"], { reversalOf: "orig" }), bad.d))?.verification, "ambiguous");
  });

  it("re-read failure: one retry, then unverified — never verified, never looping", async () => {
    let calls = 0;
    const { d, recorded, reconcile } = deps(async () => { calls++; throw new Error("quota"); });
    const r = await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a"]), d);
    assert.equal(r?.verification, "unverified");
    assert.equal(calls, 2);
    assert.deepEqual(recorded, ["exec-1:unverified"]);
    assert.deepEqual(reconcile, []);
  });

  it("transient failure then success on the retry → verified", async () => {
    let calls = 0;
    const { d } = deps(async (_c, ids) => { if (calls++ === 0) throw new Error("blip"); return ids.map((id) => meta(id, false, ["L-tidy"])); });
    assert.equal((await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a"]), d))?.verification, "verified");
  });

  it("only SUCCEEDED archive/unarchive executions are verifiable; an already verified one is not re-read", async () => {
    let calls = 0;
    const { d } = deps(async () => { calls++; return []; });
    assert.equal(await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a"], { state: "FAILED_RETRYABLE" }), d), null);
    assert.equal(await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a"], { actionType: "SEND_EMAIL" as never }), d), null);
    const again = await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", ["a"], { verification: "verified" }), d);
    assert.equal(again?.verification, "verified");
    assert.equal(calls, 0);
  });

  it("reads are bounded", async () => {
    let seen = 0;
    const { d } = deps(async (_c, ids) => { seen = ids.length; return ids.map((id) => meta(id, false, ["L-tidy"])); });
    await verifyExecution(user, ctx, exec("ARCHIVE_MESSAGE", Array.from({ length: VERIFY_MAX_IDS + 50 }, (_, i) => `m${i}`)), d);
    assert.equal(seen, VERIFY_MAX_IDS);
  });
});
