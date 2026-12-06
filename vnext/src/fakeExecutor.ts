/**
 * Fake Executor. Mirrors the surface and the guarantees of the production action engine
 * (apps/web/server/actions/engine.ts) without importing it: propose -> confirm -> execute, a
 * human-only send, single-use confirmation records, an idempotency reservation, one execution per
 * proposal, and an explicit "outcome unknown" state that is never retried blindly.
 * It records calls to the fake provider instead of calling Google. It is the only module in the
 * slice allowed to cause a provider-side change.
 */
import type { FakeProvider } from "./fakeProvider.ts";
import type { Session } from "./types.ts";
import { sha256, type Clock, type Ids } from "./util.ts";

export type ExecAction =
  | { type: "CREATE_DRAFT"; accountId: string; containerId: string; to: string[]; body: string }
  | { type: "SEND_EMAIL"; accountId: string; containerId: string; draftId: string; revision: string };
type Origin = "user" | "ai_recommendation" | "system";
type ExecState = "RESERVED" | "EXTERNAL_STARTED" | "SUCCEEDED" | "FAILED_RETRYABLE" | "FAILED_FINAL" | "UNKNOWN_NEEDS_RECONCILE";

interface ProposalRow { id: string; tenantId: string; userId: string; accountId: string; type: ExecAction["type"]; params: Record<string, unknown>; bodySha256?: string; origin: Origin; status: "PROPOSED" | "CONFIRMED" | "EXECUTED" }
interface ConfirmationRow { id: string; proposalId: string; userId: string; type: string; consumedBy?: string }
interface ExecutionRow { id: string; proposalId: string; key: string; state: ExecState; result?: Record<string, string>; errorClass?: string }

export type ExecuteResult =
  | { ok: true; status: "executed" | "already_executed"; result: Record<string, string> }
  | { ok: false; status: "refused" | "failed" | "needs_reconcile" | "duplicate_in_flight"; reason: string };

const POLICY = {
  CREATE_DRAFT: { humanOnly: false, confirmationRequired: false },
  SEND_EMAIL: { humanOnly: true, confirmationRequired: true },
} as const;

export class FakeExecutor {
  readonly proposals: ProposalRow[] = [];
  readonly confirmations: ConfirmationRow[] = [];
  readonly executions: ExecutionRow[] = [];
  /** Draft bodies are held in memory only, as in production: the ledger keeps a hash. */
  private bodies = new Map<string, string>();
  /** Which accounts belong to which user. Ownership is re-proved on every call. */
  readonly accounts = new Map<string, Session>();
  private readonly provider: FakeProvider;
  private readonly ids: Ids;
  private readonly clock: Clock;
  constructor(provider: FakeProvider, ids: Ids, clock: Clock) { this.provider = provider; this.ids = ids; this.clock = clock; }

  private owns(session: Session, accountId: string): boolean {
    const o = this.accounts.get(accountId);
    return Boolean(o && o.tenantId === session.tenantId && o.userId === session.userId);
  }
  private own(session: Session, proposalId: string): ProposalRow | undefined {
    return this.proposals.find((p) => p.id === proposalId && p.tenantId === session.tenantId && p.userId === session.userId);
  }

  propose(session: Session, action: ExecAction, origin: Origin): { ok: true; proposalId: string } | { ok: false; reason: string } {
    if (!this.owns(session, action.accountId)) return { ok: false, reason: "INVALID_ACCOUNT" };
    if (POLICY[action.type].humanOnly && origin !== "user") return { ok: false, reason: "PROHIBITED: human-only action" };
    const { type, accountId, ...params } = action;
    const row: ProposalRow = { id: this.ids.next("xp"), tenantId: session.tenantId, userId: session.userId, accountId, type, params, origin, status: "PROPOSED" };
    if (action.type === "CREATE_DRAFT") {
      const { body, ...rest } = params as { body: string } & Record<string, unknown>;
      row.params = rest; row.bodySha256 = sha256(body);
      this.bodies.set(row.id, body);
    }
    this.proposals.push(row);
    return { ok: true, proposalId: row.id };
  }

  /** A confirmation is a record, never a flag in a payload. One live record per proposal. */
  confirm(session: Session, proposalId: string): { ok: boolean; reason?: string } {
    const p = this.own(session, proposalId);
    if (!p) return { ok: false, reason: "Proposal not found." };
    if (p.status === "EXECUTED") return { ok: false, reason: "Proposal already executed." };
    if (!this.confirmations.some((c) => c.proposalId === proposalId && !c.consumedBy)) {
      this.confirmations.push({ id: this.ids.next("conf"), proposalId, userId: session.userId, type: p.type });
    }
    p.status = "CONFIRMED";
    return { ok: true };
  }

  execute(session: Session, proposalId: string, idempotencyKey: string): ExecuteResult {
    const p = this.own(session, proposalId);
    if (!p) return { ok: false, status: "refused", reason: "INVALID_RESOURCE" };
    if (!this.owns(session, p.accountId)) return { ok: false, status: "refused", reason: "INVALID_ACCOUNT" };

    // Idempotency reservation: the arbiter for retries and double submits.
    const key = `p:${p.id}:c:${idempotencyKey}`;
    const prior = this.executions.find((e) => e.key === key);
    if (prior) {
      if (prior.state === "SUCCEEDED") return { ok: true, status: "already_executed", result: prior.result ?? {} };
      if (prior.state === "UNKNOWN_NEEDS_RECONCILE") return { ok: false, status: "needs_reconcile", reason: "Outcome unknown; reconcile before retrying." };
      if (prior.state === "FAILED_FINAL") return { ok: false, status: "failed", reason: "Previously failed permanently." };
      if (prior.state !== "FAILED_RETRYABLE") return { ok: false, status: "duplicate_in_flight", reason: "Already running." };
    }
    const exec: ExecutionRow = prior ?? { id: this.ids.next("exec"), proposalId: p.id, key, state: "RESERVED" };
    if (!prior) this.executions.push(exec);
    if (p.status === "EXECUTED") { exec.state = "FAILED_FINAL"; exec.errorClass = "proposal_already_executed"; return { ok: false, status: "refused", reason: "ALREADY_EXECUTED" }; }

    if (POLICY[p.type].confirmationRequired) {
      const conf = this.confirmations.find((c) => c.proposalId === p.id && !c.consumedBy && c.type === p.type);
      if (!conf) { exec.state = "FAILED_FINAL"; exec.errorClass = "missing_confirmation"; return { ok: false, status: "refused", reason: "CONFIRMATION_REQUIRED" }; }
      conf.consumedBy = exec.id; // single use
    }

    exec.state = "EXTERNAL_STARTED";
    let mutationStarted = false;
    const consumed = this.confirmations.find((c) => c.consumedBy === exec.id);
    try {
      let result: Record<string, string>;
      if (p.type === "CREATE_DRAFT") {
        const body = this.bodies.get(p.id);
        if (body === undefined || sha256(body) !== p.bodySha256) throw new Error("draft content expired");
        const d = this.provider.createDraft(p.accountId, p.params.containerId as string, p.params.to as string[], body);
        this.bodies.delete(p.id);
        result = { draftId: d.draftId, revision: d.revision };
      } else {
        const sent = this.provider.sendDraft(p.params.draftId as string, p.params.revision as string, exec.id, this.clock.now(), () => { mutationStarted = true; });
        result = { messageId: sent.messageId, containerId: p.params.containerId as string };
      }
      exec.state = "SUCCEEDED"; exec.result = result; p.status = "EXECUTED";
      return { ok: true, status: "executed", result };
    } catch {
      // After the provider call began the outcome is unknown and must not be repeated blindly.
      exec.state = mutationStarted ? "UNKNOWN_NEEDS_RECONCILE" : "FAILED_RETRYABLE";
      exec.errorClass = mutationStarted ? "external_outcome_unknown" : "pre_call_failure";
      // Nothing reached the provider: the confirmation is still good for the retry of this same execution.
      // (Whether the production engine behaves this way is a question for Phase 3; see the docs.)
      if (!mutationStarted && consumed) consumed.consumedBy = undefined;
      return mutationStarted
        ? { ok: false, status: "needs_reconcile", reason: "The provider call started but its outcome is unknown." }
        : { ok: false, status: "failed", reason: "Failed before reaching the provider; can be retried." };
    }
  }
}
