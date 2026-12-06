/**
 * Server-side state: runs the sync pipeline on demand (schedulable, no
 * long-running agent), holds the snapshot in memory, applies UI mutations
 * immutably, and keeps the OTP vault server-only (Class-1: codes never enter
 * the snapshot; revealOtpCode hands one out transiently).
 * Sync is lazy + time-based: first request runs it, later requests reuse the
 * snapshot until SYNC_TTL_MS passes or /api/data?refresh=1 forces it.
 * Phase 2: ALL module state is keyed per user (`tenantId|userId`) — snapshot,
 * OTP vault, pseudonymizer run, working set — and durable state flows through
 * the per-user PipelineEnv (StateStore-backed). The user always comes from the
 * HTTP session layer, never from client payloads.
 */
import { signalLifeStore, verifySignals, invalidateSignals, resolveLiveSignal, activeSignals, type SignalLifeStore } from "./signalLifecycle";
import type {
  ActivityEvent,
  CalendarDay,
  Correction,
  Decision,
  Person,
  ReviewItem,
  Signal,
  TidyPlan,
  TodaySummary,
  UserProfile,
  WaitingItem,
} from "@xaviour/core/schemas";
import { fetchMessagesById, fetchMetadataBatch, fetchProfile, listMessageIds, type MessageMetadata } from "../google/gmail";
import type { AuthenticatedUser } from "../identity";
import { looksProactive } from "../ai/RuleBasedAIProvider";
import { classifyMetadata, type IndexedMessage } from "./indexer";
import { buildDecisionContext } from "./tidyEligibility";
import { buildTidyPlan } from "./tidyPlan";
import { StaleReviewError } from "./reviewErrors";
import { getPipelineEnv, userKey, type PipelineEnv } from "./env";
import { groupPending, pendingGroupOf as groupOf, toReviewItem, type PendingDecision } from "./pendingDecisions";
import { actionableDecisionId, buildActionables, type ActionableState } from "./actionables";
import { familyOf } from "./actionables";
import { buildActionableDecisions } from "./todayActionables";
import { fetchTodayEvents, type CalendarEvent } from "../google/calendar";
import { dateKey, dayLabel as appDayLabel } from "../time/appTimezone";
import { coldSnapshot, phaseFor, withSyncPhase, type SyncStatus } from "./snapshotLifecycle";
import { tr } from "../i18n/context";
import type { GoogleAccountContext } from "../google/accountContext";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";
import { createPseudoRun, type PseudoRun } from "../pseudo/runRegistry";
import { getAIProvider } from "../ai/AIProvider";
import type { NormalizedMessage } from "../types";
import {
  buildActivity,
  buildCalendarDay,
  buildDecisions,
  buildPeople,
  buildReviewItems,
  buildEventSignals,
  buildSignals,
  buildSummary,
  searchPeople as searchPeopleIn,
  type Classified,
  guessEventTime,
} from "./buildSnapshot";

export interface Snapshot {
  connected: boolean;
  user: UserProfile;
  summary: TodaySummary;
  decisions: Decision[];
  waiting: WaitingItem[];
  review: ReviewItem[];
  corrections: Correction[];
  people: Person[];
  activity: ActivityEvent[];
  tidy: TidyPlan;
  signals: Signal[];
  calendar: CalendarDay;
}

const SYNC_TTL_MS = 5 * 60 * 1000;
const SYNC_RETRY_AFTER_MS = 60 * 1000; // back-off after a failed sync before any request may trigger another

/** Everything the pipeline holds for ONE user between requests. */
interface UserState {
  snapshot: Snapshot | null;
  lastSyncAt: number;
  syncInFlight: Promise<Snapshot> | null;
  /** Protected values (sign-in codes) for the CURRENT snapshot, keyed by signalId. Never persisted. */
  otpVault: Map<string, string>;
  /** Pseudonym run from the last sync — drafting / Ask Xaviour reuse it so names scrub the same way. */
  pseudoRun: PseudoRun | null;
  /** Actionable families from the last sync (for state changes by decisionId). */
  lastActionables: ReturnType<typeof buildActionables>;
  /** Index snapshot from the last sync — People search + Quick Glance lookups. */
  lastIndex: IndexedMessage[];
  /** Working-set bodies from the last sync (transient, for Quick Glance without refetch). */
  lastMessages: NormalizedMessage[];
  /** Reconciliation corpus from the last sync (index + fresh working set) — dev inspection only. */
  lastCorpus: MessageMetadata[];
  /** Env captured on the last getSnapshot — mutators run against the same handles. */
  env: PipelineEnv | null;
  signalLife?: SignalLifeStore;
  signalAccountId?: string;
  /** App-timezone calendar date the snapshot was built for — a rollover invalidates it. */
  snapshotDateKey?: string;
  /** Reason of the last failed sync (error class/message only); null after a success. Drives syncPhase "failed". */
  lastSyncError: string | null;
  /** Language the cached snapshot's copy was written in, and when a language mismatch last forced a rebuild. */
  snapshotLanguage?: Language;
  langRebuildAt?: number;
  /** Language of the sync currently in flight (a request in another language queues one behind it). */
  syncLanguage?: Language;
}

// globalThis: one state map across Next's per-route module copies.
const g = globalThis as { __xaviourStoreState?: Map<string, UserState> };
const states = (g.__xaviourStoreState ??= new Map<string, UserState>());

/** Fallback bucket for direct unit-test calls that carry no user. Runtime always passes one. */
const DEFAULT_KEY = "|default";

function stateFor(user: AuthenticatedUser | undefined): UserState {
  const key = user ? userKey(user) : DEFAULT_KEY;
  let s = states.get(key);
  if (!s) {
    s = { snapshot: null, lastSyncAt: 0, syncInFlight: null, otpVault: new Map(), pseudoRun: null, lastActionables: [], lastIndex: [], lastMessages: [], lastCorpus: [], env: null, lastSyncError: null };
    states.set(key, s);
  }
  return s;
}

function mustEnv(st: UserState): PipelineEnv {
  if (!st.env) throw new Error("pipeline env not initialised — snapshot must load first");
  return st.env;
}

function emptySnapshot(connected: boolean, note: string): Snapshot {
  const t = tr().snapshot.store;
  return {
    connected,
    user: { firstName: t.firstName, fullName: t.fullName, initials: "X" },
    summary: {
      dayLabel: appDayLabel(undefined, undefined, currentLanguage()),
      messagesUnderstood: 0,
      handledQuietly: 0,
      agentStatus: note,
      health: "issue", healthLabel: connected ? t.syncIssue : t.notConnected, statusDetail: [note],
    },
    decisions: [],
    waiting: [],
    review: [],
    corrections: [],
    people: [],
    activity: [],
    tidy: { itemsUnderstood: 0, safeToTidy: 0, items: [], categories: [], examples: [], recurring: [], protectedGroups: [], continuousTidy: false },
    signals: [],
    calendar: { dayLabel: "", headline: t.notConnected, summary: note, items: [], whyNote: "" },
  };
}

/** Pull the OTP code out of the ORIGINAL body before pseudonymization masks it. */
function extractOtpCode(m: NormalizedMessage): string | null {
  const text = `${m.subject}\n${m.bodyText}`;
  const near = text.match(/(?:code|otp|password)\D{0,20}(\d{4,8})/i) ?? text.match(/\b(\d{6})\b/);
  return near?.[1] ?? null;
}

async function runSync(user: AuthenticatedUser, st: UserState, env: PipelineEnv, ctx: GoogleAccountContext): Promise<Snapshot> {
  const profile = await fetchProfile(ctx);

  // 1) Keep the metadata index current (incremental history feed — cheap).
  //    It powers Tidy counts and People history; the decision engine below
  //    does NOT depend on it.
  const progress = await env.index.advanceIndex(ctx, profile.emailAddress, profile.historyId);
  const index = env.index.getIndexedMessages();
  // "Keep my inbox tidy": newly indexed inbox mail the engine rates HIGH becomes a quiet background job
  // (same job/pump/audit/undo path as a clean-up). Never blocks the sync; failures are logged, not thrown.
  await (await import("./tidyApi")).runContinuousTidy(user, env, ctx, env.index.drainNewInboxIds()).catch((e: unknown) => console.warn(`[continuous-tidy] ${e instanceof Error ? e.name : typeof e}`));

  // 2) THE WORKING SET (goal shift 2026-08-14): the decision engine operates
  //    on ~100 messages — recent inbox with FRESH Gmail labels (categories,
  //    IMPORTANT, STARRED, UNREAD are first-class inputs), plus recent sent
  //    for reply detection. Priority: Gmail-important/starred > unread >
  //    human > newest. Bodies fetched only for the prioritized subset.
  const { ids: inboxIds } = await listMessageIds(ctx, "in:inbox newer_than:30d", 100);
  const { ids: sentIds } = await listMessageIds(ctx, "in:sent newer_than:14d", 20);
  // A read throttled past every retry is skipped for this pass (it returns on the next sync) — one
  // rate-limited message must never fail the whole sync (2026-09-23).
  const throttled = { n: 0 };
  const onThrottled = () => { throttled.n++; };
  const workingSet = await fetchMetadataBatch(ctx, [...new Set([...inboxIds, ...sentIds])], profile.emailAddress, { onThrottled });
  // Thread-participation rule (owner, final Phase-1 pass): any inbound
  // message in a thread I have SENT into is a conversation — human — even
  // when it arrives via a no-reply/support relay (a model vendor, a management company).
  const myThreads = new Set(workingSet.filter((m) => m.sentByMe).map((m) => m.threadId));
  const scored = workingSet
    .map((m) => ({
      m,
      cat: !m.sentByMe && myThreads.has(m.threadId) ? ("human" as const) : classifyMetadata(m),
    }))
    .map(({ m, cat }) => ({
      m,
      cat,
      score:
        (m.labelIds.includes("IMPORTANT") ? 4 : 0) +
        (m.labelIds.includes("STARRED") ? 4 : 0) +
        (m.unread ? 2 : 0) +
        (cat === "human" ? 3 : cat === "signal_candidate" || cat === "commercial" ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score || b.m.receivedAt.localeCompare(a.m.receivedAt));
  const bodyIds = [
    ...scored.filter(({ cat }) => cat === "human").slice(0, 40),
    ...scored.filter(({ cat }) => cat === "signal_candidate" || cat === "commercial").slice(0, 15),
    ...scored.filter(({ cat }) => cat === "sent").slice(0, 20),
    // Security events and parcel progress (2026-09-07): the index files both as plain "notification",
    // so without this bucket their bodies are never read and they can never become Live Now signals.
    // Selection only — the category, the lanes and every Tidy decision are untouched by this.
    ...scored.filter(({ m }) => looksProactive(m.subject)).slice(0, 10),
    // Upcoming travel (2026-09-11): a booking whose SUBJECT names a future date stays eligible however
    // old the confirmation is, so it is not crowded out of the candidate slice by newer mail.
    ...scored.filter(({ m, cat }) => cat === "signal_candidate" && (guessEventTime(m.subject, m.receivedAt) ?? 0) > Date.now()).slice(0, 10),
  ].map(({ m }) => m.id);
  const messages = bodyIds.length > 0
    ? await fetchMessagesById(ctx, [...new Set(bodyIds)], profile.emailAddress, { onThrottled })
    : [];
  if (throttled.n > 0) console.warn(`[sync] ${throttled.n} Gmail read(s) throttled past retry — skipped this pass`);
  st.lastMessages = messages;
  // Fresh working-set labels beat the (possibly stale) index for gating.
  const workingMeta = new Map(scored.map(({ m, cat }) => [m.id, { ...m, category: cat }]));

  // Calendar is additive: a missing calendar scope (MissingCapabilityError) or
  // API failure must not take down the inbox — Gmail keeps working either way.
  let calendarEvents: CalendarEvent[] = [];
  let calendarError = false;
  try {
    calendarEvents = await fetchTodayEvents(ctx);
  } catch (err) {
    // MissingCapabilityError (calendar scope never granted) → the graceful
    // "needs one re-consent" calendar section, and other errors keep the same
    // previous behaviour (calendar degrades, Gmail keeps working).
    calendarError = true;
    if (!isMissingCapability(err) && process.env.NODE_ENV !== "production") console.warn("Calendar read failed:", err);
  }

  // Pipeline: pseudonymize → classify (AIProvider boundary) → rebuild with real names.
  // Phase 2: the pseudonym mapping lives in a per-user RUN (registry-scoped),
  // never a process-global — a model output can only rehydrate ITS run.
  const run = createPseudoRun(user);
  const pseudo = run.pseudo;
  pseudo.setSelf(profile.emailAddress); // my own sign-off forms all merge into one token (XAV-9)
  // Register ME first: greetings like "Hi Alexander" in inbound mail must merge into the self token, not become a stray name.
  const mine = messages.find((m) => m.isSentByMe);
  pseudo.tokenFor(mine?.from ?? { name: "", email: profile.emailAddress });
  st.pseudoRun = run;
  const pseudoMsgs = messages.map((m) => pseudo.pseudonymize(m));
  const classifications = await getAIProvider().classify(pseudoMsgs);
  const byId = new Map(classifications.map((c) => [c.messageId, c]));
  const classified: Classified[] = messages
    .filter((m) => !m.isSentByMe)
    .map((msg) => ({ msg, cls: byId.get(msg.id)! }));

  // Flight-number extraction from original text (pre-scrub numbers).
  const freshVault = new Map<string, string>();
  for (const c of classified) {
    if (c.cls.category === "signal_flight") {
      const fn = `${c.msg.subject} ${c.msg.bodyText}`.match(/\b([A-Z]{2}\s?\d{2,4})\b/);
      if (fn?.[1]) c.cls.extracted.flightNumber = fn[1];
    }
    // A code can arrive as an OTP mail or inside a security alert ("Your authentication code").
    // Either way the value goes to the vault and the signal only advertises that one exists.
    if (c.cls.category === "signal_otp" || c.cls.category === "signal_security") {
      const code = extractOtpCode(c.msg);
      if (code) {
        freshVault.set(`s-${c.msg.id}`, code);
        c.cls.extracted.codeLabel = c.cls.category === "signal_otp" ? tr().snapshot.signals.securityCode : tr().snapshot.signals.signInCode;
      }
    }
  }

  const pick = (cat: string) => classified.filter(({ cls }) => cls.category === cat);
  const signals = [...buildSignals(classified), ...buildEventSignals(calendarEvents)];
  // Swap the vault only for codes that are still live signals (a failed sync keeps the last good vault).
  const liveCodeIds = new Set(signals.filter((x) => x.sensitive?.kind === "code").map((x) => x.signalId));
  st.otpVault = new Map([...freshVault].filter(([id]) => liveCodeIds.has(id)));
  const localPart = profile.emailAddress.split("@")[0] ?? profile.emailAddress;
  const firstName = localPart.replace(/[^a-zA-Z].*$/, "") || localPart;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

  // Space semantics (the user's definitions, 2026-08-14):
  // Today = genuinely needs attention NOW: strong ask (conf ≥70) AND still in
  // the inbox AND unread-or-fresh(<48h). Review = ambiguous, never invented:
  // human mail the rules couldn't call confidently, recent only, capped.
  const fresh = (iso: string) => Date.now() - Date.parse(iso) < 48 * 36e5;
  const inboxMeta = workingMeta; // gating uses fresh working-set labels
  // Only metadata-human senders may become decisions/reviews — signal
  // candidates get bodies fetched for extraction, never for invented asks.
  const isHumanMeta = ({ msg }: Classified) => inboxMeta.get(msg.id)?.category === "human";
  // USER RULES FIRST (decision memory): "prefer_today" promotes a sender's
  // asks straight to Today; "prefer_quiet"/"safe_noise" bars them from
  // Today AND Review. Generic heuristics only run where no rule applies.
  const userSpace = ({ msg }: Classified) => env.prefs.space(msg.from.email);
  const todayItems = pick("decision").filter((c) => {
    if (userSpace(c) === "quiet") return false;
    if (userSpace(c) === "today") return true;
    const meta = inboxMeta.get(c.msg.id);
    return isHumanMeta(c) && c.cls.confidence >= 70 && (meta?.inInbox ?? true) && ((meta?.unread ?? false) || fresh(c.msg.receivedAt));
  });
  // Time-sensitive automated notices (account deletion, payment due) are the
  // one automated class that may enter Review — flagged honestly, no body
  // needed, capped. Deterministic; the future LLM refines this bucket.
  // ACTIONABLE lifecycle (owner, 2026-08-15): past-due / payment-
  // failed / action-required / expiry notices become FAMILIES (mailbox +
  // action family + resource), newest primary, older as context, with
  // user-driven states. Only needs_action families are shown; the rest are
  // hidden until a new reminder reopens them. 60d window (invoices linger).
  const actionableFamilies = buildActionables(
    [...workingMeta.values()].filter(
      (m) => m.inInbox && !m.sentByMe && Date.now() - Date.parse(m.receivedAt) < 60 * 864e5 && familyOf(m) !== null,
    ),
    env.actionables,
    env.ledger,
  );
  st.lastActionables = actionableFamilies;
  // UAT pass 1: confident actionable work is Today, not Review. Review only
  // holds what Xaviour does NOT know (ambiguous human mail + uncertain Tidy).
  // Reconciliation corpus: the full metadata index, overlaid with the fresher
  // working set — so later confirmations / my own replies are visible.
  const corpus = [...new Map<string, MessageMetadata>([...index, ...workingMeta.values()].map((m) => [m.id, m])).values()];
  st.lastCorpus = corpus;
  const actionableDecisions = buildActionableDecisions(actionableFamilies.filter((f) => f.state === "needs_action").slice(0, 8), corpus, env.prefs);
  const actionableIds = new Set(actionableFamilies.flatMap((f) => [f.primary.id, ...f.context.map((c) => c.id)]));
  const urgentNotices: Classified[] = []; // superseded by actionable families

  const seenReviewKeys = new Set<string>();
  const reviewItems = [...pick("review"), ...pick("decision").filter((c) => !todayItems.includes(c))]
    .filter(isHumanMeta)
    .concat(urgentNotices)
    .filter((c) => userSpace(c) !== "quiet") // learned "keep quiet" verdicts
    .filter(({ msg }) => Date.now() - Date.parse(msg.receivedAt) < 7 * 864e5)
    // One review per sender+subject (reminders repeat) and per thread.
    .filter(({ msg }) => {
      const key = `${msg.from.email}|${msg.subject.toLowerCase().replace(/\b(re|fwd?):\s*/g, "").replace(/\d+/g, "#").trim()}`;
      const threadKey = `t|${msg.threadId}`;
      if (seenReviewKeys.has(key) || seenReviewKeys.has(threadKey)) return false;
      seenReviewKeys.add(key);
      seenReviewKeys.add(threadKey);
      return true;
    })
    .slice(0, 8);
  const quietCount = index.filter((m) => ["newsletter", "promo", "notification"].includes(m.category)).length;
  const waitingItems = buildWaitingSafe(messages, index);
  const replyDecisions = buildDecisions(todayItems, pseudo, corpus, messages, env.prefs);
  st.lastIndex = index;

  return {
    connected: true,
    user: { firstName: cap(firstName), fullName: profile.emailAddress, initials: cap(firstName).slice(0, 1) },
    summary: buildSummary(progress, quietCount, workingSet.filter((m) => !m.sentByMe).length),
    // Today shows reply cards only when a reply is (possibly) needed; "waiting" moves to Waiting,
    // "no_reply_needed" simply isn't work. The disposition is on the card for Focus/debug either way.
    decisions: [...actionableDecisions, ...replyDecisions.filter((d) => !["waiting", "no_reply_needed"].includes(d.replyDisposition?.disposition ?? ""))],
    // Waiting = threads where I spoke last (buildWaiting) + counterpart commitments detected by reply gating.
    waiting: [...waitingItems, ...commitmentWaiting(replyDecisions, waitingItems)],
    // Review = classifier ambiguities + UNCERTAIN Tidy decisions awaiting a
    // verdict (the feedback loop that teaches narrow sender rules).
    review: [
      ...buildReviewItems(reviewItems.filter(({ msg }) => !actionableIds.has(msg.id))),
      // One Review card per sender + lane + semantic class (2026-09-06): the newest message represents the
      // group, the card says "N messages like this", and answering it resolves that group only.
      ...groupPending(env.pending.listOpen()).map(({ head, count }) => toReviewItem(head, count)),
    ],
    corrections: st.snapshot?.corrections ?? [],
    people: buildPeople(index.filter((m) => m.category === "human"), new Set(waitingItems.map((w) => w.sourceRef.sender.toLowerCase())), 40, new Set(index.filter((m) => m.sentByMe).map((m) => m.threadId)), env.prefs),
    activity: buildActivity(classified),
    // Tidy count = what the engine would move right now, over the index overlaid with fresh working-set labels.
    tidy: buildTidyPlan(corpus as IndexedMessage[], buildDecisionContext(index, { prefs: env.prefs, profiles: env.profiles }), env.settings.get().continuousTidy),
    signals,
    calendar: calendarError
      ? { dayLabel: appDayLabel(undefined, undefined, currentLanguage()), ...tr().snapshot.calendar.reconsent, items: [] }
      : buildCalendarDay(calendarEvents),
  };
}

// Waiting builder imported lazily-safe (keeps buildSnapshot pure of try/catch noise).
import { buildWaiting } from "./buildSnapshot";
import { currentLanguage } from "../i18n/context";
import type { Language } from "../../lib/i18n/locale";
import { isMissingCapability } from "../google/reconnect";
/** Minimum gap between language-mismatch rebuilds of the snapshot (each one is a Gmail sync). */
const LANG_REBUILD_MS = 10 * 60_000;

/**
 * Reply gating → Waiting: when the counterpart owns the next step ("contractor will
 * contact you", "should arrive within 1–2 weeks"), watch it as a commitment owed to
 * me. Next step only when THEY gave a window; otherwise the item says so plainly —
 * no invented timer. No model call is involved anywhere in this path.
 */
export function commitmentWaiting(decisions: Decision[], existing: WaitingItem[], now: number = Date.now()): WaitingItem[] {
  const seen = new Set(existing.map((w) => w.sourceRef.providerConversationId));
  const out: WaitingItem[] = [];
  for (const d of decisions) {
    const rd = d.replyDisposition;
    if (!rd || rd.disposition !== "waiting" || seen.has(d.sourceRef.providerConversationId)) continue;
    seen.add(d.sourceRef.providerConversationId);
    const c = rd.commitment;
    const since = d.sourceRef.receivedAt;
    const timed = !!(c?.timingEvidence && c.dueAt);
    const overdue = timed ? Date.parse(c!.dueAt!) < now : false;
    // No explicit timeframe → a SOFT 7-day review point from the message, never a deadline, never "overdue".
    // A newer message in the thread would make this card a different decision/sync, so it resets naturally.
    const SOFT_DAYS = 7;
    const softAt = new Date(Date.parse(since) + SOFT_DAYS * 864e5).toISOString();
    const softDue = !timed && Date.parse(softAt) <= now;
    const who = d.person.name.split(" ")[0], t = tr().snapshot.waiting, what = c?.what ?? t.theirNextStep;
    out.push({
      waitingId: `w-${d.sourceRef.providerConversationId}`,
      direction: "owed_to_you",
      state: "watching",
      aging: timed ? (overdue ? "overdue" : "calm") : "calm",
      counterpart: d.person,
      subject: d.headline,
      narrative: timed
        ? `${t.timed(d.person.name, c!.what, c!.windowLabel ?? "")} ${overdue ? t.windowPassed : t.nothingToDo}`
        : softDue ? t.softDue(SOFT_DAYS, d.person.name, what) : t.softWatching(d.person.name, what),
      waitingSince: since,
      nextStep: timed
        ? { at: c!.dueAt!, description: overdue ? t.stepPassed : t.stepSuggest }
        : { at: softAt, description: softDue ? t.stepSoftDue : t.stepWatching },
      softReview: timed ? undefined : { at: softAt, days: SOFT_DAYS, due: softDue },
      draftedNudge: t.nudgeCurly(who ?? d.person.name, d.headline.replace(/^(re|fwd?):\s*/i, "")),
      sourceRef: d.sourceRef,
    });
  }
  return out;
}
function buildWaitingSafe(messages: NormalizedMessage[], index: IndexedMessage[] = []): WaitingItem[] {
  try {
    return buildWaiting(messages, index);
  } catch {
    return [];
  }
}

/** Dev-only read of the last sync's reconciliation inputs (no Gmail access, no writes). */
export function debugReconcileState(user: AuthenticatedUser): { actionables: ReturnType<typeof buildActionables>; corpus: MessageMetadata[]; decisions: Decision[] } {
  const st = stateFor(user);
  return { actionables: st.lastActionables, corpus: st.lastCorpus, decisions: st.snapshot?.decisions ?? [] };
}

/**
 * Read-only view of the last sync's state for the on-demand detail readers.
 * `user` is optional ONLY for direct unit-test calls (default empty bucket);
 * every runtime caller threads the session user.
 */
export function readState(user?: AuthenticatedUser): { snapshot: Snapshot | null; index: IndexedMessage[]; messages: NormalizedMessage[]; actionables: ReturnType<typeof buildActionables>; pseudo: Pseudonymizer | null } {
  const st = stateFor(user);
  const index = st.lastIndex.length ? st.lastIndex : st.env?.index.getIndexedMessages() ?? [];
  return { snapshot: st.snapshot, index, messages: st.lastMessages, actionables: st.lastActionables, pseudo: st.pseudoRun?.pseudo ?? null };
}

/** Test seam: install a snapshot without a Gmail sync (stale-verdict tests). */
export function _setSnapshotForTests(user: AuthenticatedUser, snapshot: Snapshot): void { stateFor(user).snapshot = snapshot; }
export function _getSnapshotForTests(user: AuthenticatedUser): Snapshot | null { return stateFor(user).snapshot; }

/** Test seam: seed the in-memory code vault, so the reveal gate can be exercised without a live sync. */
export function _setCodeVaultForTests(user: AuthenticatedUser, codes: Record<string, string>): void {
  stateFor(user).otpVault = new Map(Object.entries(codes));
}

/** Pump courtesy: true while this user's Gmail sync holds the per-user quota. */
export function isSyncInFlight(user: AuthenticatedUser): boolean {
  return stateFor(user).syncInFlight !== null;
}

/**
 * The per-user env (persisted index / prefs / profiles / jobs) WITHOUT a Gmail
 * sync (2026-09-06). Tidy job methods only need durable state — the job's
 * eligibility comes from the persisted index and the live gate re-validates
 * every message before it moves — so they must not wait ~20–30 s behind a
 * stale snapshot's full sync. Same env selection rules as getSnapshot.
 */
export async function ensureEnv(user: AuthenticatedUser, ctx: GoogleAccountContext | null): Promise<PipelineEnv> {
  const st = stateFor(user);
  if (ctx && st.signalAccountId && st.signalAccountId !== ctx.account.id && st.syncInFlight) {
    await st.syncInFlight.catch(() => undefined);
  }
  st.env ??= await getPipelineEnv(user, ctx?.account.id ?? null);
  if (ctx && st.env.accountId !== ctx.account.id) st.env = await getPipelineEnv(user, ctx.account.id);
  if (ctx && st.signalAccountId !== ctx.account.id) {
    st.snapshot = null;
    st.otpVault.clear();
    st.lastSyncAt = 0;
    st.signalAccountId = ctx.account.id;
    st.signalLife = signalLifeFactory(user, ctx.account.id);
  }
  return st.env;
}

/** True when the next getSnapshot would run a full sync (TTL passed or day rolled over). */
export function snapshotIsStale(user: AuthenticatedUser): boolean {
  const st = stateFor(user);
  return !st.snapshot || isStale(st);
}

/** Test seam: the durable signal-lifecycle store (Postgres in production) — swap for memory in tests. */
type SignalLifeFactory = typeof signalLifeStore;
let signalLifeFactory: SignalLifeFactory = signalLifeStore;
export function _setSignalLifeFactoryForTests(fn: SignalLifeFactory | null): void { signalLifeFactory = fn ?? signalLifeStore; }

/** Test seams: swap the sync runner / clock so the request path can be exercised without Gmail. */
type SyncRunner = typeof runSync;
let syncRunner: SyncRunner = runSync;
let clock: () => number = () => Date.now();
export function _setSyncRunnerForTests(fn: SyncRunner | null): void { syncRunner = fn ?? runSync; }
export function _setClockForTests(fn: (() => number) | null): void { clock = fn ?? (() => Date.now()); }
export function _resetStateForTests(user: AuthenticatedUser): void { states.delete(userKey(user)); }

function syncStatus(st: UserState): SyncStatus {
  return { inFlight: st.syncInFlight !== null, lastError: st.lastSyncError, lastSuccessAt: st.lastSyncAt };
}

/** Current sync status for a user — the phase the client should show. Read-only. */
export function getSyncStatus(user: AuthenticatedUser): SyncStatus {
  return syncStatus(stateFor(user));
}

/**
 * Start a Gmail sync for this user unless one is already running (per process:
 * two tabs, the status poll and the pump all coalesce onto the same promise).
 * The promise never rejects — failures are recorded in the state and surfaced
 * through the snapshot's status, exactly as before, so nothing that awaits it
 * has to handle a throw. Rate-limit retries/backoff live in google/gmail.ts and
 * are untouched; the 60 s cool-down after a failed sync is kept as well.
 */
function startSync(user: AuthenticatedUser, st: UserState, env: PipelineEnv, ctx: GoogleAccountContext): Promise<Snapshot> {
  if (st.syncInFlight) return st.syncInFlight;
  // Stamp the day the sync is BUILT for (captured before it starts): a sync
  // that straddles midnight is then served as yesterday's and re-synced once.
  const builtFor = dateKey();
  // Lease start = sync start, not response time (live-now-lifecycle contract).
  const syncStartedAt = clock();
  const language = currentLanguage(); // the request's language (server/i18n/context.ts) is the snapshot's copy language
  st.syncLanguage = language;
  st.syncInFlight = syncRunner(user, st, env, ctx)
    .then(async (s) => {
      // The lease is durable state. If it cannot be written, the sync still succeeded, but no
      // signal is verified: hide them all rather than serve unverified ones (lifecycle contract).
      if (st.signalLife) {
        try { await verifySignals(st.signalLife, s.signals, syncStartedAt); }
        catch (e) {
          console.error(`[signal-lifecycle] verify failed: ${e instanceof Error ? e.name : typeof e}`);
          st.otpVault.clear();
          s = { ...s, signals: [] };
        }
      }
      st.snapshot = s;
      st.snapshotDateKey = builtFor;
      st.snapshotLanguage = language;
      st.lastSyncError = null;
      // A "not connected" result may just be a locked 1Password CLI — don't
      // cache it for the full TTL; retry on the next request.
      st.lastSyncAt = s.connected ? clock() : 0;
      return s;
    })
    .catch(async (err) => {
      st.otpVault.clear();
      if (st.snapshot) st.snapshot = { ...st.snapshot, signals: [] };
      // Persist invalidation so another worker cannot reveal or serve its cached signals.
      if (st.signalLife) await invalidateSignals(st.signalLife);
      // Surface the failure in the status line — even when we keep showing
      // the last good snapshot, the error must be visible, never swallowed.
      const reason = err instanceof Error ? err.message : "unknown error";
      // Server-side record too (class + message only, our errors carry no content): the popover alone left sync failures invisible in logs.
      console.error(`[sync] ${err instanceof Error ? err.name : typeof err}: ${reason.slice(0, 400)}`);
      // A failed sync must not be retried by the very next request (2026-09-05): with a 5 s status poll
      // that re-ran a full sync every few seconds, starving the Tidy pump and Gmail's per-user quota.
      // Treat the failure as "synced" until 60 s from now, then the normal staleness rule applies.
      st.lastSyncAt = clock() - SYNC_TTL_MS + SYNC_RETRY_AFTER_MS;
      st.lastSyncError = reason;
      if (st.snapshot) {
        const ts = tr().snapshot.store;
        st.snapshot = {
          ...st.snapshot,
          summary: { ...st.snapshot.summary, agentStatus: ts.syncIssueStatus(reason), health: "issue", healthLabel: ts.syncIssue, statusDetail: [ts.syncIssueLine(reason), ts.showingLastGood, ...(st.snapshot.summary.statusDetail ?? []).filter((l) => !/^(Sync issue|Problema de sincronización)/.test(l)) /* either language: a switch must not stack old lines */] },
        };
        return st.snapshot;
      }
      // Still cold: nothing to show. The placeholder is NOT cached — the next request re-evaluates.
      return coldSnapshot({ inFlight: false, lastError: reason, lastSuccessAt: 0 });
    })
    .finally(() => {
      st.syncInFlight = null;
    });
  return st.syncInFlight;
}

function isStale(st: UserState): boolean {
  // The day-rollover rule only applies to a snapshot that exists: in the cold state it must not
  // defeat the 60 s cool-down after a failed first sync.
  return clock() - st.lastSyncAt > SYNC_TTL_MS || (st.snapshot !== null && st.snapshotDateKey !== dateKey());
}

/**
 * A sync the Auto Handle scheduler can AWAIT (2026-10-06): the request paths return the cached snapshot and
 * let a stale one refresh in the background, which is wrong under a lease. This joins the sync already
 * running when there is one, else starts a fresh one, and resolves only when it has finished — so the
 * account lease really covers the Gmail work. Rejects on a failed sync (the caller counts it as failed).
 */
export async function syncNow(user: AuthenticatedUser, ctx: GoogleAccountContext): Promise<Snapshot> {
  const st = stateFor(user);
  const env = await ensureEnv(user, ctx);
  const inFlight = st.syncInFlight;
  if (inFlight) return inFlight;
  const snapshot = await startSync(user, st, env, ctx);
  if (st.lastSyncError) throw new Error(`sync failed: ${st.lastSyncError}`);
  return snapshot;
}

/**
 * Scheduled sync with a cheap no-change gate (Auto Handle cost bound, 2026-10-06): one Gmail profile read
 * tells whether the mailbox history moved since the index last advanced. Unchanged + a snapshot in memory →
 * nothing to classify, no model call, no job (new mail is what Auto Handle acts on). Otherwise a full,
 * awaited sync. The gate is only a saver: a missing anchor or snapshot always syncs.
 */
export async function syncIfChanged(user: AuthenticatedUser, ctx: GoogleAccountContext): Promise<"synced" | "unchanged"> {
  const st = stateFor(user);
  const env = await ensureEnv(user, ctx);
  const anchor = env.index.getProgress().historyId;
  if (anchor && st.snapshot && env.index.getProgress().complete) {
    const profile = await fetchProfile(ctx);
    if (profile.historyId === anchor) return "unchanged";
  }
  await syncNow(user, ctx);
  return "synced";
}

/**
 * The snapshot for internal callers (mutations, Ask, Tidy). NEVER blocks when a
 * snapshot already exists: a stale one is returned at once and refreshed in the
 * background. It waits only in the cold state (no snapshot yet), because those
 * callers cannot do their job on an empty placeholder. The request path uses
 * getSnapshotNonBlocking, which never waits at all.
 */
export async function getSnapshot(user: AuthenticatedUser, ctx: GoogleAccountContext | null, force = false): Promise<Snapshot> {
  const st = stateFor(user);
  // Env first — even the "not connected" path may be followed by local mutations.
  const env = await ensureEnv(user, ctx);
  // No usable Google connection for this user → the explicit empty state; never cached.
  if (!ctx) return emptySnapshot(false, tr().snapshot.store.notConnectedNote);
  if (st.snapshot && !isStale(st) && !force) return withSyncPhase(await liveSnapshot(st, st.snapshot), phaseFor(true, syncStatus(st)));
  const sync = startSync(user, st, env, ctx);
  if (st.snapshot) return withSyncPhase(await liveSnapshot(st, st.snapshot), phaseFor(true, syncStatus(st)));
  return withSyncPhase(await liveSnapshot(st, await sync), phaseFor(st.snapshot !== null, syncStatus(st)));
}

/**
 * The request path (`GET /api/data`): answers immediately, always. Last good
 * snapshot when there is one (refresh started behind it when stale), otherwise
 * the cold placeholder while the first sync runs in the background. The client
 * polls while the phase is cold/syncing and stops when it reads ready/failed.
 */
export async function getSnapshotNonBlocking(user: AuthenticatedUser, ctx: GoogleAccountContext | null, force = false): Promise<Snapshot> {
  const st = stateFor(user);
  const env = await ensureEnv(user, ctx);
  if (!ctx) return emptySnapshot(false, tr().snapshot.store.notConnectedNote);
  // Cold (lastSyncAt 0) counts as stale; a failed sync inside its 60 s cool-down does not.
  // A snapshot written in another language is rebuilt, at most once per LANG_REBUILD_MS (two devices in
  // different automatic languages must not re-sync Gmail on every poll); an explicit change passes force.
  const lang = currentLanguage();
  const langMismatch = st.snapshot !== null && (st.snapshotLanguage ?? "en") !== lang && (force || clock() - (st.langRebuildAt ?? 0) > LANG_REBUILD_MS);
  if (langMismatch) st.langRebuildAt = clock();
  // A sync already running in another language would be reused as-is: queue the rebuild behind it instead.
  if (langMismatch && st.syncInFlight && st.syncLanguage !== lang) void st.syncInFlight.then(() => startSync(user, st, env, ctx));
  else if (isStale(st) || force || langMismatch) void startSync(user, st, env, ctx);
  const status = syncStatus(st);
  // Durable lifecycle (resolution, lease, expiry) is re-checked on every read, cache hits included.
  if (st.snapshot) return withSyncPhase(await liveSnapshot(st, st.snapshot), phaseFor(true, status));
  return coldSnapshot(status);
}

/* ---------------- mutations (immutable — UI depends on fresh refs) -------- */

function mustFind<T>(value: T | null | undefined, what: string): NonNullable<T> {
  if (value === null || value === undefined) throw new Error(`${what} not found`);
  return value;
}

export function decideDecision(user: AuthenticatedUser, decisionId: string, withKey: string): Decision {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  // Actionable family (Today card): the choice IS the lifecycle state — user-driven, ledger-recorded, no rule learned.
  if (decisionId.startsWith("act-")) {
    const fam = st.lastActionables.find((f) => actionableDecisionId(f.familyKey) === decisionId);
    const state = withKey === "recommended" ? "resolved" : withKey;
    if (fam && ["waiting", "resolved", "snoozed", "ignored"].includes(state)) {
      const env = mustEnv(st);
      env.actionables.setState(env.ledger, fam.familyKey, state as ActionableState, fam.primary.id);
    }
  }
  const updated = {
    ...mustFind(s.decisions.find((d) => d.decisionId === decisionId), "decision"),
    state: "decided" as const,
    decidedWith: withKey,
    decidedAt: new Date().toISOString(),
  };
  s.decisions = s.decisions.map((d) => (d.decisionId === decisionId ? updated : d));
  st.snapshot = { ...s };
  return updated;
}

/** v7 undo toast: reverse the last decision on a card (state back to pending; actionable family back to needs_action). */
export function undoDecision(user: AuthenticatedUser, decisionId: string): Decision {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  if (decisionId.startsWith("act-")) {
    const fam = st.lastActionables.find((f) => actionableDecisionId(f.familyKey) === decisionId);
    if (fam) {
      const env = mustEnv(st);
      env.actionables.setState(env.ledger, fam.familyKey, "needs_action", fam.primary.id);
    }
  }
  const updated = { ...mustFind(s.decisions.find((d) => d.decisionId === decisionId), "decision"), state: "pending" as const, decidedWith: undefined, decidedAt: undefined };
  s.decisions = s.decisions.map((d) => (d.decisionId === decisionId ? updated : d));
  st.snapshot = { ...s };
  return updated;
}

export function deferDecision(user: AuthenticatedUser, decisionId: string): Decision {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  const updated = {
    ...mustFind(s.decisions.find((d) => d.decisionId === decisionId), "decision"),
    state: "deferred" as const,
  };
  s.decisions = [...s.decisions.filter((d) => d.decisionId !== decisionId), updated];
  st.snapshot = { ...s };
  return updated;
}

function updateWaiting(user: AuthenticatedUser, waitingId: string, state: WaitingItem["state"]): WaitingItem {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  const updated = {
    ...mustFind(s.waiting.find((w) => w.waitingId === waitingId), "waiting item"),
    state,
  };
  s.waiting = s.waiting.map((w) => (w.waitingId === waitingId ? updated : w));
  st.snapshot = { ...s };
  return updated;
}
export const sendNudge = (user: AuthenticatedUser, id: string) => updateWaiting(user, id, "nudged");
export const escalate = (user: AuthenticatedUser, id: string) => updateWaiting(user, id, "escalated");

/** Same sender + lane + semantic class (pendingDecisions.ts): a marketing verdict never reaches a renewal from the same brand. */
function pendingGroupOf(env: PipelineEnv, head: PendingDecision) {
  return groupOf(env.pending.listOpen(), head);
}

export function answerReview(user: AuthenticatedUser, reviewId: string, choiceKey: string): ReviewItem {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  const item = s.review.find((r) => r.reviewId === reviewId);
  if (!item) throw new StaleReviewError(reviewId); // the client's card outlived the snapshot — 409, not 500
  const choice = mustFind(item.choices.find((c) => c.key === choiceKey), "choice");
  const updated: ReviewItem = {
    ...item,
    state: "answered",
    verdict: { choiceKey, answeredAt: new Date().toISOString() },
  };
  s.review = s.review.map((r) => (r.reviewId === reviewId ? updated : r));
  // UAT pass 1: answering RESOLVES and RECORDS only. A durable rule is created
  // solely by the explicit second confirmation (learnFromReview). Actionable
  // families no longer live in Review (they are Today decisions).
  if (reviewId.startsWith("pend-")) {
    const env = mustEnv(st);
    const pending = env.pending.listOpen().find((p) => p.pendingId === reviewId);
    if (pending) {
      // The verdict applies to the whole sender group the card represented (grouped learning, 2026-09-06).
      const action = pending.lane === "reference" ? "archiveReference" : "quarantineSafeNoise";
      for (const p of pendingGroupOf(env, pending)) {
        env.pending.resolve(p.pendingId, choiceKey);
        env.ledger.recordUserResponse(p.messageId, action, `${choiceKey} (${choice.label})`);
      }
    }
  }
  s.corrections = [
    ...s.corrections,
    {
      correctionId: `corr-${reviewId}`,
      reviewId,
      choiceKey,
      choiceLabel: choice.label,
      recordedAt: new Date().toISOString(),
    },
  ];
  st.snapshot = { ...s };
  return updated;
}

/**
 * The explicit second confirmation: "Handle messages like this the same way
 * next time? → Yes, learn this". Writes the NARROWEST rule (exact sender
 * mailbox, never a domain). The only path from Review to decision memory.
 */
export function learnFromReview(user: AuthenticatedUser, reviewId: string, choiceKey: string): { learned: boolean; ruleId?: string } {
  const st = stateFor(user);
  const env = mustEnv(st);
  const s = mustFind(st.snapshot, "snapshot");
  const item = s.review.find((r) => r.reviewId === reviewId);
  if (!item) throw new StaleReviewError(reviewId);
  const sender = item.sourceRef.sender.toLowerCase();
  const subject = item.subject.slice(0, 80);
  // Lane rules learned from Review are class-scoped (2026-09-06): they never apply to a subject with
  // outstanding-action wording (renewal, payment, cancellation, security…) from the same sender.
  const mk = (verdict: Parameters<PipelineEnv["prefs"]["addRule"]>[0]["verdict"], why: string) =>
    env.prefs.addRule({
      target: { kind: "sender", value: sender }, verdict,
      reason: tr().snapshot.store.learnedReason(why, subject),
      source: "review_learn_confirmed", exampleMessageId: item.sourceRef.providerMessageId,
      ...(verdict === "safe_noise" || verdict === "reference" ? { when: { requireNoOutstandingAction: true, familyLabel: `${verdict === "reference" ? "records" : "marketing"} from ${sender}` } } : {}),
    });
  const label = item.choices.find((c) => c.key === choiceKey)?.label ?? choiceKey;
  let rule: ReturnType<PipelineEnv["prefs"]["addRule"]> | null = null;
  const pending = reviewId.startsWith("pend-") ? env.pending.listOpen().find((p) => p.pendingId === reviewId) ?? null : null;
  if (reviewId.startsWith("pend-")) {
    // Lane from the pending record itself, never from (localized) card wording.
    const lane = pending?.lane === "reference" ? "reference" : "safe_noise";
    if (choiceKey === "auto_file") rule = mk(lane, label);
    else if (choiceKey === "reference_instead") rule = mk("reference", label);
    else if (choiceKey === "keep_inbox") rule = mk("never_auto_handle", label);
  } else if (reviewId.startsWith("r-")) {
    if (choiceKey === "needs_me") rule = mk("prefer_today", label);
    else if (choiceKey === "just_fyi") rule = mk("prefer_quiet", label);
  }
  if (rule && reviewId.startsWith("pend-")) {
    if (pending) {
      for (const p of pendingGroupOf(env, pending)) env.ledger.recordUserResponse(p.messageId, p.lane === "reference" ? "archiveReference" : "quarantineSafeNoise", `${choiceKey} (${label}) + learned`, rule.ruleId);
    }
  }
  return rule ? { learned: true, ruleId: rule.ruleId } : { learned: false };
}

/** Retrieval-first People search over the whole sender history (no bodies). */
export function searchPeople(user: AuthenticatedUser, query: string): Person[] {
  const st = stateFor(user);
  const waitingOn = new Set((st.snapshot?.waiting ?? []).map((w) => w.sourceRef.sender.toLowerCase()));
  const index = st.lastIndex.length ? st.lastIndex : st.env?.index.getIndexedMessages() ?? [];
  return searchPeopleIn(index, query, waitingOn, st.env?.prefs);
}

/** Tidy V2 + history live in ./tidyApi (store.ts is at its size ceiling); they need the user's loaded env. */
export function envForUser(user: AuthenticatedUser): PipelineEnv {
  return mustEnv(stateFor(user));
}

export function undoActivity(user: AuthenticatedUser, activityId: string): ActivityEvent {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  const updated = {
    ...mustFind(s.activity.find((a) => a.activityId === activityId), "activity"),
    undone: true,
  };
  s.activity = s.activity.map((a) => (a.activityId === activityId ? updated : a));
  st.snapshot = { ...s };
  return updated;
}

export function toggleTidyItem(user: AuthenticatedUser, tidyId: string): TidyPlan {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  s.tidy = {
    ...s.tidy,
    items: s.tidy.items.map((t) => (t.tidyId === tidyId ? { ...t, done: !t.done } : t)),
  };
  st.snapshot = { ...s };
  return s.tidy;
}

export function tidyAllSafe(user: AuthenticatedUser): TidyPlan {
  const st = stateFor(user);
  const s = mustFind(st.snapshot, "snapshot");
  s.tidy = {
    ...s.tidy,
    items: s.tidy.items.map((t) => (t.status === "safe" ? { ...t, done: true } : t)),
  };
  st.snapshot = { ...s };
  return s.tidy;
}

/**
 * Class 1 hand-out (generalised 2026-09-07). Returns a protected value transiently, and only when the
 * signal still declares one (`sensitive`) and has not passed its authoritative expiry. Any signal kind
 * may qualify; today that is a sign-in code carried by an OTP or security alert. Never logged, never
 * persisted, never part of the snapshot.
 *
 * Fails closed on a missing expiry (2026-09-07 hardening). buildSignals gives every code-bearing
 * signal a policy expiry, so basis "none" here means a kind grew a protected value without one —
 * that is a bug, and the safe reading of a bug is to hand nothing out rather than to hand a code
 * out forever.
 */
/** Recheck durable lifecycle on every read, including cache hits and other workers' resolutions. */
async function liveSnapshot(st: UserState, snapshot: Snapshot): Promise<Snapshot> {
  if (!st.signalLife) return { ...snapshot, signals: [] };
  try {
    const signals = activeSignals(snapshot.signals, await st.signalLife.read());
    st.snapshot = { ...snapshot, signals };
    return st.snapshot;
  } catch {
    st.otpVault.clear();
    return { ...snapshot, signals: [] };
  }
}

export async function resolveSignal(user: AuthenticatedUser, signalId: string): Promise<boolean> {
  const st = stateFor(user);
  if (!st.signalLife) return false;
  const found = await resolveLiveSignal(st.signalLife, signalId);
  st.otpVault.delete(signalId);
  if (st.snapshot) st.snapshot = { ...st.snapshot, signals: st.snapshot.signals.filter((s) => s.signalId !== signalId) };
  return found;
}

export async function revealSignalValue(user: AuthenticatedUser, signalId: string): Promise<string | null> {
  const st = stateFor(user);
  if (!st.snapshot) return null;
  const sig = (await liveSnapshot(st, st.snapshot)).signals.find((x) => x.signalId === signalId);
  if (!sig?.sensitive || sig.expiry.at === null || !(Date.parse(sig.expiry.at) > Date.now())) return null;
  return st.otpVault.get(signalId) ?? null;
}

export function _setSignalLifeForTests(user: AuthenticatedUser, store: SignalLifeStore): void {
  stateFor(user).signalLife = store;
}

/** Legacy name kept for the web client's existing call; OTP is one case of revealSignalValue. */
export function revealOtpCode(user: AuthenticatedUser, signalId: string): Promise<string | null> {
  return revealSignalValue(user, signalId);
}
