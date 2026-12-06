/**
 * Phase 3 security gate: the CONFIRMATION record is the only thing that can
 * satisfy a confirmation-gated action — never a caller-supplied boolean.
 *
 * Two layers are tested:
 *  - policy layer: the confirmation branch through SEND_EMAIL (executable and
 *    CONFIRMATION_REQUIRED since Phase 5) AND the phase gate for the actions
 *    that remain phase-locked (CANCEL_CALENDAR_EVENT et al.), where the gate fires
 *    inside evaluatePolicy BEFORE the confirmation branch is reached;
 *  - repository layer directly: pinning to one proposal, ownership, expiry,
 *    single-use consumption under concurrency, and the partial unique index.
 *
 * Everything runs against the REAL local Postgres, so RLS, the FKs and the
 * partial unique index are the things under test — not a mock of them.
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { getAppPool, injectPoolForTests } from "../db";
import type { AccountCapabilities } from "../vault";
import * as engine from "./engine";
import { ACTION_POLICY, evaluatePolicy } from "./policy";
import * as repo from "./repository";
import { createHarness, type Harness, type TestAccount } from "./testHarness";
import { resourceTypeOf, type ActionType } from "./types";

const TENANT_A = "t-p3conf-a";
const TENANT_B = "t-p3conf-b";

let harness: Harness;
let accA: TestAccount;   // tenant A, user a — the owner in every test
let accB: TestAccount;   // tenant B — cross-tenant attacker
let accA2: TestAccount;  // tenant A, DIFFERENT user — cross-user attacker inside one tenant

const ALL_CAPS: AccountCapabilities = { gmail: true, calendarEvents: true };

/** Every action whose disposition means "a human must say yes". */
const GATED: ActionType[] = (Object.values(ACTION_POLICY) as (typeof ACTION_POLICY)[ActionType][])
  .filter((p) => p.disposition === "CONFIRMATION_REQUIRED" || p.disposition === "CONFIRMATION_OR_RULE")
  .map((p) => p.type);

before(async () => {
  const created = await createHarness({
    accounts: [
      { tenantId: TENANT_A, userId: "u-p3conf-a", sub: "p3conf-a" },
      { tenantId: TENANT_B, userId: "u-p3conf-b", sub: "p3conf-b" },
      { tenantId: TENANT_A, userId: "u-p3conf-a2", sub: "p3conf-a2" },
    ],
  });
  harness = created.harness;
  [accA, accB, accA2] = created.accounts as [TestAccount, TestAccount, TestAccount];
});

after(async () => {
  await harness.cleanup();
  await getAppPool().end(); // release the module-level RLS pool so the runner exits
  injectPoolForTests(null);
});

/** A stored proposal for a confirmation-gated action, owned by `acc`. */
async function newProposal(acc: TestAccount, actionType: ActionType = "SEND_EMAIL") {
  return repo.createProposal(acc.user, {
    googleAccountId: acc.accountId,
    actionType,
    resourceType: resourceTypeOf(actionType),
    resourceRefs: ["thread-1"],
    // Params that satisfy the action's own schema — execute() re-parses them.
    params: actionType === "CANCEL_CALENDAR_EVENT"
      ? { eventId: "evt-conf-1" }
      : { draftId: "draft-1", threadId: "thread-1" },
    policyDecision: "CONFIRMATION_REQUIRED",
    confirmationRequired: true,
    origin: "user",
  });
}

/** A real reserved execution row, so `consumed_by` links to something genuine. */
async function newExecutionId(acc: TestAccount, proposalId: string, key: string): Promise<string> {
  const r = await repo.reserveExecution(acc.user, {
    proposalId,
    googleAccountId: acc.accountId,
    actionType: "SEND_EMAIL",
    idempotencyKey: key,
  });
  assert.equal(r.status, "reserved");
  return r.execution.id;
}

interface ConfirmationRow {
  id: string;
  consumed_at: Date | null;
  consumed_by: string | null;
}

/** Read confirmations straight from the DB (admin connection bypasses RLS). */
async function rowsForProposal(tenantId: string, proposalId: string): Promise<ConfirmationRow[]> {
  const r = await harness.admin.query(
    `SELECT id, consumed_at, consumed_by FROM action_confirmations WHERE tenant_id=$1 AND proposal_id=$2 ORDER BY created_at`,
    [tenantId, proposalId],
  );
  return r.rows as ConfirmationRow[];
}

/**
 * Run `fn` with one action's phase gate lifted IN MEMORY only (restored in a
 * finally). Nothing else can reach the confirmation branch of evaluatePolicy
 * in Phase 3; the real table is asserted separately, immediately below.
 */
function withPhaseGateLifted<T>(type: ActionType, fn: () => T): T {
  const policy = ACTION_POLICY[type];
  const original = policy.executable;
  policy.executable = true;
  try {
    return fn();
  } finally {
    policy.executable = original;
  }
}

describe("policy layer — a confirmation is required, and never sufficient on its own", () => {
  it("the phase gate refuses every NON-executable gated action, confirmed or not, rule or not", () => {
    // SEND_EMAIL left this set in Phase 5 (the composer executes it); the gate
    // must still hold for everything gated AND phase-locked, e.g. CANCEL_CALENDAR_EVENT
    // (TRASH_MESSAGE left this set in release 110: it is executable, behind its confirmation).
    const phaseLocked = GATED.filter((t) => !ACTION_POLICY[t].executable);
    assert.ok(phaseLocked.length > 0);
    assert.ok(phaseLocked.includes("CANCEL_CALENDAR_EVENT"));
    assert.ok(!phaseLocked.includes("TRASH_MESSAGE") && ACTION_POLICY.TRASH_MESSAGE.disposition === "CONFIRMATION_OR_RULE", "Trash is executable but never without a confirmation or a rule");
    for (const type of phaseLocked) {
      for (const hasConfirmation of [false, true]) {
        for (const hasUserRule of [false, true]) {
          const d = evaluatePolicy({ type, capabilities: ALL_CAPS, accountUsable: true, hasConfirmation, hasUserRule });
          assert.equal(d.allowed, false, `${type} became allowed (confirmation=${hasConfirmation}, rule=${hasUserRule})`);
          assert.equal(d.outcome, "NOT_EXECUTABLE_IN_PHASE", `${type} outcome`);
          assert.equal(d.confirmationRequired, true, `${type} must still advertise that it needs confirmation`);
        }
      }
    }
  });

  it("without a confirmation record the outcome is CONFIRMATION_REQUIRED and allowed is false", () => {
    // SEND_EMAIL is genuinely executable now — no in-memory gate lifting needed.
    const d = evaluatePolicy({ type: "SEND_EMAIL", capabilities: ALL_CAPS, accountUsable: true, hasConfirmation: false });
    assert.equal(d.outcome, "CONFIRMATION_REQUIRED");
    assert.equal(d.allowed, false);
    assert.equal(d.confirmationRequired, true);
  });

  it("with a confirmation record the action becomes allowed", () => {
    const d = evaluatePolicy({ type: "SEND_EMAIL", capabilities: ALL_CAPS, accountUsable: true, hasConfirmation: true });
    assert.equal(d.allowed, true);
    assert.equal(d.confirmationRequired, true);
  });

  it("a confirmation cannot buy a lifted phase gate on a phase-locked action", () => {
    const d = withPhaseGateLifted("CANCEL_CALENDAR_EVENT", () =>
      evaluatePolicy({ type: "CANCEL_CALENDAR_EVENT", capabilities: ALL_CAPS, accountUsable: true, hasConfirmation: true }),
    );
    // With the gate lifted, only the confirmation record decides — never a rule
    // that was not asserted, never a boolean smuggled from anywhere else.
    assert.equal(d.allowed, true);
    assert.equal(ACTION_POLICY.CANCEL_CALENDAR_EVENT.executable, false, "phase gate must be restored");
  });

  it("a confirmation cannot buy a missing scope or an unhealthy account", () => {
    const noGmail: AccountCapabilities = { ...ALL_CAPS, gmail: false };
    const missing = evaluatePolicy({ type: "SEND_EMAIL", capabilities: noGmail, accountUsable: true, hasConfirmation: true });
    const dead = evaluatePolicy({ type: "SEND_EMAIL", capabilities: ALL_CAPS, accountUsable: false, hasConfirmation: true });
    assert.equal(missing.outcome, "MISSING_CAPABILITY");
    assert.equal(missing.allowed, false);
    assert.equal(dead.outcome, "INVALID_ACCOUNT");
    assert.equal(dead.allowed, false);
  });
});

describe("engine — an unconfirmed gated action never reaches Google", () => {
  it("execute() without a confirmation is refused and makes no external call", async () => {
    const before = { ...harness.counters };
    const proposed = await engine.propose(accA.user, accA.accountId, {
      action: { type: "SEND_EMAIL", params: { draftId: "draft-1", threadId: "thread-1" } },
      origin: "user",
    });
    if (!proposed.ok) assert.fail(`propose refused: ${proposed.reason}`);
    assert.equal(proposed.confirmationRequired, true);

    const res = await engine.execute(accA.user, proposed.proposal.id);
    if (res.ok) assert.fail("an unconfirmed gated action executed");
    if (res.status !== "refused") assert.fail(`expected refusal, got ${res.status}`);
    assert.equal(res.outcome, "CONFIRMATION_REQUIRED");
    assert.deepEqual({ ...harness.counters }, before, "a refused action touched Google");
    // The refusal fires at the policy step, BEFORE any execution slot is
    // reserved — an unconfirmed send leaves no execution row at all.
    assert.deepEqual(await repo.listExecutionsForProposal(accA.user, proposed.proposal.id), []);
  });

  it("holding a confirmation does not lift the phase gate (cancel a calendar event), and the confirmation stays unconsumed", async () => {
    const before = { ...harness.counters };
    // CANCEL_CALENDAR_EVENT is still executable:false — the phase gate must answer
    // first, whatever confirmations exist. (SEND_EMAIL left the gate in Phase 5.)
    const proposal = await newProposal(accA, "CANCEL_CALENDAR_EVENT");
    const confirmed = await engine.confirm(accA.user, proposal.id);
    assert.equal(confirmed.ok, true);

    const res = await engine.execute(accA.user, proposal.id);
    if (res.ok) assert.fail("a non-executable action executed");
    assert.equal(res.status, "refused");
    if (res.ok || res.status !== "refused") assert.fail("unreachable");
    assert.equal(res.outcome, "NOT_EXECUTABLE_IN_PHASE");
    assert.deepEqual({ ...harness.counters }, before, "a refused action touched Google");

    const live = await repo.getLiveConfirmation(accA.user, proposal.id);
    assert.equal(live?.id, confirmed.confirmationId, "the confirmation must survive a refusal unspent");
    assert.equal(live?.consumedAt, null);
  });
});

describe("a confirmation is pinned to exactly one proposal", () => {
  it("the confirmation for P1 is invisible to P2", async () => {
    const p1 = await newProposal(accA);
    const p2 = await newProposal(accA);
    const rec = await repo.createConfirmation(accA.user, p1.id, p1.actionType, "explicit_ui");

    assert.equal(rec.proposalId, p1.id);
    assert.equal(rec.actionType, "SEND_EMAIL", "the action type is pinned at creation");
    assert.equal((await repo.getLiveConfirmation(accA.user, p1.id))?.id, rec.id);
    assert.equal(await repo.getLiveConfirmation(accA.user, p2.id), null);
  });
});

describe("a confirmation belongs to its owner alone", () => {
  it("another tenant can neither read, consume, nor confirm it", async () => {
    const proposal = await newProposal(accA);
    const rec = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");

    assert.equal(await repo.getLiveConfirmation(accB.user, proposal.id), null);
    assert.equal(await repo.consumeConfirmation(accB.user, rec.id, randomUUID(), proposal.actionType), false);
    const stolen = await engine.confirm(accB.user, proposal.id);
    assert.equal(stolen.ok, false);
    assert.equal(stolen.confirmationId, undefined);

    // The owner's confirmation is untouched: still live, still spendable once.
    assert.equal((await repo.getLiveConfirmation(accA.user, proposal.id))?.id, rec.id);
    const execId = await newExecutionId(accA, proposal.id, `owner-${rec.id}`);
    assert.equal(await repo.consumeConfirmation(accA.user, rec.id, execId, proposal.actionType), true);
  });

  it("a different user inside the SAME tenant cannot read or consume it", async () => {
    const proposal = await newProposal(accA);
    const rec = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");

    // RLS alone would let this through — the user-scoped predicate is what stops it.
    assert.equal(await repo.getLiveConfirmation(accA2.user, proposal.id), null);
    assert.equal(await repo.consumeConfirmation(accA2.user, rec.id, randomUUID(), proposal.actionType), false);

    const [row] = await rowsForProposal(TENANT_A, proposal.id);
    assert.equal(row?.consumed_at, null, "a foreign consume attempt must not spend the confirmation");
  });
});

describe("expiry", () => {
  it("an expired confirmation is neither returned nor consumable", async () => {
    const proposal = await newProposal(accA);
    const rec = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");
    await harness.admin.query(
      `UPDATE action_confirmations SET expires_at = now() - interval '1 minute' WHERE tenant_id=$1 AND id=$2`,
      [TENANT_A, rec.id],
    );

    assert.equal(await repo.getLiveConfirmation(accA.user, proposal.id), null);
    const execId = await newExecutionId(accA, proposal.id, `expired-${rec.id}`);
    assert.equal(await repo.consumeConfirmation(accA.user, rec.id, execId, proposal.actionType), false);

    const [row] = await rowsForProposal(TENANT_A, proposal.id);
    assert.equal(row?.consumed_at, null, "an expired confirmation must not be marked consumed");
  });
});

describe("single use", () => {
  it("consumption succeeds once and a replay is refused", async () => {
    const proposal = await newProposal(accA);
    const rec = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");
    const first = await newExecutionId(accA, proposal.id, `first-${rec.id}`);
    const replay = await newExecutionId(accA, proposal.id, `replay-${rec.id}`);

    assert.equal(await repo.consumeConfirmation(accA.user, rec.id, first, proposal.actionType), true);
    assert.equal(await repo.consumeConfirmation(accA.user, rec.id, replay, proposal.actionType), false);
    assert.equal(await repo.getLiveConfirmation(accA.user, proposal.id), null, "a spent confirmation is not live");

    const [row] = await rowsForProposal(TENANT_A, proposal.id);
    assert.ok(row?.consumed_at instanceof Date, "consumed_at must be stamped");
    assert.equal(row?.consumed_by, first, "the FIRST execution owns the confirmation; a replay cannot re-point it");
  });

  it("two concurrent consumers produce exactly one winner", async () => {
    const proposal = await newProposal(accA);
    const rec = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");
    const one = await newExecutionId(accA, proposal.id, `race-1-${rec.id}`);
    const two = await newExecutionId(accA, proposal.id, `race-2-${rec.id}`);

    const results = await Promise.all([
      repo.consumeConfirmation(accA.user, rec.id, one, proposal.actionType),
      repo.consumeConfirmation(accA.user, rec.id, two, proposal.actionType),
    ]);
    assert.equal(results.filter(Boolean).length, 1, `expected exactly one winner, got ${JSON.stringify(results)}`);

    const [row] = await rowsForProposal(TENANT_A, proposal.id);
    const winner = results[0] ? one : two;
    assert.equal(row?.consumed_by, winner, "the row must record the caller that actually won");
  });
});

describe("at most one live confirmation per proposal", () => {
  it("a second live confirmation for the same proposal is rejected by the database", async () => {
    const proposal = await newProposal(accA);
    await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");

    await assert.rejects(
      () => repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui"),
      (err: unknown) => (err as { code?: string }).code === "23505",
      "the partial unique index must refuse a second live confirmation",
    );
    assert.equal((await rowsForProposal(TENANT_A, proposal.id)).length, 1);
  });

  it("after consumption a NEW confirmation may be issued, and the spent one stays spent", async () => {
    const proposal = await newProposal(accA);
    const first = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");
    const execId = await newExecutionId(accA, proposal.id, `reissue-${first.id}`);
    assert.equal(await repo.consumeConfirmation(accA.user, first.id, execId, proposal.actionType), true);

    const second = await repo.createConfirmation(accA.user, proposal.id, proposal.actionType, "explicit_ui");
    assert.notEqual(second.id, first.id, "re-approval must mint a fresh record, never revive the spent one");
    assert.equal((await repo.getLiveConfirmation(accA.user, proposal.id))?.id, second.id);

    const rows = await rowsForProposal(TENANT_A, proposal.id);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.id === first.id)?.consumed_by, execId);
  });
});

describe("engine.confirm is idempotent", () => {
  it("two confirms return the same id and leave exactly one row", async () => {
    const proposal = await newProposal(accA);
    const one = await engine.confirm(accA.user, proposal.id);
    const two = await engine.confirm(accA.user, proposal.id);

    assert.equal(one.ok, true);
    assert.equal(two.ok, true);
    assert.ok(one.confirmationId);
    assert.equal(two.confirmationId, one.confirmationId, "a double-click must not mint a second approval");
    assert.equal((await rowsForProposal(TENANT_A, proposal.id)).length, 1);

    const stored = await repo.getProposal(accA.user, proposal.id);
    assert.equal(stored?.status, "CONFIRMED");
  });
});
