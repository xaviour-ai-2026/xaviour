/**
 * DRAFTS — on-demand, session-cached reply drafts for Today Focus → Draft.
 *
 * Flow: Focus opens Draft → `getOrPrepareDraft` assembles the bounded context
 * from what the last sync already holds (no new Gmail reads beyond ONE body
 * fetch if the working set no longer has the message) → drafter.draftReply
 * (own budget, one call) → cached per decisionId for the session. Revisions
 * run the same call over the current draft + instruction. Edits are stored
 * verbatim (origin "edited"). There is NO send path anywhere: the UI button
 * stays disabled and `canSend` is a literal false in the schema.
 */
import type { DraftState } from "@xaviour/core/schemas";
import { getAIProvider } from "../ai/AIProvider";
import { assembleDraftContext, pickSentExamples, rankSentCandidates, sentPoolIsWeak, type AssembleReport } from "../ai/draftContext";
import { draftReply } from "../ai/drafter";
import { fetchMessagesById } from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { getPipelineEnv } from "./env";
import { createPseudoRun } from "../pseudo/runRegistry";
import type { NormalizedMessage } from "../types";
import { replyDisposition, type DispositionResult } from "./replyDisposition";
import { readState } from "./store";
import { conversationLanguage, requestedLanguage, type DraftLanguage } from "../i18n/directive";
import { currentLanguage } from "../i18n/context";
import type { Language } from "../../lib/i18n/locale";
import { recordLegacySpend, spendGate } from "../vnext/spendGuard";

/**
 * Reply language: an explicit request (this instruction, else one made earlier for this draft) beats this
 * thread's latest meaningful message, which beats the UI language.
 */
export function replyLanguage(messages: NormalizedMessage[], threadId: string, instruction?: string, earlier: Language | null = null): DraftLanguage {
  const thread = messages.filter((m) => m.threadId === threadId).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  return { ui: currentLanguage(), conversation: conversationLanguage(thread.map((m) => ({ body: m.bodyText }))), override: (instruction ? requestedLanguage(instruction) : null) ?? earlier };
}

/** Explicit language requests per draft, so "make it shorter" after "in Spanish" keeps Spanish. */
const languageOverrides = new Map<string, Language>();

// Phase 2: every session cache below is keyed per user (`tenant|user:` prefix)
// so one user's drafts/bodies can never surface in another's session. Direct
// unit-test calls without a user land in the shared "|default" test bucket.
const cache = new Map<string, DraftState>();
/** Context fingerprint the cached draft was built from — a newer message in the thread invalidates it. */
const fingerprints = new Map<string, string>();
const inFlight = new Map<string, Promise<DraftState>>();
/** Last assembly trace per decision — for the validation report only (never sent anywhere). */
const traces = new Map<string, AssembleReport["trace"]>();

const ukey = (user?: AuthenticatedUser): string => (user ? `${user.tenantId}|${user.userId}` : "|default");
const dkey = (user: AuthenticatedUser | undefined, decisionId: string): string => `${ukey(user)}:${decisionId}`;
/** Fallback identity for user-less unit-test calls (pseudo runs need one). */
const TEST_USER: AuthenticatedUser = { userId: "default", tenantId: "default", sessionId: "default" };

/** State source — injectable so the cache rule is unit-testable without the store (defaults to readState). */
type ThreadSource = (user?: AuthenticatedUser) => { snapshot: { decisions: { decisionId: string; sourceRef: { providerConversationId: string } }[] } | null; messages: { id: string; threadId: string }[]; index: { id: string; threadId: string }[] };
let threadSource: ThreadSource = readState;
export function _setThreadSourceForTests(src: ThreadSource | null): void { threadSource = src ?? readState; }

/** Material context = the thread's message ids (any newer inbound/reply changes it). */
function fingerprintFor(decisionId: string, user?: AuthenticatedUser): string {
  const { snapshot, messages, index } = threadSource(user);
  const d = snapshot?.decisions.find((x) => x.decisionId === decisionId);
  const mid = decisionId.startsWith("d-") ? decisionId.slice(2) : "";
  const tid = d?.sourceRef.providerConversationId ?? [...messages, ...index].find((m) => m.id === mid)?.threadId;
  if (!tid) return "";
  const ids = [...messages.filter((m) => m.threadId === tid).map((m) => m.id), ...index.filter((m) => m.threadId === tid).map((m) => m.id)];
  return [...new Set(ids)].sort().join(",");
}

/** Cached draft — dropped the moment the thread it was written for has changed. */
/** Style sketch used for the last draft of this decision — validation report only. */
const styles = new Map<string, import("../ai/draftContext").StyleSketch>();
export function getDraftStyle(decisionId: string, user?: AuthenticatedUser) { return styles.get(dkey(user, decisionId)); }

/** Disposition for an explicit message (harness path) — same rule as the Today card path. Read-only. */
export async function dispositionForMessage(ctx: GoogleAccountContext, decisionId: string, user?: AuthenticatedUser): Promise<DispositionResult | null> {
  const t = await targetMessage(ctx, decisionId, user);
  if (!t) return null;
  const { index } = readState(user);
  const thread = t.messages.filter((m) => m.threadId === t.msg.threadId);
  const sender = t.msg.from.email.toLowerCase();
  const byThread = new Map<string, typeof index>();
  for (const m of index) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
  let inbound = 0, answered = 0;
  for (const ms of byThread.values()) for (const m of ms) { if (m.sentByMe || m.fromEmail.toLowerCase() !== sender) continue; inbound++; if (ms.some((x) => x.sentByMe && x.receivedAt > m.receivedAt)) answered++; }
  const repliedAfter = thread.some((m) => m.isSentByMe && m.receivedAt > t.msg.receivedAt);
  return replyDisposition({ latest: t.msg, thread, history: { inbound, answered }, repliedAfter });
}

/** Validation harness: pull the full threads (bodies) for explicit messages into the held working set. READ-ONLY Gmail. */
export async function loadThreadsFor(ctx: GoogleAccountContext, messageIds: string[], myEmail: string, user?: AuthenticatedUser): Promise<void> {
  const { index } = readState(user);
  const extraMessages = extraFor(user);
  const threads = new Set(index.filter((m) => messageIds.includes(m.id)).map((m) => m.threadId));
  const wanted = index.filter((m) => threads.has(m.threadId)).map((m) => m.id);
  const missing = wanted.filter((id) => !extraMessages.some((m) => m.id === id));
  if (missing.length) extraMessages.push(...(await fetchMessagesById(ctx, missing.slice(0, 60), myEmail)));
}
/** Extra bodies fetched for validation threads / Ask Xaviour (session memory only, never persisted; per user). */
const extraByUser = new Map<string, NormalizedMessage[]>();
function extraFor(user?: AuthenticatedUser): NormalizedMessage[] {
  const key = ukey(user);
  let arr = extraByUser.get(key);
  if (!arr) { arr = []; extraByUser.set(key, arr); }
  return arr;
}
/** Every message body held right now: the last sync's working set + bodies fetched on demand. Shared with Ask Xaviour (one body cache, not two). */
export function heldMessages(user?: AuthenticatedUser): NormalizedMessage[] {
  const held = readState(user).messages;
  const extraMessages = extraFor(user);
  return extraMessages.length ? [...held, ...extraMessages.filter((e) => !held.some((h) => h.id === e.id))] : held;
}
/** Keep bodies fetched on demand (bounded by the caller) so later turns don't refetch. */
export function holdMessages(msgs: NormalizedMessage[], user?: AuthenticatedUser): void {
  const extraMessages = extraFor(user);
  for (const m of msgs) if (!extraMessages.some((e) => e.id === m.id)) extraMessages.push(m);
  // Session memory only — cap so a long session can't grow without bound.
  if (extraMessages.length > 400) extraMessages.splice(0, extraMessages.length - 400);
}

export function getCachedDraft(decisionId: string, user?: AuthenticatedUser): DraftState | undefined {
  const key = dkey(user, decisionId);
  const hit = cache.get(key);
  if (!hit) return undefined;
  const fp = fingerprintFor(decisionId, user);
  if (fp && fingerprints.get(key) !== fp && hit.origin !== "edited") { cache.delete(key); fingerprints.delete(key); return undefined; }
  return hit;
}
export function getDraftTrace(decisionId: string, user?: AuthenticatedUser): AssembleReport["trace"] | undefined { return traces.get(dkey(user, decisionId)); }

/** Reply-worthy = a human "reply" card (d-…). Actionable notices (act-…) don't get drafts. */
export function isDraftable(decisionId: string): boolean { return decisionId.startsWith("d-"); }

/** The owner's address for telling their mail apart: the connected account, else the classic profile. */
const ownerEmail = (ctx: GoogleAccountContext, snapshot: { user: { fullName: string } } | null | undefined): string => ctx.account?.email || snapshot?.user.fullName || "";

async function targetMessage(ctx: GoogleAccountContext, decisionId: string, user?: AuthenticatedUser): Promise<{ msg: NormalizedMessage; messages: NormalizedMessage[] } | null> {
  const { snapshot } = readState(user);
  const messages = heldMessages(user);
  const d = snapshot?.decisions.find((x) => x.decisionId === decisionId);
  // Validation harness path: "d-<gmailMessageId>" with no Today card → draft for that message directly (same assembler, same model path).
  const id = d?.sourceRef.providerMessageId ?? (decisionId.startsWith("d-") ? decisionId.slice(2) : "");
  if (!id) return null;
  const have = messages.find((m) => m.id === id);
  if (have) return { msg: have, messages };
  // Release 110: the owner is the connected account (always known), not the classic snapshot's profile, which is
  // empty in a Brief-only session: with it empty no message was the owner's and the draft could take the other side.
  const [fetched] = await fetchMessagesById(ctx, [id], ownerEmail(ctx, snapshot));
  return fetched ? { msg: fetched, messages: [...messages, fetched] } : null;
}

// `note` is the ONLY text a user ever sees for a draft, so it stays product copy:
// no configuration, no provider, no model. The internal reason for a miss lives in
// the log line and the ledger record the drafter already writes.
const NOTE_NO_DRAFTING = "Xaviour can't write drafts just yet.";
const NOTE_DRAFT_FAILED = "Xaviour couldn't prepare this draft.";

function unavailable(decisionId: string, note: string): DraftState {
  return { decisionId, status: "unavailable", revisions: 0, canSend: false, note };
}

/** Get the cached draft or prepare one now (single flight per decision). */
export async function getOrPrepareDraft(ctx: GoogleAccountContext, decisionId: string, opts: { overrideGate?: boolean; fresh?: boolean; widen?: boolean; language?: Language | null } = {}, user?: AuthenticatedUser): Promise<DraftState> {
  const key = dkey(user, decisionId);
  // A newly requested language ("draft a reply in Spanish") replaces a cached draft in another language.
  const relang = !!opts.language && languageOverrides.get(key) !== opts.language;
  if (opts.language) languageOverrides.set(key, opts.language);
  const hit = opts.fresh || relang ? undefined : getCachedDraft(decisionId, user);
  if (hit && hit.status !== "failed" && !(hit.status === "unavailable" && opts.overrideGate)) return hit;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const p = prepare(ctx, decisionId, undefined, opts.overrideGate, opts.widen, user).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function prepare(ctx: GoogleAccountContext, decisionId: string, revise?: { currentBody: string; instruction: string }, overrideGate = false, widen = true, user?: AuthenticatedUser): Promise<DraftState> {
  if (!isDraftable(decisionId)) return unavailable(decisionId, "Drafts are prepared for replies to people, not for notices.");
  // Reply gating (server-side, defense in depth): no model call when no reply is needed or the ball is with them.
  // Cards carry their disposition; an explicit message (harness) is evaluated the same way on the spot.
  // `overrideGate` = the user explicitly asked for a draft anyway (Ask Xaviour) — still no send path.
  const card = readState(user).snapshot?.decisions.find((x) => x.decisionId === decisionId);
  // A revision operates on a draft that already exists (the user asked for it, gate or not) — never re-gate it.
  const gate = overrideGate || revise ? undefined : card?.replyDisposition?.disposition ?? (await dispositionForMessage(ctx, decisionId, user))?.disposition;
  if (gate === "waiting") return unavailable(decisionId, `No reply needed right now — ${card?.person.name ?? "they"} owe the next step. Xaviour is watching it in Waiting.`);
  if (gate === "no_reply_needed") return unavailable(decisionId, "Nothing here needs a reply — the thread is closed on their side.");
  const provider = getAIProvider().adjudicator;
  if (!provider?.complete) return unavailable(decisionId, NOTE_NO_DRAFTING);
  // Both daily limits before any model call, and the spend stored after it (spendGuard.ts, 6 Dec 2026).
  if (user && !(await spendGate(user)).ok) return unavailable(decisionId, NOTE_NO_DRAFTING);
  const t = await targetMessage(ctx, decisionId, user);
  if (!t) return unavailable(decisionId, "Original message not available.");
  // Never answer the owner's own message: a reply to it would be written as the other party (release 110).
  if (t.msg.isSentByMe) return unavailable(decisionId, "That message is one you sent. There is nothing in it to reply to.");
  const { snapshot, index, pseudo: lastPseudo } = readState(user);
  // Reuse the last sync's pseudonym run so names scrub the same way; without one,
  // a fresh registry-scoped run for THIS user (never a process-global mapping).
  const pseudo = lastPseudo ?? createPseudoRun(user ?? TEST_USER).pseudo;
  // A fresh run has not been told who the owner is (a classic sync does that): tell it, so the owner's own name and
  // sign-off are one token of their own and never read as another person in the thread.
  if (!lastPseudo && ownerEmail(ctx, snapshot)) pseudo.setSelf(ownerEmail(ctx, snapshot));
  const person = snapshot?.people.find((p) => p.email?.toLowerCase() === t.msg.from.email.toLowerCase());
  // Sent-pool widening: only when the held pool has no same-person/same-org example — fetch a few older
  // relevant Sent bodies (bounded, read-only) so the LOCKED picker has real candidates. Never sent raw to Bedrock.
  let messages = t.messages, widened = 0;
  if (widen && sentPoolIsWeak(pickSentExamples(t.msg, messages.filter((m) => m.isSentByMe)))) {
    const have = new Set(messages.map((m) => m.id));
    const cands = rankSentCandidates(t.msg, index, have);
    if (cands.length) {
      const fetched = await fetchMessagesById(ctx, cands.map((c) => c.id), ownerEmail(ctx, snapshot));
      holdMessages(fetched, user);
      widened = fetched.length;
      messages = [...messages, ...fetched.filter((f) => !have.has(f.id))];
    }
  }
  const report = assembleDraftContext({ target: t.msg, messages, index, waiting: snapshot?.waiting ?? [], person, pseudo, myEmail: ownerEmail(ctx, snapshot) });
  if (widened) report.trace.widened = widened;
  traces.set(dkey(user, decisionId), report.trace);
  styles.set(dkey(user, decisionId), report.context.style);
  const prev = cache.get(dkey(user, decisionId));
  // AI usage is recorded in THIS user's experience ledger (StateStore-backed).
  const env = user ? await getPipelineEnv(user, ctx.account.id).catch(() => null) : null;
  const res = await draftReply({ context: report.context, revise, language: replyLanguage(t.messages, t.msg.threadId, revise?.instruction, languageOverrides.get(dkey(user, decisionId)) ?? null) }, provider, pseudo, { messageId: t.msg.id, record: env?.ledger.recordAI });
  const usage = { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: res.costUsd, latencyMs: res.latencyMs };
  if (user) await recordLegacySpend(user, "legacy.draft", { modelId: res.modelId, ...usage });
  // Keep the outcome/reason distinction for operators (log + ledger); the UI gets one calm line either way.
  if (!res.draft) console.warn(`draft ${decisionId}: ${res.outcome}${res.note ? ` — ${res.note}` : ""}`);
  const next: DraftState = res.draft
    // A subject the model copied with mask tokens ("Re: … #[NUM]") is useless to show — fall back to the thread's own subject (null).
    ? { decisionId, status: "ready", subject: res.draft.subject && !/\[(NUM|PHONE|EMAIL|POSTCODE)\]/.test(res.draft.subject) ? res.draft.subject : null, body: res.draft.body, intent: res.draft.intent, origin: revise ? "revised" : "ai", revisions: (prev?.revisions ?? 0) + (revise ? 1 : 0), canSend: false, usage }
    : { decisionId, status: res.outcome === "unavailable" ? "unavailable" : "failed", body: prev?.body, intent: prev?.intent, origin: prev?.origin, revisions: prev?.revisions ?? 0, canSend: false, note: res.outcome === "unavailable" ? NOTE_NO_DRAFTING : NOTE_DRAFT_FAILED, usage };
  cache.set(dkey(user, decisionId), next);
  fingerprints.set(dkey(user, decisionId), fingerprintFor(decisionId, user));
  return next;
}

/** "Ask Xaviour to change it": one bounded revision over the current draft + instruction. */
export async function reviseDraft(ctx: GoogleAccountContext, decisionId: string, instruction: string, user?: AuthenticatedUser): Promise<DraftState> {
  const cur = getCachedDraft(decisionId, user);
  if (!cur?.body) return getOrPrepareDraft(ctx, decisionId, {}, user);
  const clean = instruction.trim().slice(0, 400);
  if (!clean) return cur;
  const asked = requestedLanguage(clean);
  if (asked) languageOverrides.set(dkey(user, decisionId), asked);
  return prepare(ctx, decisionId, { currentBody: cur.body, instruction: clean }, false, true, user);
}

/** The user edited the text by hand: store verbatim, mark origin. No model call. */
export function editDraft(decisionId: string, body: string, user?: AuthenticatedUser): DraftState {
  const cur = cache.get(dkey(user, decisionId)) ?? { decisionId, status: "ready" as const, revisions: 0, canSend: false as const };
  const next: DraftState = { ...cur, status: "ready", body: body.slice(0, 6000), origin: "edited", canSend: false };
  cache.set(dkey(user, decisionId), next);
  fingerprints.set(dkey(user, decisionId), fingerprintFor(decisionId, user));
  return next;
}
