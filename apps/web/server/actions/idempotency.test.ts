/**
 * Idempotency + external-call state machine — the "exactly once, and never
 * blindly twice" contract of the Phase 3 action engine.
 *
 * Everything here is asserted against things that cannot be faked by the code
 * under test: the REAL count of mutating calls that reached the (fake) Google,
 * and the REAL rows in local Postgres read back over a SEPARATE admin
 * connection. A duplicate that returns a tidy "already_executed" while quietly
 * calling Gmail a second time would still fail these tests.
 *
 * Tenant prefix for this suite: "t-p3idem" (suites run concurrently).
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { undo, execute, propose } from "./engine";
import type { ExecuteResult } from "./engine";
import * as repo from "./repository";
import type { ExecutionRecord } from "./repository";
import { createHarness, type Harness, type TestAccount } from "./testHarness";

const TENANT = "t-p3idem-core";
const USER = "u-p3idem";

let harness!: Harness;
let acc!: TestAccount;

before(async () => {
  const built = await createHarness({ accounts: [{ tenantId: TENANT, userId: USER, sub: "p3idem" }] });
  harness = built.harness;
  acc = built.accounts[0]!;
});

after(async () => {
  await harness.cleanup();
});

/** Create an ARCHIVE_MESSAGE proposal (reversible, no confirmation required). */
async function proposeArchive(messageIds: string[]): Promise<string> {
  const result = await propose(acc.user, acc.accountId, {
    action: { type: "ARCHIVE_MESSAGE", params: { messageIds } },
    origin: "user",
  });
  if (!result.ok) assert.fail(`propose failed: ${result.outcome} — ${result.reason}`);
  return result.proposal.id;
}

/** Narrowing helper: a result that is anything but a real execution is a failure. */
function expectExecuted(r: ExecuteResult): ExecutionRecord {
  if (!r.ok || r.status !== "executed") assert.fail(`expected "executed", got "${r.status}"`);
  return r.execution;
}

interface ExecRow {
  id: string;
  state: string;
  attempts: number;
  error_class: string | null;
  completed_at: Date | null;
}

/** Rows read over the ADMIN connection — never through the code under test. */
async function rowsForKey(key: string): Promise<ExecRow[]> {
  const r = await harness.admin.query(
    `SELECT id, state, attempts, error_class, completed_at FROM action_executions
     WHERE tenant_id = $1 AND user_id = $2 AND idempotency_key = $3`,
    [TENANT, USER, key],
  );
  return r.rows as ExecRow[];
}

const inInbox = (id: string) => Boolean(acc.mailbox.messages.get(id)?.labelIds.includes("INBOX"));

describe("same idempotency key never produces a second external call", () => {
  it("executing one proposal twice: executed → already_executed, exactly one batchModify", async () => {
    harness.newMessage(acc, { id: "m-same-key" });
    const proposalId = await proposeArchive(["m-same-key"]);
    const before = harness.counters.batchModify;

    const first = await execute(acc.user, proposalId);
    if (!first.ok || first.status !== "executed") assert.fail(`expected "executed", got "${first.status}"`);
    const firstExec = first.execution;
    assert.deepEqual(first.executedIds, ["m-same-key"]);
    assert.equal(inInbox("m-same-key"), false, "the one real call must have taken effect");

    const second = await execute(acc.user, proposalId);
    assert.equal(second.ok, true);
    assert.equal(second.status, "already_executed");
    if (second.status !== "already_executed") assert.fail("unreachable");
    assert.equal(second.execution.id, firstExec.id, "the replay must return the ORIGINAL execution");

    // The security property: one authorization, one external effect.
    assert.equal(harness.counters.batchModify - before, 1);
    assert.equal((await rowsForKey(`p:${proposalId}`)).length, 1);
  });

  it("5 concurrent executes on one proposal: one winner, one row, one external call", async () => {
    harness.newMessage(acc, { id: "m-parallel" });
    const proposalId = await proposeArchive(["m-parallel"]);
    const before = harness.counters.batchModify;

    const results = await Promise.all(Array.from({ length: 5 }, () => execute(acc.user, proposalId)));

    const winners = results.filter((r) => r.status === "executed");
    assert.equal(winners.length, 1, `expected exactly one winner, got ${results.map((r) => r.status).join(",")}`);
    for (const r of results) {
      assert.ok(
        r.status === "executed" || r.status === "already_executed" || r.status === "duplicate_in_flight",
        `a loser must be refused as a duplicate, not "${r.status}"`,
      );
    }

    assert.equal(harness.counters.batchModify - before, 1, "concurrency must not multiply external calls");
    const rows = await rowsForKey(`p:${proposalId}`);
    assert.equal(rows.length, 1, "the unique index must collapse concurrent reservations to ONE row");
    assert.equal(rows[0]!.state, "SUCCEEDED");
  });

  it("5 simultaneous reservations of one key: one owner, four refused in-flight", async () => {
    // The engine-level race above usually resolves before the losers reach the
    // reservation, so this races reserveExecution itself — a true simultaneous
    // collision on the unique index, with nothing completing it in between.
    const proposalId = await proposeArchive(["m-reserve-race"]);
    const input = {
      proposalId,
      googleAccountId: acc.accountId,
      actionType: "ARCHIVE_MESSAGE" as const,
      idempotencyKey: "k-reserve-race",
    };

    const outcomes = await Promise.all(Array.from({ length: 5 }, () => repo.reserveExecution(acc.user, input)));
    assert.equal(outcomes.filter((o) => o.status === "reserved").length, 1);
    assert.equal(outcomes.filter((o) => o.status === "duplicate_in_flight").length, 4);
    // Every caller is told about the SAME reservation — no forked ownership.
    assert.equal(new Set(outcomes.map((o) => o.execution.id)).size, 1);
    assert.equal((await rowsForKey("k-reserve-race")).length, 1);
  });

  it("a fresh idempotency key cannot re-authorize an already-executed proposal", async () => {
    // Security review finding: while the execute route accepted a client key,
    // a new key let ONE authorization drive unbounded external effects — the
    // user could undo an archive and the caller could silently re-apply it.
    // One proposal now authorizes exactly one execution.
    harness.newMessage(acc, { id: "m-distinct-keys" });
    const proposalId = await proposeArchive(["m-distinct-keys"]);
    const before = harness.counters.batchModify;

    expectExecuted(await execute(acc.user, proposalId, { idempotencyKey: "k-alpha" }));
    assert.equal(harness.counters.batchModify - before, 1);

    // Put the message back, as a human re-filing it would: the second attempt
    // therefore has real work available and is refused on authorization alone.
    acc.mailbox.messages.get("m-distinct-keys")!.labelIds = ["INBOX"];

    const second = await execute(acc.user, proposalId, { idempotencyKey: "k-beta" });
    assert.equal(second.ok, false);
    assert.equal(!second.ok && second.status === "refused" && second.outcome, "ALREADY_EXECUTED");
    assert.equal(harness.counters.batchModify - before, 1, "a second key must not act again");
    assert.deepEqual(acc.mailbox.messages.get("m-distinct-keys")!.labelIds, ["INBOX"], "mailbox was mutated after refusal");
  });

  it("a client key is namespaced under its proposal, so it cannot address an engine slot", async () => {
    // Attack from the review: execute a harmless proposal under the key
    // "undo:<X>" to pre-empt the undo slot of execution X, making the real
    // archive permanently un-undoable while the API reports success.
    harness.newMessage(acc, { id: "m-ns-real" });
    const realProposal = await proposeArchive(["m-ns-real"]);
    const real = expectExecuted(await execute(acc.user, realProposal));

    harness.newMessage(acc, { id: "m-ns-decoy" });
    const decoy = await proposeArchive(["m-ns-decoy"]);
    await execute(acc.user, decoy, { idempotencyKey: `undo:${real.id}` });

    // The squatted row must NOT own the engine's undo slot for `real`.
    const rows = await rowsForKey(`undo:${real.id}`);
    assert.equal(rows.length, 0, "a client key reached the engine's reserved namespace");

    const undone = await undo(acc.user, real.id);
    assert.equal(undone.ok && undone.status, "executed", "undo was pre-empted by a client-chosen key");
    assert.ok(acc.mailbox.messages.get("m-ns-real")!.labelIds.includes("INBOX"));
  });
});

describe("reservation state machine (repository level)", () => {
  it("FAILED_RETRYABLE is re-claimable by the same key, with attempts incremented", async () => {
    const proposalId = await proposeArchive(["m-retryable"]);
    const key = "k-retryable";
    const input = {
      proposalId,
      googleAccountId: acc.accountId,
      actionType: "ARCHIVE_MESSAGE" as const,
      idempotencyKey: key,
    };

    const first = await repo.reserveExecution(acc.user, input);
    assert.equal(first.status, "reserved");
    assert.equal(first.execution.attempts, 1);

    await repo.completeExecution(acc.user, first.execution.id, {
      state: "FAILED_RETRYABLE",
      errorClass: "pre_call_failure",
    });

    const second = await repo.reserveExecution(acc.user, input);
    assert.equal(second.status, "reserved", "a pre-call failure must be retryable");
    assert.equal(second.execution.id, first.execution.id, "the retry re-claims the SAME reservation");
    assert.equal(second.execution.state, "RESERVED");
    assert.equal(second.execution.attempts, 2);

    const rows = await rowsForKey(key);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.attempts, 2);
  });

  it("FAILED_FINAL is terminal: the same key is never reserved again", async () => {
    const proposalId = await proposeArchive(["m-final"]);
    const key = "k-final";
    const input = {
      proposalId,
      googleAccountId: acc.accountId,
      actionType: "ARCHIVE_MESSAGE" as const,
      idempotencyKey: key,
    };

    const first = await repo.reserveExecution(acc.user, input);
    assert.equal(first.status, "reserved");
    await repo.completeExecution(acc.user, first.execution.id, {
      state: "FAILED_FINAL",
      errorClass: "confirmation_unavailable",
    });

    const second = await repo.reserveExecution(acc.user, input);
    assert.equal(second.status, "failed_final");
    assert.notEqual(second.status, "reserved");
    assert.equal(second.execution.state, "FAILED_FINAL");
    assert.equal(second.execution.attempts, 1, "a terminal failure must not accrue silent retries");
    assert.equal((await rowsForKey(key)).length, 1);
  });
});

describe("crash after the external call started", () => {
  it("EXTERNAL_STARTED blocks both a raw reservation and engine.execute — no repeat call", async () => {
    harness.newMessage(acc, { id: "m-crash-after-start" });
    const proposalId = await proposeArchive(["m-crash-after-start"]);
    // The engine's own default key, so the "crashed" attempt and a genuine
    // retry through execute() collide on exactly the same reservation.
    const key = `p:${proposalId}`;
    const input = {
      proposalId,
      googleAccountId: acc.accountId,
      actionType: "ARCHIVE_MESSAGE" as const,
      idempotencyKey: key,
    };

    const first = await repo.reserveExecution(acc.user, input);
    assert.equal(first.status, "reserved");
    await repo.markExternalStarted(acc.user, first.execution.id); // process dies here

    const reReserve = await repo.reserveExecution(acc.user, input);
    assert.equal(reReserve.status, "needs_reconcile");
    assert.equal(reReserve.execution.state, "EXTERNAL_STARTED");

    const batchBefore = harness.counters.batchModify;
    const draftsBefore = harness.counters.draftsCreate;
    const viaEngine = await execute(acc.user, proposalId);
    assert.equal(viaEngine.ok, false);
    assert.equal(viaEngine.status, "needs_reconcile");

    assert.equal(harness.counters.batchModify, batchBefore, "an unknown outcome must never be repeated");
    assert.equal(harness.counters.draftsCreate, draftsBefore);
    assert.equal(inInbox("m-crash-after-start"), true, "no mutation may have happened");
    assert.equal((await rowsForKey(key))[0]!.state, "EXTERNAL_STARTED");
  });

  it("a mutation that throws mid-flight lands in UNKNOWN_NEEDS_RECONCILE and is not retried", async () => {
    harness.newMessage(acc, { id: "m-unknown-outcome" });
    const proposalId = await proposeArchive(["m-unknown-outcome"]);
    const key = `p:${proposalId}`;
    const before = harness.counters.batchModify;

    harness.failNextMutation("network"); // throws AFTER onMutationStart: outcome unknown
    const first = await execute(acc.user, proposalId);
    assert.equal(first.ok, false);
    assert.equal(first.status, "needs_reconcile");
    assert.equal(harness.counters.batchModify - before, 1, "the failed attempt did reach Google once");

    const rows = await rowsForKey(key);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, "UNKNOWN_NEEDS_RECONCILE");
    assert.equal(rows[0]!.error_class, "external_outcome_unknown");

    const retry = await execute(acc.user, proposalId);
    assert.equal(retry.status, "needs_reconcile");
    assert.equal(harness.counters.batchModify - before, 1, "the retry must be refused, not re-sent");
    assert.equal((await rowsForKey(key))[0]!.state, "UNKNOWN_NEEDS_RECONCILE");
  });
});

describe("durability of the security record", () => {
  it("the SUCCEEDED row is already committed the instant execute() resolves", async () => {
    harness.newMessage(acc, { id: "m-sync-durable" });
    const proposalId = await proposeArchive(["m-sync-durable"]);

    const executed = expectExecuted(await execute(acc.user, proposalId));
    // No flush, no waiting, and a DIFFERENT connection than the engine used:
    // if this state rode a write-behind queue, this read would miss it.
    const r = await harness.admin.query(
      `SELECT state, completed_at FROM action_executions WHERE tenant_id = $1 AND id = $2`,
      [TENANT, executed.id],
    );
    assert.equal(r.rowCount, 1);
    assert.equal((r.rows[0] as ExecRow).state, "SUCCEEDED");
    assert.notEqual((r.rows[0] as ExecRow).completed_at, null);
  });

  it("the idempotency unique index is enforced by Postgres, not only by the code", async () => {
    const proposalId = await proposeArchive(["m-unique-index"]);
    const key = "k-unique-index";
    const reserved = await repo.reserveExecution(acc.user, {
      proposalId,
      googleAccountId: acc.accountId,
      actionType: "ARCHIVE_MESSAGE",
      idempotencyKey: key,
    });
    assert.equal(reserved.status, "reserved");

    // A privileged direct INSERT that bypasses every application check still
    // cannot create a second execution for the same key.
    await assert.rejects(
      () =>
        harness.admin.query(
          `INSERT INTO action_executions
             (tenant_id, user_id, google_account_id, proposal_id, action_type, idempotency_key, state)
           VALUES ($1,$2,$3,$4,$5,$6,'RESERVED')`,
          [TENANT, USER, acc.accountId, proposalId, "ARCHIVE_MESSAGE", key],
        ),
      (err: unknown) => (err as { code?: string }).code === "23505",
    );
    assert.equal((await rowsForKey(key)).length, 1);
  });
});
