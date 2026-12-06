/**
 * Phase 3 Gmail action behaviour, end to end through the REAL engine
 * (propose → execute → undo), the real local Postgres, and the harness's fake
 * Google whose mailbox is keyed by access token.
 *
 * Every test asserts an OBSERVABLE property rather than an internal call: what
 * the mailbox actually looks like afterwards, what the engine reported as
 * executed vs skipped, how many REAL external mutating calls were made, and
 * what the durable execution row does — and does not — contain.
 *
 * Tenant prefix for this suite: "t-p3gmail". Never touch another prefix.
 * Run: node --import ./scripts/register-ts.mjs --test server/actions/gmailActions.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { actionRepository, confirm, dailySendCap, execute, propose, undo, type ExecuteResult } from "./engine";
import { countRecentOutbound, listFollowExecutions } from "./repository";
import { dropDraftBody } from "./draftContent";
import { createHarness, type FakeMessage, type Harness, type TestAccount } from "./testHarness";

const TENANT_A = "t-p3gmail-a";
const TENANT_B = "t-p3gmail-b";

let harness: Harness;
/** The account under test. */
let A: TestAccount;
/** A second, unrelated account — used to prove cross-account resources do not resolve. */
let B: TestAccount;

interface ActionInput {
  type: string;
  params: Record<string, unknown>;
}

/** Propose an action for `acc`, asserting the proposal itself was accepted. */
async function proposeOk(acc: TestAccount, action: ActionInput): Promise<string> {
  const proposed = await propose(acc.user, acc.accountId, { action, origin: "user" });
  if (!proposed.ok) assert.fail(`propose refused ${action.type}: ${proposed.outcome} — ${proposed.reason}`);
  return proposed.proposal.id;
}

/** Propose then execute — the ordinary path a user request takes. */
async function run(acc: TestAccount, action: ActionInput): Promise<{ proposalId: string; res: ExecuteResult }> {
  const proposalId = await proposeOk(acc, action);
  return { proposalId, res: await execute(acc.user, proposalId) };
}

/** Narrow an ExecuteResult to the succeeded shape, failing loudly otherwise. */
function executed(res: ExecuteResult): { executionId: string; executedIds: string[]; skipped: { id: string; reason: string }[] } {
  if (!res.ok || res.status !== "executed") {
    assert.fail(`expected an executed result, got ${JSON.stringify(res)}`);
  }
  return { executionId: res.execution.id, executedIds: res.executedIds, skipped: res.skipped };
}

function message(acc: TestAccount, id: string): FakeMessage {
  const m = acc.mailbox.messages.get(id);
  assert.ok(m, `message ${id} is missing from the fake mailbox`);
  return m;
}

/** Gmail label id the fake minted for a Xaviour label name (proves it was created). */
function labelId(acc: TestAccount, name: string): string {
  const id = acc.mailbox.labels.get(name);
  assert.ok(id, `label ${name} was never created in this mailbox`);
  return id;
}

const hasLabel = (acc: TestAccount, msgId: string, label: string) => message(acc, msgId).labelIds.includes(label);
/** Snapshot of REAL external call counts, so a test can prove "no call happened". */
const counts = () => ({ ...harness.counters });
const sortById = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));

before(async () => {
  const created = await createHarness({
    accounts: [
      { tenantId: TENANT_A, userId: "u-p3gmail-a", sub: "p3gmail-a" },
      { tenantId: TENANT_B, userId: "u-p3gmail-b", sub: "p3gmail-b" },
    ],
  });
  harness = created.harness;
  A = created.accounts[0]!;
  B = created.accounts[1]!;
});

after(async () => {
  await harness.cleanup();
});

describe("label mutations touch exactly the requested messages", () => {
  it("APPLY_LABEL labels only the requested ids, leaving every other message alone", async () => {
    harness.newMessage(A, { id: "lbl-1" });
    harness.newMessage(A, { id: "lbl-2" });
    harness.newMessage(A, { id: "lbl-3" });

    const { res } = await run(A, { type: "APPLY_LABEL", params: { messageIds: ["lbl-1", "lbl-2"], label: "Xaviour/Filed" } });
    const out = executed(res);

    assert.deepEqual([...out.executedIds].sort(), ["lbl-1", "lbl-2"]);
    assert.deepEqual(out.skipped, []);
    const filed = labelId(A, "Xaviour/Filed");
    assert.ok(hasLabel(A, "lbl-1", filed));
    assert.ok(hasLabel(A, "lbl-2", filed));
    // The blast radius is the requested id list and nothing wider.
    assert.equal(hasLabel(A, "lbl-3", filed), false);
  });

  it("REMOVE_LABEL takes the label off only the requested id", async () => {
    const filed = labelId(A, "Xaviour/Filed");
    const { res } = await run(A, { type: "REMOVE_LABEL", params: { messageIds: ["lbl-1"], label: "Xaviour/Filed" } });
    const out = executed(res);

    assert.deepEqual(out.executedIds, ["lbl-1"]);
    assert.equal(hasLabel(A, "lbl-1", filed), false);
    assert.ok(hasLabel(A, "lbl-2", filed), "the untouched message keeps its label");
  });

  it("ARCHIVE_MESSAGE removes INBOX and applies the Xaviour label in one write", async () => {
    harness.newMessage(A, { id: "arc-1", labelIds: ["INBOX", "UNREAD", "CATEGORY_UPDATES"] });

    const { res } = await run(A, { type: "ARCHIVE_MESSAGE", params: { messageIds: ["arc-1"], label: "Xaviour/Reference" } });
    const out = executed(res);

    assert.deepEqual(out.executedIds, ["arc-1"]);
    const ref = labelId(A, "Xaviour/Reference");
    assert.equal(hasLabel(A, "arc-1", "INBOX"), false, "archive must remove INBOX");
    assert.ok(hasLabel(A, "arc-1", ref), "archive must apply the Xaviour label");
    // Nothing else about the message is rewritten — no deletion, no lost labels.
    assert.ok(hasLabel(A, "arc-1", "UNREAD"));
    assert.ok(hasLabel(A, "arc-1", "CATEGORY_UPDATES"));
  });

  it("MARK_READ removes UNREAD and MARK_UNREAD puts it back", async () => {
    harness.newMessage(A, { id: "read-1", labelIds: ["INBOX", "UNREAD"] });

    const read = executed((await run(A, { type: "MARK_READ", params: { messageIds: ["read-1"] } })).res);
    assert.deepEqual(read.executedIds, ["read-1"]);
    assert.equal(hasLabel(A, "read-1", "UNREAD"), false);
    assert.ok(hasLabel(A, "read-1", "INBOX"), "marking read must not archive");

    const unread = executed((await run(A, { type: "MARK_UNREAD", params: { messageIds: ["read-1"] } })).res);
    assert.deepEqual(unread.executedIds, ["read-1"]);
    assert.ok(hasLabel(A, "read-1", "UNREAD"));
  });
});

describe("preconditions are re-checked against live Gmail, never assumed", () => {
  it("re-applying a label already present is reported skipped and makes NO external mutating call", async () => {
    harness.newMessage(A, { id: "idem-1" });
    executed((await run(A, { type: "APPLY_LABEL", params: { messageIds: ["idem-1"], label: "Xaviour/Idem" } })).res);
    const idem = labelId(A, "Xaviour/Idem");
    assert.ok(hasLabel(A, "idem-1", idem));

    const before = counts();
    const out = executed((await run(A, { type: "APPLY_LABEL", params: { messageIds: ["idem-1"], label: "Xaviour/Idem" } })).res);

    assert.deepEqual(out.executedIds, []);
    assert.deepEqual(out.skipped, [{ id: "idem-1", reason: "label already applied" }]);
    assert.equal(harness.counters.batchModify, before.batchModify, "a no-op must not reach Gmail's mutating endpoint");
    assert.ok(hasLabel(A, "idem-1", idem), "state is unchanged, not re-written");
  });

  it("a message archived AFTER the proposal was made is skipped, not archived again", async () => {
    harness.newMessage(A, { id: "stale-1", labelIds: ["INBOX", "UNREAD"] });
    const proposalId = await proposeOk(A, {
      type: "ARCHIVE_MESSAGE",
      params: { messageIds: ["stale-1"], label: "Xaviour/Stale" },
    });

    // The world moves between propose and execute: the user archived it elsewhere.
    message(A, "stale-1").labelIds = ["UNREAD"];
    const before = counts();

    const out = executed(await execute(A.user, proposalId));

    assert.deepEqual(out.executedIds, []);
    assert.deepEqual(out.skipped, [{ id: "stale-1", reason: "already archived (stale precondition)" }]);
    assert.equal(harness.counters.batchModify, before.batchModify, "a stale precondition must not produce a write");
    // The proposal's label is never applied to a message the engine did not act on.
    assert.deepEqual(message(A, "stale-1").labelIds, ["UNREAD"]);
  });

  it("a mixed batch executes only the actionable id and reports the other two accurately", async () => {
    harness.newMessage(A, { id: "mix-archived", labelIds: ["UNREAD"] });           // already archived
    harness.newMessage(A, { id: "mix-live", labelIds: ["INBOX", "UNREAD"] });      // actionable
    const before = counts();

    const out = executed(
      (
        await run(A, {
          type: "ARCHIVE_MESSAGE",
          params: { messageIds: ["mix-archived", "mix-ghost", "mix-live"], label: "Xaviour/Mixed" },
        })
      ).res,
    );

    assert.deepEqual(out.executedIds, ["mix-live"]);
    assert.deepEqual(sortById(out.skipped), [
      { id: "mix-archived", reason: "already archived (stale precondition)" },
      { id: "mix-ghost", reason: "not found in this mailbox" },
    ]);
    // Exactly one batch write, and only the actionable message changed.
    assert.equal(harness.counters.batchModify, before.batchModify + 1);
    const mixed = labelId(A, "Xaviour/Mixed");
    assert.deepEqual(message(A, "mix-archived").labelIds, ["UNREAD"]);
    assert.equal(hasLabel(A, "mix-live", "INBOX"), false);
    assert.ok(hasLabel(A, "mix-live", mixed));
    assert.equal(A.mailbox.messages.has("mix-ghost"), false, "a non-existent id is never created");
  });
});

describe("undo returns the mailbox to its exact prior state, once", () => {
  it("undoing an archive restores INBOX and removes the Xaviour label; a second undo is refused", async () => {
    harness.newMessage(A, { id: "undo-1", labelIds: ["INBOX", "UNREAD"] });
    const out = executed(
      (await run(A, { type: "ARCHIVE_MESSAGE", params: { messageIds: ["undo-1"], label: "Xaviour/Undone" } })).res,
    );
    const undone = labelId(A, "Xaviour/Undone");
    assert.equal(hasLabel(A, "undo-1", "INBOX"), false);
    assert.ok(hasLabel(A, "undo-1", undone));

    const reversal = await undo(A.user, out.executionId);
    const rev = executed(reversal);
    assert.deepEqual(rev.executedIds, ["undo-1"]);
    assert.ok(hasLabel(A, "undo-1", "INBOX"), "undo must put the message back in the inbox");
    assert.equal(hasLabel(A, "undo-1", undone), false, "undo must take the Xaviour label back off");
    assert.ok(hasLabel(A, "undo-1", "UNREAD"), "unrelated labels survive the reversal");

    const second = await undo(A.user, out.executionId);
    assert.equal(second.ok, false);
    assert.equal(second.status, "refused");
    if (second.ok || second.status !== "refused") assert.fail("second undo should have been refused");
    assert.equal(second.outcome, "ALREADY_EXECUTED");
    // And the refusal is not a silent second reversal: state is still restored, once.
    assert.ok(hasLabel(A, "undo-1", "INBOX"));
    assert.equal(hasLabel(A, "undo-1", undone), false);
  });

  it("an execution whose Google outcome is unknown cannot be undone", async () => {
    harness.newMessage(A, { id: "unk-1", labelIds: ["INBOX", "UNREAD"] });
    const proposalId = await proposeOk(A, {
      type: "APPLY_LABEL",
      params: { messageIds: ["unk-1"], label: "Xaviour/Unknown" },
    });
    harness.failNextMutation("network"); // the write leaves, the outcome never comes back

    const res = await execute(A.user, proposalId);
    assert.equal(res.ok, false);
    assert.equal(res.status, "needs_reconcile");

    const rows = await actionRepository.listExecutionsForProposal(A.user, proposalId);
    assert.equal(rows.length, 1);
    const stuck = rows[0]!;
    assert.equal(stuck.state, "UNKNOWN_NEEDS_RECONCILE");

    const refused = await undo(A.user, stuck.id);
    assert.equal(refused.ok, false);
    if (refused.ok || refused.status !== "refused") assert.fail("undo of a non-SUCCEEDED execution should be refused");
    assert.equal(refused.outcome, "STALE_RESOURCE");
    // Undoing a write of unknown outcome would itself be a blind write — none happened.
    assert.equal(hasLabel(A, "unk-1", labelId(A, "Xaviour/Unknown")), false);
  });
});

describe("Gmail follow-through: the stored record is enough to undo a finished card exactly (vnext/gmailFollow.ts)", () => {
  it("lists the unreversed steps of one card's LATEST close, for its own user only; reversing them restores inbox and unread", async () => {
    const CARD = "0b0e6f6e-1111-4222-8333-444455556666", OTHER = "0b0e6f6e-1111-4222-8333-444455556667";
    for (const id of ["fol-1", "fol-2", "fol-3"]) harness.newMessage(A, { id, labelIds: ["INBOX", "UNREAD"] });
    const step = async (card: string, at: number, type: string, ids: string[]) => {
      const params = type === "MARK_READ" ? { messageIds: ids } : { messageIds: ids, label: "Xaviour/Done" };
      const res = await execute(A.user, await proposeOk(A, { type, params }), { idempotencyKey: `vnext:follow:${card}:${at}:${type}` });
      assert.ok(res.ok, `${type} was accepted`);
      return res.ok && res.status === "executed" ? res.execution.id : "";
    };
    // Monday: the card is finished and never undone. Tuesday: new mail (fol-3) reopened it and it is finished again.
    await step(CARD, 1000, "ARCHIVE_MESSAGE", ["fol-1"]); await step(CARD, 1000, "MARK_READ", ["fol-1"]);
    const archived = await step(CARD, 2000, "ARCHIVE_MESSAGE", ["fol-1", "fol-3"]), read = await step(CARD, 2000, "MARK_READ", ["fol-1", "fol-3"]);
    await step(OTHER, 3000, "ARCHIVE_MESSAGE", ["fol-2"]);   // another card
    assert.deepEqual(await listFollowExecutions(A.user, CARD), [archived, read], "only the latest close, oldest step first; the other card is not listed");
    assert.deepEqual(await listFollowExecutions(B.user, CARD), [], "another user never sees these records");
    for (const bad of ["sit-41", `${CARD}:%`, "%", ""]) assert.deepEqual(await listFollowExecutions(A.user, bad), [], `"${bad}" is not a durable card key and matches nothing`);
    // What gmailFollow does on Undo after a restart: reverse the listed steps, newest first.
    for (const id of (await listFollowExecutions(A.user, CARD)).reverse()) executed(await undo(A.user, id));
    assert.ok(hasLabel(A, "fol-3", "INBOX") && hasLabel(A, "fol-3", "UNREAD"), "Tuesday's mail is back in the inbox and unread again");
    assert.ok(!hasLabel(A, "fol-1", "INBOX") && !hasLabel(A, "fol-1", "UNREAD"), "Monday's mail, closed earlier and never undone, stays archived and read");
    assert.deepEqual(await listFollowExecutions(A.user, CARD), [], "nothing is left to undo twice: Monday's close is not the latest");
    // A later close that changes nothing is still the latest: Undo then has nothing to reverse, and Monday stays put.
    await step(CARD, 4000, "MARK_READ", ["fol-1"]);
    assert.ok((await listFollowExecutions(A.user, CARD)).length === 0 && !hasLabel(A, "fol-2", "INBOX"), "and the other card's mail stays archived");
  });
});

describe("CREATE_DRAFT is bound to a thread this account actually owns", () => {
  /** A two-participant, two-message thread in account A. */
  function seedThreadA(): void {
    harness.newMessage(A, { id: "d-1", threadId: "th-p3gmail-a", from: "sender@example.com", to: [A.email], subject: "Quote request" });
    harness.newMessage(A, { id: "d-2", threadId: "th-p3gmail-a", from: A.email, to: ["sender@example.com"], subject: "Re: Quote request" });
  }

  it("drafts a reply to the thread's participants and keeps addresses out of the execution row", async () => {
    seedThreadA();
    const beforeDrafts = A.mailbox.drafts.length;

    const out = executed(
      (
        await run(A, {
          type: "CREATE_DRAFT",
          params: {
            threadId: "th-p3gmail-a",
            inReplyToMessageId: "d-2",
            to: ["sender@example.com"],
            cc: [],
            subject: "Re: Quote request",
            body: "Sending the quote tomorrow.",
          },
        })
      ).res,
    );

    assert.equal(A.mailbox.drafts.length, beforeDrafts + 1, "exactly one draft is created");
    const draft = A.mailbox.drafts[A.mailbox.drafts.length - 1]!;
    assert.deepEqual(out.executedIds, [draft.id]);
    assert.equal(draft.threadId, "th-p3gmail-a");

    const raw = Buffer.from(draft.raw, "base64url").toString("utf8");
    assert.match(raw, /^To: sender@example\.com$/m);
    assert.match(raw, /^In-Reply-To: <d-2@mail\.test>$/m, "the reply is threaded to the anchor message");

    // The durable ledger records counts and ids only — recipient PII never lands there.
    const row = await harness.admin.query(
      `SELECT result, google_resource_ref FROM action_executions WHERE id = $1`,
      [out.executionId],
    );
    assert.equal(row.rows.length, 1);
    const persisted = JSON.stringify({ result: row.rows[0].result, ref: row.rows[0].google_resource_ref });
    assert.equal(persisted.includes("@"), false, `execution row must not carry an email address: ${persisted}`);
    assert.equal(row.rows[0].google_resource_ref.toCount, 1);
    assert.equal(row.rows[0].google_resource_ref.ccCount, 0);
  });

  it("a thread that exists only in ANOTHER account is refused INVALID_RESOURCE with no draft created", async () => {
    harness.newMessage(B, { id: "b-1", threadId: "th-p3gmail-b", from: "sender@example.com", to: [B.email] });
    const beforeA = A.mailbox.drafts.length;
    const beforeB = B.mailbox.drafts.length;
    const before = counts();

    const { res } = await run(A, {
      type: "CREATE_DRAFT",
      params: {
        threadId: "th-p3gmail-b",
        inReplyToMessageId: "b-1",
        to: ["sender@example.com"],
        cc: [],
        subject: "Re: yours",
        body: "Not my thread.",
      },
    });

    assert.equal(res.ok, false);
    if (res.ok || res.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(res)}`);
    assert.equal(res.outcome, "INVALID_RESOURCE");
    assert.equal(A.mailbox.drafts.length, beforeA, "no draft in the acting account");
    assert.equal(B.mailbox.drafts.length, beforeB, "and certainly none in the victim account");
    assert.equal(harness.counters.draftsCreate, before.draftsCreate, "no drafts.create call was made at all");
  });

  it("a reply target from a different thread is refused INVALID_RESOURCE", async () => {
    seedThreadA();
    harness.newMessage(A, { id: "d-other", threadId: "th-p3gmail-other", from: "sender@example.com", to: [A.email] });
    const beforeDrafts = A.mailbox.drafts.length;
    const before = counts();

    const { res } = await run(A, {
      type: "CREATE_DRAFT",
      params: {
        threadId: "th-p3gmail-a",
        inReplyToMessageId: "d-other",
        to: ["sender@example.com"],
        cc: [],
        subject: "Re: Quote request",
        body: "Anchored to the wrong thread.",
      },
    });

    assert.equal(res.ok, false);
    if (res.ok || res.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(res)}`);
    assert.equal(res.outcome, "INVALID_RESOURCE");
    assert.equal(A.mailbox.drafts.length, beforeDrafts);
    assert.equal(harness.counters.draftsCreate, before.draftsCreate);
  });
});

describe("COMPOSE_DRAFT saves exactly what the user typed, as a new-thread draft", () => {
  it("propose + execute lands one draft with the typed To/Cc/Subject and a Gmail-assigned threadId", async () => {
    const beforeDrafts = A.mailbox.drafts.length;
    const body = "Hello from the composer.";
    const proposalId = await proposeOk(A, {
      type: "COMPOSE_DRAFT",
      params: { to: ["new-peer@example.com"], cc: ["cc-peer@example.com"], subject: "Intro", body },
    });
    // clientBody rides along as the composer would send it; the engine only
    // needs it when the ephemeral store missed (different task), and only
    // accepts it because it hashes to what the proposal recorded.
    const out = executed(await execute(A.user, proposalId, { clientBody: body }));

    assert.equal(A.mailbox.drafts.length, beforeDrafts + 1, "exactly one draft is created");
    const draft = A.mailbox.drafts[A.mailbox.drafts.length - 1]!;
    assert.deepEqual(out.executedIds, [draft.id]);
    assert.equal(draft.to, "new-peer@example.com");
    assert.equal(draft.cc, "cc-peer@example.com");
    assert.equal(draft.subject, "Intro");
    // A manual compose has no thread of its own — Gmail (and the fake) mints one.
    assert.equal(draft.threadId, `thr-${draft.id}`);
  });
});

describe("SEND_EMAIL sends the reviewed draft exactly once", () => {
  /** Compose a fresh draft through the engine and return its Gmail identity. */
  async function composeDraft(subject: string): Promise<{ draftId: string; threadId: string }> {
    const proposalId = await proposeOk(A, {
      type: "COMPOSE_DRAFT",
      params: { to: ["send-peer@example.com"], cc: [], subject, body: "The reviewed content." },
    });
    executed(await execute(A.user, proposalId));
    const draft = A.mailbox.drafts[A.mailbox.drafts.length - 1]!;
    return { draftId: draft.id, threadId: draft.threadId };
  }

  it("draft → propose → confirm → execute: one drafts.send, the draft leaves Drafts, a replay cannot re-send", async () => {
    const { draftId, threadId } = await composeDraft("Send me");
    const before = counts();

    const proposalId = await proposeOk(A, { type: "SEND_EMAIL", params: { draftId, threadId } });
    const confirmed = await confirm(A.user, proposalId);
    assert.equal(confirmed.ok, true);
    const res = await execute(A.user, proposalId);
    executed(res);

    assert.equal(harness.counters.draftsSend, before.draftsSend + 1, "exactly one real send call");
    assert.equal(A.mailbox.sent.filter((s) => s.draftId === draftId).length, 1, "the send is recorded once");
    assert.equal(A.mailbox.drafts.some((d) => d.id === draftId), false, "a sent draft is gone from Drafts");

    // One authorization, one send. A bare replay hits the policy gate first:
    // the single-use confirmation is spent, so it is refused fail-closed…
    const bare = await execute(A.user, proposalId);
    assert.equal(bare.ok, false);
    if (bare.ok || bare.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(bare)}`);
    assert.equal(bare.outcome, "CONFIRMATION_REQUIRED");

    // …and a second confirmation cannot be minted for it either: engine.confirm
    // refuses an EXECUTED proposal, so already_executed is the reservation's
    // backstop, never a door a replay actually needs.
    const reconfirmed = await confirm(A.user, proposalId);
    assert.equal(reconfirmed.ok, false);
    assert.equal(harness.counters.draftsSend, before.draftsSend + 1, "a replay must not send again");
    assert.equal(A.mailbox.sent.filter((s) => s.draftId === draftId).length, 1);
  });

  it("a send whose outcome is unknown lands in needs_reconcile and is never blindly re-sent", async () => {
    const { draftId, threadId } = await composeDraft("Unknown outcome");
    const proposalId = await proposeOk(A, { type: "SEND_EMAIL", params: { draftId, threadId } });
    const confirmed = await confirm(A.user, proposalId);
    assert.equal(confirmed.ok, true);

    const before = counts();
    // The fake re-mints draft ids after a send, so "nothing was sent" is
    // asserted as an unchanged sent-list LENGTH, not an id lookup.
    const sentBefore = A.mailbox.sent.length;
    harness.failNextMutation("network"); // throws AFTER onMutationStart: outcome unknown
    const res = await execute(A.user, proposalId);
    assert.equal(res.ok, false);
    assert.equal(res.status, "needs_reconcile");
    assert.equal(harness.counters.draftsSend, before.draftsSend + 1, "the failed attempt did reach Google once");
    assert.equal(A.mailbox.sent.length, sentBefore, "nothing was recorded as sent");
    assert.equal(A.mailbox.drafts.some((d) => d.id === draftId), true, "the draft is still in Drafts");

    // An irreversible action of unknown outcome must never be repeated on
    // faith. The first attempt SPENT the single-use confirmation, so the retry
    // is refused at the policy gate (CONFIRMATION_REQUIRED) before it can even
    // reach the reservation's needs_reconcile answer — either way, no re-send.
    const retry = await execute(A.user, proposalId);
    assert.equal(retry.ok, false);
    if (retry.ok) assert.fail("unreachable");
    assert.ok(
      retry.status === "needs_reconcile" || (retry.status === "refused" && retry.outcome === "CONFIRMATION_REQUIRED"),
      `a retry must be blocked, got ${JSON.stringify(retry)}`,
    );
    assert.equal(harness.counters.draftsSend, before.draftsSend + 1, "the retry must be refused, not re-sent");
    assert.equal(A.mailbox.sent.length, sentBefore);

    // The durable ledger still says "reconcile me" — the unknown outcome is
    // recorded, not papered over by the policy refusal.
    const rows = await actionRepository.listExecutionsForProposal(A.user, proposalId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, "UNKNOWN_NEEDS_RECONCILE");
  });

  it("dev fault send_outcome_lost: Gmail sends once, the engine records unknown, and a retry never sends again", async () => {
    const { draftId, threadId } = await composeDraft("Sent, answer lost");
    const proposalId = await proposeOk(A, { type: "SEND_EMAIL", params: { draftId, threadId } });
    assert.equal((await confirm(A.user, proposalId)).ok, true);
    const before = counts(), sentBefore = A.mailbox.sent.length;
    process.env.XAVIOUR_DEV_FAULT = "send_outcome_lost";
    let res: ExecuteResult;
    try { res = await execute(A.user, proposalId); } finally { delete process.env.XAVIOUR_DEV_FAULT; }
    assert.equal(res.ok, false);
    if (res.ok) assert.fail("unreachable");
    assert.equal(res.status, "needs_reconcile");
    assert.equal(A.mailbox.sent.length, sentBefore + 1, "the email really left, once");
    const retry = await execute(A.user, proposalId);
    assert.equal(retry.ok, false);
    assert.equal(harness.counters.draftsSend, before.draftsSend + 1, "no second send");
    assert.equal(A.mailbox.sent.length, sentBefore + 1);
    const rows = await actionRepository.listExecutionsForProposal(A.user, proposalId);
    assert.equal(rows[0]!.state, "UNKNOWN_NEEDS_RECONCILE");
  });
});

describe("cross-task draft-body recovery is hash-bound", () => {
  const BODY = "The exact words the user typed in the composer.";

  it("after the ephemeral body is lost, the exact original body re-supplied by the client succeeds", async () => {
    const beforeDrafts = A.mailbox.drafts.length;
    const proposalId = await proposeOk(A, {
      type: "COMPOSE_DRAFT",
      params: { to: ["hash-peer@example.com"], cc: [], subject: "Hash match", body: BODY },
    });
    // Simulate propose and execute landing on different ECS tasks: the
    // per-process ephemeral store no longer holds the body.
    dropDraftBody(A.user, proposalId);

    executed(await execute(A.user, proposalId, { clientBody: BODY }));
    assert.equal(A.mailbox.drafts.length, beforeDrafts + 1);
    const draft = A.mailbox.drafts[A.mailbox.drafts.length - 1]!;
    assert.equal(draft.subject, "Hash match");
    const raw = Buffer.from(draft.raw, "base64url").toString("utf8");
    const decodedBody = Buffer.from(raw.split("\r\n\r\n")[1] ?? "", "base64").toString("utf8");
    assert.equal(decodedBody, BODY, "the draft holds exactly the content the proposal recorded");
  });

  it("a TAMPERED clientBody is refused STALE_RESOURCE and creates nothing", async () => {
    const beforeDrafts = A.mailbox.drafts.length;
    const before = counts();
    const proposalId = await proposeOk(A, {
      type: "COMPOSE_DRAFT",
      params: { to: ["hash-peer@example.com"], cc: [], subject: "Hash mismatch", body: BODY },
    });
    dropDraftBody(A.user, proposalId);

    const res = await execute(A.user, proposalId, { clientBody: `${BODY} …plus words nobody reviewed.` });
    assert.equal(res.ok, false);
    if (res.ok || res.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(res)}`);
    assert.equal(res.outcome, "STALE_RESOURCE");
    assert.match(res.reason, /Draft content expired/);
    assert.equal(A.mailbox.drafts.length, beforeDrafts, "no draft may be created from drifted content");
    assert.equal(harness.counters.draftsCreate, before.draftsCreate, "no drafts.create call was made");
  });
});

describe("development test scope (devFault.devScope): an e2e run cannot reach beyond what was authorised", () => {
  const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    Object.assign(process.env, vars);
    try { return await fn(); } finally { for (const k of Object.keys(vars)) delete process.env[k]; }
  };

  it("XAVIOUR_DEV_MAILBOX_SCOPE_LABEL: only messages carrying the scope label are archived; the rest are kept back", async () => {
    A.mailbox.labels.set("SCOPE_SEED", "Label_scope");
    harness.newMessage(A, { id: "scope-in", labelIds: ["INBOX", "Label_scope"] });
    harness.newMessage(A, { id: "scope-out", labelIds: ["INBOX"] });
    const { res } = await withEnv({ XAVIOUR_DEV_MAILBOX_SCOPE_LABEL: "SCOPE_SEED" }, () =>
      run(A, { type: "ARCHIVE_MESSAGE", params: { messageIds: ["scope-in", "scope-out"], label: "Xaviour/Tidy-7d" } }));
    const out = executed(res);
    assert.deepEqual(out.executedIds, ["scope-in"]);
    assert.deepEqual(out.skipped, [{ id: "scope-out", reason: "outside the authorised test scope" }]);
    assert.ok(message(A, "scope-out").labelIds.includes("INBOX"), "real mail stays in the inbox");
  });

  it("an unknown scope label moves nothing", async () => {
    harness.newMessage(A, { id: "scope-none", labelIds: ["INBOX"] });
    const { res } = await withEnv({ XAVIOUR_DEV_MAILBOX_SCOPE_LABEL: "NO_SUCH_LABEL" }, () =>
      run(A, { type: "ARCHIVE_MESSAGE", params: { messageIds: ["scope-none"], label: "Xaviour/Tidy-7d" } }));
    assert.deepEqual(executed(res).executedIds, []);
    assert.ok(message(A, "scope-none").labelIds.includes("INBOX"));
  });

  it("XAVIOUR_DEV_ALLOWED_RECIPIENTS: a draft to anyone else is refused before Gmail sends", async () => {
    const proposalId = await proposeOk(A, { type: "COMPOSE_DRAFT", params: { to: ["outsider@example.com"], cc: [], subject: "Scope", body: "Not for them." } });
    executed(await execute(A.user, proposalId));
    const draft = A.mailbox.drafts[A.mailbox.drafts.length - 1]!;
    const sendId = await proposeOk(A, { type: "SEND_EMAIL", params: { draftId: draft.id, threadId: draft.threadId } });
    assert.equal((await confirm(A.user, sendId)).ok, true);
    const before = counts();
    const res = await withEnv({ XAVIOUR_DEV_ALLOWED_RECIPIENTS: "controlled@example.com" }, () => execute(A.user, sendId));
    assert.equal(res.ok, false);
    assert.equal(harness.counters.draftsSend, before.draftsSend, "Gmail was never asked to send");
  });
});

describe("the daily outbound ceiling (XAVIOUR_DAILY_SEND_CAP) holds on every send", () => {
  const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    Object.assign(process.env, vars);
    try { return await fn(); } finally { for (const k of Object.keys(vars)) delete process.env[k]; }
  };

  /** A confirmed, ready-to-execute SEND_EMAIL for a fresh draft. */
  async function confirmedSend(subject: string): Promise<string> {
    const draftProposal = await proposeOk(A, { type: "COMPOSE_DRAFT", params: { to: ["cap-peer@example.com"], cc: [], subject, body: "Capped." } });
    executed(await execute(A.user, draftProposal));
    const draft = A.mailbox.drafts[A.mailbox.drafts.length - 1]!;
    const sendId = await proposeOk(A, { type: "SEND_EMAIL", params: { draftId: draft.id, threadId: draft.threadId } });
    assert.equal((await confirm(A.user, sendId)).ok, true);
    return sendId;
  }

  it("parses the cap fail-closed: unset 50, 0 pauses, malformed pauses", () => {
    assert.equal(dailySendCap({}), 50);
    assert.equal(dailySendCap({ XAVIOUR_DAILY_SEND_CAP: "5" }), 5);
    assert.equal(dailySendCap({ XAVIOUR_DAILY_SEND_CAP: "0" }), 0);
    assert.equal(dailySendCap({ XAVIOUR_DAILY_SEND_CAP: "lots" }), 0);
    assert.equal(dailySendCap({ XAVIOUR_DAILY_SEND_CAP: "-1" }), 0);
  });

  it("0 pauses sending: refused before Gmail, and the confirmation stays usable once sending resumes", async () => {
    const sendId = await confirmedSend("Paused");
    const before = counts();
    const res = await withEnv({ XAVIOUR_DAILY_SEND_CAP: "0" }, () => execute(A.user, sendId));
    if (res.ok || res.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(res)}`);
    assert.equal(res.outcome, "DAILY_LIMIT");
    assert.equal(harness.counters.draftsSend, before.draftsSend, "Gmail was never asked to send");
    executed(await execute(A.user, sendId));
    assert.equal(harness.counters.draftsSend, before.draftsSend + 1);
  });

  it("at the ceiling the next send is refused; below it the send goes", async () => {
    const sendId = await confirmedSend("At the ceiling");
    const sent = await countRecentOutbound(A.user, ["SEND_EMAIL", "CREATE_CALENDAR_EVENT"], 24);
    assert.ok(sent > 0, "earlier sends in this file are counted");
    const before = counts();
    const refused = await withEnv({ XAVIOUR_DAILY_SEND_CAP: String(sent) }, () => execute(A.user, sendId));
    if (refused.ok || refused.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(refused)}`);
    assert.equal(refused.outcome, "DAILY_LIMIT");
    assert.equal(harness.counters.draftsSend, before.draftsSend);
    executed(await withEnv({ XAVIOUR_DAILY_SEND_CAP: String(sent + 1) }, () => execute(A.user, sendId)));
    assert.equal(harness.counters.draftsSend, before.draftsSend + 1);
  });

  it("the count is per user: another user's sends never use up this user's ceiling", async () => {
    assert.equal(await countRecentOutbound(B.user, ["SEND_EMAIL", "CREATE_CALENDAR_EVENT"], 24), 0);
  });
});
