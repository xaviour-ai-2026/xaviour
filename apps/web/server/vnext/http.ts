/**
 * HTTP for the vNext web experience. The route files only delegate here, so every rule is testable without Next.
 *   (the pages and their static files, GET /vnext and /vnext/assets/:file, and the enrol form live in httpPages.ts)
 *   GET  /api/vnext/session            who the canvas is for: an opaque per-user key for the browser-local layout
 *   GET  /api/vnext/situations[/:id]   the canonical projection v1 (vnext/src/api/handler.ts) over the user's stored data
 *   POST /api/vnext/situations/:id/decision | /correction
 *   POST /api/vnext/ask | /api/vnext/compose   Orbit: Ask Xaviour (verified state, grounded phrasing) and the composer (shape for review)
 *   POST /api/vnext/compose/prepare | /send    the reviewed email as a real Gmail draft, then its send on the user's final confirmation
 * Order on every request: the feature flag (off: 404, as if the route did not exist); for POST, the same-origin guard,
 * then JSON only, size-capped; the session (API: cookie or iOS bearer, exactly as /api/data; page and assets: the
 * cookie, as every page); the allow-list (not on it: 404). Identity, tenant and account come from the session only:
 * a query string, body or header naming a user is ignored or refused, never used. Responses are private, never cached.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { advanceTo, handleStoredAsync } from "../../../../vnext/src/api/storedSystem.ts";
import type { SendPort } from "../../../../vnext/src/api/sendPort.ts";
import { internalErrorBody, logInternalError } from "../http/internalError";
import { getSessionProvider, resolveUser, scopeDenied, type AuthenticatedUser } from "../identity";
import { holdsScope } from "../identity/tokenScopes";
import { lumenTokensRoute } from "./lumenTokens";
import { rejectCrossOrigin } from "../identity/sameOrigin";
import { adoptOwnWrite, forgetUserSystem, loadUserSystem, rebuildInBackground, withUserLock, type UserSystem } from "./data";
import { engineSendPort } from "./engineSendPort";
import { prepareOnOpen, type PrepareOutcome } from "./prepare";
import { askRoute, composeRoute, reviseRoute, rewriteRoute, type ComposeOutcome, type ReviseOutcome } from "./ask";
import { askQueryOf } from "../../../../vnext/src/api/handler.ts";
import { composeRequestOf, type ComposeRequest } from "../../../../vnext/src/api/compose.ts";
import { reviseRequestOf, type ReviseRequest } from "../../../../vnext/src/api/revise.ts";
import { projectSituation } from "../../../../vnext/src/clientProjection.ts";
import { confirmSend, prepareRequestOf, prepareSend, resolveRecipients, sendRequestOf, type ApiResult, type PrepareRequest, type SendRequest } from "./composeSend";
import type { AskAnswer, AskQuery } from "../../../../vnext/src/api/ask.ts";
import { durableKeyOf, pgRecoveryStore, recoveryPort } from "./sendRecovery";
import type { RecoveryPort } from "../../../../vnext/src/api/recoveryPort.ts";
import { memoryFromFeedback } from "./memoryFromFeedback";
import { digestBefore, journalApplied, pgMemoryWriter, pgSendJournal, pgWriter, type JournalWriter } from "./stateData";
import { resumeBriefCatchUp, kickIngest, startBriefFirst, syncStatusAndMaybeRefresh, type SyncStatus } from "./ingest";
import { markOnboardingSeen, onboardingHeader, onboardingOf, setOnboarding } from "./briefOnboarding";
import { calibrationSave, calibrationView, islandAt, keptOut, offerAnswer, prefsHeader } from "./briefPrefs";
import { afterDecision, followOn } from "./gmailFollow";
import { askGmailOn, askGmailRoute } from "./askGmail";
import { timed } from "../http/requestLog";
import { betaOnboardingOn, betaOpen, dockDefaultOn, reconcileFor, vnextAllowed, vnextFeatureOn, v4Pairs } from "./gate";
import { betaSeatsUsed, enrollInBeta, isEnrolled, type EnrollResult } from "./beta";
import { resolveLiveConnection } from "../identity/connectionState";
import type { GoogleConnectionState } from "../vault";
import { getVault } from "../vault";
import { getBroker } from "../google/accountContext";
import { needsReconnect, NOT_CONNECTED } from "../google/reconnect";
import { apiLimiter, tooMany } from "../http/rateLimit";
import { readHistory } from "./v4Data";
import { offerAccount, people, unsubscribe, unsubscribeOffers } from "./tidyWaiting";
import { archiveSender, replyDraft, senderNames } from "./briefActions";
import { outsideLock } from "./briefOutside";
import { dayOffsetFor, relatedCards, replyState, replyTarget, suggestReply, threadMessageIds, todayInAppZone } from "./briefStory";
import { BRIEF_NOTICE_VERSION, briefConsented, setBriefConsent } from "./briefConsent";
import { globalBudget } from "./spendCeiling";
import { defaultInsightDeps, insightOptionFor, insightSnapshot, rewriteRequestOf, runInsight, TONE_INSTRUCTIONS, type InsightDeps } from "./cardInsight";
import { forgetRule, pauseRule, memoryList } from "./briefMemory";
import { followUpOf, withThreads, type PersonRow } from "./briefPeople";
import { briefPageFor } from "./briefShadow";
import { codeOnTap } from "./codeOnTap";
import { dayDrawer } from "./dayDrawer";
import { handleVnextEnroll } from "./httpPages";

export interface VnextDeps {
  env: Record<string, string | undefined>;
  /** Release 102: keep the warm system after this request's own journal write (data.ts). Tests stub it. */
  adoptOwnWrite?(user: AuthenticatedUser): Promise<boolean>;
  rebuildInBackground?(user: AuthenticatedUser): Promise<void>;
  /** Release 113: start the first Brief readings as soon as the user agrees (ingest.ts startBriefFirst). */
  briefFirst?(user: AuthenticatedUser): Promise<void>;
  /** Gmail follow-through after a card is closed or brought back (gmailFollow.ts). Starts the work; never awaited. */
  follow?(user: AuthenticatedUser, loaded: UserSystem, verb: string, situationId: string, body: unknown): void;
  /** Ask over Gmail: the search and answer steps (askGmail.ts). */
  askGmail?(user: AuthenticatedUser, body: unknown): Promise<ApiResult>;
  /** API routes: cookie or mobile bearer (resolveUser). */
  apiUser(request: Request): Promise<AuthenticatedUser | null>;
  /** Page and assets: the session cookie, like every page. */
  pageUser(request: Request): Promise<AuthenticatedUser | null>;
  load(user: AuthenticatedUser): Promise<UserSystem | null>;
  /** Sends go through the action engine; durable only on durable state (0017), otherwise every send is refused. */
  sendPort(user: AuthenticatedUser, loaded: UserSystem): SendPort;
  /** Where applied decisions and corrections are journaled (durable state only). */
  journal(user: AuthenticatedUser): JournalWriter;
  /** The user's answer about an unknown send: settled in durable state and the engine before memory (durable state only). */
  recovery(user: AuthenticatedUser, loaded: UserSystem): RecoveryPort;
  /** On opening a Situation that needs the user's reply: prepare one with the strong model (durable state only). */
  prepare(user: AuthenticatedUser, loaded: UserSystem, situationId: string): Promise<PrepareOutcome>;
  /** Orbit: Ask Xaviour over the loaded system (verified state; a grounded model phrasing for free-form questions). */
  ask?(user: AuthenticatedUser, loaded: UserSystem, q: AskQuery): Promise<AskAnswer>;
  /** Orbit: the composer, the user's words shaped for review; never stored, never sent. */
  compose?(user: AuthenticatedUser, r: ComposeRequest): Promise<ComposeOutcome>;
  /** "Tell Xaviour what to change": a prepared reply's text revised for review; never stored, never sent (revise.ts). */
  revise?(user: AuthenticatedUser, r: ReviseRequest, recipient: string | undefined): Promise<ReviseOutcome>;
  /** The composer's send: a real draft through the engine, then the send on the user's final confirmation (composeSend.ts). */
  prepareSend?(user: AuthenticatedUser, loaded: UserSystem, r: PrepareRequest, enabled: boolean): Promise<ApiResult>;
  /** Brief page round 3 (briefActions.ts); scripted in tests, real Gmail and engine otherwise. */
  senderNames?: typeof senderNames; replyDraft?: typeof replyDraft; archiveSender?: typeof archiveSender; suggestReply?: typeof suggestReply;
  /** Focus insight (cardInsight.ts): its Gmail, Calendar, journal and model; scripted in tests. */
  insight?: InsightDeps;
  /** Tone and option pills (ask.ts rewriteRoute): server-chosen instructions only; scripted in tests. */
  rewrite?: typeof rewriteRoute;
  confirmSend?(user: AuthenticatedUser, r: SendRequest, enabled: boolean, deps?: unknown, replies?: boolean): Promise<ApiResult>;
  /**
   * The source state for the header, starting a bounded refresh when the source is stale (durable state only; the
   * shadow path has no ingest). Called on the list read only, after the projection was taken from what is stored.
   */
  sync(user: AuthenticatedUser, loaded: UserSystem, opts?: { force?: boolean }): Promise<SyncStatus>;
  /** After a successful enrolment: start the first read now, so the canvas has something to show on its first poll. */
  kick?(user: AuthenticatedUser): Promise<void>;
  now(): number;
  webDir: string;
  /** Early beta (0019): an active enrolment row grants access beside the allow-list; enrol/seats back the enrol page.
   *  Optional: deps without them behave as a closed beta (allow-list only), which is the fail-closed default. */
  enrolled?(user: AuthenticatedUser): Promise<boolean>;
  enroll?(user: AuthenticatedUser): Promise<EnrollResult>;
  seatsUsed?(user: AuthenticatedUser): Promise<number>;
  /** Beta onboarding: the live Gmail/Calendar grant state (connectionState.ts), used before enrolment. */
  connection?(user: AuthenticatedUser): Promise<GoogleConnectionState>;
  /** V4 reads (server/vnext/v4Data.ts): one original message on demand, and the decision/send journal. */
  source?(user: AuthenticatedUser, loaded: UserSystem, situationId: string, handle: string): Promise<ApiResult>;
  history?(user: AuthenticatedUser, loaded: UserSystem): Promise<ApiResult>;
  /** Phase 6 day drawer (dayDrawer.ts); tests replace it. */
  day?(user: AuthenticatedUser, loaded: UserSystem, env: Record<string, string | undefined>): Promise<ApiResult>;
  /** Code on tap (codeOnTap.ts); tests replace it. */
  code?(user: AuthenticatedUser, loaded: UserSystem, situationId: string, env: Record<string, string | undefined>): Promise<ApiResult>;
}

/** Allow-listed pair, or (beta open) an active enrolment. The pair check never touches the database. */
export async function hasAccess(user: AuthenticatedUser | null, deps: VnextDeps): Promise<boolean> {
  if (!user || !vnextFeatureOn(deps.env)) return false;
  if (vnextAllowed(user, deps.env)) return true;
  return betaOpen(deps.env) && deps.enrolled ? deps.enrolled(user) : false;
}

/** The approved canvas files (vnext/web). Found once, from the app directory (next dev/start) or the repository root. */
let webDir: string | null = null;
function findWebDir(): string {
  if (webDir) return webDir;
  const cwd = process.cwd();
  webDir = [path.resolve(cwd, "../../vnext/web"), path.resolve(cwd, "vnext/web")].find((d) => existsSync(path.join(d, "index.html"))) ?? path.resolve(cwd, "../../vnext/web");
  return webDir;
}

export function defaultDeps(): VnextDeps {
  return {
    env: process.env,
    apiUser: resolveUser,
    pageUser: (request) => getSessionProvider().fromCookieHeader(request.headers.get("cookie")),
    load: (user) => loadUserSystem(user),
    sendPort: (user, loaded) => engineSendPort(user, loaded.durable ? pgSendJournal(user, loaded.sys, loaded.durable) : null),
    journal: pgWriter,
    prepare: prepareOnOpen,
    ask: (user, loaded, q) => askRoute(user, loaded, q),
    compose: (user, r) => composeRoute(user, r),
    prepareSend: (user, loaded, r, enabled) => prepareSend(user, loaded, r, enabled),
    confirmSend: (user, r, enabled) => confirmSend(user, r, enabled),
    recovery: (user, loaded) => (loaded.durable ? recoveryPort(user, pgRecoveryStore(user), durableKeyOf(loaded.sys, loaded.durable.ids)) : { resolve: async (_s, sends) => ({ outcomes: [], refused: sends.map((x) => ({ id: x.id, reason: "NOT_DURABLE" })) }) }),
    sync: (user, loaded, opts) => (loaded.durable ? syncStatusAndMaybeRefresh(user, undefined, opts) : Promise.resolve({ state: "idle", checkedAt: null, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true })),
    kick: (user) => kickIngest(user),
    briefFirst: (user) => startBriefFirst(user),
    follow: (user, loaded, verb, id, body) => { void afterDecision(user, loaded.sys, verb, id, body, undefined, undefined, loaded.durable?.ids ?? null); },
    now: Date.now,
    get webDir() { return findWebDir(); }, // looked up only when a file is actually served
    enrolled: isEnrolled, enroll: (u) => enrollInBeta(u), seatsUsed: betaSeatsUsed,
    connection: async (u) => { const vault = await getVault(), broker = await getBroker(); return resolveLiveConnection(u, { listAccounts: (x) => vault.listAccounts(x), accessTokenFor: (a) => broker.accessTokenFor(a) }); },
    history: (u, loaded) => readHistory(u, loaded),
  };
}

export const PRIVATE = { "cache-control": "private, no-store" };
/** The loopback server's policy: own scripts only, no framing, no forms, no third-party request. */
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_BODY = 64_000;
/** Sending through the engine is a separate switch, off by default; everything else of vNext works without it. */
export const sendsEnabled = (env: Record<string, string | undefined>) => env.XAVIOUR_VNEXT_SENDS_ENABLED === "true";
/**
 * Reply approvals send only for the V4 rollout's users (XAVIOUR_VNEXT_V4_USERS) unless XAVIOUR_VNEXT_REPLY_SENDS=all.
 * Contains the 26 Oct fix (prepared replies were always refused by Guardian on stored state): everyone else keeps
 * today's outcome, nothing sent, now said plainly (SENDS_DISABLED). New-email (compose) sends are unchanged.
 */
export const replySendsEnabled = (user: AuthenticatedUser, env: Record<string, string | undefined>) =>
  sendsEnabled(env) && (env.XAVIOUR_VNEXT_REPLY_SENDS === "all" || v4Pairs(env).has(`${user.tenantId}:${user.userId}`));

const json = (status: number, body: unknown) => Response.json(body, { status, headers: PRIVATE });
const notFoundJson = () => json(404, { error: "not_found" });
export const notFoundText = () => new Response("Not found", { status: 404, headers: { ...PRIVATE, "content-type": "text/plain; charset=utf-8" } });

/** The request body as JSON, refusing anything over the cap before it is fully read. */
async function readJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; status: number; reason: string }> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { await reader.cancel().catch(() => {}); return { ok: false, status: 413, reason: "TOO_LARGE" }; }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return { ok: true, body: text ? JSON.parse(text) : null };
  } catch {
    return { ok: false, status: 400, reason: "JSON" };
  }
}

/** An opaque per-user key: the browser-local layout of one user is never read for another on the same browser. */
export function layoutKeyOf(user: AuthenticatedUser): string {
  return `u-${createHash("sha256").update(`vnext-layout|${user.tenantId}|${user.userId}`).digest("hex").slice(0, 16)}`;
}

/**
 * OPTIONS on any vNext route. Next would otherwise answer it itself (204 with an Allow list), revealing the routes even
 * with the flag off. vNext serves no cross-origin callers, so there is never a preflight to answer.
 */
export function handleVnextOptions(): Response {
  return new Response(null, { status: 404, headers: PRIVATE });
}

/** The API: session view and the canonical projection endpoints. */
export async function handleVnextApi(request: Request, deps: VnextDeps = defaultDeps()): Promise<Response> {
  const shape = new URL(request.url).pathname.replace(/\/[a-z]+-\d{1,9}(?=\/|$)/g, "/{id}");
  return timed(`api/vnext${shape.replace(/^\/api\/vnext/, "")}`, request, () => handleVnextApiInner(request, deps));
}
async function handleVnextApiInner(request: Request, deps: VnextDeps): Promise<Response> {
  if (!vnextFeatureOn(deps.env)) return notFoundJson();
  const method = request.method;
  if (method !== "GET" && method !== "POST") return json(405, { error: "method_not_allowed" });
  let body: unknown = null;
  if (method === "POST" && new URL(request.url).pathname === "/api/vnext/enroll") return handleVnextEnroll(request, deps);
  if (method === "POST") {
    const denied = rejectCrossOrigin(request); // refuse cross-site POSTs before any work, as every mutation route does
    if (denied) return denied;
    if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return json(415, { error: "invalid_request", reasons: ["JSON_ONLY"] });
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return json(parsed.status, { error: "invalid_request", reasons: [parsed.reason] });
    body = parsed.body;
  }
  try {
    const user = await deps.apiUser(request);
    // XAV-101: a valid app token whose scopes do not cover this route is told so (403), not "no session".
    if (!user) return scopeDenied(request) ? json(403, { error: "insufficient_scope" }) : json(401, { error: "No session." });
    if (betaOnboardingOn(deps.env) && !apiLimiter.allow(`${user.tenantId}:${user.userId}`)) return tooMany(); // per-user request ceiling (beta)
    if (!(await hasAccess(user, deps))) return notFoundJson();
    const url = new URL(request.url);
    if (url.pathname === "/api/vnext/session") {
      if (method !== "GET") return json(405, { error: "method_not_allowed" });
      return json(200, {
        kind: "live", name: "Your mailbox", layoutKey: layoutKeyOf(user),
        note: "Read from what Xaviour stored for your connected account. Nothing here changes your mail unless you approve it.",
      });
    }
    // Brief phase 5, pilot owner with XAVIOUR_VNEXT_BRIEF_TIDY=on (tidyWaiting.ts): the one-click list and one tap.
    // XAV-101 "Connect Lumen": make, list and revoke app tokens. Browser session only (the cookie), so neither an app
    // token nor the phone's session can mint or revoke one.
    if (url.pathname === "/api/vnext/tokens" || url.pathname.startsWith("/api/vnext/tokens/")) {
      if (!(await deps.pageUser(request))) return json(403, { error: "browser_session_required" });
      const r = await lumenTokensRoute(user, method, url.pathname.slice("/api/vnext/tokens".length), body);
      return json(r.status, r.body);
    }
    if (url.pathname === "/api/vnext/tidy/unsubscribe-offers") { if (method !== "GET") return json(405, { error: "method_not_allowed" }); const r = await unsubscribeOffers(user, deps.env); return json(r.status, r.body); }
    if (url.pathname === "/api/vnext/tidy/unsubscribe") {
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      const domain = typeof (body as { senderDomain?: unknown })?.senderDomain === "string" ? (body as { senderDomain: string }).senderDomain.trim().toLowerCase() : "";
      const r = await unsubscribe(user, domain, deps.env); return json(r.status, r.body);
    }
    // After an unsubscribe (Brief page Tidy): archive what that sender already put in the inbox, or undo it.
    // Release 112: the user's agreement to the Brief's reading through Anthropic's API (briefConsent.ts). Brief users
    // only. GET says whether it is still needed; POST {accept: true|false} records or withdraws it. A withdrawal
    // stops the reading within about a minute (the answer is cached per process, and asked before every message).
    if (url.pathname === "/api/vnext/consent") {
      if (!briefPageFor(user, deps.env)) return notFoundJson();
      if (method === "GET") { const accepted = await briefConsented(user, deps.env); return json(200, { needed: !accepted, accepted, version: BRIEF_NOTICE_VERSION }); }
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      const accept = (body as { accept?: unknown } | null)?.accept;
      if (typeof accept !== "boolean") return json(400, { error: "invalid_request", reasons: ["ACCEPT"] });
      // The founder's pilot account reads as part of the pilot (briefConsented is always true for it): nothing to withdraw here.
      if (!accept && reconcileFor(user, deps.env)) return json(409, { error: "refused", reasons: ["PILOT_ACCOUNT"] });
      // Nothing in the built system depends on the agreement (only the next reading does), so the warm system stays.
      await setBriefConsent(user, accept);
      if (accept) resumeBriefCatchUp(user);   // the next background run starts on their cards, not at the next new mail
      // Release 113: a new user's first Brief starts now (newest cards first), and the page follows it (briefOnboarding.ts).
      // Withdrawing forgets the onboarding; agreeing again starts it afresh. Neither may fail the answer.
      if (!reconcileFor(user, deps.env) && deps.briefFirst) {
        try {
          if (!accept) await setOnboarding(user, null);
          else if (!(await onboardingOf(user)).startedAt) {   // only the first time: agreeing again starts nothing more
            await setOnboarding(user, { startedAt: new Date(deps.now()).toISOString() }).catch(() => undefined);   // the reading matters more than the progress line
            await deps.briefFirst(user);
          }
        } catch (err) { console.warn(`[vnext] onboarding state not saved (${err instanceof Error ? err.name : typeof err})`); }
      }
      console.log(`[vnext] brief notice ${accept ? "accepted" : "withdrawn"}`);
      return json(200, { ok: true, accepted: accept, version: BRIEF_NOTICE_VERSION });
    }
    // Release 114 (briefPrefs.ts): calibration, today's offer, Tidy's "kept out" list. A change to cards rebuilds the Brief (not in the fingerprint).
    if (url.pathname === "/api/vnext/calibration" || url.pathname === "/api/vnext/offer" || url.pathname === "/api/vnext/tidy/kept-out") {
      const read = url.pathname !== "/api/vnext/offer" && method === "GET", write = url.pathname !== "/api/vnext/tidy/kept-out" && method === "POST";
      if (!read && !write) return json(405, { error: "method_not_allowed" });
      const r = read ? await (url.pathname === "/api/vnext/calibration" ? calibrationView(user, deps.env) : keptOut(user, deps.env))
        : await (url.pathname === "/api/vnext/calibration" ? calibrationSave(user, body, deps.env, deps.now()) : offerAnswer(user, body, deps.env, deps.now()));
      if ("rebuild" in r && r.rebuild) void (deps.rebuildInBackground ? deps.rebuildInBackground(user) : rebuildInBackground(user, Date.now, { immediate: true }));   // the user is looking at the page: build now
      return json(r.status, r.body);
    }
    // Ask over Gmail (askGmail.ts): its two steps. Its own switch and the user's own yes are checked there.
    if (method === "POST" && url.pathname === "/api/vnext/ask/gmail") { const r = await (deps.askGmail ?? askGmailRoute)(user, body); return json(r.status, r.body); }
    if (method === "POST" && url.pathname === "/api/vnext/onboarding/seen") {
      if (!briefPageFor(user, deps.env)) return notFoundJson();
      return json(200, { ok: await markOnboardingSeen(user, deps.now()).catch(() => false) });
    }
    // Settings › Memory (Brief page only; the handlers 404 for anyone else): the owner's live "Not relevant" rules, and Forget.
    if (url.pathname === "/api/vnext/memory") { if (method !== "GET") return json(405, { error: "method_not_allowed" }); const r = await memoryList(user, deps.env); return json(r.status, r.body); }
    const fg = /^\/api\/vnext\/memory\/([^/]{1,64})\/(forget|pause)$/.exec(url.pathname);
    if (fg) {
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      // The cached system does not see memory rules change (they are not in the state fingerprint): rebuild on next read.
      // Under the user lock (review finding 5), so a load already in flight finishes first and its cached system, which
      // may still apply the old rule, is the one dropped here, never re-cached after.
      const r = await withUserLock(user, async () => {
        const out = fg[2] === "pause" ? await pauseRule(user, fg[1]!, body, deps.env) : await forgetRule(user, fg[1]!, deps.env);
        if (out.status === 200) forgetUserSystem(user);
        return out;
      });
      return json(r.status, r.body);
    }
    if (url.pathname === "/api/vnext/tidy/archive-sender") {
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      const b = body as { senderDomain?: unknown; undo?: unknown } | null;
      const domain = typeof b?.senderDomain === "string" ? b.senderDomain.trim().toLowerCase() : "";
      const accountId = briefPageFor(user, deps.env) ? await offerAccount(user, domain, deps.env) : null;
      if (!accountId) return notFoundJson();
      const r = await (deps.archiveSender ?? archiveSender)(user, accountId, domain, b?.undo === true); return json(r.status, r.body);
    }
    // Release 102 (briefOutside.ts): sender names, the original email and a person's threads read Gmail OUTSIDE the
    // user lock, so the Brief's list read and Done never queue behind them.
    const out = await outsideLock(user, method, url, body, deps, briefPageFor(user, deps.env));
    if (out) return json(out.status, out.body);
    if (url.pathname === "/api/vnext/names" || url.pathname.startsWith("/api/vnext/people/thread")) return notFoundJson();
    // Focus insight (owner's decision 1A, release 100): Xaviour's short reading of one card, written on open by the EU
    // model from the email and that day's busy times, cached (cardInsight.ts). Brief page only; never stored or sent.
    // Review finding 2: only the snapshot of the card runs under the user lock; the Gmail, Calendar and model work
    // (up to ~12 s) runs after it is released, so the page's other requests never queue behind it.
    const ins = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/insight$/.exec(url.pathname);
    if (ins) {
      if (!briefPageFor(user, deps.env)) return notFoundJson();
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      const idep = deps.insight ?? defaultInsightDeps();
      const snap = await withUserLock(user, async () => {
        const loaded = await deps.load(user);
        if (!loaded) return { status: 409, body: { error: "Not connected", reconnectRequired: true } };
        advanceTo(loaded.sys, deps.now());
        return insightSnapshot(user, loaded, ins[1]!, idep);
      });
      const r = "status" in snap ? snap : await runInsight(user, snap, idep);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { ...PRIVATE, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    // Tone and option pills (Brief page only, review finding 1): {body, tone: "warmer"|"shorter"} or {body, option: n}.
    // The server picks the instruction (a fixed tone text, or option n of the insight it last returned for this card);
    // a free-form instruction is refused. The model's text is checked with the draft plus that instruction as the only
    // allowed facts. Nothing is stored or sent; the card is looked up under the lock, the model runs after it.
    const rw = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/rewrite$/.exec(url.pathname);
    if (rw) {
      if (!briefPageFor(user, deps.env)) return notFoundJson();
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      const q = rewriteRequestOf(body);
      if (!q) return json(400, { error: "invalid_request", reasons: ["REWRITE"] });
      const seen = await withUserLock(user, async () => {
        const loaded = await deps.load(user);
        if (!loaded) return { status: 409 as const };
        const card = loaded.sys.store.has(rw[1]!) ? projectSituation(loaded.sys, loaded.session, rw[1]!) : null;
        return card ? { status: 200 as const, recipient: card.party.display } : { status: 404 as const };
      });
      if (seen.status === 409) return json(409, { error: "Not connected", reconnectRequired: true });
      if (seen.status === 404) return notFoundJson();
      const instruction = "tone" in q ? TONE_INSTRUCTIONS[q.tone] : insightOptionFor(user, rw[1]!, q.option, deps.now());
      if (!instruction) return json(404, { error: "unknown_option" });
      const out = await (deps.rewrite ?? rewriteRoute)(user, { body: q.body, instruction }, seen.recipient);
      return out.ok ? json(200, { body: out.body }) : json(out.error === "no_model" ? 503 : out.error === "budget" ? 429 : 502, { error: out.error });
    }
    return await withUserLock(user, async () => {
      const loaded = await deps.load(user);
      if (!loaded) return json(409, { error: "Not connected", reconnectRequired: true });
      // The original message is served before the lock (briefOutside.ts); anything else under …/source is not a route.
      if (/\/source(\/|$)/.test(url.pathname)) return notFoundJson(); // anything else under …/source is never a Situation route
      // Phase 6 day drawer (pilot owner with the Brief page on): today and tomorrow from Google Calendar, read on demand.
      if (url.pathname === "/api/vnext/day") {
        if (method !== "GET") return json(405, { error: "method_not_allowed" });
        // ?date=YYYY-MM-DD: one day's events for a Focus card's own date (its clashes); bounded to -1 … 60 days.
        const date = url.searchParams.get("date"), offset = date ? dayOffsetFor(date, todayInAppZone()) : null;
        if (date && offset === null) return json(400, { error: "invalid_request", reasons: ["DATE"] });
        const r = offset === null ? await (deps.day ?? dayDrawer)(user, loaded, deps.env) : await dayDrawer(user, loaded, deps.env, undefined, offset); return json(r.status, r.body);
      }
      // Code on tap (pilot owner, island on): the server picks the message; the answer is never stored or cached.
      const tap = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/code$/.exec(url.pathname);
      if (tap) { if (method !== "POST") return json(405, { error: "method_not_allowed" }); advanceTo(loaded.sys, deps.now()); const r = await (deps.code ?? codeOnTap)(user, loaded, tap[1]!, deps.env); return new Response(JSON.stringify(r.body), { status: r.status, headers: { ...PRIVATE, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); }
      // People (Brief page): each person's usual reply time from the header scan, with the conversations Xaviour holds
      // with them (briefPeople.ts); read-only. Inside the lock because it reads the loaded system.
      if (url.pathname === "/api/vnext/people") {
        if (method !== "GET") return json(405, { error: "method_not_allowed" });
        const r = await people(user, deps.env);
        if (r.status !== 200) return json(r.status, r.body);
        const b = r.body as { people: PersonRow[]; ready: boolean };
        return json(200, { ...b, people: withThreads(loaded.sys, b.people) });
      }
      // Focus storyline (Brief page only): other cards from the same organisation, and what was done on this one.
      const st = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/story$/.exec(url.pathname);
      if (st) {
        if (!briefPageFor(user, deps.env)) return notFoundJson();
        if (method !== "GET") return json(405, { error: "method_not_allowed" });
        const h = deps.history ? await deps.history(user, loaded) : { body: { history: [] } };
        const actions = (((h.body as { history?: { situationId: string | null; at: string; action: string; kind: string }[] }).history) ?? []).filter((x) => x.situationId === st[1]).slice(0, 8).map((x) => ({ at: x.at, action: x.action, kind: x.kind }));
        return json(200, { related: relatedCards(loaded.sys, st[1]!), actions });
      }
      // A suggested reply for a person's email or an invitation the engine has no reply for (Brief page only; the
      // classic drafter: pseudonymised, its own gate and budget, never sends). Cached per message in this process.
      const sr = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/suggested-reply$/.exec(url.pathname);
      if (sr) {
        if (!briefPageFor(user, deps.env)) return notFoundJson();
        if (method !== "POST") return json(405, { error: "method_not_allowed" });
        const t = replyTarget(loaded.sys, sr[1]!);
        // Release 108: a no-reply sender is named as such (the page says so on the Reply button), apart from "nobody wrote yet".
        if (!t) return json(409, { error: "refused", reasons: [replyState(loaded.sys, sr[1]!) === "no_reply_address" ? "NO_REPLY_ADDRESS" : "NO_REPLY_TARGET"] });
        // Release 112: at the service-wide daily ceiling no draft is written (the classic drafter has its own budget
        // per call and is not in the stored total, so it is stopped here by the same ceiling).
        const fleet = await globalBudget(deps.env);
        if (fleet.exhausted) return json(200, { none: true, note: fleet.spentUsd === null ? "Xaviour cannot write a draft right now." : "Xaviour has written all it can for today.", target: t.objectId, to: t.author });
        const r = await (deps.suggestReply ?? suggestReply)(user, t.accountId, t.objectId, (body as { asked?: unknown } | null)?.asked === true, threadMessageIds(loaded.sys, sr[1]!, t.containerId));
        // The address the reply goes to (the message's own From): shown locked on the composer's To line.
        return json(r.status, r.status === 200 && r.body && typeof r.body === "object" ? { ...r.body, to: t.author } : r.body);
      }
      // The prepared reply, as the owner edited it, saved as a Gmail draft in its thread (Brief page only; never sent).
      const rd = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/reply-draft$/.exec(url.pathname);
      if (rd) {
        if (!briefPageFor(user, deps.env)) return notFoundJson();
        if (method !== "POST") return json(405, { error: "method_not_allowed" });
        advanceTo(loaded.sys, deps.now());
        const r = await (deps.replyDraft ?? replyDraft)(user, loaded.sys, rd[1]!, body); return json(r.status, r.body);
      }
      // "Draft follow-up" on a Waiting card (Brief page only): a template note prepared as a Gmail draft through the
      // composer's prepare step. The send step is never called from here, so nothing leaves the mailbox.
      const fu = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/follow-up$/.exec(url.pathname);
      if (fu) {
        if (!briefPageFor(user, deps.env)) return notFoundJson();
        if (method !== "POST") return json(405, { error: "method_not_allowed" });
        advanceTo(loaded.sys, deps.now());
        const f = followUpOf(loaded.sys, fu[1]!);
        if (!f.ok) return f.reason === "NOT_FOUND" ? notFoundJson() : json(409, { error: "refused", reasons: [f.reason] });
        const out = await (deps.prepareSend ?? prepareSend)(user, loaded, f.request, sendsEnabled(deps.env));
        // Only whether it worked: the draft's subject, recipient and send binding never reach the page (review of PR 17).
        return out.status === 200 ? json(200, { ok: true }) : json(out.status, { error: (out.body as { error?: string })?.error ?? "refused", ...((out.body as { reconnectRequired?: boolean })?.reconnectRequired ? { reconnectRequired: true } : {}) });
      }
      if (method === "GET" && url.pathname === "/api/vnext/history") return deps.history ? ((r) => json(r.status, r.body))(await deps.history(user, loaded)) : notFoundJson();
      // Orbit: Ask Xaviour and the composer. Same session, gate and lock; the slice answers Ask deterministically and
      // the app adds a grounded model phrasing; the composer needs the model and never stores or sends anything.
      if (method === "POST" && url.pathname === "/api/vnext/ask") {
        const q = askQueryOf(body);
        if (!q) return json(400, { error: "invalid_request", reasons: ["QUESTION"] });
        advanceTo(loaded.sys, deps.now());
        return json(200, await (deps.ask ?? askRoute)(user, loaded, q));
      }
      if (method === "POST" && url.pathname === "/api/vnext/compose") {
        const r = composeRequestOf(body);
        if (!r) return json(400, { error: "invalid_request", reasons: ["COMPOSE"] });
        // Recipients: an opaque party reference resolves to the real person through THIS user's own party graph (never a
        // client-supplied address for a known person); an explicit address is taken as typed. Unknown reference → refused.
        const resolved = resolveRecipients(user, loaded, r.recipients ?? []);
        if (!resolved) return json(400, { error: "invalid_request", reasons: ["RECIPIENT"] });
        const out = await (deps.compose ?? composeRoute)(user, { ...r, to: resolved.length ? resolved.map((x) => x.name).join(", ") : r.to });
        return out.ok ? json(200, { draft: out.draft, ...(resolved.length ? { recipients: resolved } : {}), sendsEnabled: sendsEnabled(deps.env) }) : json(out.error === "invalid_request" ? 400 : out.error === "no_model" ? 503 : out.error === "budget" ? 429 : 502, { error: out.error });
      }
      // The canvas's Retry: a read now, if nobody holds the account (the lease and the in-flight guard still apply).
      if (method === "POST" && url.pathname === "/api/vnext/sync") return json(200, { sync: await deps.sync(user, loaded, { force: true }) });
      // The composer's send, in two confirmed steps (composeSend.ts). Sends are the operator's switch; preparing a draft is not.
      if (method === "POST" && url.pathname === "/api/vnext/compose/prepare") {
        const r = prepareRequestOf(body);
        if (!r) return json(400, { error: "invalid_request", reasons: ["PREPARE"] });
        const out = await (deps.prepareSend ?? prepareSend)(user, loaded, r, sendsEnabled(deps.env));
        return json(out.status, out.body);
      }
      if (method === "POST" && url.pathname === "/api/vnext/compose/send") {
        const r = sendRequestOf(body);
        if (!r) return json(400, { error: "invalid_request", reasons: ["SEND"] });
        const out = await (deps.confirmSend ?? confirmSend)(user, r, sendsEnabled(deps.env), undefined, replySendsEnabled(user, deps.env) && briefPageFor(user, deps.env));
        return json(out.status, out.body);
      }
      // Revise a prepared reply's text from the user's instruction. Only a card with a reply in play; the result goes
      // back for review and is submitted, if accepted, through the edit decision (new version, hash, Guardian).
      const rv = method === "POST" ? /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/revise$/.exec(url.pathname) : null;
      if (rv) {
        // Dock & Focus's feature: the same users as /dock — the V4 list, or everyone with access once Dock is the default
        // (XAVIOUR_DOCK_DEFAULT / beta onboarding; the caller already passed hasAccess); everyone else, as if absent. It never sends.
        if (!dockDefaultOn(deps.env) && !v4Pairs(deps.env).has(`${user.tenantId}:${user.userId}`)) return notFoundJson();
        const r = reviseRequestOf(body);
        if (!r) return json(400, { error: "invalid_request", reasons: ["REVISE"] });
        advanceTo(loaded.sys, deps.now());
        const card = loaded.sys.store.has(rv[1]!) ? projectSituation(loaded.sys, loaded.session, rv[1]!) : null;
        if (!card) return notFoundJson();
        const offersReview = [card.primaryAction, ...(card.secondaryActions ?? [])].some((a) => a?.action === "review");
        if (!card.preparedAction || !offersReview) return json(409, { error: "not_offered", reasons: ["NOT_OFFERED"] });
        const out = await (deps.revise ?? reviseRoute)(user, r, card.party.display);
        return out.ok ? json(200, { body: out.body }) : json(out.error === "no_model" ? 503 : out.error === "budget" ? 429 : 502, { error: out.error });
      }
      const m = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/(decision|correction)$/.exec(url.pathname);
      // "Done" on any card (acknowledge + close) is the Brief page's own: for everyone else it does not exist.
      if (m && m[2] === "decision" && (body as { close?: unknown } | null)?.close !== undefined && !briefPageFor(user, deps.env)) return notFoundJson();
      const journaled = method === "POST" && m !== null && loaded.durable !== undefined;
      try {
        // The card as the user saw it (at this moment: the clock moved first), so a replay never applies this to a card
        // that reads differently.
        advanceTo(loaded.sys, deps.now());
        // Opening a decision prepares the reply on demand (the strong model), before the detail is projected.
        const opened = method === "GET" ? /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})$/.exec(url.pathname) : null;
        if (opened && loaded.durable) await deps.prepare(user, loaded, opened[1]!);
        const before = journaled && loaded.sys.store.has(m![1]!) ? digestBefore(loaded.sys, m![1]!) : null;
        // External sends stay off in this phase (XAVIOUR_VNEXT_SENDS_ENABLED): an approval of an offered reply is refused
        // before the engine is named; every other check (version, offered, hash) still answers as it would.
        const port = deps.sendPort(user, loaded);
        // XAV-101: a caller without the send scope gets the same refusal as "sends off", whatever the decision says.
        const gated = replySendsEnabled(user, deps.env) && holdsScope(user, "send") ? port : { ...port, durable: port.durable, disabled: "SENDS_DISABLED" };
        // Release 110: `remember` (the owner's explicit "remember this sender") is for the memory rule below only. The
        // engine's correction takes exactly its own fields and refuses any other, so it is taken off before the engine
        // and the journal see the body.
        const engineBody = body && typeof body === "object" && !Array.isArray(body) && "remember" in body ? (({ remember: _r, ...rest }) => rest)(body as Record<string, unknown>) : body;
        const r = await handleStoredAsync(loaded.sys, loaded.session, method, url.pathname + url.search, engineBody, gated, deps.now(), deps.recovery(user, loaded));
        // On durable state, what was applied is journaled before the user is told it was done.
        if (journaled && r.status === 200) {
          await journalApplied(deps.journal(user), loaded.sys, loaded.durable!, m![2] as "decision" | "correction", m![1]!, engineBody as Record<string, unknown>, before);
          // Pilot owner only: "Not important to me" teaches a memory rule, "Bring back" forgets it. Never changes the answer.
          let taught = false;
          try { const mem = await memoryFromFeedback(user, pgMemoryWriter(user), loaded.sys, loaded.durable!.ids, m![2] as "decision" | "correction", m![1]!, body as Record<string, unknown>, deps.env);
            taught = mem.outcome === "remembered" || mem.outcome === "forgotten";
            if (taught || mem.outcome === "not_offered") console.log(`[vnext] memory rule ${mem.outcome}${mem.kind ? ` (kind ${mem.kind})` : ""}`); }
          catch (e) { console.warn(`[vnext] memory rule not saved (${(e as Error).name})`); }
          // Release 102: the warm system already holds this change; it keeps serving instead of an 11-12 s rebuild. A rule
          // taught or forgotten is not in the stored fingerprint and changes other cards: the next system is built in the
          // background instead (the warm one serves meanwhile), as after new mail.
          if (taught) void (deps.rebuildInBackground ?? rebuildInBackground)(user);
          else await (deps.adoptOwnWrite ?? adoptOwnWrite)(user).catch(() => false);
          deps.follow?.(user, loaded, m![2]!, m![1]!, engineBody);   // archive + mark read in Gmail (or undo it); runs after this answer
        }
        // The list read carries the source state and may start a refresh; the canvas then shows "Checking…" and re-reads.
        if (method === "GET" && url.pathname === "/api/vnext/situations" && r.status === 200) { const sync = await deps.sync(user, loaded), brief = briefPageFor(user, deps.env), prefs = brief && deps.briefFirst ? await prefsHeader(user, deps.env, deps.now()) : {}, head = (r.body as { header: { liveNow?: { kind: string }[] } }).header; return json(200, { ...(r.body as object), header: { ...head, ...(head.liveNow ? { liveNow: islandAt(head.liveNow, prefs.islandLevel) } : {}), ...(prefs.calibrate ? { calibrate: true } : {}), ...(prefs.offer ? { offer: prefs.offer } : {}), ...(brief && followOn(user, deps.env) ? { gmailFollow: prefs.gmailFollow === true, ...(prefs.gmailAsk ? { gmailAsk: true } : {}) } : {}), ...(brief && prefs.askGmail && askGmailOn(user, deps.env) ? { askGmail: prefs.askGmail } : {}), sync, ...(brief && deps.briefFirst ? await onboardingHeader(user, loaded.sys, sync, deps.now()) : {}), ...(brief ? { consent: await briefConsented(user, deps.env), ...(reconcileFor(user, deps.env) ? { consentFixed: true } : {}), owner: ownerOf(loaded), sends: replySendsEnabled(user, deps.env) } : {}) } }); }
        return json(r.status, r.body);
      } catch (err) {
        forgetUserSystem(user); // memory must never claim what the database does not hold, nor stay half-applied
        throw err;
      }
    });
  } catch (err) {
    // A Google connection that needs its owner (expired or revoked grant) is not a server fault: every route answers 409
    // reconnectRequired, as the day drawer already did, so the page can offer "Reconnect Google" (28 Nov 2026: the card
    // reader got a 500 here and asked again 173 times in two minutes).
    if (needsReconnect(err)) return json(NOT_CONNECTED.status, NOT_CONNECTED.body);   // by name, never instanceof: see google/reconnect.ts
    logInternalError("api/vnext", err);
    return json(500, internalErrorBody());
  }
}

/** The owner's name for the Brief greeting and initial ("Good evening, Alexander."): the self party's display
 * name when it is a real name, else nothing (the page then greets without a name). Never an address. */
function ownerOf(loaded: UserSystem): { name: string | null } {
  const self = [...loaded.sys.graph.parties.values()].find((p) => loaded.sys.graph.classOf(p.id) === "self");
  const name = self?.display && !self.display.includes("@") ? self.display.trim().slice(0, 80) : "";
  return { name: name || null };
}
