/**
 * Phase 3A — CREATE_CALENDAR_EVENT end to end through the REAL engine
 * (propose → confirm → execute), the real local Postgres, and the harness's
 * fake Google Calendar keyed by access token.
 *
 * Every assertion is an OBSERVABLE property: what the fake calendar holds
 * afterwards, how many events.insert calls really happened, what the ledger
 * rows say — never an internal call count on a mock.
 *
 * Tenant prefix for this suite: "t-p3acal". Never touch another prefix.
 * Run: pnpm test:act:calendar
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { actionRepository, confirm, execute, propose, undo, type ExecuteResult } from "./engine";
import { parseAction } from "./types";
import { createHarness, type Harness, type TestAccount } from "./testHarness";
import { APPROVED_SCOPES } from "../vault";

const TENANT_A = "t-p3acal-a";
const TENANT_B = "t-p3acal-b";
const TENANT_G = "t-p3acal-gmailonly";

let harness: Harness;
let A: TestAccount;
let B: TestAccount;
/** Connected with Gmail only — proves the calendar capability is derived from granted scopes. */
let G: TestAccount;

const PEER = "peer@example.org";
const OTHER = "other@example.org";
const START = "2030-03-04T10:00:00.000Z";
const END = "2030-03-04T10:30:00.000Z";

const event = (over: Partial<{ summary: string; start: string; end: string; attendees: string[] }> = {}) => ({
  type: "CREATE_CALENDAR_EVENT",
  params: { summary: "Partner call", start: START, end: END, attendees: [], ...over },
});

async function proposeOk(acc: TestAccount, action: ReturnType<typeof event>) {
  const p = await propose(acc.user, acc.accountId, { action, origin: "user" });
  if (!p.ok) assert.fail(`propose refused: ${p.outcome} — ${p.reason}`);
  return p;
}

/** Propose, confirm (the user's tap), execute — the ordinary path. */
async function createConfirmed(acc: TestAccount, action = event()): Promise<{ proposalId: string; res: ExecuteResult }> {
  const p = await proposeOk(acc, action);
  const c = await confirm(acc.user, p.proposal.id);
  assert.equal(c.ok, true, "confirmation must be recordable");
  return { proposalId: p.proposal.id, res: await execute(acc.user, p.proposal.id) };
}

function executed(res: ExecuteResult) {
  if (!res.ok || res.status !== "executed") assert.fail(`expected executed, got ${JSON.stringify(res)}`);
  return { executionId: res.execution.id, executedIds: res.executedIds, ref: (res.execution.googleResourceRef ?? {}) as Record<string, unknown> };
}
function refused(res: ExecuteResult) {
  if (res.ok || res.status !== "refused") assert.fail(`expected a refusal, got ${JSON.stringify(res)}`);
  return res;
}
const inserts = () => harness.counters.eventsInsert;

before(async () => {
  const created = await createHarness({
    accounts: [
      { tenantId: TENANT_A, userId: "u-p3acal-a", sub: "p3acal-a" },
      { tenantId: TENANT_B, userId: "u-p3acal-b", sub: "p3acal-b" },
      { tenantId: TENANT_G, userId: "u-p3acal-g", sub: "p3acal-g", scopes: [APPROVED_SCOPES.gmail] },
    ],
  });
  harness = created.harness;
  [A, B, G] = [created.accounts[0]!, created.accounts[1]!, created.accounts[2]!];
});
after(async () => { await harness.cleanup(); });

describe("valid create", () => {
  it("a confirmed proposal inserts exactly one event with the reviewed title and window, and no invitations without attendees", async () => {
    const before = inserts();
    const { proposalId, res } = await createConfirmed(A);
    const out = executed(res);

    assert.equal(inserts(), before + 1, "exactly one events.insert");
    assert.equal(A.calendar.length, 1);
    const ev = A.calendar[0]!;
    assert.equal(ev.summary, "Partner call");
    assert.equal(Date.parse(ev.start), Date.parse(START));
    assert.equal(Date.parse(ev.end), Date.parse(END));
    assert.deepEqual(ev.attendees, []);
    assert.equal(ev.sendUpdates, null, "no attendees → Google is not asked to send anything");
    // The event id is the proposal id (dash-less): one proposal, one event, ever.
    assert.equal(ev.id, proposalId.replace(/-/g, ""));
    assert.deepEqual(out.executedIds, [ev.id]);
    assert.equal(out.ref.eventId, ev.id);
    assert.equal(out.ref.invitationsSent, false);
  });

  it("the event lands in the owning account's calendar only — the other tenant's calendar is untouched", () => {
    assert.equal(B.calendar.length, 0);
  });
});

describe("attendee create", () => {
  it("attendees are passed through and Google is asked to send the invitations (sendUpdates=all)", async () => {
    const before = inserts();
    const { res } = await createConfirmed(A, event({ summary: "Roadmap review", attendees: [PEER, OTHER] }));
    const out = executed(res);
    assert.equal(inserts(), before + 1);
    const ev = A.calendar.find((e) => e.summary === "Roadmap review")!;
    assert.deepEqual([...ev.attendees].sort(), [OTHER, PEER]);
    assert.equal(ev.sendUpdates, "all", "with attendees the invitation must be sent by Google");
    assert.equal(out.ref.invitationsSent, true);
    assert.equal(out.ref.attendeeCount, 2);
    // Addresses are PII: counts only in the ledger reference.
    assert.ok(!JSON.stringify(out.ref).includes(PEER));
  });

  it("the owner's own address and duplicates are dropped before the insert", async () => {
    const { res } = await createConfirmed(A, event({ summary: "Self-dupe", attendees: [PEER, PEER.toUpperCase(), A.email] }));
    executed(res);
    const ev = A.calendar.find((e) => e.summary === "Self-dupe")!;
    assert.deepEqual(ev.attendees, [PEER]);
  });

  it("a malformed attendee address is refused by the vocabulary before a proposal exists", async () => {
    const p = await propose(A.user, A.accountId, { action: event({ attendees: ["not-an-email"] }), origin: "user" });
    assert.ok(!p.ok && p.outcome === "invalid_params");
  });
});

describe("confirmation is the only authority", () => {
  it("proposing never touches Google and reports that a confirmation is required", async () => {
    const before = inserts();
    const p = await proposeOk(A, event({ summary: "Unconfirmed" }));
    assert.equal(p.confirmationRequired, true);
    assert.equal(p.outcome, "CONFIRMATION_REQUIRED");
    assert.equal(inserts(), before, "propose must not call events.insert");
    assert.equal(A.calendar.some((e) => e.summary === "Unconfirmed"), false);
  });

  it("an unconfirmed proposal cannot execute: refused by policy before any execution slot is even reserved, zero inserts", async () => {
    const before = inserts();
    const p = await proposeOk(A, event({ summary: "Never confirmed" }));
    const r = refused(await execute(A.user, p.proposal.id));
    assert.equal(r.outcome, "CONFIRMATION_REQUIRED");
    assert.equal(inserts(), before);
    assert.equal(A.calendar.some((e) => e.summary === "Never confirmed"), false);
    const exec = await harness.admin.query(`SELECT count(*)::int AS n FROM action_executions WHERE proposal_id = $1`, [p.proposal.id]);
    assert.equal(exec.rows[0]?.n, 0, "the policy gate runs before the idempotency reservation");
    const prop = await actionRepository.getProposal(A.user, p.proposal.id);
    assert.equal(prop?.status, "PROPOSED");
  });

  it("an origin label of ai_recommendation still needs the same confirmation record", async () => {
    const before = inserts();
    const p = await propose(A.user, A.accountId, { action: event({ summary: "AI suggested" }), origin: "ai_recommendation", aiUsed: true, aiModel: "test" });
    assert.ok(p.ok && p.confirmationRequired);
    refused(await execute(A.user, p.proposal.id));
    assert.equal(inserts(), before);
  });
});

describe("replay / idempotency", () => {
  it("executing the same confirmed proposal twice → executed, then refused (the single-use confirmation is spent), exactly one insert", async () => {
    // Fail-closed by design: the confirmation was consumed by the first run, so
    // the policy gate refuses the replay BEFORE the idempotency slot could even
    // hand back the prior result. Either way, Google sees one insert.
    const before = inserts();
    const { proposalId, res } = await createConfirmed(A, event({ summary: "Once only" }));
    executed(res);
    const again = refused(await execute(A.user, proposalId));
    assert.equal(again.outcome, "CONFIRMATION_REQUIRED");
    assert.equal(inserts(), before + 1);
    assert.equal(A.calendar.filter((e) => e.summary === "Once only").length, 1);
  });

  it("re-confirming an executed proposal is refused, so the spent confirmation cannot be replaced", async () => {
    const { proposalId } = await createConfirmed(A, event({ summary: "No second confirmation" }));
    const c = await confirm(A.user, proposalId);
    assert.equal(c.ok, false);
    assert.match(c.reason ?? "", /already executed/i);
  });

  it("five concurrent executes of one confirmed proposal → one event, one insert", async () => {
    const before = inserts();
    const p = await proposeOk(A, event({ summary: "Stampede" }));
    assert.equal((await confirm(A.user, p.proposal.id)).ok, true);
    const results = await Promise.all(Array.from({ length: 5 }, () => execute(A.user, p.proposal.id)));
    assert.equal(results.filter((r) => r.ok && r.status === "executed").length, 1);
    assert.equal(inserts(), before + 1);
    assert.equal(A.calendar.filter((e) => e.summary === "Stampede").length, 1);
  });

  it("a fresh client idempotency key cannot re-run an executed proposal", async () => {
    const before = inserts();
    const { proposalId } = await createConfirmed(A, event({ summary: "Keyed" }));
    const r = refused(await execute(A.user, proposalId, { idempotencyKey: "second-attempt" }));
    assert.ok(r.outcome === "CONFIRMATION_REQUIRED" || r.outcome === "ALREADY_EXECUTED", r.outcome);
    assert.equal(inserts(), before + 1);
    assert.equal(A.calendar.filter((e) => e.summary === "Keyed").length, 1);
  });

  it("Google reporting the id already exists is resolved by reading it back, not by creating a second event", async () => {
    // Simulate a prior attempt that landed: the event is already in the calendar under our key.
    const p = await proposeOk(A, event({ summary: "Landed earlier" }));
    const id = p.proposal.id.replace(/-/g, "");
    A.calendar.push({ id, summary: "Landed earlier", start: START, end: END, attendees: [], sendUpdates: null });
    assert.equal((await confirm(A.user, p.proposal.id)).ok, true);
    const out = executed(await execute(A.user, p.proposal.id));
    assert.equal(out.ref.alreadyExisted, true);
    assert.equal(A.calendar.filter((e) => e.id === id).length, 1);
  });
});

describe("cross-tenant protection", () => {
  it("another tenant can neither confirm nor execute A's proposal, and nothing lands in either calendar", async () => {
    const before = inserts();
    const p = await proposeOk(A, event({ summary: "A's private meeting" }));
    const c = await confirm(B.user, p.proposal.id);
    assert.equal(c.ok, false);
    const r = refused(await execute(B.user, p.proposal.id));
    assert.equal(r.outcome, "INVALID_RESOURCE");
    assert.equal(inserts(), before);
    assert.equal(B.calendar.length, 0);
    assert.equal(A.calendar.some((e) => e.summary === "A's private meeting"), false);
  });

  it("a proposal cannot name another user's Google account", async () => {
    const p = await propose(A.user, B.accountId, { action: event(), origin: "user" });
    assert.ok(!p.ok && p.outcome === "INVALID_ACCOUNT");
  });

  it("a connection without the calendar scope is refused at propose time with MISSING_CAPABILITY", async () => {
    const p = await propose(G.user, G.accountId, { action: event(), origin: "user" });
    assert.ok(!p.ok && p.outcome === "MISSING_CAPABILITY");
    assert.equal(G.calendar.length, 0);
  });
});

describe("invalid date/time", () => {
  it("a non-ISO or non-UTC datetime never becomes a proposal", () => {
    for (const bad of ["tomorrow at 10", "2030-03-04 10:00", "2030-03-04T10:00:00+01:00", ""]) {
      const r = parseAction(event({ start: bad }));
      assert.ok(!r.ok && r.error === "invalid_params", `accepted ${JSON.stringify(bad)}`);
    }
  });

  it("an end at or before the start is refused by the adapter before any Google call", async () => {
    const before = inserts();
    for (const [start, end] of [[START, START], [END, START]]) {
      const p = await proposeOk(A, event({ summary: "Backwards", start, end }));
      assert.equal((await confirm(A.user, p.proposal.id)).ok, true);
      const r = refused(await execute(A.user, p.proposal.id));
      assert.equal(r.outcome, "INVALID_RESOURCE");
    }
    assert.equal(inserts(), before);
    assert.equal(A.calendar.some((e) => e.summary === "Backwards"), false);
  });

  it("an event longer than a day is refused", async () => {
    const p = await proposeOk(A, event({ summary: "Too long", end: "2030-03-06T10:00:00.000Z" }));
    assert.equal((await confirm(A.user, p.proposal.id)).ok, true);
    assert.equal(refused(await execute(A.user, p.proposal.id)).outcome, "INVALID_RESOURCE");
  });
});

describe("Google API failure", () => {
  it("a network failure during the insert lands in needs_reconcile and is never blindly retried", async () => {
    const before = inserts();
    const p = await proposeOk(A, event({ summary: "Flaky" }));
    assert.equal((await confirm(A.user, p.proposal.id)).ok, true);
    harness.failNextMutation("network");
    const r = await execute(A.user, p.proposal.id);
    assert.ok(!r.ok && r.status === "needs_reconcile", JSON.stringify(r));
    assert.equal(inserts(), before + 1);
    const row = await harness.admin.query(`SELECT state, error_class FROM action_executions WHERE proposal_id = $1`, [p.proposal.id]);
    assert.equal(row.rows[0]?.state, "UNKNOWN_NEEDS_RECONCILE");
    assert.equal(row.rows[0]?.error_class, "external_outcome_unknown");
    // A retry does NOT repeat the call: the single-use confirmation was consumed
    // by the attempt that reached Google, so the policy gate refuses first, and
    // the UNKNOWN row would block the key anyway.
    const again = refused(await execute(A.user, p.proposal.id));
    assert.equal(again.outcome, "CONFIRMATION_REQUIRED");
    assert.equal(inserts(), before + 1);
    assert.equal(A.calendar.some((e) => e.summary === "Flaky"), false);
    const still = await harness.admin.query(`SELECT state FROM action_executions WHERE proposal_id = $1`, [p.proposal.id]);
    assert.equal(still.rows.length, 1, "no second execution row");
    assert.equal(still.rows[0]?.state, "UNKNOWN_NEEDS_RECONCILE");
  });
});

describe("audit result", () => {
  it("a successful create is fully attributed in the ledger, with the confirmation consumed and no attendee address stored in the reference", async () => {
    const { proposalId, res } = await createConfirmed(A, event({ summary: "Audited", attendees: [PEER] }));
    const out = executed(res);

    const exec = await harness.admin.query(`SELECT * FROM action_executions WHERE id = $1`, [out.executionId]);
    const e = exec.rows[0]!;
    assert.equal(e.tenant_id, TENANT_A);
    assert.equal(e.user_id, A.user.userId);
    assert.equal(e.google_account_id, A.accountId);
    assert.equal(e.action_type, "CREATE_CALENDAR_EVENT");
    assert.equal(e.state, "SUCCEEDED");
    assert.ok(e.confirmation_id, "the consumed confirmation is linked to the execution");
    const ref = e.google_resource_ref as Record<string, unknown>;
    assert.equal(ref.attendeeCount, 1);
    assert.equal(ref.invitationsSent, true);
    assert.ok(!JSON.stringify(ref).includes(PEER), "attendee addresses stay out of the Google reference");

    const prop = await actionRepository.getProposal(A.user, proposalId);
    assert.equal(prop?.status, "EXECUTED");
    assert.equal(prop?.confirmationRequired, true);
    assert.equal(prop?.resourceType, "calendar_event");

    const conf = await harness.admin.query(`SELECT consumed_at, consumed_by FROM action_confirmations WHERE proposal_id = $1`, [proposalId]);
    assert.ok(conf.rows[0]?.consumed_at, "confirmation is single-use and now consumed");
    assert.equal(conf.rows[0]?.consumed_by, out.executionId);
  });

  it("undo is refused honestly: no inverse exists until CANCEL ships", async () => {
    const { res } = await createConfirmed(A, event({ summary: "No undo yet" }));
    const out = executed(res);
    const u = await undo(A.user, out.executionId);
    assert.ok(!u.ok && u.status === "refused");
    assert.equal(A.calendar.some((e) => e.summary === "No undo yet"), true, "the event stays");
  });
});
