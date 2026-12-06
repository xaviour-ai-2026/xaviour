/**
 * Ask Xaviour — the scheduling turn and its confirmation (Phase 3A).
 * Split out of ask.ts (already past the file-size ceiling) at its natural
 * seam: this module owns "sentence → engine PROPOSAL → card" and "tap →
 * engine confirm + execute → outcome copy". The orchestrator only routes the
 * intent here and registers the pending action under its own session.
 *
 * Nothing here calls Google: the engine does, after consuming the confirmation.
 */
import type { AskAction, AskResponse } from "@xaviour/core/schemas";
import { confirm as engineConfirm, execute as engineExecute, propose as engineProposal } from "../actions/engine";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import type { RouteResult } from "./resolve";
import { describeSchedule, parseScheduleRequest, scheduleTimezone } from "./schedule";
import { tr } from "../i18n/context";

/** Registers the pending `create_event` action under the conversation and returns the card action. */
export type RegisterAction = (key: string, proposalId: string) => AskAction;

/**
 * "Schedule a meeting with Amara tomorrow at 10" → a CREATE_CALENDAR_EVENT
 * PROPOSAL in the action engine (nothing at Google yet) + a card showing exactly
 * the title, time and attendees the confirmation would create.
 */
export async function scheduleTurn(user: AuthenticatedUser, gctx: GoogleAccountContext, r: RouteResult, text: string, myEmail: string, register: RegisterAction): Promise<AskResponse> {
  const people = r.target?.emails[0] ? [{ name: r.target.label, email: r.target.emails[0] }] : [];
  const parsed = parseScheduleRequest(text, { now: Date.now(), timeZone: scheduleTimezone(), people, selfEmail: gctx.account.email || myEmail, unresolvedName: r.unresolvedName });
  const t = tr().answers.schedule;
  if (!parsed.ok) {
    const ask = parsed.reason === "no_time" ? t.askTime : parsed.reason === "no_day" ? t.askDay : t.past;
    return { lead: t.canPut, prose: ask, grounding: "unknown" };
  }
  const req = parsed.request;
  if (req.unresolvedName && req.attendees.length === 0) {
    return { lead: t.noAddressLead(req.unresolvedName), prose: t.noAddressProse, grounding: "unknown" };
  }
  const proposed = await engineProposal(user, gctx.account.id, {
    action: { type: "CREATE_CALENDAR_EVENT", params: { summary: req.summary, start: req.start, end: req.end, attendees: req.attendees } },
    origin: "user", // the user's own instruction, parsed deterministically — no model involved
    evidence: [{ askText: text.slice(0, 200) }],
  });
  if (!proposed.ok) {
    const why = proposed.outcome === "MISSING_CAPABILITY" ? t.missingCapability : proposed.reason;
    return { lead: t.cantPropose, prose: why, grounding: "unknown" };
  }
  const copy = describeSchedule(req);
  return {
    lead: t.proposalLead,
    prose: copy.prose,
    grounding: "known",
    objects: [{ kind: "event", id: proposed.proposal.id, title: req.summary, subtitle: req.whenLabel, meta: req.attendees.length ? [t.attendees(req.attendees.length)] : [t.noAttendees] }],
    resultCard: { label: t.cardLabel, detail: copy.detail, actions: [register("create", proposed.proposal.id)] },
  };
}

/** The user tapped "Confirm & add to calendar": record the confirmation, execute, report honestly. */
export async function confirmCreateEvent(user: AuthenticatedUser, proposalId: string): Promise<AskResponse> {
  const t = tr().answers.schedule;
  const c = await engineConfirm(user, proposalId);
  if (!c.ok) return { lead: t.cantConfirm, prose: c.reason ?? t.noLongerValid, grounding: "unknown" };
  const r = await engineExecute(user, proposalId);
  if (r.ok) {
    const ref = (r.execution.googleResourceRef ?? {}) as { htmlLink?: string; attendeeCount?: number; invitationsSent?: boolean };
    const invites = ref.invitationsSent && ref.attendeeCount ? t.invitations(ref.attendeeCount) : "";
    const link = ref.htmlLink ? t.openIt(ref.htmlLink) : "";
    return { lead: t.addedLead, prose: [invites, link].filter(Boolean).join(" ") || t.inCalendar, grounding: "known", objects: [{ kind: "event", id: proposalId, title: t.created, subtitle: r.status === "already_executed" ? t.alreadyThere : t.inGoogle }] };
  }
  const why = r.status === "needs_reconcile" ? t.reconcile : r.reason;
  return { lead: t.notAdded, prose: why, grounding: "unknown" };
}
