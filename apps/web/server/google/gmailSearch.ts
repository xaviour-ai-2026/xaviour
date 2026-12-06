/**
 * Gmail search for Ask (XAV-90, 22 Nov 2026): a query in, the matching messages out, WITHOUT their bodies.
 * Of each match only what a result list shows is fetched: sender, subject, date and Gmail's own one-line preview
 * (format=metadata; the preview is Gmail's `snippet`). Reading an email in full is a separate, later step for at
 * most three of them (fetchMessageForReading in gmail.ts). Its own file because gmail.ts is at its size limit.
 * Search terms never reach a log line: a Gmail failure carries the endpoint with its query string stripped.
 */
import type { GoogleAccountContext } from "./accountContext";
import { gmailGet, listMessageIds, parseAddress, retryTiming } from "./gmail";
import { decodeEntities } from "./readable";

export interface SearchHit { id: string; threadId: string; fromName: string; fromEmail: string; subject: string; at: string; snippet: string; sentByMe: boolean }
interface Meta { id: string; threadId: string; snippet?: string; internalDate?: string; labelIds?: string[]; payload?: { headers?: { name: string; value: string }[] } }

/** Up to `max` matches for `q`, newest first (Gmail's order). A message that vanished between list and fetch is skipped. */
export async function searchMail(ctx: GoogleAccountContext, q: string, max: number, myEmail: string): Promise<SearchHit[]> {
  const { ids } = await listMessageIds(ctx, q, max);
  const out: SearchHit[] = [], BATCH = 4, PACE_MS = 250;   // the same per-account pacing as every other batch read
  for (let i = 0; i < ids.length; i += BATCH) {
    const got = await Promise.all(ids.slice(i, i + BATCH).map((id) =>
      gmailGet<Meta>(ctx, `/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`).catch((e: unknown) => { if (e instanceof Error && /\(404\)/.test(e.message)) return null; throw e; })));
    if (i + BATCH < ids.length) await retryTiming.sleep(PACE_MS);
    for (const m of got) {
      if (!m) continue;
      const h = (name: string) => m.payload?.headers?.find((x) => x.name.toLowerCase() === name)?.value ?? "", from = parseAddress(h("from"));
      out.push({ id: m.id, threadId: m.threadId, fromName: from.name, fromEmail: from.email, subject: h("subject") || "(no subject)", at: new Date(Number(m.internalDate ?? Date.now())).toISOString(),
        snippet: decodeEntities(m.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, 200), sentByMe: (m.labelIds ?? []).includes("SENT") || from.email === myEmail.toLowerCase() });
    }
  }
  return out;
}
