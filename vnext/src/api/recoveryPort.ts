/**
 * The user's answer about an unknown send, through a RecoveryPort that settles the DURABLE record and the action
 * engine's own execution record before memory changes (apps/web server/vnext/sendRecovery.ts; MemoryRecoveryPort for
 * the loopback server and tests). Order on a request:
 *   closed fields -> card exists and version matches -> the card offers this answer (on hold for an unknown send)
 *   -> the port settles each unresolved send (or refuses: another process still drives it, already answered, or the
 *   engine's record proves it was sent) -> what was settled is applied in memory -> the card as every client reads it.
 * Nothing here reaches a provider: an answer never sends, and a "not sent" answer never re-sends either.
 */
import { projectSituation } from "../clientProjection.ts";
import { applySendOutcomes, SENT_ANSWERS, unresolvedSendsOf, type SendOutcome, type SentAnswer } from "../sendRecovery.ts";
import type { Sys } from "../system.ts";
import type { SendRecord, Session } from "../types.ts";
import type { ApiResponse } from "./handler.ts";

export interface RecoveryPort {
  resolve(situationId: string, sends: SendRecord[], answer: SentAnswer): Promise<{ outcomes: SendOutcome[]; refused: { id: string; reason: string }[] }>;
}

/** No durable record to settle (the loopback server, tests): the answer is taken at its word. */
export const memoryRecoveryPort: RecoveryPort = {
  resolve: async (_situationId, sends, answer) => ({ outcomes: sends.map((s) => ({ id: s.id, as: answer === "checked_sent" ? "executed" : "failed" })), refused: [] }),
};

const FIELDS = ["action", "version"];
const json = (status: number, body: unknown): ApiResponse => ({ status, body });

export function isSentAnswer(body: unknown): body is { action: SentAnswer; version: unknown } {
  return typeof body === "object" && body !== null && !Array.isArray(body) && (SENT_ANSWERS as readonly string[]).includes(String((body as { action?: unknown }).action));
}

export async function recoverThroughPort(sys: Sys, session: Session, situationId: string, body: unknown, port: RecoveryPort): Promise<ApiResponse> {
  if (!isSentAnswer(body)) return json(400, { error: "invalid_decision", reasons: ["UNKNOWN_ACTION"] });
  const extra = Object.keys(body).filter((k) => !FIELDS.includes(k));
  if (extra.length) return json(400, { error: "invalid_decision", reasons: extra.map((k) => `UNKNOWN_FIELD:${k}`) });
  if (!Number.isInteger(body.version)) return json(400, { error: "invalid_decision", reasons: ["VERSION"] });
  const card = projectSituation(sys, session, situationId);
  if (!card) return json(404, { error: "not_found", reasons: ["SITUATION"] });
  if (body.version !== card.version) return json(409, { error: "refused", reasons: ["STALE_VERSION"], currentVersion: card.version });
  if (![card.primaryAction, ...card.secondaryActions].some((a) => a?.action === body.action)) return json(409, { error: "refused", reasons: ["NOT_OFFERED"], currentVersion: card.version });
  const sends = unresolvedSendsOf(sys, situationId);
  if (!sends.length) return json(409, { error: "refused", reasons: ["NOTHING_UNRESOLVED"], currentVersion: card.version });
  const r = await port.resolve(situationId, sends, body.action);
  if (!r.outcomes.length) return json(409, { error: "refused", reasons: [...new Set(r.refused.map((x) => x.reason))], currentVersion: card.version });
  const applied = applySendOutcomes(sys, session, situationId, r.outcomes);
  const situation = projectSituation(sys, session, situationId);
  if (!applied.ok) return json(409, { ...applied, currentVersion: situation?.version });
  return json(200, { result: { ...applied, detail: { ...applied.detail, refused: r.refused.map((x) => x.reason) } }, situation });
}
