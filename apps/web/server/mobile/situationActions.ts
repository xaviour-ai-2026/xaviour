/**
 * Mobile Situation actions: the ONLY way the vNext phone changes anything.
 *
 * The phone names a Situation, an action id it was shown, and the version it was looking at.
 * The server then:
 *   1. re-projects the user's current state and finds that Situation — gone → 404, changed → 409;
 *   2. refuses any action id the projection did not offer for it (the phone holds no authority);
 *   3. maps the action onto the EXISTING paths — store state changes (decide / defer / answer /
 *      learn / nudge state / resolve signal), the Tidy job API, and the typed action engine for
 *      every Gmail write (CREATE_DRAFT via saveReplyDraft; archive via the Tidy job pump);
 *   4. returns what happened, an undo where one really exists, and the refreshed projection.
 * A retried request with the same idempotency key replays the first answer instead of acting twice;
 * while the first is still running the retry waits for it. Ids are opaque per-user tokens
 * (situations.publicId) mapped back to store ids here, server-side.
 */
import { createHash } from "node:crypto";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import * as store from "../pipeline/store";
import * as drafts from "../pipeline/drafts";
import * as tidyApi from "../pipeline/tidyApi";
import { StaleReviewError } from "../pipeline/reviewErrors";
import { saveReplyDraft } from "../actions/replyDraft";
import { mobileCopy } from "./situationsCopy";
import { findSituation, rawIdOf, SITUATION_ID } from "./situations";
import type { Snapshot } from "../pipeline/store";
import type { ActionDTO, ActionResultDTO, LiveNowDTO, MobileSituationsResponse, SituationDTO } from "./situationsContract";

export class MobileActionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface MobileActionContext {
  user: AuthenticatedUser;
  ctx: GoogleAccountContext | null;
  /** The user's secret key for opaque Situation ids — the same one the projection used. */
  idKey: string;
  /** Fresh snapshot + projection of this user's state (the same read the GET serves). */
  project: () => Promise<{ snapshot: Snapshot; projection: MobileSituationsResponse }>;
}

export interface MobileActionRequest {
  version?: string;
  idempotencyKey?: string;
  input?: { draftText?: string };
}

const ACTION_ID = /^[a-z_]{2,20}(:[A-Za-z0-9._-]{1,120})?$/;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const PER_USER_MAX = 50;

type Outcome = Pick<ActionResultDTO, "doneLabel" | "undo" | "followUp" | "draft" | "code">;
interface Remembered { at: number; fingerprint: string; outcome: Promise<Outcome> }

/**
 * Per-user, per-process replay: only the small outcome is kept (the projection is rebuilt on replay),
 * at most PER_USER_MAX keys per user for IDEMPOTENCY_TTL_MS. An in-flight attempt is stored as its
 * promise, so a retry with the same key waits for it instead of acting a second time.
 */
const replay = new Map<string, Map<string, Remembered>>();

function prune(now: number) {
  for (const [u, mine] of replay) {
    for (const [k, v] of mine) if (now - v.at > IDEMPOTENCY_TTL_MS) mine.delete(k);
    if (!mine.size) replay.delete(u);
  }
}

function remember(userKey: string, key: string, entry: Remembered) {
  prune(entry.at);
  const mine = replay.get(userKey) ?? new Map<string, Remembered>();
  if (mine.size >= PER_USER_MAX) mine.delete(mine.keys().next().value!); // one user cannot evict another's
  mine.set(key, entry);
  replay.set(userKey, mine);
}

const forget = (userKey: string, key: string) => replay.get(userKey)?.delete(key);

/** Plain per-user key for the in-memory maps (not a secret; ids use MobileActionContext.idKey). */
const userKeyOf = (user: AuthenticatedUser) => `${user.tenantId}:${user.userId}`;
const textHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** A reviewed reply/nudge saved (or being saved) to Drafts for this Situation in the last few minutes. */
const savedDrafts = new Map<string, number>();
function alreadySaved(mark: string): boolean {
  const now = Date.now();
  for (const [k, at] of savedDrafts) if (now - at > IDEMPOTENCY_TTL_MS) savedDrafts.delete(k);
  return savedDrafts.has(mark);
}

/**
 * Save reviewed text to Gmail Drafts at most once per Situation and text, whatever the idempotency
 * key: the mark is reserved BEFORE the engine call, so two quick taps cannot both pass, and released
 * only on a definite failure. An unknown outcome keeps it — the draft may exist.
 */
async function saveOnce(c: MobileActionContext, situationId: string, ref: { providerConversationId: string; providerMessageId: string }, text: string, key: string | undefined) {
  const ctx = needCtx(c);
  const mark = `${userKeyOf(c.user)}|${situationId}|${textHash(text)}`;
  if (alreadySaved(mark)) throw new MobileActionError(409, "already_saved", "Xaviour saved this to your Gmail drafts a moment ago. Check Drafts before saving it again.");
  savedDrafts.set(mark, Date.now());
  let saved: Awaited<ReturnType<typeof saveReplyDraft>>;
  try {
    saved = await saveReplyDraft(c.user, ctx, { threadId: ref.providerConversationId, inReplyToMessageId: ref.providerMessageId, subject: { derive: true }, body: text }, key);
  } catch (err) {
    savedDrafts.delete(mark);
    throw err;
  }
  if (!saved.ok) {
    if (saved.status !== 202) savedDrafts.delete(mark);
    throw new MobileActionError(saved.status === 202 ? 409 : saved.status, saved.status === 202 ? "outcome_unknown" : "draft_failed", saved.status === 202 ? "Xaviour could not confirm the draft was saved yet. Check your Gmail drafts before trying again." : saved.reason ?? saved.error);
  }
}

/** Every action id the projection offered for this Situation — the authority boundary. */
function offered(s: SituationDTO | LiveNowDTO): ActionDTO[] {
  if ("liveId" in s) return s.actions;
  return [s.primaryAction, ...s.secondaryActions, ...s.answers, ...s.corrections, ...s.orbitActions].filter((a): a is ActionDTO => !!a);
}

const needCtx = (c: MobileActionContext): GoogleAccountContext => {
  if (!c.ctx) throw new MobileActionError(409, "reconnect_required", "Reconnect your Google account first.");
  return c.ctx;
};

function draftText(req: MobileActionRequest): string {
  const t = req.input?.draftText;
  if (typeof t !== "string" || !t.trim() || t.length > 20_000) throw new MobileActionError(400, "draft_text_required", "The reviewed text is required.");
  return t;
}

/** Undo actions that act on a Situation which has (correctly) left its section. Bound by id + current state. */
async function performUndo(c: MobileActionContext, situationId: string, actionId: string): Promise<string> {
  const copy = mobileCopy();
  if (situationId.startsWith("t:") && (actionId === "undo:choose" || actionId === "undo:defer")) {
    const { snapshot: snap } = await c.project();
    const decisionId = rawIdOf(snap, c.idKey, situationId);
    const d = decisionId ? snap.decisions.find((x) => x.decisionId === decisionId) : undefined;
    if (!d || d.state === "pending") throw new MobileActionError(409, "nothing_to_undo", "There is nothing to undo here.");
    store.undoDecision(c.user, d.decisionId);
    return copy.action.undo;
  }
  throw new MobileActionError(404, "unknown_action", "That action is not available.");
}

async function perform(c: MobileActionContext, snap: Snapshot, s: SituationDTO | LiveNowDTO, action: ActionDTO, req: MobileActionRequest, key: string | undefined) {
  const copy = mobileCopy();
  const id = "liveId" in s ? s.liveId : s.situationId;
  const [verb, arg] = action.actionId.split(/:(.*)/s) as [string, string | undefined];
  const out: Pick<ActionResultDTO, "doneLabel" | "undo" | "followUp" | "draft" | "code"> = { doneLabel: action.doneLabel, undo: null, followUp: null, draft: null, code: null };
  const undoAction = (actionId: string): ActionResultDTO["undo"] => ({ situationId: id, action: { actionId, label: copy.action.undo, role: "secondary", effect: "xaviour_state", reversible: false, confirm: null, input: null, doneLabel: copy.action.undo } });
  const raw = rawIdOf(snap, c.idKey, id); // the store id behind the opaque public id

  if (id.startsWith("t:")) {
    const d = raw ? snap.decisions.find((x) => x.decisionId === raw) : undefined;
    if (!d) throw new MobileActionError(404, "gone", "This has already moved on.");
    const decisionId = d.decisionId;
    if (verb === "choose" && arg) { store.decideDecision(c.user, decisionId, arg); out.undo = undoAction("undo:choose"); }
    else if (verb === "defer") { store.deferDecision(c.user, decisionId); out.undo = undoAction("undo:defer"); }
    else if (verb === "prepare_reply") {
      const draft = await drafts.getOrPrepareDraft(needCtx(c), decisionId, {}, c.user);
      if (draft.status !== "ready" || !draft.body) throw new MobileActionError(409, "draft_unavailable", draft.note ?? "Xaviour could not prepare a reply for this one.");
      out.draft = { text: draft.body };
    } else if (verb === "save_draft") {
      const text = draftText(req);
      needCtx(c);
      const cached = drafts.getCachedDraft(decisionId, c.user);
      if (cached?.body !== text) drafts.editDraft(decisionId, text, c.user); // the reviewed text is what gets saved — recorded as edited
      await saveOnce(c, id, d.sourceRef, text, key);
    } else throw new MobileActionError(404, "unknown_action", "That action is not available.");
  } else if (id.startsWith("d:")) {
    const reviewId = raw;
    if (!reviewId) throw new MobileActionError(404, "gone", "This has already moved on.");
    if (verb !== "answer" || !arg) throw new MobileActionError(404, "unknown_action", "That action is not available.");
    const learnable = snap.review.find((r) => r.reviewId === reviewId)?.learnable === true;
    store.answerReview(c.user, reviewId, arg);
    if (learnable) out.followUp = { situationId: id, action: { actionId: `learn:${arg}`, label: copy.action.learn, role: "secondary", effect: "xaviour_state", reversible: false, confirm: copy.action.learn_confirm, input: null, doneLabel: copy.action.learn_done } };
  } else if (id.startsWith("w:")) {
    if (verb !== "save_nudge") throw new MobileActionError(404, "unknown_action", "That action is not available.");
    const w = raw ? snap.waiting.find((x) => x.waitingId === raw) : undefined;
    if (!w) throw new MobileActionError(404, "gone", "This has already moved on.");
    // "nudged" lives in memory and a resync rebuilds the item as "watching", so saveOnce also guards here.
    await saveOnce(c, id, w.sourceRef, draftText(req), key);
    // State only (Xaviour now knows a nudge is in Drafts). The draft already exists, so a sync that
    // removed the item mid-save must not turn a saved nudge into an error; saveOnce's mark stays.
    try { store.sendNudge(c.user, w.waitingId); } catch { /* the item moved on; the draft is saved */ }
  } else if (id === "tidy:plan") {
    if (verb === "tidy_start") {
      // The plan counted from the snapshot; the job recounts from the index. Nothing left = stale, not a 500.
      await tidyApi.tidyStartJob(c.user, needCtx(c)).catch((err: unknown) => {
        if (err instanceof Error && err.message === "Nothing safe to tidy right now.") throw new MobileActionError(409, "stale", "Nothing is ready to tidy any more.");
        throw err;
      });
    }
    else if (verb === "tidy_undo" && arg) await tidyApi.tidyUndoJob(c.user, arg);
    else throw new MobileActionError(404, "unknown_action", "That action is not available.");
  } else if (id.startsWith("l:")) {
    const signalId = raw;
    if (!signalId) throw new MobileActionError(404, "gone", "This has already moved on.");
    if (verb === "resolve") await store.resolveSignal(c.user, signalId);
    else if (verb === "reveal_code") {
      const code = await store.revealSignalValue(c.user, signalId);
      if (!code) throw new MobileActionError(404, "no_code", "There is no live code for this any more.");
      out.code = code;
    } else throw new MobileActionError(404, "unknown_action", "That action is not available.");
  } else throw new MobileActionError(404, "unknown_situation", "That Situation is not available.");
  return out;
}

/** Follow-up confirmations the server itself handed out (learn after answer) — bound to the recorded verdict. */
async function performLearn(c: MobileActionContext, situationId: string, choiceKey: string): Promise<string> {
  const { snapshot: snap } = await c.project();
  const reviewId = rawIdOf(snap, c.idKey, situationId);
  const r = reviewId ? snap.review.find((x) => x.reviewId === reviewId) : undefined;
  if (!r || r.learnable !== true || r.verdict?.choiceKey !== choiceKey) throw new MobileActionError(409, "stale", "This choice is no longer open.");
  store.learnFromReview(c.user, r.reviewId, choiceKey);
  return mobileCopy().action.learn_done;
}

export async function performMobileAction(c: MobileActionContext, situationId: string, actionId: string, req: MobileActionRequest): Promise<ActionResultDTO> {
  if (!SITUATION_ID.test(situationId) || !(ACTION_ID.test(actionId) || /^undo:(choose|defer)$/.test(actionId))) {
    throw new MobileActionError(400, "invalid_request", "Unknown Situation or action.");
  }
  const key = typeof req.idempotencyKey === "string" && /^[A-Za-z0-9-]{8,128}$/.test(req.idempotencyKey) ? req.idempotencyKey : undefined;
  const userKey = userKeyOf(c.user);
  // A replay must be the same request: same Situation, same action, same reviewed text.
  const text = typeof req.input?.draftText === "string" ? textHash(req.input.draftText) : "";
  const fingerprint = `${situationId}|${actionId}|${text}`;
  const seen = key ? replay.get(userKey)?.get(key) : undefined;
  if (seen && Date.now() - seen.at <= IDEMPOTENCY_TTL_MS) {
    // The same key for a different action is a client bug: never answer "ok" for something that did not run.
    if (seen.fingerprint !== fingerprint) throw new MobileActionError(409, "key_reused", "That request id was already used for a different action.");
    return { ok: true, ...(await seen.outcome), situations: (await c.project()).projection };
  }

  const outcome = run(c, situationId, actionId, req, key);
  // A revealed code is read-only and never kept in memory, so it is not shared or replayed.
  const shared = key && actionId !== "reveal_code";
  if (shared) remember(userKey, key, { at: Date.now(), fingerprint, outcome });
  try {
    const partial = await outcome;
    return { ok: true, ...partial, situations: (await c.project()).projection };
  } catch (err) {
    if (shared) forget(userKey, key); // a failed attempt may be retried for real
    throw err;
  }
}

async function run(c: MobileActionContext, situationId: string, actionId: string, req: MobileActionRequest, key: string | undefined): Promise<Outcome> {
  try {
    if (actionId.startsWith("undo:")) return { doneLabel: await performUndo(c, situationId, actionId), undo: null, followUp: null, draft: null, code: null };
    if (actionId.startsWith("learn:") && situationId.startsWith("d:")) return { doneLabel: await performLearn(c, situationId, actionId.slice(6)), undo: null, followUp: null, draft: null, code: null };
    const { snapshot, projection } = await c.project();
    const s = findSituation(projection, situationId);
    if (!s) throw new MobileActionError(404, "gone", "This has already moved on.");
    if (typeof req.version !== "string" || req.version !== s.version) throw new MobileActionError(409, "stale", "This changed since you looked. Here is the current version.");
    const action = offered(s).find((a) => a.actionId === actionId);
    if (!action) throw new MobileActionError(403, "not_offered", "That action is not available here.");
    return await perform(c, snapshot, s, action, req, key);
  } catch (err) {
    if (err instanceof StaleReviewError) throw new MobileActionError(409, "stale", "This changed since you looked. Here is the current version.");
    throw err;
  }
}

/** Test seam: forget remembered results. */
export function _resetMobileActionReplayForTests(): void { replay.clear(); savedDrafts.clear(); }
