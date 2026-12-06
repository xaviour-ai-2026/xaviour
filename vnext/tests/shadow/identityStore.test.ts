/**
 * vNext-local confirmed identity store (Phase 3A attention boundary): an address the user explicitly confirmed
 * survives a replay, because the store is read and seeded before any event on every run. Synthetic data only; the
 * store file lives in a temporary directory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evaluateFrozen } from "../../src/shadow/evaluate.ts";
import { IdentityStore } from "../../src/shadow/identityStore.ts";
import type { StoredEvent, StoredItems } from "../../src/shadow/store.ts";

const ACCOUNT = "acc-syn", SELF = "sam@syncorp.example", ALT = "sam.rivera@syncorp-other.example";
const SESSION = { tenantId: "t-syn", userId: "u-sam" };
const temp = () => mkdtempSync(path.join(tmpdir(), "vnext-identity-"));

test("3A identity store: only explicit confirmations, normalised, idempotent, revocable, and never silently empty", () => {
  const dir = temp();
  try {
    const store = new IdentityStore(path.join(dir, "ids.json"));
    assert.deepEqual(store.addresses(ACCOUNT), [], "no file is an empty store");
    assert.equal(store.confirm(ACCOUNT, `  ${ALT.toUpperCase()} `, { now: "2026-10-03T10:00:00.000Z" }), "added");
    assert.equal(store.confirm(ACCOUNT, ALT), "exists");
    assert.equal(store.confirm(ACCOUNT, SELF, { accountEmail: SELF }), "exists", "the account's own address is already the user");
    for (const bad of ["", "not an address", "a@b", "two@@x.example", "a b@x.example"]) assert.equal(store.confirm(ACCOUNT, bad), "refused", bad);
    assert.deepEqual(store.list(ACCOUNT), [{ address: ALT, confirmedBy: "user", confirmedAt: "2026-10-03T10:00:00.000Z" }]);
    assert.deepEqual(store.addresses("another-account"), [], "per account");
    // A second instance (a later run) reads what the first wrote.
    assert.deepEqual(new IdentityStore(store.file).addresses(ACCOUNT), [ALT]);
    assert.equal(store.revoke(ACCOUNT, ALT), "removed");
    assert.equal(store.revoke(ACCOUNT, ALT), "absent");
    assert.deepEqual(new IdentityStore(store.file).addresses(ACCOUNT), []);
    // The earlier file format is still read.
    writeFileSync(store.file, JSON.stringify({ [ACCOUNT]: [ALT] }));
    assert.deepEqual(store.list(ACCOUNT), [{ address: ALT, confirmedBy: "user", confirmedAt: null }]);
    assert.equal(store.confirm(ACCOUNT, "sam+press@syncorp.example", { now: "2026-10-03T11:00:00.000Z" }), "added");
    assert.deepEqual(JSON.parse(readFileSync(store.file, "utf8")).version, 1, "rewritten in the current format, keeping the earlier entry");
    assert.deepEqual(store.addresses(ACCOUNT), [ALT, "sam+press@syncorp.example"]);
    // A damaged file, or an entry that is not a user confirmation, is an error: never read as "no identities".
    writeFileSync(store.file, "{ not json");
    assert.throws(() => store.addresses(ACCOUNT));
    writeFileSync(store.file, JSON.stringify({ version: 1, accounts: { [ACCOUNT]: [{ address: ALT, confirmedBy: "model", confirmedAt: null }] } }));
    assert.throws(() => store.addresses(ACCOUNT), /not confirmed by the user/);
    writeFileSync(store.file, JSON.stringify({ version: 1, accounts: { [ACCOUNT]: "nope" } }));
    assert.throws(() => store.addresses(ACCOUNT));
    // First review, M5: a file with no accounts, an unknown version or a null entry is damaged, not empty.
    for (const bad of [{ version: 1 }, { version: 1, accounts: null }, { version: 1, accounts: [] }, { version: 2, accounts: {} }, { version: 1, accounts: { [ACCOUNT]: [null] } }, []]) {
      writeFileSync(store.file, JSON.stringify(bad));
      assert.throws(() => store.addresses(ACCOUNT), JSON.stringify(bad));
    }
    // An address that could never match a sender is refused rather than stored without effect; odd account ids are refused.
    writeFileSync(store.file, JSON.stringify({ version: 1, accounts: { [ACCOUNT]: [ALT, ALT.toUpperCase()] } }));
    assert.deepEqual(store.addresses(ACCOUNT), [ALT], "duplicates collapse");
    for (const odd of ["<a@b.co>", "a@b.co;x", "*@b.co", "Sam <a@b.co>"]) assert.equal(store.confirm(ACCOUNT, odd), "refused", odd);
    for (const id of ["__proto__", "", "a/b"]) { assert.equal(store.confirm(id, "x@y.example"), "refused", id); assert.deepEqual(store.addresses(id), [], id); }
    // Account ids that are also object property names are plain keys: empty until confirmed, no error.
    for (const id of ["constructor", "toString"]) assert.deepEqual(store.addresses(id), [], id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("3A identity store: a confirmed address survives replay; confirming never makes its mail quiet or the user's own words", async () => {
  const dir = temp();
  try {
    const store = new IdentityStore(path.join(dir, "ids.json"));
    // One stored message from the second address, read at baseline time as carrying a request.
    const events: StoredEvent[] = [{ id: "evt-1", dedupeKey: "d1", category: "human", deletedAt: null, event: { tenantId: SESSION.tenantId, userId: "", source: "gmail", type: "message.received",
      providerRef: { connector: "gmail", accountId: ACCOUNT, objectId: "o1", containerId: "th-o1", revision: "r1" }, occurredAt: "2026-10-01T08:00:00.000Z",
      meta: { author: ALT, participants: [ALT, "editor@dailypost.example"], title: "A new app for drivers", tokens: [], links: [], attachmentNames: [] } } }];
    const items: StoredItems[] = [{ eventId: "evt-1", revision: "r1", outcome: "ok", items: [{ id: "i1", tenantId: SESSION.tenantId, eventId: "evt-1", derivedBy: "comm.understand@1", confidence: 0.8, presence: "Post", kind: "ask", from: "party-2", to: "party-1", topics: [], what: "Meet for a demo", dueBasis: "none" }] }];
    const replay = () => evaluateFrozen({ session: SESSION, accountId: ACCOUNT, accountEmail: SELF, selfIdentities: store.addresses(ACCOUNT), now: "2026-10-01T09:00:00.000Z", events, items });
    // Before the user confirms it, the address is a stranger: its request is put to the user.
    const before = await replay();
    assert.deepEqual([before.situations[0]!.attention, before.situations[0]!.reason], ["needs_you", "OPEN_ASK"]);
    // Confirmed once; every later replay sees it without anything being passed in again.
    assert.equal(store.confirm(ACCOUNT, ALT), "added");
    for (const run of [await replay(), await replay()]) {
      assert.deepEqual([run.situations[0]!.attention, run.situations[0]!.reason], ["watching", "WAITING_ON_OTHER"]); // Phase 3G: confirmed outreach is the user's own
      assert.equal(run.canvas.status, "CLEAR", "followed, not in front of the user");
    }
    // Only a connected mailbox's Sent mail makes it the user's own words (hypothetical flag: no mailbox is connected here).
    const proven = await evaluateFrozen({ session: SESSION, accountId: ACCOUNT, accountEmail: SELF, selfIdentities: store.addresses(ACCOUNT), assumeSecondMailboxConnected: true, now: "2026-10-01T09:00:00.000Z", events, items });
    assert.deepEqual([proven.situations[0]!.attention, proven.situations[0]!.reason], ["watching", "WAITING_ON_OTHER"]);
    // Revoked: the next replay treats the address as a stranger again.
    store.revoke(ACCOUNT, ALT);
    assert.equal((await replay()).situations[0]!.attention, "needs_you");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
