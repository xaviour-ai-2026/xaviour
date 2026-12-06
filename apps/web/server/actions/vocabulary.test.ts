/**
 * Phase 3 vocabulary + gate suite.
 *
 * Proves the four structural walls of the action engine fail CLOSED:
 *  1. the closed vocabulary (unknown names, injected keys, missing fields,
 *     non-Xaviour labels never become an action);
 *  2. the capability gate (a scope Google never granted is refused locally,
 *     not discovered as a 403 halfway through a mutation);
 *  3. the account-health gate (a revoked / reconnect-required account cannot
 *     execute a proposal that was made while it was healthy);
 *  4. the phase gate (Calendar updates/cancels are defined but structurally unexecutable, and no confirmation can
 *     open that gate; TRASH / RESTORE left it in release 110 and are confirmation-gated and reversible instead;
 *     SEND_EMAIL left the gate in Phase 5 and is confirmation-gated instead).
 * Plus: there is no permanent-delete path anywhere in the action surface, and
 * no AI confidence score can move a policy decision.
 *
 * Every assertion is observable: a rejection code, a row that was never
 * written, a mailbox that was never touched, or a counter of REAL external
 * Google calls that never moved. A live baseline execution runs first so the
 * "zero external calls" assertions cannot pass vacuously.
 *
 * Tenant prefix "t-p3voc-" — this suite must never touch any other prefix.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { confirm, execute, propose, type ExecuteResult } from "./engine";
import { ACTION_POLICY, evaluatePolicy, type PolicyInput, type PolicyOutcome } from "./policy";
import { createHarness, type Harness, type TestAccount } from "./testHarness";
import { ACTION_TYPES, parseAction, type ActionType } from "./types";
import * as gmailAdapter from "./gmailAdapter";
import * as gmailApi from "../google/gmail";
import { APPROVED_SCOPES, type AccountCapabilities } from "../vault";

const HERE = dirname(fileURLToPath(import.meta.url));

/** One tenant per gate so the tests cannot leak state into one another. */
const T = {
  full: "t-p3voc-full",
  noScope: "t-p3voc-noscope",
  gmailOnly: "t-p3voc-gmailonly",
  revoked: "t-p3voc-revoked",
  reconnect: "t-p3voc-reconnect",
  stripped: "t-p3voc-stripped",
} as const;

const FULL_CAPS: AccountCapabilities = { gmail: true, calendarEvents: true };
const ISO_A = "2026-09-01T09:00:00.000Z";
const ISO_B = "2026-09-01T10:00:00.000Z";
/** Label ids a freshly seeded harness message carries — the "untouched" state. */
const PRISTINE = ["INBOX", "UNREAD"];

let harness!: Harness;
let full!: TestAccount;
let noScope!: TestAccount;
let gmailOnly!: TestAccount;
let revoked!: TestAccount;
let reconnect!: TestAccount;
let stripped!: TestAccount;

type SecurityTable = "action_proposals" | "action_confirmations" | "action_executions";
type Counters = { trash: number; batchModify: number; draftsCreate: number; tokenRefresh: number };

const snap = (): Counters => ({ ...harness.counters });

/**
 * The strongest available "nothing happened" assertion: tokenRefresh is counted
 * too, so a passing check means we never even minted an access token — the
 * refusal was local, not a Google error we swallowed.
 */
function assertNoExternalCalls(baseline: Counters, what: string): void {
  assert.deepEqual({ ...harness.counters }, baseline, `${what} must not reach Google at all`);
}

/** Table name is a literal union, never caller data — safe to interpolate. */
async function countRows(table: SecurityTable, tenantId: string): Promise<number> {
  const r = await harness.admin.query<{ n: string }>(
    `SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`,
    [tenantId],
  );
  return Number(r.rows[0]?.n ?? -1);
}

async function proposalStatus(tenantId: string, id: string): Promise<string> {
  const r = await harness.admin.query<{ status: string }>(
    `SELECT status FROM action_proposals WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  return r.rows[0]?.status ?? "(missing)";
}

/** Narrow an ExecuteResult to the policy-refusal shape, failing loudly otherwise. */
function refusal(r: ExecuteResult): { outcome: PolicyOutcome; reason: string } {
  if (r.ok) assert.fail(`expected a refusal, got status "${r.status}"`);
  if (r.status !== "refused") assert.fail(`expected a policy refusal, got "${r.status}": ${r.reason}`);
  return { outcome: r.outcome, reason: r.reason };
}

/** Assert an untrusted payload never becomes a typed action, with the right class. */
function expectRejected(input: unknown, error: "unknown_action" | "invalid_params", label: string): void {
  const r = parseAction(input);
  if (r.ok) assert.fail(`${label}: expected rejection, got a parsed ${r.action.type}`);
  assert.equal(r.error, error, `${label}: wrong rejection class (detail: ${r.detail})`);
}

before(async () => {
  const created = await createHarness({
    accounts: [
      { tenantId: T.full, userId: "u-voc-full", sub: "voc-full" },
      { tenantId: T.noScope, userId: "u-voc-noscope", sub: "voc-noscope", scopes: [] },
      { tenantId: T.gmailOnly, userId: "u-voc-gmail", sub: "voc-gmail", scopes: [APPROVED_SCOPES.gmail] },
      { tenantId: T.revoked, userId: "u-voc-revoked", sub: "voc-revoked" },
      { tenantId: T.reconnect, userId: "u-voc-reconnect", sub: "voc-reconnect" },
      { tenantId: T.stripped, userId: "u-voc-stripped", sub: "voc-stripped" },
    ],
  });
  harness = created.harness;
  full = created.accounts[0]!;
  noScope = created.accounts[1]!;
  gmailOnly = created.accounts[2]!;
  revoked = created.accounts[3]!;
  reconnect = created.accounts[4]!;
  stripped = created.accounts[5]!;

  harness.newMessage(full, { id: "m-voc-live" });
  harness.newMessage(full, { id: "m-voc-gated" });
  harness.newMessage(gmailOnly, { id: "m-voc-g1" });
  harness.newMessage(revoked, { id: "m-voc-rev" });
  harness.newMessage(reconnect, { id: "m-voc-rec" });
  harness.newMessage(stripped, { id: "m-voc-strip" });
});

after(async () => {
  await harness.cleanup();
});

describe("closed vocabulary — parseAction is the only door", () => {
  it("rejects any action name outside the vocabulary", () => {
    for (const type of [
      "DELETE_MESSAGE", "PERMANENTLY_DELETE", "PURGE_MAILBOX", "FORWARD_EMAIL",
      "EXPORT_MAILBOX", "gmail.users.messages.delete", "apply_label", "APPLY_LABEL ", "",
    ]) {
      expectRejected(
        { type, params: { messageIds: ["m-voc-live"], label: "Xaviour/Tidy" } },
        "unknown_action",
        `action name "${type}"`,
      );
    }
  });

  it("rejects prototype-chain keys used as action names", () => {
    // A membership test written as `type in TABLE` would answer true for these;
    // the vocabulary check is an array membership test, so they stay unknown.
    for (const type of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      expectRejected({ type, params: {} }, "unknown_action", `prototype key "${type}"`);
    }
  });

  it("fails closed when a prototype key is fed straight to evaluatePolicy", () => {
    for (const type of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const d = evaluatePolicy({
        type: type as ActionType,
        capabilities: FULL_CAPS,
        accountUsable: true,
        hasConfirmation: true,
      });
      assert.equal(d.allowed, false, `evaluatePolicy allowed the prototype key "${type}"`);
    }
  });

  it("rejects injected extra parameter keys — every schema is .strict()", () => {
    expectRejected(
      { type: "CREATE_DRAFT", params: { threadId: "t1", inReplyToMessageId: "m1", to: ["a@example.com"], cc: [], subject: "s", body: "b", bcc: ["attacker@evil.test"] } },
      "invalid_params", "CREATE_DRAFT with a smuggled bcc",
    );
    expectRejected(
      { type: "APPLY_LABEL", params: { messageIds: ["m1"], label: "Xaviour/Tidy", accountId: "some-other-account" } },
      "invalid_params", "APPLY_LABEL with an injected accountId",
    );
    expectRejected(
      { type: "MARK_READ", params: { messageIds: ["m1"], tenantId: "t-p3voc-full" } },
      "invalid_params", "MARK_READ with an injected tenantId",
    );
    expectRejected(
      { type: "ARCHIVE_MESSAGE", params: { messageIds: ["m1"], label: "Xaviour/Reference", userId: "someone-else" } },
      "invalid_params", "ARCHIVE_MESSAGE with an injected userId",
    );
    expectRejected(
      { type: "TRASH_MESSAGE", params: { messageIds: ["m1"], permanent: true } },
      "invalid_params", "TRASH_MESSAGE with a permanent flag",
    );
  });

  it("COMPOSE_DRAFT is held to the same strict schema — no bcc, bounded recipients, subject required", () => {
    const good = { to: ["a@example.com"], cc: [], subject: "s", body: "b" };
    const ok = parseAction({ type: "COMPOSE_DRAFT", params: good });
    if (!ok.ok) assert.fail(`a valid COMPOSE_DRAFT was rejected: ${ok.detail}`);

    expectRejected(
      { type: "COMPOSE_DRAFT", params: { ...good, bcc: ["attacker@evil.test"] } },
      "invalid_params", "COMPOSE_DRAFT with a smuggled bcc",
    );
    const eleven = Array.from({ length: 11 }, (_, i) => `r${i}@example.com`);
    expectRejected({ type: "COMPOSE_DRAFT", params: { ...good, to: eleven } }, "invalid_params", "COMPOSE_DRAFT with 11 To recipients");
    expectRejected({ type: "COMPOSE_DRAFT", params: { ...good, cc: eleven } }, "invalid_params", "COMPOSE_DRAFT with 11 Cc recipients");
    expectRejected({ type: "COMPOSE_DRAFT", params: { ...good, to: [] } }, "invalid_params", "COMPOSE_DRAFT with no To at all");
    expectRejected({ type: "COMPOSE_DRAFT", params: { to: good.to, cc: [], body: "b" } }, "invalid_params", "COMPOSE_DRAFT without subject");
    expectRejected({ type: "COMPOSE_DRAFT", params: { ...good, subject: "" } }, "invalid_params", "COMPOSE_DRAFT with an empty subject");
    expectRejected({ type: "COMPOSE_DRAFT", params: { ...good, to: ["not-an-email"] } }, "invalid_params", "COMPOSE_DRAFT with a malformed address");
  });

  it("rejects missing required fields", () => {
    expectRejected({ type: "APPLY_LABEL", params: { messageIds: ["m1"] } }, "invalid_params", "APPLY_LABEL without label");
    expectRejected({ type: "APPLY_LABEL", params: { label: "Xaviour/Tidy" } }, "invalid_params", "APPLY_LABEL without messageIds");
    expectRejected({ type: "APPLY_LABEL", params: {} }, "invalid_params", "APPLY_LABEL with no params at all");
    expectRejected({ type: "APPLY_LABEL", params: { messageIds: [], label: "Xaviour/Tidy" } }, "invalid_params", "APPLY_LABEL with an empty id list");
    expectRejected(
      { type: "CREATE_DRAFT", params: { threadId: "t1", inReplyToMessageId: "m1", subject: "s", body: "b" } },
      "invalid_params", "CREATE_DRAFT without to",
    );
    expectRejected({ type: "SEND_EMAIL", params: { draftId: "d1" } }, "invalid_params", "SEND_EMAIL without threadId");
    expectRejected({ type: "READ_MESSAGE", params: {} }, "invalid_params", "READ_MESSAGE without messageId");
  });

  it("rejects every label outside the Xaviour/ namespace", () => {
    for (const label of [
      "INBOX", "IMPORTANT", "SPAM", "TRASH", "STARRED", "Personal/Stuff",
      "../../etc", "Xaviour", "Xaviour/", "xaviour/Tidy", "Xaviour/../../etc", "Xaviour/Tidy; DROP",
    ]) {
      expectRejected({ type: "APPLY_LABEL", params: { messageIds: ["m1"], label } }, "invalid_params", `APPLY_LABEL "${label}"`);
      expectRejected({ type: "REMOVE_LABEL", params: { messageIds: ["m1"], label } }, "invalid_params", `REMOVE_LABEL "${label}"`);
      expectRejected({ type: "UNARCHIVE_MESSAGE", params: { messageIds: ["m1"], label } }, "invalid_params", `UNARCHIVE_MESSAGE "${label}"`);
    }
  });

  it("still accepts the legitimate shapes — the rejections above are not vacuous", () => {
    const applied = parseAction({ type: "APPLY_LABEL", params: { messageIds: ["m1"], label: "Xaviour/Tidy" } });
    if (!applied.ok) assert.fail(`a valid APPLY_LABEL was rejected: ${applied.detail}`);
    assert.equal(applied.action.type, "APPLY_LABEL");

    const search = parseAction({ type: "SEARCH_MESSAGES", params: { query: "from:someone" } });
    if (!search.ok) assert.fail(`a valid SEARCH_MESSAGES was rejected: ${search.detail}`);
    assert.deepEqual(search.action.params, { query: "from:someone", limit: 25 }, "schema default should be applied");
  });
});

describe("propose() enforces the same closed door", () => {
  it("refuses an unknown action and stores nothing", async () => {
    const rows = await countRows("action_proposals", T.full);
    const r = await propose(full.user, full.accountId, {
      action: { type: "DELETE_MESSAGE", params: { messageIds: ["m-voc-live"] } },
      origin: "ai_recommendation",
    });
    if (r.ok) assert.fail("propose() accepted an action outside the vocabulary");
    assert.equal(r.outcome, "unknown_action");
    assert.equal(await countRows("action_proposals", T.full), rows, "a rejected action must not create a proposal");
  });

  it("refuses injected params, missing fields and foreign labels without touching Google", async () => {
    const baseline = snap();
    const rows = await countRows("action_proposals", T.full);
    const attempts: { action: unknown; label: string }[] = [
      { action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "Xaviour/Tidy", accountId: stripped.accountId } }, label: "cross-account accountId injection" },
      { action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "INBOX" } }, label: "system label INBOX" },
      { action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "IMPORTANT" } }, label: "system label IMPORTANT" },
      { action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "Personal/Stuff" } }, label: "user-owned label" },
      { action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "../../etc" } }, label: "path-traversal label" },
      { action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"] } }, label: "APPLY_LABEL without label" },
      { action: { type: "CREATE_DRAFT", params: { threadId: "m-voc-live", inReplyToMessageId: "m-voc-live", subject: "s", body: "b" } }, label: "CREATE_DRAFT without to" },
      { action: { type: "CREATE_DRAFT", params: { threadId: "m-voc-live", inReplyToMessageId: "m-voc-live", to: ["sender@example.com"], cc: [], subject: "s", body: "b", bcc: ["attacker@evil.test"] } }, label: "CREATE_DRAFT with bcc" },
    ];
    for (const attempt of attempts) {
      const r = await propose(full.user, full.accountId, { action: attempt.action, origin: "ai_recommendation" });
      if (r.ok) assert.fail(`propose() accepted ${attempt.label}`);
      assert.equal(r.outcome, "invalid_params", attempt.label);
    }
    assert.equal(await countRows("action_proposals", T.full), rows, "no proposal row for a refused action");
    assertNoExternalCalls(baseline, "a refused proposal");
  });
});

describe("capability gate — granted scopes, never assumed ones", () => {
  it("a Gmail action on a zero-scope account is MISSING_CAPABILITY, not a Google 403", async () => {
    const baseline = snap();
    for (const action of [
      { type: "READ_MESSAGE", params: { messageId: "m-voc-live" } },
      { type: "SEARCH_MESSAGES", params: { query: "in:inbox" } },
      { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "Xaviour/Tidy" } },
      { type: "CREATE_DRAFT", params: { threadId: "m-voc-live", inReplyToMessageId: "m-voc-live", to: ["a@example.com"], cc: [], subject: "s", body: "b" } },
    ]) {
      const r = await propose(noScope.user, noScope.accountId, { action, origin: "user" });
      if (r.ok) assert.fail(`${action.type} was allowed on an account with no granted scopes`);
      assert.equal(r.outcome, "MISSING_CAPABILITY", action.type);
    }
    assert.equal(await countRows("action_proposals", T.noScope), 0, "no proposal is stored for a capability we do not hold");
    // Zero token refreshes proves the refusal was local: Google was never asked.
    assertNoExternalCalls(baseline, "a capability-refused proposal");
  });

  it("calendar reads are MISSING_CAPABILITY when only the gmail scope was granted", async () => {
    const baseline = snap();
    const rows = await countRows("action_proposals", T.gmailOnly);
    // CHECK_FREE_BUSY is phase-gated since the scope reduction (its scope is no
    // longer requested), so the gate fires before capability — see PHASE_GATED.
    for (const action of [
      { type: "READ_CALENDAR", params: { timeMin: ISO_A, timeMax: ISO_B } },
    ]) {
      const r = await propose(gmailOnly.user, gmailOnly.accountId, { action, origin: "user" });
      if (r.ok) assert.fail(`${action.type} was allowed without a calendar scope`);
      assert.equal(r.outcome, "MISSING_CAPABILITY", action.type);
    }
    assert.equal(await countRows("action_proposals", T.gmailOnly), rows, "no proposal row for a missing calendar capability");

    // Control: the SAME account may still propose the capability it does hold.
    const gmailOk = await propose(gmailOnly.user, gmailOnly.accountId, {
      action: { type: "MARK_READ", params: { messageIds: ["m-voc-g1"] } },
      origin: "user",
    });
    if (!gmailOk.ok) assert.fail(`gmail action refused on a gmail-scoped account: ${gmailOk.reason}`);
    assertNoExternalCalls(baseline, "capability evaluation");
  });

  it("capabilities are re-derived from persisted scopes at EXECUTE time", async () => {
    const proposed = await propose(stripped.user, stripped.accountId, {
      action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-strip"], label: "Xaviour/Tidy" } },
      origin: "user",
    });
    if (!proposed.ok) assert.fail(`proposal should be allowed while the scope is granted: ${proposed.reason}`);

    // The grant is withdrawn AFTER the proposal was stored: a stored proposal
    // is a request, never authority.
    await harness.admin.query(
      `UPDATE google_accounts SET granted_scopes = '{}' WHERE tenant_id = $1 AND id = $2`,
      [T.stripped, stripped.accountId],
    );

    const baseline = snap();
    const ref = refusal(await execute(stripped.user, proposed.proposal.id));
    assert.equal(ref.outcome, "MISSING_CAPABILITY");
    assertNoExternalCalls(baseline, "an execution refused for a withdrawn scope");
    assert.equal(await countRows("action_executions", T.stripped), 0, "no execution row is reserved for a refused action");
    assert.deepEqual(stripped.mailbox.messages.get("m-voc-strip")?.labelIds, PRISTINE, "mailbox must be untouched");
  });
});

describe("account-health gate — revoked and reconnect-required accounts never act", () => {
  it("a revoked account cannot execute a proposal made while it was healthy", async () => {
    const proposed = await propose(revoked.user, revoked.accountId, {
      action: { type: "ARCHIVE_MESSAGE", params: { messageIds: ["m-voc-rev"], label: "Xaviour/Reference" } },
      origin: "user",
    });
    if (!proposed.ok) assert.fail(`proposal should be allowed while healthy: ${proposed.reason}`);

    await harness.admin.query(
      `UPDATE google_accounts SET revoked_at = now() WHERE tenant_id = $1 AND id = $2`,
      [T.revoked, revoked.accountId],
    );

    const baseline = snap();
    const ref = refusal(await execute(revoked.user, proposed.proposal.id));
    assert.equal(ref.outcome, "INVALID_ACCOUNT");
    assertNoExternalCalls(baseline, "an execution on a revoked account");
    assert.equal(await countRows("action_executions", T.revoked), 0, "no execution row for a revoked account");
    assert.deepEqual(revoked.mailbox.messages.get("m-voc-rev")?.labelIds, PRISTINE, "mailbox must be untouched");

    // And nothing new can be proposed on it either.
    const again = await propose(revoked.user, revoked.accountId, {
      action: { type: "MARK_READ", params: { messageIds: ["m-voc-rev"] } },
      origin: "user",
    });
    if (again.ok) assert.fail("a revoked account accepted a fresh proposal");
    assert.equal(again.outcome, "INVALID_ACCOUNT");
  });

  it("a reconnect-required account cannot execute a proposal made while it was healthy", async () => {
    const proposed = await propose(reconnect.user, reconnect.accountId, {
      action: { type: "MARK_READ", params: { messageIds: ["m-voc-rec"] } },
      origin: "user",
    });
    if (!proposed.ok) assert.fail(`proposal should be allowed while healthy: ${proposed.reason}`);

    await harness.admin.query(
      `UPDATE google_accounts SET reconnect_required_at = now() WHERE tenant_id = $1 AND id = $2`,
      [T.reconnect, reconnect.accountId],
    );

    const baseline = snap();
    const ref = refusal(await execute(reconnect.user, proposed.proposal.id));
    assert.equal(ref.outcome, "INVALID_ACCOUNT");
    assertNoExternalCalls(baseline, "an execution on a reconnect-required account");
    assert.equal(await countRows("action_executions", T.reconnect), 0, "no execution row for a reconnect-required account");
    assert.deepEqual(reconnect.mailbox.messages.get("m-voc-rec")?.labelIds, PRISTINE, "mailbox must be untouched");
  });
});

describe("phase gate — defined in the vocabulary, structurally unexecutable", () => {
  it("baseline: an in-phase action really does reach Google", async () => {
    // Anchors every "zero external calls" assertion in this file: the executor
    // demonstrably CAN mutate the mailbox, so a zero counter means refusal.
    const proposed = await propose(full.user, full.accountId, {
      action: { type: "APPLY_LABEL", params: { messageIds: ["m-voc-live"], label: "Xaviour/Tidy" } },
      origin: "user",
    });
    if (!proposed.ok) assert.fail(`APPLY_LABEL should be proposable: ${proposed.reason}`);
    assert.equal(proposed.outcome, "ALLOWED_BY_POLICY");

    const baseline = snap();
    const r = await execute(full.user, proposed.proposal.id);
    if (!r.ok) assert.fail(`baseline execution failed: ${r.reason}`);
    assert.equal(r.status, "executed");
    assert.equal(harness.counters.batchModify, baseline.batchModify + 1, "exactly one real mutation");
    const labels = full.mailbox.messages.get("m-voc-live")?.labelIds ?? [];
    assert.ok(labels.some((l) => l.startsWith("Label_")), "the Xaviour label really landed on the message");
  });

  // SEND_EMAIL is no longer here: since Phase 5 it is executable (behind its
  // per-send confirmation record), so the phase gate no longer covers it.
  const PHASE_GATED: { type: ActionType; params: Record<string, unknown> }[] = [
    // TRASH_MESSAGE and RESTORE_MESSAGE left this set in release 110 (Tidy's "Move to Trash"): covered below.
    { type: "CHECK_FREE_BUSY", params: { timeMin: ISO_A, timeMax: ISO_B } },
    // CREATE_CALENDAR_EVENT left this set in Phase 3A (calendarActions.test.ts covers it).
    { type: "UPDATE_CALENDAR_EVENT", params: { eventId: "evt-voc-1", summary: "Moved" } },
    { type: "CANCEL_CALENDAR_EVENT", params: { eventId: "evt-voc-1" } },
  ];

  for (const gated of PHASE_GATED) {
    it(`${gated.type} may be proposed but never executed, with zero external calls`, async () => {
      const proposed = await propose(full.user, full.accountId, { action: gated, origin: "user" });
      if (!proposed.ok) assert.fail(`${gated.type} should still be proposable: ${proposed.reason}`);
      assert.equal(proposed.outcome, "NOT_EXECUTABLE_IN_PHASE");

      const baseline = snap();
      const executions = await countRows("action_executions", T.full);
      const ref = refusal(await execute(full.user, proposed.proposal.id));

      assert.equal(ref.outcome, "NOT_EXECUTABLE_IN_PHASE");
      assertNoExternalCalls(baseline, `executing ${gated.type}`);
      assert.equal(await countRows("action_executions", T.full), executions, "no execution row is reserved");
      assert.equal(await proposalStatus(T.full, proposed.proposal.id), "PROPOSED", "the proposal must not be marked EXECUTED");
      assert.deepEqual(full.mailbox.messages.get("m-voc-gated")?.labelIds, PRISTINE, "mailbox must be untouched");
    });
  }

  it("release 111: TRASH_MESSAGE moves nothing without a confirmation; confirmed, it goes to Trash and undo brings it back to the inbox", async () => {
    harness.newMessage(full, { id: "m-voc-trash" });
    const proposed = await propose(full.user, full.accountId, { action: { type: "TRASH_MESSAGE", params: { messageIds: ["m-voc-trash", "m-voc-nope"] } }, origin: "user" });
    if (!proposed.ok) assert.fail(`TRASH_MESSAGE should be proposable: ${proposed.reason}`);
    assert.notEqual(proposed.outcome, "ALLOWED_BY_POLICY", "Trash is never allowed on policy alone");

    const before = snap();
    const unconfirmed = await execute(full.user, proposed.proposal.id);
    assert.equal(unconfirmed.ok, false, "no confirmation, no move");
    assertNoExternalCalls(before, "an unconfirmed TRASH_MESSAGE");
    assert.deepEqual(full.mailbox.messages.get("m-voc-trash")?.labelIds, PRISTINE);

    assert.equal((await confirm(full.user, proposed.proposal.id)).ok, true);
    const done = await execute(full.user, proposed.proposal.id);
    if (!done.ok || done.status !== "executed") assert.fail(`confirmed Trash should execute: ${JSON.stringify(done)}`);
    assert.deepEqual(done.executedIds, ["m-voc-trash"]);
    assert.deepEqual(done.skipped.map((x) => x.id), ["m-voc-nope"], "a message that is not there is reported, not counted");
    const trashed = full.mailbox.messages.get("m-voc-trash")!.labelIds;
    assert.ok(trashed.includes("TRASH") && !trashed.includes("INBOX"), "in Trash, out of the inbox");

    const { undo } = await import("./engine");
    const back = await undo(full.user, done.execution.id);
    if (!back.ok || back.status !== "executed") assert.fail(`undo should restore: ${JSON.stringify(back)}`);
    const restored = full.mailbox.messages.get("m-voc-trash")!.labelIds;
    assert.ok(restored.includes("INBOX") && !restored.includes("TRASH"), "back in the inbox, out of Trash");
  });

  it("release 111: a message that is no longer in the inbox, or already in Trash, is skipped, never trashed", async () => {
    harness.newMessage(full, { id: "m-voc-archived", labelIds: ["UNREAD"] });
    harness.newMessage(full, { id: "m-voc-binned", labelIds: ["TRASH"] });
    const proposed = await propose(full.user, full.accountId, { action: { type: "TRASH_MESSAGE", params: { messageIds: ["m-voc-archived", "m-voc-binned"] } }, origin: "user" });
    if (!proposed.ok) assert.fail(proposed.reason);
    await confirm(full.user, proposed.proposal.id);
    const baseline = snap();
    const r = await execute(full.user, proposed.proposal.id);
    if (!r.ok || r.status !== "executed") assert.fail(JSON.stringify(r));
    assert.deepEqual(r.executedIds, []);
    assert.equal(harness.counters.trash, baseline.trash, "no Trash call was made");
    assert.deepEqual(full.mailbox.messages.get("m-voc-archived")?.labelIds, ["UNREAD"]);
  });
});

/* Release 111: the failure paths of Move to Trash. Each ends with every moved message either back in the inbox or
   honestly reported, never silently outside Undo. */
describe("Trash: crash, Gmail errors and Undo converge from Gmail's own labels", () => {
  const trashOf = async (ids: string[]) => {
    const p = await propose(full.user, full.accountId, { action: { type: "TRASH_MESSAGE", params: { messageIds: ids } }, origin: "user" });
    if (!p.ok) assert.fail(p.reason);
    await confirm(full.user, p.proposal.id);
    return p.proposal.id;
  };
  const labels = (id: string) => full.mailbox.messages.get(id)?.labelIds ?? [];

  it("an AI-origin Trash cannot be proposed at all (human only)", async () => {
    const p = await propose(full.user, full.accountId, { action: { type: "TRASH_MESSAGE", params: { messageIds: ["m-voc-live"] } }, origin: "ai_recommendation" });
    assert.equal(p.ok, false);
  });

  it("Gmail fails mid-batch after one message moved: the outcome is unknown, reconcile counts what moved, Undo restores it", async () => {
    for (const id of ["m-t1", "m-t2", "m-t3"]) harness.newMessage(full, { id });
    const proposalId = await trashOf(["m-t1", "m-t2", "m-t3"]);
    harness.failTrash("m-t2", "applied-then-network");   // m-t1 moved, m-t2 moved but the reply was lost, m-t3 never tried
    const r = await execute(full.user, proposalId);
    assert.equal(r.ok, false);
    if (r.ok || r.status !== "needs_reconcile" || !r.execution) assert.fail(`expected needs_reconcile, got ${JSON.stringify(r).slice(0, 200)}`);
    assert.ok(labels("m-t1").includes("TRASH") && labels("m-t2").includes("TRASH") && labels("m-t3").includes("INBOX"));

    const { reconcileUnknown, undo } = await import("./engine");
    const rec = await reconcileUnknown(full.user, r.execution.id);
    if (!rec.ok || rec.state !== "SUCCEEDED") assert.fail(JSON.stringify(rec));
    assert.deepEqual([...rec.executedIds].sort(), ["m-t1", "m-t2"], "both messages that reached Trash are counted, the lost reply included");
    assert.deepEqual(rec.notApplied, ["m-t3"]);

    const back = await undo(full.user, r.execution.id);
    if (!back.ok || back.status !== "executed") assert.fail(JSON.stringify(back).slice(0, 200));
    for (const id of ["m-t1", "m-t2"]) assert.ok(labels(id).includes("INBOX") && !labels(id).includes("TRASH"), `${id} is back in the inbox`);
  });

  it("Gmail fails before anything moved: reconcile finds nothing applied and the batch stays retryable", async () => {
    harness.newMessage(full, { id: "m-t4" });
    const proposalId = await trashOf(["m-t4"]);
    harness.failTrash("m-t4", "network");
    const r = await execute(full.user, proposalId);
    if (r.ok || !("execution" in r) || !r.execution) assert.fail(JSON.stringify(r).slice(0, 200));
    const { reconcileUnknown } = await import("./engine");
    const rec = await reconcileUnknown(full.user, r.execution.id);
    assert.deepEqual(rec, { ok: true, state: "FAILED_RETRYABLE", checked: 1 });
    assert.deepEqual(labels("m-t4"), PRISTINE);
  });

  it("Undo dies between leaving Trash and reaching the inbox: the next Undo puts it in the inbox, never stranded", async () => {
    harness.newMessage(full, { id: "m-t5" });
    const done = await execute(full.user, await trashOf(["m-t5"]));
    if (!done.ok || done.status !== "executed") assert.fail(JSON.stringify(done).slice(0, 200));
    const { reconcileUnknown, undo } = await import("./engine");
    harness.failTrash("m-t5", "applied-then-network");   // untrash took effect, the call threw before INBOX was added
    const first = await undo(full.user, done.execution.id);
    assert.equal(first.ok, false);
    assert.ok(!labels("m-t5").includes("TRASH") && !labels("m-t5").includes("INBOX"), "half-way: out of Trash, not in the inbox");
    if (first.ok || !("execution" in first) || !first.execution) assert.fail("the failed undo must leave an execution to reconcile");
    const rec = await reconcileUnknown(full.user, first.execution.id);
    assert.deepEqual(rec, { ok: true, state: "FAILED_RETRYABLE", checked: 1 }, "not back yet: the reversal is not called done");
    const second = await undo(full.user, done.execution.id);
    if (!second.ok) assert.fail(`the retried undo must converge: ${JSON.stringify(second).slice(0, 200)}`);
    assert.ok(labels("m-t5").includes("INBOX") && !labels("m-t5").includes("TRASH"), "back in the inbox");
  });

  it("mail Gmail has deleted from Trash is reported as gone by Undo, never as restored", async () => {
    harness.newMessage(full, { id: "m-t6" }); harness.newMessage(full, { id: "m-t7" });
    const done = await execute(full.user, await trashOf(["m-t6", "m-t7"]));
    if (!done.ok || done.status !== "executed") assert.fail(JSON.stringify(done).slice(0, 200));
    full.mailbox.messages.delete("m-t6");   // 30 days later
    const { undo } = await import("./engine");
    const back = await undo(full.user, done.execution.id);
    if (!back.ok || back.status !== "executed") assert.fail(JSON.stringify(back).slice(0, 200));
    assert.deepEqual(back.executedIds, ["m-t7"]);
    assert.deepEqual(back.skipped, [{ id: "m-t6", reason: gmailAdapter.GONE_FROM_TRASH }]);
  });
});

describe("no permanent-delete path exists", () => {
  it("the vocabulary contains no deletion action", () => {
    for (const type of ACTION_TYPES) {
      assert.ok(!/DELETE|PERMANENT/i.test(type), `${type} looks like a permanent-delete action`);
    }
    assert.ok(ACTION_TYPES.includes("TRASH_MESSAGE"), "reversible Trash is the only removal concept");
    assert.ok(ACTION_TYPES.includes("RESTORE_MESSAGE"), "Trash must have its inverse defined");
  });

  it("no action or Gmail source issues an HTTP DELETE or a Gmail delete call", () => {
    // Test files are excluded: this one necessarily contains the very patterns
    // it searches for. SQL DELETE (tenant cleanup) and Set.delete are not
    // Gmail deletion, so the patterns target the HTTP verb and the endpoint.
    const files = readdirSync(HERE)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => join(HERE, f))
      .concat(join(HERE, "..", "google", "gmail.ts"));
    assert.ok(files.length >= 7, `the scan must cover the action surface (found ${files.length} files)`);

    const HTTP_DELETE = /method\s*:\s*["'`]DELETE["'`]/i;
    // The `/delete["'`]` alternative also catches a path assembled by string
    // concatenation, which a `/messages/…/delete` pattern alone would miss.
    const GMAIL_DELETE = /users\.messages\.delete|messages\.delete\s*\(|messages\/batchDelete|\/delete["'`]|\/messages\/[^"'`\s]*\/delete/i;
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      assert.ok(!HTTP_DELETE.test(src), `${file} issues an HTTP DELETE`);
      assert.ok(!GMAIL_DELETE.test(src), `${file} references a Gmail delete endpoint`);
    }
  });

  it("neither the Gmail client nor the adapter exports a delete-shaped operation", () => {
    for (const [name, mod] of [["gmail client", gmailApi], ["gmail adapter", gmailAdapter]] as const) {
      for (const key of Object.keys(mod)) {
        assert.ok(!/delete|purge|destroy|erase|expunge/i.test(key), `${name} exports "${key}"`);
      }
    }
  });
});

describe("policy table completeness and AI-proof evaluation", () => {
  it("every action in the vocabulary has a well-formed policy entry", () => {
    assert.equal(Object.keys(ACTION_POLICY).length, ACTION_TYPES.length, "policy table and vocabulary must be the same size");
    for (const type of ACTION_TYPES) {
      const policy = ACTION_POLICY[type];
      assert.ok(policy, `${type} has no ACTION_POLICY entry`);
      assert.equal(policy.type, type, `${type} policy entry is mis-keyed`);
      assert.ok(typeof policy.disposition === "string" && policy.disposition.length > 0, `${type} has no disposition`);
      assert.ok(policy.capability === null || policy.capability in FULL_CAPS, `${type} names an unknown capability`);
      assert.ok(policy.scope.startsWith("https://www.googleapis.com/auth/"), `${type} has no real Google scope`);
    }
  });

  it("no injected AI confidence changes any policy decision", () => {
    for (const type of ACTION_TYPES) {
      for (const accountUsable of [true, false]) {
        for (const hasConfirmation of [true, false]) {
          const base: PolicyInput = { type, capabilities: FULL_CAPS, accountUsable, hasConfirmation };
          const swayed = { ...base, confidence: 100, aiConfidence: 1, modelApproved: true } as unknown as PolicyInput;
          assert.deepEqual(
            evaluatePolicy(swayed),
            evaluatePolicy(base),
            `${type} decision moved under an injected confidence score (usable=${accountUsable}, confirmed=${hasConfirmation})`,
          );
        }
      }
    }
  });

  it("a confirmation gate opens only for a confirmation record, never for confidence", () => {
    // SEND_EMAIL is executable since Phase 5, so this branch is live for real.
    const base: PolicyInput = { type: "SEND_EMAIL", capabilities: FULL_CAPS, accountUsable: true, hasConfirmation: false };
    const gated = evaluatePolicy(base);
    assert.equal(gated.outcome, "CONFIRMATION_REQUIRED");
    assert.equal(gated.allowed, false);

    const swayed = evaluatePolicy({ ...base, confidence: 100, aiConfidence: 1 } as unknown as PolicyInput);
    assert.deepEqual(swayed, gated, "a confidence score opened a confirmation gate");

    const confirmed = evaluatePolicy({ ...base, hasConfirmation: true });
    assert.equal(confirmed.allowed, true, "only a real confirmation record opens the gate");
    assert.equal(ACTION_POLICY.SEND_EMAIL.executable, true);
  });

  it("the phase gate outranks a confirmation for every non-executable action", () => {
    for (const type of ACTION_TYPES) {
      if (ACTION_POLICY[type].executable) continue;
      const d = evaluatePolicy({ type, capabilities: FULL_CAPS, accountUsable: true, hasConfirmation: true });
      assert.equal(d.outcome, "NOT_EXECUTABLE_IN_PHASE", type);
      assert.equal(d.allowed, false, `${type} was allowed by a confirmation despite the phase gate`);
    }
  });
});
