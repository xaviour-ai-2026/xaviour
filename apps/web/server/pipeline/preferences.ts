/**
 * Decision memory — the ONE preference store every decision module consults
 * (Today / Review / Waiting / People / Tidy safe-noise / Tidy reference).
 * Rules are explicit, deterministic, human-readable and only ever created
 * from the user's confirmation — never inferred from an automated action.
 * User rules override generic heuristics everywhere they apply.
 * Phase 2: persistence flows through an injected DomainStore (StateStore.rules)
 * — Postgres per tenant by default, legacy JSON with XAVIOUR_STATE=json. The
 * per-user handle (PreferenceStore) is built by env.ts and passed down; deep
 * pure modules receive it (or nothing) instead of reading a global file.
 */
import type { DomainStore } from "../state/stateStore";

export type RuleTargetKind = "sender" | "domain";

/** What the user told us to do with mail matching the target. */
export type RuleVerdict =
  | "keep_in_inbox" // never tidy; leave where it is
  | "safe_noise" // always Tidy-7d lane
  | "reference" // always Reference lane
  | "never_auto_handle" // exclude from every automated lane; surface for judgment
  | "prefer_today" // human ask from this sender → Today (not Review)
  | "prefer_quiet"; // this sender never enters Today/Review

/**
 * Optional message-family condition. A conditional rule applies ONLY when the
 * subject matches `subjectPattern` AND (if `requireNoOutstandingAction`) no
 * outstanding-action/security/expiry wording is present. Lets a rule be
 * narrower than "everything from this mailbox" (owner, 2026-08-15).
 */
export interface RuleCondition {
  /** Case-insensitive regex source, e.g. "\\b(invoice|receipt)\\b". */
  subjectPattern?: string;
  requireNoOutstandingAction?: boolean;
  /** Time-aware: rule applies only once the message is at least this old
   *  (e.g. shipping notices are useful while current, noise once stale). */
  minAgeDays?: number;
  /** Human description of the family, shown in explanations. */
  familyLabel: string;
}

/** Wording that means "not a settled record" — blocks conditional rules. */
export const OUTSTANDING_ACTION_RE =
  /\b(action required|overdue|past due|payment (failed|declined|unsuccessful)|card (was )?declined|failed|unpaid|due (in|on|by)|expires?|expiring|expiration|renew(al)?|suspend|cancel(led|lation)|security|sign[- ]?in|log[- ]?in|password|verify|verification|unusual|suspicious|update your (payment|billing|card)|complete your (order|purchase|checkout)|cart)\b/i;

export interface LearnedRule {
  ruleId: string;
  target: { kind: RuleTargetKind; value: string }; // lowercase email or domain
  verdict: RuleVerdict;
  /** When present, the rule only applies to messages matching this family. */
  when?: RuleCondition;
  /** Why the rule exists, in the user's terms. Required. */
  reason: string;
  /** Always "user_confirmation" — the store refuses anything else. */
  origin: "user_confirmation";
  /** Where the confirmation happened (review verdict, tidy exclusion, ask…). */
  source: string;
  createdAt: string;
  /** Optional: the message that prompted it — for provenance display. */
  exampleMessageId?: string;
  /** Lifecycle: active rules decide; superseded rules are kept for audit/rollback but no longer consulted. */
  status?: "active" | "superseded_by_semantic_model";
  supersededAt?: string;
  /** What proved the generic model reproduces this decision (message ids + outcomes). */
  supersededEvidence?: string;
}

/** Does a conditional rule's family condition hold for this subject? */
function conditionHolds(rule: LearnedRule, subject: string | undefined, receivedAt?: string): boolean {
  if (!rule.when) return true; // unconditional
  if (subject === undefined) return false; // conditional rules need a subject to judge
  if (rule.when.subjectPattern && !new RegExp(rule.when.subjectPattern, "i").test(subject)) return false;
  if (rule.when.requireNoOutstandingAction && OUTSTANDING_ACTION_RE.test(subject)) return false;
  if (rule.when.minAgeDays !== undefined) {
    if (!receivedAt) return false;
    const ageDays = (Date.now() - Date.parse(receivedAt)) / 864e5;
    if (ageDays < rule.when.minAgeDays) return false;
  }
  return true;
}

/**
 * Per-user decision memory over the injected store. Built once per user by
 * env.ts (which does the async load); methods stay synchronous, saves are
 * write-behind through a serialized queue.
 */
export class PreferenceStore {
  private q: Promise<void> = Promise.resolve();
  private store: DomainStore<LearnedRule[]>;
  private rules: LearnedRule[];
  constructor(store: DomainStore<LearnedRule[]>, rules: LearnedRule[]) {
    this.store = store;
    this.rules = rules;
  }

  private persist(): void {
    const snapshot = [...this.rules];
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("preferences save failed:", err));
  }
  flush(): Promise<void> { return this.q; }

  listRules(): LearnedRule[] {
    return [...this.rules];
  }

  /** Mark a rule superseded (never deleted). Reversible: setRuleStatus(id, "active"). */
  setRuleStatus(ruleId: string, status: NonNullable<LearnedRule["status"]>, evidence?: string): LearnedRule | null {
    const r = this.rules.find((x) => x.ruleId === ruleId);
    if (!r) return null;
    r.status = status;
    if (status === "superseded_by_semantic_model") { r.supersededAt = new Date().toISOString(); r.supersededEvidence = evidence; }
    else { delete r.supersededAt; delete r.supersededEvidence; }
    this.persist();
    return r;
  }

  /** Add a rule. Only user confirmations are accepted; reason is mandatory. */
  addRule(input: {
    target: { kind: RuleTargetKind; value: string };
    verdict: RuleVerdict;
    reason: string;
    source: string;
    exampleMessageId?: string;
    when?: RuleCondition;
  }): LearnedRule {
    if (!input.reason.trim()) throw new Error("A learned rule needs a reason.");
    const value = input.target.value.trim().toLowerCase();
    if (!value) throw new Error("A learned rule needs a target.");
    if (input.when?.subjectPattern) new RegExp(input.when.subjectPattern, "i"); // validate early
    const kept = this.rules.filter(
      // One verdict per (target, family) — a new confirmation replaces the old
      // one for the same target+family; unconditional and conditional coexist.
      (r) =>
        !(
          r.target.kind === input.target.kind &&
          r.target.value === value &&
          (r.when?.familyLabel ?? "") === (input.when?.familyLabel ?? "")
        ),
    );
    const rule: LearnedRule = {
      ruleId: `rule-${Date.now().toString(36)}`,
      target: { kind: input.target.kind, value },
      verdict: input.verdict,
      when: input.when,
      reason: input.reason.trim(),
      origin: "user_confirmation",
      source: input.source,
      createdAt: new Date().toISOString(),
      exampleMessageId: input.exampleMessageId,
    };
    this.rules = [...kept, rule];
    this.persist();
    return rule;
  }

  removeRule(ruleId: string): boolean {
    const next = this.rules.filter((r) => r.ruleId !== ruleId);
    if (next.length === this.rules.length) return false;
    this.rules = next;
    this.persist();
    return true;
  }

  /**
   * Lookup: exact sender rule beats domain rule; among rules for the same
   * target, an unconditional rule wins, else the first conditional rule whose
   * family condition holds. Returns null when no user preference applies —
   * callers then fall back to generic heuristics.
   */
  ruleFor(fromEmail: string, subject?: string, receivedAt?: string): LearnedRule | null {
    const email = fromEmail.toLowerCase();
    const domain = email.split("@")[1] ?? "";
    const rules = this.rules.filter((r) => (r.status ?? "active") === "active"); // superseded rules are audit-only
    const pick = (candidates: LearnedRule[]): LearnedRule | null =>
      candidates.find((r) => !r.when) ?? candidates.find((r) => conditionHolds(r, subject, receivedAt)) ?? null;
    return (
      pick(rules.filter((r) => r.target.kind === "sender" && r.target.value === email)) ??
      pick(rules.filter((r) => r.target.kind === "domain" && r.target.value === domain)) ??
      null
    );
  }

  /* Convenience predicates used by the decision modules. */

  /** Tidy lanes: is this sender excluded from ALL automated handling? */
  neverAuto(fromEmail: string): LearnedRule | null {
    const r = this.ruleFor(fromEmail);
    return r && (r.verdict === "never_auto_handle" || r.verdict === "keep_in_inbox") ? r : null;
  }

  /** Forced lane, if the user pinned one. */
  forcedLane(fromEmail: string): "safe_noise" | "reference" | null {
    const r = this.ruleFor(fromEmail);
    if (r?.verdict === "safe_noise") return "safe_noise";
    if (r?.verdict === "reference") return "reference";
    return null;
  }

  /** Today/Review routing hints. */
  space(fromEmail: string): "today" | "quiet" | null {
    const r = this.ruleFor(fromEmail);
    if (r?.verdict === "prefer_today") return "today";
    if (r?.verdict === "prefer_quiet" || r?.verdict === "safe_noise") return "quiet";
    return null;
  }
}
