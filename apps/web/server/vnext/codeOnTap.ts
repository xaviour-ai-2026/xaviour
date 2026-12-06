/**
 * Code on tap (Brief island, 16 Nov 2026; design approved as written: vnext/.local/eval/mailbox-2026-11-15/CODE-ON-TAP.md).
 * When the island shows "Sign-in code", one tap shows the code itself. The code is read from Gmail at that moment and
 * returned once. It is never stored, never logged, never sent to a model, never cached.
 * Who and what may be read, all decided here on the server (any failure answers 404, as if the route did not exist):
 *   1. the single XAVIOUR_VNEXT_RECONCILE_USER pair with XAVIOUR_VNEXT_BRIEF_ISLAND=on;
 *   2. the Situation shows a live "code" island item right now (inside its 15 minutes, not resolved);
 *   3. the message is the one in that Situation the Brief reading judged a REQUESTED sign-in code. The request names
 *      only the Situation, never a message, so nothing else in the mailbox can be reached through this route.
 * Extraction is deterministic: exactly one candidate next to the words code / passcode / OTP / verification / PIN,
 * or the answer is "open it in Gmail" instead of a guess. At most 3 reads per island item (per process).
 */
import { liveNowOf, refreshLive } from "../../../../vnext/src/liveNow.ts";
import type { AuthenticatedUser } from "../identity";
import { islandFor } from "./briefShadow";
import type { ApiResult } from "./composeSend";
import type { UserSystem } from "./data";
import { gmailFetch, type Fetch } from "./v4Data";

const MAX_READS = 3;
const reads = new Map<string, number>();
const NOT_FOUND: ApiResult = { status: 404, body: { error: "not_found" } };
const KEYWORD = /\b(code|passcode|pass code|otp|one[- ]time|verification|verify|pin|security code|sign[- ]?in|log[- ]?in)\b/i;

/** The single code in a message, or null when there is none or more than one. Pure, for tests. */
export function extractCode(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const found = new Set<string>();
  lines.forEach((line, i) => {
    if (!KEYWORD.test(line)) return;
    // The code is usually on the keyword's line or the next non-empty one ("Your code is:" then "482913").
    const next = lines.slice(i + 1).find((l) => l.trim() !== "") ?? "";
    for (const l of [line, next]) {
      for (const m of l.matchAll(/(?<![\w-])(\d{3}[ -]\d{3}|\d{4,10})(?![\w-])/g)) found.add(m[1]!.replace(/[ -]/g, ""));
      for (const m of l.matchAll(/(?<![\w-])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])([A-Z0-9]{6,10})(?![\w-])/g)) found.add(m[1]!);
    }
  });
  return found.size === 1 ? [...found][0]! : null;
}

export async function codeOnTap(user: AuthenticatedUser, loaded: UserSystem, situationId: string, env: Record<string, string | undefined>, fetch: Fetch = gmailFetch): Promise<ApiResult> {
  if (!islandFor(user, env) || !loaded.sys.store.has(situationId)) return NOT_FOUND;
  refreshLive(loaded.sys);
  const live = liveNowOf(loaded.sys, situationId);
  if (!live || live.kind !== "code") return NOT_FOUND;
  const event = loaded.sys.correlator.eventsOf(situationId)
    .filter((e) => { const b = loaded.sys.brief?.get(e.id); return e.source === "gmail" && b?.timelyKind === "sign_in_code" && b.tier === "timely_only"; })
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
  if (!event?.providerRef?.objectId || !event.providerRef.accountId) return NOT_FOUND;
  const key = `${user.tenantId}:${user.userId}:${situationId}:${live.until}`;
  const n = (reads.get(key) ?? 0) + 1;
  if (n > MAX_READS) return { status: 429, body: { error: "too_many_reads" } };
  reads.set(key, n);
  const { email, message } = await fetch(user, event.providerRef.accountId, event.providerRef.objectId);
  const gmailUrl = `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#all/${encodeURIComponent(event.providerRef.containerId ?? event.providerRef.objectId)}`;
  const code = message ? extractCode(`${message.subject ?? ""}\n${message.bodyText ?? ""}`) : null;
  // Content-free on purpose: never the code, the subject or the sender.
  console.log(code ? "[vnext] code shown" : "[vnext] code not found");
  return code ? { status: 200, body: { code, expiresAt: live.until } } : { status: 200, body: { open: "gmail", gmailUrl } };
}

/** Tests only: forget the read counts. */
export function resetCodeReads(): void { reads.clear(); }
