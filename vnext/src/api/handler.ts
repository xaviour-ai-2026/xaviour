/**
 * vNext client API, projection v1. Framework-free: (method, path, body, session) in, (status, JSON) out. The local
 * server (src/shadow/apiServer.ts) and the tests call it; a production route would call this same function after its
 * own authentication resolved the session. The session always comes from the caller, never from the request.
 *   GET  /api/vnext/situations[?section=Today|Decide|Waiting|Tidy]   canvas header + compact cards (no body, no evidence)
 *   GET  /api/vnext/situations/:id                                     one Situation's detail
 *   POST /api/vnext/situations/:id/decision    { action, version, ...params }   (actions the card offered)
 *   POST /api/vnext/situations/:id/correction  { correction, version, aspect? } (corrections the card offered)
 * Decisions are a thin, closed layer over the Decision API (src/decisionApi.ts): every guard there still runs. The
 * card's `version` must come back unchanged, or the request is refused (409) with the current version.
 * Status codes: 400 invalid request, 401 no session, 404 unknown (or another user's), 409 refused or stale.
 */
import { projectCanvas, projectSituation, SECTIONS, type ActionId } from "../clientProjection.ts";
import { projectDetail } from "../clientDetail.ts";
import { askDeterministic, type AskQuery } from "./ask.ts";
import { correct } from "../corrections.ts";
import { decide, type DecisionResult } from "../decisionApi.ts";
import { derive } from "../derive.ts";
import { explainAttention } from "../attention.ts";
import { securityTierOfCard } from "../engagement.ts";
import { incidentOf } from "../incident.ts";
import { refreshLive, refreshLiveFor, resolveLive } from "../liveNow.ts";
import { applySendOutcomes, unresolvedSendsOf } from "../sendRecovery.ts";
import { marksOf, type Sys } from "../system.ts";
import type { Session } from "../types.ts";

export interface ApiResponse { status: number; body: unknown }
const json = (status: number, body: unknown): ApiResponse => ({ status, body });
const ERROR_STATUS: Record<string, number> = { unauthenticated: 401, invalid_decision: 400, invalid_correction: 400, not_found: 404, refused: 409 };

/** Allowed fields per decision action. Anything else rejects the request (no origin, no authority, no extras). */
const ACTION_FIELDS = new Map<string, string[]>([
  ["approve", ["action", "version", "proposalId", "proposalVersion", "contextVersion", "contentHash"]],
  ["edit", ["action", "version", "proposalId", "proposalVersion", "contextVersion", "body"]],
  ["defer", ["action", "version", "until"]],
  ["acknowledge", ["action", "version", "close"]], ["confirm_settled", ["action", "version"]], ["still_open", ["action", "version"]],
  ["mark_read", ["action", "version"]], ["resolve_live", ["action", "version"]],
  ["checked_sent", ["action", "version"]], ["checked_not_sent", ["action", "version"]],
]);
const ID = /^[a-z]+-\d{1,9}$/;

export function handle(sys: Sys, session: Session | null, method: string, url: string, body: unknown): ApiResponse {
  if (!session) return json(401, { error: "unauthenticated", reasons: ["NO_SESSION"] });
  const u = new URL(url, "http://local");
  const parts = u.pathname.split("/").filter(Boolean); // api, vnext, situations, :id, :verb
  // Orbit: Ask Xaviour (deterministic here; the app may phrase free-form questions with a model over the same digest)
  // and the composer (the slice has no model: the app answers this route before it reaches here).
  if (parts[0] === "api" && parts[1] === "vnext" && parts[2] === "ask" && parts.length === 3) {
    if (method !== "POST") return json(405, { error: "method_not_allowed" });
    const q = askQueryOf(body);
    return q ? json(200, askDeterministic(sys, session, q)) : json(400, { error: "invalid_request", reasons: ["QUESTION"] });
  }
  if (parts[0] === "api" && parts[1] === "vnext" && parts[2] === "compose" && parts.length === 3) {
    return json(method === "POST" ? 503 : 405, method === "POST" ? { error: "model_unavailable", reasons: ["NO_MODEL"] } : { error: "method_not_allowed" });
  }
  if (parts[0] !== "api" || parts[1] !== "vnext" || parts[2] !== "situations" || parts.length > 5) return json(404, { error: "not_found", reasons: ["ROUTE"] });
  const id = parts[3], verb = parts[4];
  if (id !== undefined && !ID.test(id)) return json(404, { error: "not_found", reasons: ["SITUATION"] });

  if (method === "GET" && id === undefined) {
    const section = u.searchParams.get("section");
    if (section !== null && !(SECTIONS as readonly string[]).includes(section)) return json(400, { error: "invalid_request", reasons: ["SECTION"] });
    const c = projectCanvas(sys, session);
    return json(200, { header: c.header, situations: section ? c.situations.filter((s) => s.section === section) : c.situations });
  }
  if (method === "GET" && id !== undefined && verb === undefined) {
    refreshLive(sys);
    const d = projectDetail(sys, session, id);
    return d ? json(200, d) : json(404, { error: "not_found", reasons: ["SITUATION"] });
  }
  if (method === "POST" && id !== undefined && verb === "correction") {
    refreshBefore(sys, id);
    const r = correct(sys, session, id, body);
    return r.ok ? json(200, { result: r, situation: fresh(sys, session, id) }) : json(ERROR_STATUS[r.error] ?? 400, r);
  }
  if (method === "POST" && id !== undefined && verb === "decision") {
    refreshBefore(sys, id);
    return decision(sys, session, id, body);
  }
  return json(405, { error: "method_not_allowed" });
}

function fresh(sys: Sys, session: Session, id: string) { if (replaying) return null; refreshLive(sys); return projectSituation(sys, session, id); }

/* XAV-71 (release 104): a journal replay (state/durable.ts rebuild) applies each recorded decision through this same
   handler, and each call re-judged the island for every card twice and projected a response nobody reads (6.5 s of a
   production rebuild for 16 entries). While replaying, only the card decided is refreshed and no response card is
   built; state/durable.ts rebuild refreshes every card once after the last entry (vnext/tests/replayFast.test.ts). */
let replaying = false;
const refreshBefore = (sys: Sys, id: string) => (replaying ? refreshLiveFor(sys, id) : refreshLive(sys));
/** handle(), for the journal replay only. */
export function handleReplay(sys: Sys, session: Session, method: string, url: string, body: unknown): ApiResponse {
  replaying = true;
  try { return handle(sys, session, method, url, body); } finally { replaying = false; }
}

function decision(sys: Sys, session: Session, id: string, body: unknown): ApiResponse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { error: "invalid_decision", reasons: ["NOT_AN_OBJECT"] });
  const p = body as Record<string, unknown>;
  const allowed = typeof p.action === "string" ? ACTION_FIELDS.get(p.action) : undefined;
  if (!allowed) return json(400, { error: "invalid_decision", reasons: ["UNKNOWN_ACTION"] });
  const extra = Object.keys(p).filter((k) => !allowed.includes(k));
  if (extra.length) return json(400, { error: "invalid_decision", reasons: extra.map((k) => `UNKNOWN_FIELD:${k}`) });
  if (!Number.isInteger(p.version)) return json(400, { error: "invalid_decision", reasons: ["VERSION"] });
  const card = projectSituation(sys, session, id);
  if (!card) return json(404, { error: "not_found", reasons: ["SITUATION"] });
  if (p.version !== card.version) return json(409, { error: "refused", reasons: ["STALE_VERSION"], currentVersion: card.version });
  const action = p.action as ActionId | "approve" | "edit";
  // Only what this card offered. Approving or editing needs a presented proposal the card offers for review.
  const acts = [card.primaryAction, ...card.secondaryActions];
  const offered = acts.some((a) => a?.action === action) || ((action === "approve" || action === "edit") && card.preparedAction !== null && acts.some((a) => a?.action === "review"));
  // The Brief page's "Done" (acknowledge + close): the user's word closes any card, offered or not; the engine's
  // "close" decision still refuses an unanswered send outcome or a send in flight. The app gates who may send it.
  const closing = action === "acknowledge" && (p.close === true || p.close === "1");
  if (p.close !== undefined && !closing) return json(400, { error: "invalid_decision", reasons: ["CLOSE"] });
  if (!offered && !closing) return json(409, { error: "refused", reasons: ["NOT_OFFERED"], currentVersion: card.version });

  const run = (payloads: Record<string, unknown>[]): DecisionResult => {
    if (!payloads.length) return { ok: false, error: "refused", reasons: ["NOTHING_TO_DO"] };
    let last: DecisionResult = { ok: true, status: "noop" };
    for (const x of payloads) { last = decide(sys, session, { ...x, situationId: id }); if (!last.ok) return last; }
    return last;
  };
  const d = derive(sys.correlator, sys.items, sys.graph, id, marksOf(sys));
  let r: DecisionResult;
  switch (action) {
    case "approve": r = run([{ kind: "approve", proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, contentHash: p.contentHash }]); break;
    case "edit": r = run([{ kind: "edit", proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, body: p.body }]); break;
    case "defer": r = run([{ kind: "defer", until: p.until }]); break;
    case "acknowledge": {
      if (closing) {
        // Messages Xaviour could not read are marked read first (the user has seen them), then the card is closed, and
        // its island item, if any, is resolved at once so the island does not wait for the next sync.
        // Refuse before anything is marked, so a refused Done leaves the card exactly as it was (review of PR 17).
        const now = sys.store.get(id);
        if (now.hold) return json(409, { error: "refused", reasons: ["CANNOT_DISMISS_UNRESOLVED"], currentVersion: card.version });
        if (now.state === "acting" || now.state === "verifying") return json(409, { error: "refused", reasons: ["SEND_IN_FLIGHT"], currentVersion: card.version });
        const unread = sys.correlator.eventsOf(id).filter((e) => sys.items.get(e.id)?.outcome === "cannot_decide" && !sys.marks.readByUser.has(e.id));
        r = run([...unread.map((e) => ({ kind: "mark_read", eventId: e.id })), { kind: "close" }]);
        if (r.ok) { sys.userContext.claims.delete(id); resolveLive(sys, id); }
        break;
      }
      // Learning: "It was me" on a sign-in alert (the only card that offers those words) that names one incident is
      // remembered for that incident (src/incident.ts). Any other acknowledgement closes this card and nothing more.
      const incident = sys.reconcile && explainAttention(sys, sys.store.get(id)).reason === "NOTICE_KNOW" && securityTierOfCard(sys, d) === "review" ? incidentOf(sys, id, d) : null;
      r = run([{ kind: "dismiss" }]);
      if (r.ok) { sys.userContext.claims.delete(id); if (incident) sys.userContext.incidents.set(id, incident); else sys.userContext.incidents.delete(id); }
      break;
    }
    // Also what the user is waiting on ("they already replied"): their own asks of others, on their word.
    case "confirm_settled": {
      // Security review 3G: only a Waiting card closes what the user was waiting on; elsewhere the user's own asks of
      // others are not part of "settled".
      const waiting = explainAttention(sys, sys.store.get(id)).reason.startsWith("WAITING_ON_") ? d.waitingOnOthers : [];
      r = run([...d.suggested.asks, ...d.suggested.commitments, ...d.openForUser.notices.filter((n) => n.status === "conflicted"), ...waiting].map((x) => ({ kind: "confirm_resolved", itemId: x.id }))); break;
    }
    case "still_open": r = run([...d.suggested.asks, ...d.suggested.commitments].map((x) => ({ kind: "still_open", itemId: x.id }))); break;
    case "mark_read": r = run(sys.correlator.eventsOf(id).filter((e) => sys.items.get(e.id)?.outcome === "cannot_decide" && !sys.marks.readByUser.has(e.id)).map((e) => ({ kind: "mark_read", eventId: e.id }))); break;
    case "resolve_live": r = resolveLive(sys, id) ? { ok: true, status: "live_resolved" } : { ok: false, error: "refused", reasons: ["NOT_LIVE"] }; break;
    // The loopback server has no durable record to settle; the web binding settles it first (api/recoveryPort.ts).
    case "checked_sent": case "checked_not_sent": r = applySendOutcomes(sys, session, id, unresolvedSendsOf(sys, id).map((s) => ({ id: s.id, as: action === "checked_sent" ? "executed" : "failed" }))); break;
    default: return json(400, { error: "invalid_decision", reasons: ["UNKNOWN_ACTION"] });
  }
  if (!r.ok) return json(ERROR_STATUS[r.error] ?? 409, { ...r, currentVersion: sys.store.get(id).version });
  return json(200, { result: r, situation: fresh(sys, session, id) });
}

/** The Ask body, bounded: a question of up to 500 characters, an optional space name, card id and person reference. */
export function askQueryOf(body: unknown): AskQuery | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  if (typeof p.question !== "string" || !p.question.trim() || p.question.length > 500) return null;
  const space = typeof p.space === "string" && /^[A-Za-z]{1,16}$/.test(p.space) ? p.space : undefined;
  const situationId = typeof p.situationId === "string" && ID.test(p.situationId) ? p.situationId : undefined;
  // A person the user is looking at: only the opaque per-tenant reference (party.ref), never a name or address.
  const partyRef = typeof p.partyRef === "string" && /^[0-9a-f]{16}$/.test(p.partyRef) ? p.partyRef : undefined;
  return { question: p.question.trim(), space, situationId, ...(partyRef ? { partyRef } : {}) };
}
