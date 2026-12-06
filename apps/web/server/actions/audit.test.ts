/**
 * Phase 3 audit-trail security tests: what the action ledger MUST record, and
 * what it must never be allowed to absorb.
 *
 * The ledger is the evidence that an action was authorized, so every assertion
 * here reads the COMMITTED rows over the admin connection rather than trusting
 * the engine's return values — a field the engine reports but never persists
 * would be worthless during an incident review. The negative half matters just
 * as much: a trail that silently stores credentials, raw message bodies or
 * recipient addresses turns the audit store into a second, less-guarded copy of
 * the mailbox, and one that cannot be deleted from.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { execute, propose, undo, type ExecuteResult, type ProposeResult } from "./engine";
import { performGmailAction } from "./gmailAdapter";
import {
  completeExecution,
  createProposal,
  markExternalStarted,
  reserveExecution,
  type ExecutionRecord,
  type ProposalRecord,
} from "./repository";
import { createHarness, type Harness, type TestAccount } from "./testHarness";
import { parseAction } from "./types";
import { contextFor, getBroker } from "../google/accountContext";
import { RedactionError } from "../state/redaction";
import { getVault } from "../vault";

const TENANT = "t-p3audit";
const USER = "u-p3audit-a";
const AUDIT_TABLES = ["action_proposals", "action_confirmations", "action_executions"] as const;

let harness: Harness;
let acc: TestAccount;

before(async () => {
  const created = await createHarness({ accounts: [{ tenantId: TENANT, userId: USER, sub: "p3audit-a" }] });
  harness = created.harness;
  acc = created.accounts[0]!;
});

after(async () => {
  await harness.cleanup();
});

/* ── narrowing helpers: throw (never a soft assertion) so TS keeps the union ── */

function mustPropose(r: ProposeResult): ProposalRecord {
  if (!r.ok) throw new Error(`propose refused: ${r.outcome} — ${r.reason}`);
  return r.proposal;
}

function mustExecute(r: ExecuteResult): ExecutionRecord {
  if (!r.ok || r.status !== "executed") throw new Error(`execute did not run: ${JSON.stringify(r)}`);
  return r.execution;
}

/** One row of a ledger table, read back over the RLS-bypassing admin pool. */
async function row(table: string, id: string): Promise<Record<string, unknown>> {
  const r = await harness.admin.query(`SELECT * FROM ${table} WHERE tenant_id = $1 AND id = $2`, [TENANT, id]);
  assert.equal(r.rowCount, 1, `${table} row ${id} should exist exactly once`);
  return r.rows[0] as Record<string, unknown>;
}

/** Whole-row text of every row of a ledger table for this tenant. */
async function tableText(table: string): Promise<string> {
  const r = await harness.admin.query(`SELECT t::text AS dump FROM ${table} t WHERE tenant_id = $1`, [TENANT]);
  return r.rows.map((x: { dump: string }) => x.dump).join("\n");
}

const proposalCount = async (): Promise<number> =>
  (await harness.admin.query(`SELECT count(*)::int AS n FROM action_proposals WHERE tenant_id = $1`, [TENANT]))
    .rows[0].n as number;

/** Propose + execute one ARCHIVE against a freshly seeded inbox message. */
async function archive(messageId: string): Promise<{ proposal: ProposalRecord; execution: ExecutionRecord }> {
  harness.newMessage(acc, { id: messageId, labelIds: ["INBOX", "UNREAD"] });
  const proposal = mustPropose(
    await propose(acc.user, acc.accountId, {
      action: { type: "ARCHIVE_MESSAGE", params: { messageIds: [messageId] } },
      origin: "user",
    }),
  );
  return { proposal, execution: mustExecute(await execute(acc.user, proposal.id)) };
}

describe("audit trail — completeness of a successful execution", () => {
  it("ARCHIVE writes a fully attributed execution row and a decision-carrying proposal row", async () => {
    const { proposal, execution } = await archive("m-audit-arch-1");

    const e = await row("action_executions", execution.id);
    // Attribution: who, in which tenant, against which Google account, for which
    // proposal. Any NULL here would leave an action that cannot be traced back.
    assert.equal(e.tenant_id, TENANT);
    assert.equal(e.user_id, USER);
    assert.equal(e.google_account_id, acc.accountId);
    assert.equal(e.proposal_id, proposal.id);
    assert.equal(e.action_type, "ARCHIVE_MESSAGE");
    assert.equal(typeof e.idempotency_key, "string");
    assert.ok((e.idempotency_key as string).length > 0, "idempotency key must be recorded");
    assert.equal(e.state, "SUCCEEDED");
    assert.ok(e.completed_at instanceof Date, "completed_at must be set on a terminal state");
    assert.equal(e.error_class, null);

    const result = e.result as { executedIds?: string[] } | null;
    assert.ok(result, "a successful execution must persist its result");
    assert.deepEqual(result.executedIds, ["m-audit-arch-1"]);

    const p = await row("action_proposals", proposal.id);
    // The authorization decision itself is evidence and must be durable.
    assert.equal(p.policy_decision, "ALLOWED_BY_POLICY");
    assert.equal(p.confirmation_required, false);
    assert.equal(p.origin, "user");
    assert.equal(p.ai_used, false);
    assert.deepEqual(p.resource_refs, ["m-audit-arch-1"]);
    assert.equal(p.status, "EXECUTED");
  });

  it("records origin ai_recommendation when the proposal came from a recommendation", async () => {
    harness.newMessage(acc, { id: "m-audit-origin-1", labelIds: ["INBOX"] });
    const proposal = mustPropose(
      await propose(acc.user, acc.accountId, {
        action: { type: "ARCHIVE_MESSAGE", params: { messageIds: ["m-audit-origin-1"] } },
        origin: "ai_recommendation",
        aiUsed: true,
      }),
    );

    const p = await row("action_proposals", proposal.id);
    // Provenance must be distinguishable after the fact: "the user asked" and
    // "the model suggested" carry different accountability.
    assert.equal(p.origin, "ai_recommendation");
    assert.equal(p.ai_used, true);
  });
});

describe("audit trail — what must never reach the ledger", () => {
  it("refuses the whole write when a param value is credential-shaped, leaving no row", async () => {
    const before = await proposalCount();
    const attempt = (note: string) =>
      createProposal(acc.user, {
        googleAccountId: acc.accountId,
        actionType: "APPLY_LABEL",
        resourceType: "gmail_message",
        resourceRefs: ["m-audit-secret-1"],
        params: { messageIds: ["m-audit-secret-1"], note },
        policyDecision: "ALLOWED_BY_POLICY",
        confirmationRequired: false,
        origin: "user",
      });

    // Refresh-token shape and client-secret shape, hidden under an innocent key:
    // the pattern, not the key name, is what must stop the write.
    await assert.rejects(() => attempt("1//0g-aBcDeFgHiJkLmNoPqRsTuVwXyZ012345"), (e: unknown) => e instanceof RedactionError);
    await assert.rejects(() => attempt("GOCSPX-aBcDeF1234567890xyz"), (e: unknown) => e instanceof RedactionError);

    assert.equal(await proposalCount(), before, "a refused write must not leave a partial row");
    const dump = await tableText("action_proposals");
    assert.ok(!dump.includes("GOCSPX-"), "client-secret shape must not appear anywhere in the proposal table");
    assert.ok(!dump.includes("1//0g-"), "refresh-token shape must not appear anywhere in the proposal table");
  });

  it("drops forbidden keys (refresh_token, bodyText) from the persisted params", async () => {
    const rec = await createProposal(acc.user, {
      googleAccountId: acc.accountId,
      actionType: "APPLY_LABEL",
      resourceType: "gmail_message",
      resourceRefs: ["m-audit-forbidden-1"],
      params: {
        messageIds: ["m-audit-forbidden-1"],
        refresh_token: "plain-looking-token-value-p3audit",
        bodyText: "distinctive-forbidden-body-text-p3audit",
      },
      policyDecision: "ALLOWED_BY_POLICY",
      confirmationRequired: false,
      origin: "user",
    });

    assert.equal("refresh_token" in rec.params, false);
    assert.equal("bodyText" in rec.params, false);

    const p = await row("action_proposals", rec.id);
    const params = JSON.stringify(p.params);
    // Non-vacuous: the allowed param survived, so we really are reading the row.
    assert.ok(params.includes("m-audit-forbidden-1"), "the legitimate param must still be persisted");
    for (const forbidden of [
      "refresh_token",
      "bodyText",
      "plain-looking-token-value-p3audit",
      "distinctive-forbidden-body-text-p3audit",
    ]) {
      assert.ok(!params.includes(forbidden), `${forbidden} must not be persisted in params`);
    }
  });
});

describe("audit trail — CREATE_DRAFT stores metadata, never content", () => {
  const MARKER = "XAVAUDITBODYMARKER";
  const BODY = `${MARKER} ${"lorem ipsum dolor sit amet consectetur ".repeat(60)}${MARKER}`;
  const PEER = "peer-p3audit@example.com";
  const DRAFT_PARAMS = {
    threadId: "th-audit-draft-1",
    inReplyToMessageId: "m-audit-draft-1",
    to: [PEER],
    cc: [],
    subject: "Re: Quarterly plan",
    body: BODY,
  };

  let proposal: ProposalRecord;
  /** Outcome of the ordinary engine path, asserted by the last test in this block. */
  let engineResult: ExecuteResult;
  /** A committed SUCCEEDED draft row, produced through the repository directly. */
  let draftExecution: ExecutionRecord;

  before(async () => {
    harness.newMessage(acc, {
      id: "m-audit-draft-1",
      threadId: "th-audit-draft-1",
      from: PEER,
      to: [acc.email],
      labelIds: ["INBOX", "UNREAD"],
      subject: "Quarterly plan",
    });
    proposal = mustPropose(
      await propose(acc.user, acc.accountId, {
        action: { type: "CREATE_DRAFT", params: DRAFT_PARAMS },
        origin: "user",
      }),
    );
    engineResult = await execute(acc.user, proposal.id);

    // The ledger row for a SUCCEEDED draft is built here through the SAME
    // repository calls and the SAME adapter output that engine.ts steps 6–9
    // use, because execute() cannot currently carry a draft through (see the
    // last test in this block). What is asserted below is therefore exactly
    // what the engine will persist once that path works.
    const parsed = parseAction({ type: "CREATE_DRAFT", params: DRAFT_PARAMS });
    if (!parsed.ok) throw new Error(`draft params rejected: ${parsed.detail}`);
    const reservation = await reserveExecution(acc.user, {
      proposalId: proposal.id,
      googleAccountId: acc.accountId,
      actionType: "CREATE_DRAFT",
      idempotencyKey: "p3audit-draft-ledger",
    });
    if (reservation.status !== "reserved") throw new Error(`unexpected reservation: ${reservation.status}`);
    await markExternalStarted(acc.user, reservation.execution.id);
    const adapter = await performGmailAction(
      contextFor(await (await getVault()).requireOwnedAccount(acc.user, acc.accountId), await getBroker()),
      parsed.action,
      { selfEmail: acc.email },
    );
    draftExecution = await completeExecution(acc.user, reservation.execution.id, {
      state: "SUCCEEDED",
      result: { executedIds: adapter.executedIds, skipped: adapter.skipped, inverse: adapter.inverse },
      googleResourceRef: adapter.googleRef,
    });
  });

  it("the raw body appears nowhere in either ledger table", async () => {
    assert.ok(BODY.length > 1000, "the probe body must be long enough to be content, not metadata");
    for (const table of ["action_proposals", "action_executions"] as const) {
      const dump = await tableText(table);
      assert.ok(dump.length > 0, `${table} should contain rows to search`);
      assert.ok(dump.includes("th-audit-draft-1"), `${table} should contain the draft's own rows`);
      assert.ok(!dump.includes(MARKER), `raw draft body leaked into ${table}`);
    }
  });

  it("the persisted proposal params keep the thread reference but not the body", async () => {
    const p = await row("action_proposals", proposal.id);
    const params = p.params as Record<string, unknown>;
    assert.equal(params.threadId, "th-audit-draft-1");
    assert.equal("body" in params, false, "the draft body must never be stored on the proposal");
  });

  it("the stored result and google_resource_ref carry counts, not addresses", async () => {
    const e = await row("action_executions", draftExecution.id);
    const stored = `${JSON.stringify(e.result)}${JSON.stringify(e.google_resource_ref)}`;
    // Non-vacuous: the draft/thread references are there, the people are not.
    assert.ok(stored.includes("th-audit-draft-1"), "the thread reference must be recorded");
    assert.ok(stored.includes("toCount"), "recipient counts are the metadata substitute");
    assert.ok(!stored.includes("@"), "no email address may appear in the execution ledger");
    assert.ok(!stored.includes(PEER));
    assert.ok(!stored.includes(acc.email));
  });

  it("KNOWN DEFECT — a proposed CREATE_DRAFT executes through the engine", async () => {
    // FAILS TODAY, and is deliberately NOT weakened. Root cause: the
    // persistence boundary drops the forbidden key "body" from the proposal's
    // params, while execute() rebuilds the action from proposal.params — so
    // the adapter is handed body === undefined, buildDraftRaw throws a
    // TypeError before any Google call, and the engine records that permanent,
    // deterministic failure as FAILED_RETRYABLE / pre_call_failure (an
    // unsatisfiable retry, not a final refusal). CREATE_DRAFT is therefore not
    // executable through the engine at all, despite policy saying it is.
    const e = await harness.admin.query(
      `SELECT state, error_class FROM action_executions
       WHERE tenant_id = $1 AND proposal_id = $2 AND idempotency_key = $3`,
      [TENANT, proposal.id, `p:${proposal.id}`],
    );
    assert.equal(
      engineResult.ok && engineResult.status === "executed",
      true,
      `execute() refused the draft: ${JSON.stringify(engineResult)} / ledger: ${JSON.stringify(e.rows)}`,
    );
  });
});

describe("audit trail — reversal linkage and error classification", () => {
  it("undo links both rows: reversed_by on the original, reversal_of on the undo", async () => {
    const { execution } = await archive("m-audit-undo-1");
    const undoExecution = mustExecute(await undo(acc.user, execution.id));
    assert.notEqual(undoExecution.id, execution.id);

    const original = await row("action_executions", execution.id);
    const reversal = await row("action_executions", undoExecution.id);

    // Without both directions an auditor cannot tell a reversed action from an
    // action that simply happened twice.
    assert.equal(original.reversed_by, undoExecution.id);
    assert.equal(reversal.reversal_of, execution.id);
    assert.equal(reversal.action_type, "UNARCHIVE_MESSAGE");
    assert.equal(reversal.state, "SUCCEEDED");
    assert.equal(original.reversal_of, null);
    assert.equal(reversal.reversed_by, null);
  });

  it("a failed external call is recorded as a short class token, not provider text", async () => {
    harness.newMessage(acc, { id: "m-audit-fail-1", labelIds: ["INBOX"] });
    const proposal = mustPropose(
      await propose(acc.user, acc.accountId, {
        action: { type: "ARCHIVE_MESSAGE", params: { messageIds: ["m-audit-fail-1"] } },
        origin: "user",
      }),
    );

    harness.failNextMutation("network");
    const result = await execute(acc.user, proposal.id);
    assert.equal(result.ok, false);
    assert.equal(result.status, "needs_reconcile");

    const found = await harness.admin.query(
      `SELECT * FROM action_executions WHERE tenant_id = $1 AND proposal_id = $2`,
      [TENANT, proposal.id],
    );
    assert.equal(found.rowCount, 1);
    const e = found.rows[0] as Record<string, unknown>;
    assert.equal(e.state, "UNKNOWN_NEEDS_RECONCILE");
    assert.equal(e.error_class, "external_outcome_unknown");
    // A classification, not a message: no spaces, no punctuation, bounded length.
    assert.match(e.error_class as string, /^[a-z][a-z0-9_]{0,39}$/);
    assert.equal(e.result, null, "a failed call must not persist a result payload");

    const dump = await tableText("action_executions");
    for (const leak of ["fetch failed", "TypeError", "node:internal", "\n    at "]) {
      assert.ok(!dump.includes(leak), `provider/stack text "${leak}" leaked into the ledger`);
    }
  });
});

describe("audit trail — append-only at the database grant level", () => {
  it("xaviour_app holds SELECT/INSERT/UPDATE but no DELETE on any ledger table", async () => {
    const g = await harness.admin.query(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
       WHERE grantee = 'xaviour_app' AND table_schema = 'public' AND table_name = ANY($1)`,
      [AUDIT_TABLES],
    );
    const granted = new Map<string, Set<string>>();
    for (const r of g.rows as { table_name: string; privilege_type: string }[]) {
      const set = granted.get(r.table_name) ?? new Set<string>();
      set.add(r.privilege_type);
      granted.set(r.table_name, set);
    }

    for (const table of AUDIT_TABLES) {
      const privileges = granted.get(table);
      assert.ok(privileges, `no grants found for ${table} — the check would be vacuous`);
      // Non-vacuous: the runtime role really can write the trail forward.
      for (const needed of ["SELECT", "INSERT", "UPDATE"]) {
        assert.ok(privileges.has(needed), `${table} must grant ${needed} to xaviour_app`);
      }
      assert.ok(!privileges.has("DELETE"), `${table} must NOT grant DELETE to xaviour_app`);
      assert.ok(!privileges.has("TRUNCATE"), `${table} must NOT grant TRUNCATE to xaviour_app`);
    }

    // Effective-privilege cross-check: catches a DELETE reachable via PUBLIC or
    // role membership, which the direct-grant listing above would not show.
    for (const table of AUDIT_TABLES) {
      const eff = await harness.admin.query(`SELECT has_table_privilege('xaviour_app', $1, 'DELETE') AS can`, [table]);
      assert.equal(eff.rows[0].can, false, `xaviour_app must not be able to DELETE from ${table}`);
    }
  });
});
