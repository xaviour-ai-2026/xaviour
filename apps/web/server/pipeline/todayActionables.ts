/**
 * TODAY ACTIONABLE CARDS — v7 shape (lead → context → recommendation → one
 * primary · one secondary · quiet More) for ACTIONABLE families.
 *
 * Actions are DERIVED, not looked up: current semantic state (family, resource,
 * deadline) + lifecycle (reminders, reopened-after-waiting, snooze history) +
 * related evidence (state reconciliation: later confirmation, my own reply to
 * the sender) + user history (never-auto rule). Every key maps to an EXISTING
 * lifecycle state (waiting / resolved / snoozed / ignored) — never a new
 * capability. "I already fixed this" resolves the current family only; no
 * sender preference is learned here (that stays the explicit Review path).
 */
import type { Decision } from "@xaviour/core/schemas";
import type { MessageMetadata } from "../google/gmail";
import { actionableDecisionId, type ActionableFamily } from "./actionables";
import { companyOf, initials } from "./buildSnapshot";
import type { PreferenceStore } from "./preferences";
import { reconcileActionable, wroteBackAfter, type Resolution } from "./reconcile";
import { tr } from "../i18n/context";

type Act = NonNullable<Decision["primary"]>;
type Alt = Decision["alternatives"][number];

const PAYMENT = new Set(["past_due_invoice", "payment_failed", "billing_update_required"]);
const LAPSABLE = new Set(["account_deletion", "credential_expiry", "service_suspension"]);

/** Per-request copy (tr() is request-scoped, so these are functions, not module constants). */
const T = () => tr().engine.todayActionables;
const stateWord = (st: string) => (tr().engine.actionables.stateName as Record<string, string>)[st] ?? st.replace("_", " ");
const REMIND = (): Alt => ({ key: "snoozed", ...T().alt.remind });
const NOT_RELEVANT = (): Alt => ({ key: "ignored", ...T().alt.notRelevant });
const FIXED = (): Alt => ({ key: "resolved", ...T().alt.fixed });
const STILL_WAITING = (): Alt => ({ key: "waiting", ...T().alt.stillWaiting });

interface Situation {
  f: ActionableFamily;
  ageDays: number;
  reminders: number;
  deadlinePassed: boolean;
  resolution: Resolution | null;
  wroteBack: MessageMetadata | null;
  rule: boolean;
}

/**
 * The contextual action set for one situation. Order of precedence:
 * reconciliation (resolved) → lifecycle (reopened / chased) → my own reply →
 * family default. One primary, one secondary, the rest under More.
 */
export function contextualActions(s: Situation): { primary: Act; secondary: Act; more: Alt[]; recommend: string; kicker: string } {
  const { f, resolution, wroteBack, reminders } = s;
  const t = T();
  const recommendMap = t.recommend as Record<string, string>;
  const open = (t.openLabel as Record<string, string>)[f.actionFamily] ?? t.openTask;
  const opened: Act = { key: "waiting", label: open, outcome: t.act.openOutcome(PAYMENT.has(f.actionFamily)), opensOriginal: true };
  const fixed: Act = { key: "resolved", ...t.act.fixed, opensOriginal: false };
  const remind: Act = { key: "snoozed", ...t.act.remind, opensOriginal: false };

  // 1) Later evidence says it resolved itself → clearing is the useful outcome.
  if (resolution) {
    const clear: Act = { key: "resolved", ...t.act.clear, opensOriginal: false };
    const watch: Act = { key: "waiting", ...t.act.watch, opensOriginal: false };
    return { primary: clear, secondary: watch, more: [remindAlt(), NOT_RELEVANT()], recommend: resolution.strength === "confirmed" ? t.recommendResolvedConfirmed : t.recommendResolvedLikely, kicker: t.kicker.looksResolved };
  }
  // 2) They chased again after you marked it waiting/resolved → the ask is fresh again.
  if (f.reopenedFrom === "waiting" || f.reopenedFrom === "resolved") {
    return { primary: opened, secondary: fixed, more: [STILL_WAITING(), remindAlt(), NOT_RELEVANT()], recommend: t.recommendChased(stateWord(f.reopenedFrom)), kicker: t.kicker.chasedAgain };
  }
  // 3) You wrote to them after the notice → most likely on it; waiting is the honest state.
  if (wroteBack) {
    const waiting: Act = { key: "waiting", ...t.act.waitingReply, opensOriginal: false };
    return { primary: waiting, secondary: fixed, more: [remindAlt(), NOT_RELEVANT()], recommend: t.recommendWroteBack, kicker: t.kicker.youReplied };
  }
  // 4) Family default, tuned by evidence.
  if (LAPSABLE.has(f.actionFamily)) {
    const lapse: Act = { key: "ignored", ...t.act.lapse, opensOriginal: false };
    return { primary: opened, secondary: lapse, more: [FIXED(), remindAlt()], recommend: recommendMap[f.actionFamily]!, kicker: t.kicker.needsAction };
  }
  const secondary = reminders >= 2 && !s.deadlinePassed ? remind : fixed;
  const more = secondary === remind ? [FIXED(), NOT_RELEVANT()] : [remindAlt(), NOT_RELEVANT()];
  return { primary: opened, secondary, more, recommend: recommendMap[f.actionFamily] ?? t.recommend.action_required_generic, kicker: s.deadlinePassed ? t.kicker.deadlinePassed : t.kicker.needsAction };

  function remindAlt(): Alt { return f.history.some((h) => h.state === "snoozed") ? { ...REMIND(), title: t.alt.remindAgain } : REMIND(); }
}

/** Free-text deadline → has it passed? Unparseable → false (never claim a passed deadline we can't read). */
function deadlinePassed(deadline: string | undefined): boolean {
  if (!deadline) return false;
  if (/\b(today|tomorrow)\b/i.test(deadline)) return false;
  const m = deadline.match(/([A-Z][a-z]+ \d{1,2}(?:, \d{4})?)|(\d{1,2}\/\d{1,2}\/\d{2,4})/);
  if (!m) return false;
  const t = Date.parse(m[1] ? `${m[1]}${/\d{4}/.test(m[1]) ? "" : ` ${new Date().getFullYear()}`}` : m[2]!);
  return !Number.isNaN(t) && t < Date.now() - 864e5;
}

/**
 * Build Today decision cards for actionable families. `corpus` = everything we
 * hold (index + fresh working set) so reconciliation can see later mail.
 */
export function buildActionableDecisions(families: ActionableFamily[], corpus: MessageMetadata[], prefs?: PreferenceStore): Decision[] {
  const t = T();
  return families.map((f) => {
    const what = (t.what as Record<string, string>)[f.actionFamily] ?? t.what.action_required_generic;
    const whatBare = (t.whatBare as Record<string, string>)[f.actionFamily] ?? t.whatBare.action_required_generic;
    const ageDays = Math.floor((Date.now() - Date.parse(f.primary.receivedAt)) / 864e5);
    const resource = f.resource ? f.resource.replace(/^\w+:/, "") : "";
    const resPart = resource ? ` (${resource})` : "";
    const deadlinePart = f.deadline ? ` — ${f.deadline}` : "";
    const reminders = f.context.length;
    const rule = (prefs?.neverAuto(f.fromEmail) ?? null) !== null;
    const resolution = reconcileActionable(f, corpus);
    const wroteBack = resolution ? null : wroteBackAfter(f, corpus);
    const s: Situation = { f, ageDays, reminders, deadlinePassed: deadlinePassed(f.deadline), resolution, wroteBack, rule };
    const cx = contextualActions(s);

    // The deadline regex reads mail-extracted text, so it also knows the Spanish words (additive only).
    const chip: NonNullable<Decision["chip"]> =
      resolution ? { tone: "calm", label: resolution.strength === "confirmed" ? t.chip.resolved : t.kicker.looksResolved }
      : f.reopenedFrom ? { tone: "now", label: t.kicker.chasedAgain }
      : s.deadlinePassed ? { tone: "now", label: t.kicker.deadlinePassed }
      : f.deadline ? { tone: /today|tomorrow|\b[1-3] days?\b|\bhoy\b|ma[ñn]ana|\b[1-3] d[ií]as?\b/i.test(f.deadline) ? "now" : "soon", label: t.chip.deadline(f.deadline) }
      : ["past_due_invoice", "payment_failed", "account_deletion"].includes(f.actionFamily) ? { tone: "now", label: reminders > 0 ? t.chip.notices(reminders + 1) : t.chip.needsYou }
      : { tone: "soon", label: ageDays === 0 ? t.chip.arrivedToday : t.chip.daysOld(ageDays) };

    const ask = f.primary.subject.replace(/^\s*(\[?(action required|reminder|final reminder|important)\]?[:\s-]*)+/i, "").trim();
    const generic = f.actionFamily === "action_required_generic" || f.actionFamily === "deadline_generic";
    const ev = resolution?.evidence[0];
    // Name the thing the evidence talks about (booking/order/invoice…) and what happened to it — from the subjects, never invented.
    const evAll = (resolution?.evidence ?? []).map((m) => m.subject).join(" ");
    const noun = evAll.match(/\b(booking|reservation|order|subscription|invoice|renewal|key|token|certificate|account)\b/i)?.[1]?.toLowerCase() ?? (PAYMENT.has(f.actionFamily) ? "payment" : "request");
    const happened = /\b(paid|payment|receipt)\b/i.test(evAll) ? t.happened.paid : /\b(renewed|regenerated|created|rotated)\b/i.test(evAll) ? t.happened.renewed : /\b(restored|reactivated|resumed)\b/i.test(evAll) ? t.happened.restored : t.happened.through;
    const lead = resolution && ev
      ? t.leadResolved(f.sender, what, resPart, (t.theNoun as Record<string, string>)[noun] ?? t.theNoun.request, happened)
      : generic && ask
        ? `${f.sender}: “${ask.slice(0, 90)}${ask.length > 90 ? "…" : ""}”${deadlinePart}.`
        : t.leadSays(f.sender, what, resPart, deadlinePart);
    const context = [
      resolution && ev ? `${t.ctx.arrived(ev.subject.slice(0, 80), agoLabel(ev.receivedAt))}${resolution.evidence.length > 1 ? t.ctx.followedBy(resolution.evidence.length - 1) : ""}` : null,
      f.reopenedFrom ? t.ctx.reopened(stateWord(f.reopenedFrom)) : null,
      wroteBack ? t.ctx.wroteTo(agoLabel(wroteBack.receivedAt)) : null,
      reminders > 0 ? t.ctx.grouped(reminders) : ageDays === 0 ? t.ctx.firstToday : t.ctx.firstAgo(ageDays),
      rule ? t.ctx.neverAuto(f.fromEmail) : null,
      t.ctx.onlyTracks,
    ].filter(Boolean).join(". ") + ".";

    const facts: NonNullable<Decision["facts"]> = [
      { label: t.fact.what, value: `${whatBare}${resource ? ` · ${resource}` : ""}` },
      ...(resolution ? [{ label: t.fact.laterEvidence, value: resolution.why }] : []),
      ...(f.deadline ? [{ label: t.fact.deadline, value: f.deadline }] : []),
      { label: t.fact.notices, value: `${reminders + 1}${reminders > 0 ? t.fact.earlier(f.context.map((c) => c.receivedAt.slice(5, 10)).join(", ")) : ""}` },
      { label: t.fact.newest, value: `${ageDays === 0 ? t.fact.today : t.fact.daysAgo(ageDays)} · ${f.fromEmail}` },
      { label: t.fact.state, value: f.reopenedFrom ? t.fact.reopened(stateWord(f.reopenedFrom)) : stateWord(f.state) },
    ];

    return {
      decisionId: actionableDecisionId(f.familyKey),
      state: "pending" as const,
      person: { personId: `p-${f.fromEmail}`, name: f.sender, role: t.senderRole, initials: initials(f.sender) },
      urgency: resolution ? t.kicker.looksResolved : f.deadline ? t.urgency.deadline(f.deadline) : ageDays === 0 ? t.chip.arrivedToday : t.urgency.newestAgo(ageDays),
      kicker: cx.kicker,
      headline: f.primary.subject,
      narrative: t.narrative(f.sender, what, resPart, reminders),
      workSteps: [...(resolution ? t.workSteps.resolved : t.workSteps.open)],
      recommendedAction: { title: cx.recommend, buttonLabel: cx.primary.label, outcome: cx.primary.outcome },
      alternatives: cx.more,
      nextUp: "",
      confidence: 100,
      reasons: [
        { title: t.whyHere, detail: t.whyHereDetail(f.fromEmail, f.deadline ? ` · ${f.deadline}` : "") },
        ...(resolution ? [{ title: t.whyResolved, detail: resolution.why }] : []),
      ],
      evidenceExcerpt: f.primary.subject,
      sourceRef: { providerMessageId: f.primary.id, providerConversationId: f.primary.threadId, sender: f.primary.fromEmail, receivedAt: f.primary.receivedAt },
      lead, context, chip, company: companyOf(f.fromEmail, f.sender), family: f.actionFamily, facts,
      primary: cx.primary,
      secondary: cx.secondary,
      hasDraft: false,
      related: resolution ? resolution.evidence.slice(0, 2).map((m, i) => ({ label: i === 0 ? t.related.confirmation : t.related.laterUpdate, subject: m.subject, receivedAt: m.receivedAt, providerConversationId: m.threadId, providerMessageId: m.id })) : undefined,
      reconciled: resolution ? { strength: resolution.strength, why: resolution.why } : undefined,
    };
  });
}

function agoLabel(iso: string): string {
  const a = T().ago;
  const h = Math.max(0, (Date.now() - Date.parse(iso)) / 36e5);
  if (h < 1) return a.justNow;
  if (h < 24) return a.hours(Math.round(h));
  return a.days(Math.round(h / 24));
}
