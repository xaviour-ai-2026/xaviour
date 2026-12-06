/**
 * The single data endpoint behind LiveDataProvider.
 * GET  → full snapshot (OTP codes are NOT in it — server vault only).
 *        ?refresh=1 forces a Gmail re-sync (schedulable trigger, no daemon).
 * POST → { method, args } mutation dispatch mirroring the DataProvider
 *        contract. Almost everything here is a local-state proposal. The
 *        exceptions (Tidy clean-now / undo) hold NO action authority of their
 *        own: they name a server-prepared batch, and the typed action engine
 *        (server/actions/engine.ts) decides and performs any Gmail write.
 *        There is no case that accepts an action name from the client.
 */
import { NextResponse } from "next/server";
import { timed } from "@/server/http/requestLog";
import { resolveDefaultAccountContext, type GoogleAccountContext } from "@/server/google/accountContext";
import { isReconnectRequired } from "@/server/google/reconnect";
import type { AuthenticatedUser } from "@/server/identity";
import { authorizeDataRequest } from "@/server/identity/dataRouteAuth";
import { getPipelineEnv } from "@/server/pipeline/env";
import * as store from "@/server/pipeline/store";
import * as details from "@/server/pipeline/details";
import * as drafts from "@/server/pipeline/drafts";
import * as tidy from "@/server/pipeline/tidy";
import * as tidyApi from "@/server/pipeline/tidyApi";
import type * as preferences from "@/server/pipeline/preferences";
import * as actions from "@/server/pipeline/actions";
import * as askXaviour from "@/server/ask/ask";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { GmailApiError } from "@/server/google/gmail";
import { STALE_REVIEW_BODY, StaleReviewError } from "@/server/pipeline/reviewErrors";
import { TidySelectionError } from "@/server/pipeline/tidyJobs";
import { tr, withRequestLocale } from "@/server/i18n/context";
import { setLanguage } from "@/server/i18n/languageApi";

/**
 * Session → Google account context for this request; null ctx = not connected (snapshot path tolerates it).
 * Identity comes from the shared seam (browser cookie OR opaque mobile bearer → one AuthenticatedUser);
 * mutations also pass the same-origin guard there, before any work. See server/identity/dataRouteAuth.ts.
 */
async function resolveCtx(request: Request, opts: { mutation: boolean }): Promise<{ user: AuthenticatedUser; ctx: GoogleAccountContext | null } | { error: Response }> {
  const auth = await authorizeDataRequest(request, opts);
  if ("error" in auth) return auth;
  return { user: auth.user, ctx: await resolveDefaultAccountContext(auth.user) };
}

/** Thrown by the dispatcher when a Gmail-requiring method runs without a connected account. */
class NotConnectedError extends Error {}

/** Tidy job + setting methods: durable state only, never wait for a snapshot sync (see POST). */
const JOB_METHODS = new Set(["tidyStartJob", "tidyStartSelected", "tidyStartSelectedReference", "tidyJobStatus", "tidyJobItems", "tidyUndoJob", "tidySettings", "tidySetContinuous", "resolveSignal"]);

/**
 * GET never waits for Gmail (2026-09-22). It returns the last good snapshot,
 * or a cold "first sync in progress" placeholder, and lets the sync run in the
 * background; `summary.syncPhase` tells the client whether to keep polling.
 * Before this, a 20–60 s sync behind the request hit the ALB's 60 s limit and
 * left the browser on "Reading your mail…" with nothing to retry.
 */
export async function GET(request: Request) {
  return timed("api/data", request, () => dataGET(request));
}
async function dataGET(request: Request) {
  try {
    const resolved = await resolveCtx(request, { mutation: false });
    if ("error" in resolved) return resolved.error;
    const force = new URL(request.url).searchParams.get("refresh") === "1";
    // The snapshot's copy is written in the request's resolved language (server/i18n/context.ts).
    return await withRequestLocale(request, resolved.user, async () => {
      const snapshot = await store.getSnapshotNonBlocking(resolved.user, resolved.ctx, force);
      // Any visit re-arms the background pump for this user (cheap; no-op without an active job).
      if (resolved.ctx) (await import("@/server/jobs/pump")).kick(resolved.user);
      return NextResponse.json(snapshot, { headers: { "Cache-Control": "private, no-store" } });
    });
  } catch (err) {
    if (isReconnectRequired(err)) return NextResponse.json({ error: "Google connection needs to be re-authorized", reconnectRequired: true }, { status: 409 });
    logInternalError("api/data:GET", err);
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}

export async function POST(request: Request) {
  // Same-origin guard, then identity (cookie or mobile bearer), BEFORE the body is read: a
  // cross-site or unauthenticated caller never gets its payload parsed. Nothing in the body is
  // trusted for authorization.
  const resolved = await resolveCtx(request, { mutation: true });
  if ("error" in resolved) return resolved.error;
  // Every mutation, Ask turn and draft runs in the user's resolved language (one resolver: server/i18n/resolve.ts).
  return withRequestLocale(request, resolved.user, () => dispatch(request, resolved));
}

async function dispatch(request: Request, resolved: { user: AuthenticatedUser; ctx: GoogleAccountContext | null }): Promise<Response> {
  let method: string;
  let args: string[];
  try {
    ({ method, args } = (await request.json()) as { method: string; args: string[] });
    if (typeof method !== "string" || !Array.isArray(args)) throw new Error("shape");
  } catch {
    return NextResponse.json({ error: "Body must be {method, args[]}." }, { status: 400 });
  }
  // noUncheckedIndexedAccess: missing args become "" and fail lookups cleanly.
  const arg = (i: number): string => args[i] ?? "";
  const nullableCtx = resolved.ctx;
  const user = resolved.user; // session-derived — NEVER from the client payload
  // Methods that reach Gmail need a connected account; local-state mutations don't.
  const ctx = (): GoogleAccountContext => { if (!nullableCtx) throw new NotConnectedError("Not connected"); return nullableCtx; };
  try {
    // Language control (Settings): durable user preference only — no snapshot needed first.
    if (method === "setLanguage") return await setLanguage(request, user, nullableCtx, arg(0));
    // Snapshot must exist before mutating (first paint always GETs first) — EXCEPT the Tidy job/setting
    // methods (2026-09-06): they read durable state only (persisted index, prefs, jobs), the live gate
    // re-validates every message before it moves, and waiting behind a stale snapshot's full sync held
    // "Clean old noise" for 20–30 s. They get the env without a sync; a stale snapshot is refreshed in
    // the background afterwards (the pump defers to that sync, so batches still run on fresh state).
    if (JOB_METHODS.has(method)) await store.ensureEnv(user, nullableCtx);
    else {
      // Never wait for a sync here either (2026-09-22): a stale snapshot is refreshed behind the
      // mutation, and while the FIRST sync is still running there is nothing to mutate — say so
      // with a 409 the client can explain, instead of a 500 from "snapshot not found".
      const snap = await store.getSnapshotNonBlocking(user, nullableCtx);
      if (nullableCtx && snap.summary.syncPhase === "cold") return NextResponse.json({ error: "first_sync", message: tr().common.errors.firstSync }, { status: 409 });
    }
    // ONE per-user StateStore-backed env per request — every durable-state
    // method below (prefs / ledger / audit / pending / actions / tidy) uses it.
    const env = await getPipelineEnv(user, nullableCtx?.account.id ?? null);
    switch (method) {
      case "decideDecision":
        return NextResponse.json(store.decideDecision(user, arg(0), arg(1)));
      case "undoDecision":
        return NextResponse.json(store.undoDecision(user, arg(0)));
      case "deferDecision":
        return NextResponse.json(store.deferDecision(user, arg(0)));
      case "sendNudge":
        return NextResponse.json(store.sendNudge(user, arg(0)));
      case "escalate":
        return NextResponse.json(store.escalate(user, arg(0)));
      case "answerReview":
        return NextResponse.json(store.answerReview(user, arg(0), arg(1)));
      case "learnFromReview": // the explicit second confirmation — the only Review → rule path
        return NextResponse.json(store.learnFromReview(user, arg(0), arg(1)));
      case "decisionDetail": // Today Focus — thread + original on demand, never stored
        return NextResponse.json(await details.decisionDetail(ctx(), arg(0), user));
      // Drafting MVP: prepare / revise / edit a reply draft. READ-ONLY for Gmail — no send path exists.
      case "prepareDraft":
        return NextResponse.json(await drafts.getOrPrepareDraft(ctx(), arg(0), {}, user));
      case "reviseDraft":
        return NextResponse.json(await drafts.reviseDraft(ctx(), arg(0), arg(1), user));
      case "editDraft":
        return NextResponse.json(drafts.editDraft(arg(0), arg(1), user));
      case "reviewDetail": // bounded on-demand context for an opened Review card
        return NextResponse.json(await details.reviewDetail(ctx(), arg(0), user));
      case "searchPeople":
        return NextResponse.json(store.searchPeople(user, arg(0)));
      case "signalDetail": // Quick Glance — on-demand read, never persisted
        return NextResponse.json(await details.signalDetail(ctx(), arg(0), user));
      // Real reversible clean-up from the Tidy UI. cleanNow/undo carry only a
      // batch/audit id; the lane, the typed action and the label are derived
      // server-side and executed through the action engine.
      // Tidy V2: ONE approval starts a Postgres-backed background job; the pump does the rest.
      case "tidyStartSelected": // an approved selection: args are the message ids (≤50); the live gate still decides each
        return NextResponse.json(await tidyApi.tidyStartSelected(user, ctx(), args.filter((a) => typeof a === "string")));
      case "tidyStartSelectedReference": // the same, filed under Xaviour/Reference (receipts, confirmations, settled records)
        return NextResponse.json(await tidyApi.tidyStartSelected(user, ctx(), args.filter((a) => typeof a === "string"), "reference"));
      case "tidyStartJob": {
        // Release 111: args[0] === "trash" moves the same safe set to Gmail's Trash instead of archiving it (every
        // signed-in user, on the owner's decision; the same gate, confirmation, audit and Undo as an archive).
        const job = await tidyApi.tidyStartJob(user, ctx(), arg(0) === "trash");
        if (store.snapshotIsStale(user)) void store.getSnapshot(user, nullableCtx).catch(() => undefined); // refresh behind the reply, never ahead of it
        return NextResponse.json(job);
      }
      case "tidyJobStatus": // polled ~5 s only while a job is active — counts only
        return NextResponse.json(await tidyApi.tidyJobStatus(user));
      case "tidyJobItems": // what one cleanup kept back, with reasons — read once when the user expands the job card
        return NextResponse.json(await tidyApi.tidyJobItems(user, arg(0)));
      case "tidyUndoJob":
        return NextResponse.json(await tidyApi.tidyUndoJob(user, arg(0)));
      case "tidySettings": // "Keep my inbox tidy" flag — read
        return NextResponse.json(tidyApi.tidySettings(user));
      case "tidySetContinuous": // the ONE standing decision; nothing moves at switch time
        return NextResponse.json(tidyApi.tidySetContinuous(user, arg(0) === "on"));
      case "tidyUndo":
        return NextResponse.json(await tidyApi.tidyUndo(user, ctx(), arg(0)));
      case "tidyHistory":
        return NextResponse.json(await tidyApi.tidyHistory(user));
      case "undoActivity":
        return NextResponse.json(store.undoActivity(user, arg(0)));
      case "toggleTidyItem":
        return NextResponse.json(store.toggleTidyItem(user, arg(0)));
      case "tidyAllSafe":
        return NextResponse.json(store.tidyAllSafe(user));
      case "resolveSignal": {
        ctx(); // account ownership is established by the existing authenticated context
        const id = arg(0);
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id))
          return NextResponse.json({ error: "Invalid signal ID" }, { status: 400 });
        const found = await store.resolveSignal(user, id);
        return found ? NextResponse.json({ signalId: id, resolved: true }, { headers: { "Cache-Control": "no-store" } })
          : NextResponse.json({ error: "Signal not found" }, { status: 404 });
      }
      case "revealSignalValue": // Class 1 (2026-09-07): any signal whose `sensitive` says it holds one
      case "revealOtpCode": { // Class 1: 404 when there is no live code — never a prose sentinel in the code field
        const code = await store.revealSignalValue(user, arg(0));
        return code ? NextResponse.json({ code }, { headers: { "Cache-Control": "no-store" } }) : NextResponse.json({ error: "No live code for this signal" }, { status: 404 });
      }
      // Ask Xaviour (2026-08-19): route → retrieve → answer; Sonnet only for synthesis/drafting. (userText, conversationId)
      case "ask":
        return NextResponse.json(await askXaviour.ask(user, ctx(), arg(0), arg(1) || "default"));
      case "askConfirm": // (conversationId, exchangeId, actionKey) — the tap IS the confirmation; allowlisted mutations only
        return NextResponse.json(await askXaviour.confirmAsk(user, ctx(), arg(0), arg(1), arg(2)));
      case "askRestore": // (conversationId, exchangeId) — history rail: put that turn's context back
        return NextResponse.json(await askXaviour.restoreAsk(user, arg(0), arg(1)));
      case "askOpen": // (conversationId, kind, id) — "Ask Xaviour about this": bounded context as a new turn (object becomes active)
        return NextResponse.json(await askXaviour.openObject(user, ctx(), arg(0), arg(1), arg(2)));
      case "askPeek": // (conversationId, kind, id, reveal?) — Quick Peek: bounded detail, no new turn; codes masked unless reveal="1"
        return NextResponse.json(await askXaviour.peekObject(user, ctx(), arg(0), arg(1), arg(2), arg(3) === "1"));
      // Phase 2 Tidy batch lifecycle: prepare (no Gmail writes) → the user's
      // explicit approval → execute (label+archive, ≤20, reversible) → undo.
      case "tidyPrepareBatch":
        return NextResponse.json(await tidy.prepareBatch(ctx(), env, arg(0)));
      case "tidyPendingBatch":
        return NextResponse.json(tidy.getPendingBatch());
      // Decision engine — DRY RUN ONLY. There is deliberately no generic
      // "run this action" case here: a caller cannot name an action. The Tidy
      // UI writes through tidyCleanNow/tidyUndo above (lane derived
      // server-side, engine-executed); typed callers use POST /api/actions/*.
      // The Phase 2 operator batch path (tidy.executeBatch/undoBatch) is NOT
      // exposed here: it wrote Gmail directly, keyed batches process-globally
      // rather than per user, and took no user on undo. Until it is moved onto
      // the engine it has no HTTP surface at all.
      case "actionEvaluate": // dry-run: ids + lane → decisions with confidence
        return NextResponse.json(await actions.evaluate(ctx(), env, JSON.parse(arg(0)) as string[], arg(1) as "safe_noise" | "reference"));
      case "actionQueueUncertain":
        return NextResponse.json({ queued: await actions.queueUncertain(ctx(), env, JSON.parse(arg(0)) as string[], arg(1) as "safe_noise" | "reference") });
      case "actionPrepareLaneBatch": // (myEmail, lane, size) — HIGH-only, never executes
        return NextResponse.json(await actions.prepareLaneBatch(ctx(), env, arg(0), arg(1) as "safe_noise" | "reference", Number(arg(2)) || 50));
      case "actionPrepareReferenceBatch":
        return NextResponse.json(await actions.prepareReferenceBatch(ctx(), env, arg(0), Number(arg(1)) || 50));
      case "ledgerRecordResponse": // (messageId, action, verdictText, ruleLearned?) — user confirmation channel
        env.ledger.recordUserResponse(arg(0), arg(1), arg(2), arg(3) || undefined);
        return NextResponse.json({ ok: true });
      case "ledgerList":
        return NextResponse.json(env.ledger.listLedger());
      case "actionAudit":
        return NextResponse.json(actions.listAudit(env));
      // Shadow-mode AI adjudication over the OPEN UNCERTAIN Review items.
      // Bounded by RunBudget (≤20 msgs, ≤40 calls, token/cost/time ceilings);
      // writes ONLY the ledger. Refuses to run without a configured adjudicator.
      case "pendingResolve": // (pendingId, resolutionNote) — close a Review card WITHOUT learning any rule
        return NextResponse.json(env.pending.resolve(arg(0), arg(1) || "resolved_manually"));
      case "aiStatus": { // read-only: is the reasoning capability available at all? No request made.
        // Only the boolean crosses the wire — the model id, the endpoint and the
        // configuration source are internal wiring no client needs or should see.
        const { getAIProvider } = await import("@/server/ai/AIProvider");
        return NextResponse.json({ configured: Boolean(getAIProvider().adjudicator) });
      }
      case "aiAdjudicateRun": {
        const { getAIProvider } = await import("@/server/ai/AIProvider");
        const adjudicator = getAIProvider().adjudicator;
        if (!adjudicator) return NextResponse.json({ error: "Xaviour can't run this just yet." }, { status: 400 });
        const { runAdjudication } = await import("@/server/ai/adjudicator");
        const cap = Math.max(1, Math.min(Number(arg(0)) || 20, 20)); // caller may lower (≥1), never raise
        const retries = arg(1) === "" ? 1 : Math.min(Number(arg(1)) || 0, 1); // "0" disables the single retry
        // Both daily limits before any model call, and the spend stored after it (spendGuard.ts, 6 Dec 2026).
        const { spendGate, recordLegacySpend } = await import("@/server/vnext/spendGuard");
        if (!(await spendGate(user)).ok) return NextResponse.json({ error: "Xaviour can't run this just yet." }, { status: 429 });
        const report = await runAdjudication({ provider: adjudicator, items: env.pending.listOpen(), record: env.ledger.recordAI, limits: { maxMessages: cap, maxRetriesPerMessage: retries, maxCallsPerRun: cap * (1 + retries) } });
        await recordLegacySpend(user, "legacy.adjudicate", { modelId: report.modelId, inputTokens: report.budget.inputTokens, outputTokens: report.budget.outputTokens, costUsd: report.budget.costUsd, latencyMs: report.budget.elapsedMs });
        return NextResponse.json(report);
      }
      // Decision memory: inspect / add (user confirmation only) / remove.
      case "prefsList":
        return NextResponse.json(env.prefs.listRules());
      case "prefsAdd":
        return NextResponse.json(
          env.prefs.addRule({
            target: { kind: arg(0) as "sender" | "domain", value: arg(1) },
            verdict: arg(2) as preferences.RuleVerdict,
            reason: arg(3),
            source: arg(4) || "manual_confirmation",
            // Optional message-family condition as JSON: {"subjectPattern","requireNoOutstandingAction","familyLabel"}
            when: arg(5) ? (JSON.parse(arg(5)) as preferences.RuleCondition) : undefined,
          }),
        );
      case "prefsSetStatus": // (ruleId, active|superseded_by_semantic_model, evidence) — never deletes
        return NextResponse.json(env.prefs.setRuleStatus(arg(0), arg(1) as "active" | "superseded_by_semantic_model", arg(2) || undefined));
      case "prefsRemove":
        return NextResponse.json({ removed: env.prefs.removeRule(arg(0)) });
      case "tidyPrepareReceiptCanary":
        return NextResponse.json(await tidy.prepareReceiptCanary(ctx(), env, arg(0), Number(arg(1)) || 10));
      case "tidyReconcile":
        return NextResponse.json({ refreshed: await tidy.reconcileExecuted(ctx(), env, arg(0)) });
      case "tidyPrepareScaleBatch":
        return NextResponse.json(await tidy.prepareScaleBatch(ctx(), env, arg(0), Number(arg(1)) || 100));
      case "tidyPrepareCanary":
        return NextResponse.json(tidy.prepareCanary(env, arg(0), Number(arg(1)) || 5));
      default:
        return NextResponse.json({ error: `Unknown method ${method}` }, { status: 400 });
    }
  } catch (err) {
    if (err instanceof NotConnectedError) return NextResponse.json({ error: "Not connected" }, { status: 409 });
    if (err instanceof StaleReviewError) return NextResponse.json(STALE_REVIEW_BODY, { status: 409 }); // stale card: fixed body, client refreshes
    if (err instanceof TidySelectionError) return NextResponse.json({ error: err.code, message: err.message }, { status: err.status }); // our own text, no mail content
    if (isReconnectRequired(err)) return NextResponse.json({ error: "Google connection needs to be re-authorized", reconnectRequired: true }, { status: 409 });
    if (err instanceof GmailApiError && err.isRateLimit) { // transient Gmail quota burst after retries: 503, not a generic 500
      logInternalError(`api/data:${method}`, err);
      return NextResponse.json({ error: tr().common.errors.rateLimited }, { status: 503 });
    }
    logInternalError(`api/data:${method}`, err); // server-side only — the client gets a fixed body (F-05)
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}
