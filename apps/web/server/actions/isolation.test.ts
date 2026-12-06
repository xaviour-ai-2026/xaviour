/**
 * Phase 3 security gate: isolation of the action engine.
 *
 * Two boundaries are proven here, both against the REAL local Postgres and the
 * harness's real vault/broker wiring:
 *  - the ENGINE boundary — a proposal, a confirmation, an execution and a Gmail
 *    resource all belong to exactly one (tenant, user, account) and are simply
 *    not addressable by anyone else, even holding the correct uuid;
 *  - the DATABASE boundary — composite foreign keys and FORCEd RLS enforce the
 *    same thing underneath, so an application bug alone cannot leak a row.
 *
 * Every assertion is observable: a null read, a refusal outcome, an unchanged
 * mailbox, an unchanged external-call counter, a zero row count, or a Postgres
 * constraint error. Nothing here inspects internal bookkeeping the attacker
 * could not also see.
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { withTenantTransaction } from "../db";
import { confirm, execute, propose, type ExecuteResult } from "./engine";
import { consumeConfirmation, getProposal } from "./repository";
import { createHarness, type Harness, type TestAccount } from "./testHarness";

const TENANT_A = "t-p3iso-a";
const TENANT_B = "t-p3iso-b";
const APP_URL =
  process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ?? "postgres://xaviour_app@localhost:5432/xaviour_local";

/** Message ids are namespaced too, so a stray assertion can never match another suite's data. */
const M_A1 = "m-p3iso-a1";
const M_B1 = "m-p3iso-b1";

let harness: Harness;
let accA: TestAccount;   // tenant A, user a
let accB: TestAccount;   // tenant B, user b
let accA2: TestAccount;  // tenant A, a DIFFERENT user (same-tenant attacker)
let proposalA = "";      // A's proposal over A's own message
let proposalB = "";      // B's proposal over B's own message
let confirmationB = "";  // B's live, unconsumed confirmation

/** The one action shape used throughout: reversible, executable in Phase 3. */
const archive = (messageIds: string[]) => ({ type: "ARCHIVE_MESSAGE", params: { messageIds } });

const labelsOf = (acc: TestAccount, id: string) => [...(acc.mailbox.messages.get(id)?.labelIds ?? [])].sort();

/**
 * Narrow an ExecuteResult to its refusal branch. A `throw` (not assert.fail)
 * keeps the narrowing explicit for the type-checker.
 */
function refusalOf(r: ExecuteResult): { outcome: string; reason: string } {
  if (r.ok) throw new Error(`expected a refusal, got ok/${r.status}`);
  if (r.status !== "refused") throw new Error(`expected a refusal, got ${r.status}: ${r.reason}`);
  return { outcome: r.outcome, reason: r.reason };
}

before(async () => {
  const created = await createHarness({
    accounts: [
      { tenantId: TENANT_A, userId: "u-p3iso-a", sub: "sub-p3iso-a" },
      { tenantId: TENANT_B, userId: "u-p3iso-b", sub: "sub-p3iso-b" },
      { tenantId: TENANT_A, userId: "u-p3iso-a2", sub: "sub-p3iso-a2" },
    ],
  });
  harness = created.harness;
  [accA, accB, accA2] = created.accounts as [TestAccount, TestAccount, TestAccount];

  harness.newMessage(accA, { id: M_A1 });
  harness.newMessage(accB, { id: M_B1 });

  const pa = await propose(accA.user, accA.accountId, { action: archive([M_A1]), origin: "user" });
  if (!pa.ok) throw new Error(`A's proposal was refused: ${pa.reason}`);
  proposalA = pa.proposal.id;

  const pb = await propose(accB.user, accB.accountId, { action: archive([M_B1]), origin: "user" });
  if (!pb.ok) throw new Error(`B's proposal was refused: ${pb.reason}`);
  proposalB = pb.proposal.id;

  const cb = await confirm(accB.user, proposalB);
  if (!cb.ok || !cb.confirmationId) throw new Error(`B's confirmation was refused: ${cb.reason}`);
  confirmationB = cb.confirmationId;
});

after(async () => {
  await harness.cleanup();
});

describe("action engine: cross-user and cross-tenant isolation", () => {
  it("another tenant's user cannot read A's proposal, even with the exact uuid", async () => {
    assert.equal(await getProposal(accB.user, proposalA), null);
    // Control: the owner still resolves it, so the null above is isolation, not a broken id.
    assert.equal((await getProposal(accA.user, proposalA))?.id, proposalA);
  });

  it("another tenant's user cannot execute A's proposal (INVALID_RESOURCE, no external effect)", async () => {
    const countersBefore = { ...harness.counters };
    const labelsBefore = labelsOf(accA, M_A1);

    const refusal = refusalOf(await execute(accB.user, proposalA));

    assert.equal(refusal.outcome, "INVALID_RESOURCE");
    assert.deepEqual(labelsOf(accA, M_A1), labelsBefore, "A's mailbox was modified by B's attempt");
    assert.deepEqual({ ...harness.counters }, countersBefore, "the refused attempt still called Google");
    // The refusal must not have left an execution record in B's tenant either.
    const rows = await harness.admin.query(
      `SELECT count(*)::int AS n FROM action_executions WHERE tenant_id = $1`,
      [TENANT_B],
    );
    assert.equal(rows.rows[0].n, 0);
  });

  it("a different user in the SAME tenant cannot read or execute A's proposal", async () => {
    const countersBefore = { ...harness.counters };
    const labelsBefore = labelsOf(accA, M_A1);

    assert.equal(await getProposal(accA2.user, proposalA), null, "same-tenant user read A's proposal");
    const refusal = refusalOf(await execute(accA2.user, proposalA));

    assert.equal(refusal.outcome, "INVALID_RESOURCE");
    assert.deepEqual(labelsOf(accA, M_A1), labelsBefore, "a2 mutated a's mailbox");
    assert.deepEqual({ ...harness.counters }, countersBefore, "a2's refused attempt called Google");
  });

  it("A cannot consume B's confirmation; it stays live and unconsumed", async () => {
    const consumed = await consumeConfirmation(accA.user, confirmationB, randomUUID(), "ARCHIVE_MESSAGE");
    assert.equal(consumed, false);

    const row = await harness.admin.query(
      `SELECT consumed_at, consumed_by FROM action_confirmations WHERE tenant_id = $1 AND id = $2`,
      [TENANT_B, confirmationB],
    );
    assert.equal(row.rowCount, 1, "B's confirmation vanished");
    assert.equal(row.rows[0].consumed_at, null, "B's confirmation was consumed by another tenant");
    assert.equal(row.rows[0].consumed_by, null);
  });

  it("A cannot propose against B's Google account (INVALID_ACCOUNT, nothing persisted)", async () => {
    const result = await propose(accA.user, accB.accountId, { action: archive([M_A1]), origin: "user" });

    assert.equal(result.ok, false);
    assert.equal(result.ok === false ? result.outcome : null, "INVALID_ACCOUNT");
    // No proposal row anywhere may reference B's account outside B's tenant.
    const leaked = await harness.admin.query(
      `SELECT count(*)::int AS n FROM action_proposals WHERE google_account_id = $1 AND tenant_id <> $2`,
      [accB.accountId, TENANT_B],
    );
    assert.equal(leaked.rows[0].n, 0);
  });

  it("resource binding: A executing an archive of B's message skips it and leaves B's inbox intact", async () => {
    const batchModifyBefore = harness.counters.batchModify;
    const bLabelsBefore = labelsOf(accB, M_B1);

    const proposed = await propose(accA.user, accA.accountId, { action: archive([M_B1]), origin: "user" });
    if (!proposed.ok) throw new Error(`unexpected propose refusal: ${proposed.reason}`);
    const result = await execute(accA.user, proposed.proposal.id);

    if (!result.ok || result.status !== "executed") {
      throw new Error(`expected an executed (but empty) result, got ${JSON.stringify(result)}`);
    }
    assert.deepEqual(result.executedIds, [], "A mutated a message id it does not own");
    assert.deepEqual(result.skipped, [{ id: M_B1, reason: "not found in this mailbox" }]);
    // The binding is the mailbox itself: B's message never changed and no
    // label-modifying call was made at all.
    assert.deepEqual(labelsOf(accB, M_B1), bLabelsBefore);
    assert.ok(labelsOf(accB, M_B1).includes("INBOX"), "B's message left the inbox");
    assert.equal(harness.counters.batchModify, batchModifyBefore, "a mutation was issued for a foreign id");
    assert.equal(accA.mailbox.messages.has(M_B1), false, "B's message materialised in A's mailbox");
  });

  it("control: a mixed batch archives A's own id and still skips B's, in one call", async () => {
    const bLabelsBefore = labelsOf(accB, M_B1);

    const proposed = await propose(accA.user, accA.accountId, { action: archive([M_A1, M_B1]), origin: "user" });
    if (!proposed.ok) throw new Error(`unexpected propose refusal: ${proposed.reason}`);
    const result = await execute(accA.user, proposed.proposal.id);

    if (!result.ok || result.status !== "executed") {
      throw new Error(`expected an executed result, got ${JSON.stringify(result)}`);
    }
    // The owned id really does move — so the skip of the foreign id above is the
    // mailbox binding doing its job, not an inert code path.
    assert.deepEqual(result.executedIds, [M_A1]);
    assert.deepEqual(result.skipped, [{ id: M_B1, reason: "not found in this mailbox" }]);
    assert.equal(labelsOf(accA, M_A1).includes("INBOX"), false, "A's own message was not archived");
    assert.deepEqual(labelsOf(accB, M_B1), bLabelsBefore, "B's message changed inside A's batch");
  });
});

describe("action engine: database-enforced isolation", () => {
  it("a proposal cannot straddle tenants: tenant A + tenant B's account violates the composite FK", async () => {
    await assert.rejects(
      harness.admin.query(
        `INSERT INTO action_proposals
           (tenant_id, user_id, google_account_id, action_type, resource_type,
            policy_decision, confirmation_required, origin, expires_at)
         VALUES ($1, $2, $3, 'ARCHIVE_MESSAGE', 'gmail_message',
            'ALLOWED_BY_POLICY', false, 'user', now() + interval '1 hour')`,
        [TENANT_A, "u-p3iso-a", accB.accountId],
      ),
      /foreign key|violates/i,
    );
  });

  it("RLS: inside tenant B's context, A's proposal uuid selects zero rows", async () => {
    const seen = await withTenantTransaction(accB.user, ({ client }) =>
      client.query(`SELECT id FROM action_proposals WHERE id = $1`, [proposalA]),
    );
    assert.equal(seen.rowCount, 0, "tenant B read a tenant A proposal through the app role");
    // Control: the same query inside tenant A's context does find it.
    const own = await withTenantTransaction(accA.user, ({ client }) =>
      client.query(`SELECT id FROM action_proposals WHERE id = $1`, [proposalA]),
    );
    assert.equal(own.rowCount, 1);
  });

  it("no tenant context at all → zero rows in every action table (fails closed)", async () => {
    // Prove the tables are NOT simply empty: the admin (RLS-bypassing) view sees
    // this suite's own rows, so the zeros below are the boundary, not vacuity.
    for (const table of ["action_proposals", "action_confirmations", "action_executions"]) {
      const populated = await harness.admin.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = ANY($1)`,
        [[TENANT_A, TENANT_B]],
      );
      assert.ok(populated.rows[0].n > 0, `${table} had no rows to hide`);
    }

    const bare = new Pool({ connectionString: APP_URL, max: 1 });
    try {
      for (const table of ["action_proposals", "action_confirmations", "action_executions"]) {
        const r = await bare.query(`SELECT count(*)::int AS n FROM ${table}`);
        assert.equal(r.rows[0].n, 0, `${table} leaked rows without a tenant context`);
      }
    } finally {
      await bare.end();
    }
  });
});
