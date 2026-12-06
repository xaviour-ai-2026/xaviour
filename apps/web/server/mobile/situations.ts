/**
 * The vNext mobile projection: Snapshot → xaviour.mobile.situations/1.
 *
 * A PURE function over state the pipeline already holds — the same snapshot `/api/data` serves,
 * with Live Now already filtered by the durable signal lifecycle (lease, expiry, resolution). It
 * re-implements no mail reasoning and reads no provider. Mapping:
 *   Today    ← pending Decisions (needs you now / soon)
 *   Decide   ← open Review items (judgment, recommendation, clarification, correction)
 *   Waiting  ← unresolved Waiting items (someone else, or you, owes the next move)
 *   Tidy     ← the Tidy plan and its current job (safe, reversible, handled quietly)
 *   Live Now ← the single most urgent perishable signal still inside its verified lease
 * Absent facts stay absent: no invented relationship, deadline, draft or evidence.
 */
import { createHash, createHmac } from "node:crypto";
import type { Decision, DraftState, Person, PersonRef, ReviewItem, Signal, TidyJob, WaitingItem } from "@xaviour/core/schemas";
import type { Snapshot } from "../pipeline/store";
import type { HandledMetrics } from "../pipeline/handledMetrics";
import { currentDateLocale, tr } from "../i18n/context";
import { mobileCopy } from "./situationsCopy";
import {
  SITUATIONS_CONTRACT,
  type ActionDTO, type AttentionLevel, type CalendarDayDTO, type LiveNowDTO, type MobileSituationsResponse, type PartyDTO,
  type SectionDTO, type SectionKey, type SituationDTO,
} from "./situationsContract";

export interface ProjectionInput {
  snapshot: Snapshot;
  connection: MobileSituationsResponse["connection"];
  tidyJob: TidyJob | null;
  /** A prepared reply that ALREADY exists for a decision. The projection never prepares one. */
  draftFor: (decisionId: string) => DraftState | undefined;
  now: number;
  /** Per-user secret key for opaque Situation ids (situationsService.idKeyFor). */
  idKey: string;
  /** Truthful Handled metrics from action records (handledMetrics.ts). */
  handled: HandledMetrics;
}

/* ── ids: opaque to the phone, prefixed so the action route knows which store owns them ── */

export const SITUATION_ID = /^(t|d|w|l):[A-Za-z0-9_-]{22}$|^tidy:plan$/;
export const TIDY_ID = "tidy:plan";
type IdPrefix = "t" | "d" | "w" | "l";

/**
 * Store ids embed Gmail message/thread ids, which must never reach the phone. The public id is a
 * keyed (HMAC), per-user token over the store id — not reversible offline even though Gmail ids are
 * guessable from a timestamp — and the server maps it back with rawIdOf (no stored map).
 */
export function publicId(idKey: string, prefix: IdPrefix, raw: string): string {
  return `${prefix}:${createHmac("sha256", idKey).update(`${prefix}\u0000${raw}`).digest("base64url").slice(0, 22)}`;
}

/** Server-side reverse lookup over the user's own snapshot: which record does this public id name? */
export function rawIdOf(snapshot: Snapshot, idKey: string, id: string): string | null {
  const prefix = id.slice(0, 1) as IdPrefix;
  const pool = prefix === "t" ? snapshot.decisions.map((d) => d.decisionId)
    : prefix === "d" ? snapshot.review.map((r) => r.reviewId)
      : prefix === "w" ? snapshot.waiting.map((w) => w.waitingId)
        : prefix === "l" ? snapshot.signals.map((x) => x.signalId) : [];
  return pool.find((raw) => publicId(idKey, prefix, raw) === id) ?? null;
}

/** Only "d-" decisions have a draftable thread (drafts.isDraftable) — kept local so this file stays pure. */
const draftable = (d: Decision) => d.decisionId.startsWith("d-") && ["reply_needed", "uncertain"].includes(d.replyDisposition?.disposition ?? "");

/** Stable short hash; actions must echo the version they were shown. */
export function versionOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
}

/**
 * The version binds what an action acts on — the offered actions, their confirmations, the prepared
 * text, the recommendation, the Tidy count/job — NOT display text that ages on every snapshot
 * rebuild ("2 h ago", "before tomorrow") nor Live Now's verification lease, which renews every few
 * minutes. Otherwise a tap would be refused as stale although nothing the user decided on changed.
 */
const VOLATILE = new Set(["summary", "party", "nextMove", "label", "what", "context", "source", "verifiedUntil", "peekLabel", "needLabel", "clearsLabel"]);
function bindingView(dto: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(dto)) {
    if (VOLATILE.has(k)) continue;
    const t = k === "track" && v ? (v as { since: string; nextCheckAt: string | null; late: boolean }) : null;
    out[k] = t ? { since: t.since, nextCheckAt: t.nextCheckAt, late: t.late } : v;
  }
  return out;
}
const withVersion = <T extends { version: string }>(dto: Omit<T, "version">): T =>
  ({ ...dto, version: versionOf(bindingView(dto as Record<string, unknown>)) }) as T;

const nonEmpty = (s: string | null | undefined): string | null => (s && s.trim() ? s.trim() : null);
export const shortDate = (iso: string) => new Date(iso).toLocaleDateString(currentDateLocale(), { day: "numeric", month: "short" });

function act(actionId: string, label: string, role: ActionDTO["role"], effect: ActionDTO["effect"], doneLabel: string, extra: Partial<ActionDTO> = {}): ActionDTO {
  return { actionId, label, role, effect, reversible: false, confirm: null, input: null, doneLabel, ...extra };
}
const asRole = (a: ActionDTO, role: ActionDTO["role"]): ActionDTO => ({ ...a, role });
function orbitOf(actions: (ActionDTO | null | undefined)[]): ActionDTO[] {
  const seen = new Set<string>();
  return actions.filter((a): a is ActionDTO => !!a && !seen.has(a.actionId) && !!seen.add(a.actionId)).slice(0, 4).map((a) => asRole(a, "orbit"));
}

/** Relationship = what the people index actually knows about this person; null when it knows nothing. */
function partyOf(ref: PersonRef, people: Person[]): PartyDTO {
  const p = people.find((x) => x.personId === ref.personId);
  return {
    name: ref.name,
    initials: ref.initials || ref.name.slice(0, 2).toUpperCase(),
    relationshipLabel: nonEmpty(p?.role) ?? nonEmpty(p?.company) ?? nonEmpty(ref.role) ?? (p?.messageCount === 1 ? mobileCopy().firstTime : null),
  };
}

/* ── Today ← Decisions ── */

function todaySituation(d: Decision, people: Person[], draftFor: ProjectionInput["draftFor"], idKey: string): SituationDTO {
  const c = mobileCopy();
  const choice = (o: NonNullable<Decision["primary"]>, role: ActionDTO["role"]) =>
    o.opensOriginal ? null : act(`choose:${o.key}`, o.label, role, "xaviour_state", nonEmpty(o.outcome) ?? c.action.answered, { reversible: true });
  const primaryChoice = d.primary
    ? choice(d.primary, "primary")
    : nonEmpty(d.recommendedAction?.buttonLabel)
      ? act("choose:recommended", d.recommendedAction.buttonLabel, "primary", "xaviour_state", nonEmpty(d.recommendedAction.outcome) ?? c.action.answered, { reversible: true })
      : null;
  const secondaryChoice = d.secondary ? choice(d.secondary, "secondary") : null;
  const later = act("defer", c.action.later, "secondary", "xaviour_state", c.action.later_done, { reversible: true });

  const cached = draftable(d) ? draftFor(d.decisionId) : undefined;
  const ready = cached?.status === "ready" && !!nonEmpty(cached.body);
  const prepared = draftable(d) ? { kind: "draft" as const, label: c.label.prepared, text: ready ? cached!.body! : null, status: ready ? ("ready" as const) : ("on_request" as const) } : null;
  const saveDraft = ready
    ? act("save_draft", c.action.saveDraft, "primary", "gmail_draft", c.action.saveDraft_done, { confirm: c.action.saveDraft_confirm(d.person.name), input: "draft_text" })
    : null;
  const prepareReply = prepared && !ready ? act("prepare_reply", c.action.prepareReply, "secondary", "read", c.action.prepareReply_done) : null;

  const primary = saveDraft ?? primaryChoice;
  const secondary = [saveDraft ? asRole(primaryChoice ?? later, "secondary") : null, secondaryChoice, prepareReply, later]
    .filter((a): a is ActionDTO => !!a && a.actionId !== primary?.actionId);
  const uniqueSecondary = secondary.filter((a, i) => secondary.findIndex((b) => b.actionId === a.actionId) === i);
  const corrections = d.decisionId.startsWith("act-") ? [act("choose:ignored", c.action.notImportant, "correction", "xaviour_state", c.action.notImportant_done, { reversible: true })] : [];
  const tone = d.chip?.tone;
  const attention: AttentionLevel = tone === "now" ? "now" : tone === "calm" ? "calm" : "soon";
  const commitment = d.replyDisposition?.commitment;

  return withVersion<SituationDTO>({
    situationId: publicId(idKey, "t", d.decisionId),
    section: "today",
    kind: "decision",
    attentionLevel: attention,
    label: ready ? c.label.prepared : nonEmpty(d.kicker) ?? c.label.decision,
    title: d.headline,
    summary: nonEmpty(d.lead) ?? nonEmpty(d.narrative),
    party: partyOf(d.person, people),
    nextMove: { owner: "you", label: c.move.yours, when: nonEmpty(commitment?.windowLabel) },
    dueAt: commitment?.dueAt ?? null,
    receivedAt: d.sourceRef.receivedAt,
    sourceLabel: c.gmail,
    recommendation: null,
    prepared,
    alternative: null,
    track: null,
    tidy: null,
    primaryAction: primary,
    secondaryActions: uniqueSecondary,
    answers: [],
    corrections,
    orbitActions: orbitOf([primary, ...uniqueSecondary, ...corrections]),
    canCorrect: corrections.length > 0,
    hasDetail: true,
  });
}

/* ── Decide ← Review ── */

function decideSituation(r: ReviewItem, idKey: string): SituationDTO {
  const c = mobileCopy();
  const recommendation = nonEmpty(r.recommendation) ?? nonEmpty(r.belief);
  const clarification = !recommendation;
  const answer = (ch: ReviewItem["choices"][number], role: ActionDTO["role"]) =>
    act(`answer:${ch.key}`, ch.label, role, "xaviour_state", c.action.answered);
  const [first, ...rest] = r.choices;
  const [subjectName, ...subjectRest] = r.subject.split(" · ");
  const party: PartyDTO | null = nonEmpty(subjectName)
    ? { name: subjectName!.trim(), initials: initialsOf(subjectName!), relationshipLabel: nonEmpty(subjectRest.join(" · ")) }
    : null;
  const primary = !clarification && first ? answer(first, "primary") : null;
  const corrections = clarification ? [] : rest.map((ch) => answer(ch, "correction"));
  const alt = !clarification ? rest[0] : undefined;

  return withVersion<SituationDTO>({
    situationId: publicId(idKey, "d", r.reviewId),
    section: "decide",
    kind: clarification ? "clarification" : "recommendation",
    attentionLevel: "soon",
    label: clarification ? c.label.clarify : c.label.forJudgment,
    title: r.question,
    summary: nonEmpty(r.why) ?? nonEmpty(r.reason) ?? nonEmpty(r.narrative),
    party,
    nextMove: { owner: "you", label: clarification ? c.move.answer : c.move.call, when: nonEmpty(r.meta) },
    dueAt: null,
    receivedAt: r.sourceRef.receivedAt,
    sourceLabel: c.gmail,
    recommendation,
    prepared: null,
    alternative: alt ? { title: alt.label, detail: nonEmpty(alt.detail) ?? nonEmpty(alt.lead) ?? "", actionId: `answer:${alt.key}` } : null,
    track: null,
    tidy: null,
    primaryAction: primary,
    secondaryActions: [],
    answers: clarification ? r.choices.map((ch) => answer(ch, "answer")) : [],
    corrections,
    orbitActions: orbitOf(clarification ? r.choices.map((ch) => answer(ch, "answer")) : [primary, ...corrections]),
    canCorrect: corrections.length > 0,
    hasDetail: true,
  });
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1]![0] ?? "" : "")).toUpperCase() || "·";
}

/* ── Waiting ← Waiting items ── */

function waitingSituation(w: WaitingItem, people: Person[], idKey: string): SituationDTO {
  const c = mobileCopy();
  const theirs = w.direction === "owed_to_you";
  const attention: AttentionLevel = w.aging === "overdue" ? "overdue" : w.aging === "warming" ? "soon" : "calm";
  const nudge = theirs ? nonEmpty(w.draftedNudge) : null;
  // Once the nudge is saved (state "nudged") it is in Drafts: never offer to save a second copy.
  const saveNudge = nudge && w.state !== "nudged"
    ? act("save_nudge", c.action.saveNudge, "primary", "gmail_draft", c.action.saveNudge_done, { confirm: c.action.saveNudge_confirm(w.counterpart.name), input: "draft_text" })
    : null;
  return withVersion<SituationDTO>({
    situationId: publicId(idKey, "w", w.waitingId),
    section: "waiting",
    kind: "waiting",
    attentionLevel: attention,
    label: w.aging === "overdue" ? c.label.pastDue : theirs ? c.label.watching : c.label.youOwe,
    title: w.subject,
    summary: nonEmpty(w.narrative),
    party: partyOf(w.counterpart, people),
    nextMove: { owner: theirs ? "them" : "you", label: theirs ? c.move.theirs(w.counterpart.name) : c.move.yours, when: null },
    dueAt: null,
    receivedAt: w.sourceRef.receivedAt,
    sourceLabel: c.gmail,
    recommendation: null,
    prepared: nudge ? { kind: "nudge", label: c.action.saveNudge, text: nudge, status: "ready" } : null,
    alternative: null,
    // A soft review point is an internal check, never shown as a due date (waiting.ts contract).
    track: { since: w.waitingSince, sinceLabel: c.since(shortDate(w.waitingSince)), nextCheckAt: w.softReview ? null : w.nextStep.at, nextCheckLabel: w.softReview ? null : nonEmpty(w.nextStep.description), late: w.aging === "overdue" },
    tidy: null,
    primaryAction: saveNudge,
    secondaryActions: [],
    answers: [],
    corrections: [],
    orbitActions: orbitOf([saveNudge]),
    canCorrect: false,
    hasDetail: true,
  });
}

/* ── Tidy ← plan + job ── */

function tidySituation(snapshot: Snapshot, job: TidyJob | null, handled: HandledMetrics): SituationDTO | null {
  const c = mobileCopy();
  const plan = snapshot.tidy;
  const liveJob = job && (job.status === "running" || job.status === "undoing" || (job.status === "complete" && !job.undoneAt)) ? job : null;
  const ready = plan.safeToTidy;
  // Handled exists while something is ready, a job is live, or Xaviour currently holds mail it archived.
  if (!liveJob && ready <= 0 && handled.handledCurrent <= 0) return null;
  const running = liveJob?.status === "running" || liveJob?.status === "undoing";
  const done = liveJob?.status === "complete";
  const start = !liveJob && ready > 0
    ? act("tidy_start", c.action.tidyStart(ready), "primary", "gmail_archive", c.action.tidyStart_done, { reversible: true, confirm: c.action.tidyStart_confirm(ready) })
    : null;
  const undo = done ? act(`tidy_undo:${liveJob!.jobId}`, c.action.tidyUndo, "primary", "gmail_archive", c.action.tidyUndo_done) : null;
  const groups = plan.categories.filter((g) => g.count > 0).map((g) => ({ label: g.label, count: g.count }));
  const categoryLabel = tr().engine.tidyPlan.category;
  const handledCategories = handled.categories.map((x) => ({ label: categoryLabel[x.key], count: x.count }));
  const handledLines = [
    handled.handledCurrent > 0 ? c.handled.current(handled.handledCurrent) : null,
    handled.verifiedHandled > 0 ? c.handled.verified(handled.verifiedHandled) : null,
    handled.restored > 0 ? c.handled.restored(handled.restored) : null,
    handled.unknown > 0 ? c.handled.unknown(handled.unknown) : null,
    c.handled.routine(handled.knownRoutine),
  ].filter((x): x is string => !!x);
  // Title: a live job speaks for itself; otherwise what Xaviour actually handled recently (never the index count).
  const title = running ? c.tidyTitle.running
    : done ? c.tidyTitle.done(handled.handledRecently > 0 ? handled.handledRecently : liveJob!.moved)
      : ready > 0 ? c.tidyTitle.ready(ready) : c.tidyTitle.handled(handled.handledCurrent);
  return withVersion<SituationDTO>({
    situationId: TIDY_ID,
    section: "tidy",
    kind: "tidy",
    attentionLevel: "calm",
    label: running ? c.label.tidyRunning : done || ready <= 0 ? c.label.tidyDone : c.label.tidyReady,
    title,
    summary: ready > 0 && groups.length ? groups.map((g) => g.label).join(" · ") : handledCategories.length ? handledCategories.map((g) => g.label).join(" · ") : c.handled.nothingNeeded,
    party: null,
    nextMove: null,
    dueAt: null,
    receivedAt: null,
    sourceLabel: null,
    recommendation: null,
    prepared: null,
    alternative: null,
    track: null,
    tidy: {
      readyCount: ready,
      groups,
      examples: plan.examples.slice(0, 5),
      protectedGroups: plan.protectedGroups.filter((g) => g.count > 0).map((g) => ({ label: g.label, count: g.count })),
      continuous: plan.continuousTidy,
      job: liveJob ? { jobId: liveJob.jobId, status: liveJob.status, approved: liveJob.approved, moved: liveJob.moved, held: liveJob.skipped, failed: liveJob.failed, restored: liveJob.restored, origin: liveJob.origin, outcome: liveJob.outcome, outcomeLabel: liveJob.outcome ? c.jobOutcome[liveJob.outcome] : undefined } : null,
      handled: {
        knownRoutine: handled.knownRoutine, handledCurrent: handled.handledCurrent, verifiedHandled: handled.verifiedHandled,
        handledRecently: handled.handledRecently, restored: handled.restored, unknown: handled.unknown, lines: handledLines, categories: handledCategories,
      },
      autoHandle: { enabled: plan.continuousTidy, title: c.autoHandle.title, explanation: c.autoHandle.explanation, stateLabel: plan.continuousTidy ? c.autoHandle.on : c.autoHandle.off },
    },
    primaryAction: start ?? undo,
    secondaryActions: [],
    answers: [],
    corrections: [],
    orbitActions: orbitOf([start ?? undo]),
    canCorrect: false,
    hasDetail: true,
  });
}

/* ── Today's calendar ← the snapshot's day panel (the real Google Calendar read; nothing new is fetched) ── */

function calendarOf(day: Snapshot["calendar"], now: number): CalendarDayDTO {
  const items = day.items.map((i) => ({
    when: i.timeLabel, title: i.title, detail: i.narrative || null,
    startsAt: i.startsAt ?? null, endsAt: i.endsAt ?? null, allDay: i.allDay ?? false,
  }));
  const upcoming = items.find((i) => !i.allDay && i.startsAt !== null && Date.parse(i.startsAt) > now);
  return { dayLabel: day.dayLabel, headline: day.headline, summary: day.summary, items, next: upcoming ? { when: upcoming.when, title: upcoming.title } : null };
}

/* ── Live Now ← signals (already lifecycle-filtered by the store) ── */

const PERISHABLE_MS = 24 * 3600_000;

/** Live Now is perishable reality only: a renewal window or a booking days away is not "now". */
function perishable(s: Signal, now: number): boolean {
  const at = s.expiry.at ? Date.parse(s.expiry.at) : null;
  switch (s.kind) {
    case "otp": case "security": case "event": return true;
    case "flight": return Date.parse(s.departsAt) - now <= PERISHABLE_MS;
    case "delivery": case "reservation": return at !== null && at - now <= PERISHABLE_MS;
    case "renewal": return false;
  }
}

function liveNowOf(signals: Signal[], now: number, idKey: string): LiveNowDTO | null {
  const c = mobileCopy();
  const candidates = signals.filter((s) => perishable(s, now));
  const urgent = (s: Signal) => s.kind === "otp" || s.kind === "security";
  const at = (s: Signal) => (s.expiry.at ? Date.parse(s.expiry.at) : Number.MAX_SAFE_INTEGER);
  const s = candidates.sort((a, b) => Number(urgent(b)) - Number(urgent(a)) || at(a) - at(b))[0];
  if (!s) return null;
  const category: LiveNowDTO["category"] =
    s.kind === "flight" ? "flight" : s.kind === "delivery" ? "package" : s.kind === "reservation" ? "reservation"
      : s.kind === "event" ? "calendar" : s.kind === "otp" ? "code" : "security";
  const verb = s.kind === "flight" ? c.live.flight : s.kind === "delivery" ? c.live.delivery : s.kind === "otp" ? c.live.code
    : s.kind === "reservation" || s.kind === "event" ? c.live.starts : null;
  const source = s.kind === "flight" ? s.carrier : s.kind === "delivery" ? s.carrier : s.kind === "reservation" ? s.venue
    : s.kind === "security" ? s.service : s.kind === "event" ? c.calendar : s.sourceRef.sender;
  const needsAction = urgent(s);
  const actions = [
    s.sensitive ? act("reveal_code", c.action.reveal, "primary", "read", c.action.reveal_done) : null,
    act("resolve", c.action.resolve, s.sensitive ? "secondary" : "primary", "xaviour_state", c.action.resolve_done),
  ].filter((a): a is ActionDTO => !!a);
  const detail = "detail" in s ? s.detail : "";
  return withVersion<LiveNowDTO>({
    liveId: publicId(idKey, "l", s.signalId),
    category,
    source: nonEmpty(source) ?? nonEmpty(s.typeLabel) ?? c.gmail,
    title: s.title,
    what: nonEmpty(s.summary) ?? nonEmpty(s.meta) ?? "",
    peekVerb: s.expiry.at ? verb : null,
    peekLabel: s.kind === "security" ? (s.event === "sign_in" ? c.live.newSignIn : c.live.accountChange) : s.title,
    needsAction,
    needLabel: s.kind === "security" ? c.live.checkItWasYou : s.kind === "otp" ? c.live.codeReady : c.live.nothingNeeded,
    expiresAt: s.expiry.at,
    expiryBasis: s.expiry.basis,
    verifiedUntil: s.liveUntil ?? null,
    resolvedAt: null,
    clearsLabel: c.live.clears,
    context: [nonEmpty(detail), nonEmpty(s.note)].filter((t): t is string => !!t).map((text) => ({ when: s.createdAt, source: nonEmpty(s.typeLabel) ?? c.gmail, text })),
    actions,
  });
}

/* ── the whole projection ── */

export function projectSituations(input: ProjectionInput): MobileSituationsResponse {
  const c = mobileCopy();
  const { snapshot, connection, now, idKey } = input;
  const phase = snapshot.summary.syncPhase ?? "ready";
  const connected = connection.state === "connected";
  const vouches = phase === "ready" && connected; // only then may an empty section say "all clear"

  const today = snapshot.decisions.filter((d) => d.state === "pending").map((d) => todaySituation(d, snapshot.people, input.draftFor, idKey));
  const decide = snapshot.review.filter((r) => r.state === "open").map((r) => decideSituation(r, idKey));
  const waiting = snapshot.waiting
    .filter((w) => w.state !== "resolved")
    .sort((a, b) => Number(b.aging === "overdue") - Number(a.aging === "overdue") || Date.parse(a.waitingSince) - Date.parse(b.waitingSince))
    .map((w) => waitingSituation(w, snapshot.people, idKey));
  const tidy = tidySituation(snapshot, input.tidyJob, input.handled);
  const handled = snapshot.summary.handledQuietly; // the classifier's routine count: shown as "understood", never as handled

  const section = (key: SectionKey, situations: SituationDTO[], outcome: string): SectionDTO => {
    const state = situations.length ? "items" : vouches ? "all_clear" : "unknown";
    const [emptyTitle, emptyLine] = state === "all_clear"
      ? c.empty[key]
      : [c.empty.unknownTitle, !connected ? c.empty.disconnectedLine : phase === "failed" ? c.empty.failedLine : c.empty.unknownLine];
    return {
      key, title: c.section[key].title, subtitle: c.section[key].subtitle,
      outcome: state === "unknown" ? c.outcome.unknown : outcome,
      count: situations.length, state, emptyTitle: emptyTitle!, emptyLine: emptyLine!, situations,
    };
  };

  return {
    contract: SITUATIONS_CONTRACT,
    generatedAt: new Date(now).toISOString(),
    connection,
    freshness: { phase, label: nonEmpty(snapshot.summary.healthLabel), degraded: phase === "failed" || !connected },
    quiet: vouches && handled > 0 ? { handledQuietly: handled, line: c.quiet(handled) } : null,
    sections: [
      section("today", today, c.outcome.today(today.length)),
      section("decide", decide, c.outcome.decide(decide.length)),
      section("waiting", waiting, c.outcome.waiting(waiting.length)),
      section("tidy", tidy ? [tidy] : [], c.outcome.tidy(input.handled.handledCurrent, snapshot.tidy.safeToTidy)),
    ],
    liveNow: connected ? liveNowOf(snapshot.signals, now, idKey) : null,
    calendar: connected ? calendarOf(snapshot.calendar, now) : null,
    header: headerOf({ connected, phase, needs: today.length + decide.length, vouches, todayLine: c.outcome.today(today.length), decideLine: c.outcome.decide(decide.length), quiet: vouches && handled > 0 ? c.quiet(handled) : null }),
  };
}

/** The header the phone trusts for "clear": never clear from an empty list alone, only when the sync vouches for it. */
function headerOf(x: { connected: boolean; phase: string; needs: number; vouches: boolean; todayLine: string; decideLine: string; quiet: string | null }): NonNullable<MobileSituationsResponse["header"]> {
  if (!x.connected) return { status: "disconnected", line: null };
  if (x.needs > 0) return { status: "needs_you", line: [x.todayLine, x.decideLine].filter((l) => !/^(All clear|Nothing to decide)$/.test(l)).join(" · ") };
  if (x.phase === "failed") return { status: "degraded", line: null };
  if (x.phase === "cold" || x.phase === "syncing") return { status: "checking", line: null };
  return x.vouches ? { status: "clear", line: x.quiet } : { status: "checking", line: null };
}

/** Find one projected Situation (or the Live Now item) by id — the action route re-projects and looks here. */
export function findSituation(p: MobileSituationsResponse, id: string): SituationDTO | LiveNowDTO | null {
  if (p.liveNow && p.liveNow.liveId === id) return p.liveNow;
  for (const s of p.sections) for (const x of s.situations) if (x.situationId === id) return x;
  return null;
}
