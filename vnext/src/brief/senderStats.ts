/**
 * Waiting by silence and one-click Tidy: the pure rules (Brief wiring, phase 5 groundwork, 16 Nov 2026).
 * Two things the Brief needs from a 12-month, headers-only look at the mailbox (no bodies, no model):
 *   1. How fast each person usually answers the owner, so "waiting" can say "silent longer than usual" (twice their
 *      usual time) instead of a fixed number of days.
 *   2. Which senders offer a real one-click unsubscribe (RFC 8058), so Tidy can stop a stream with one tap.
 * This file only computes. It reads nothing, stores nothing and calls nothing; fetching the headers, storing the
 * results (a migration) and ever sending an unsubscribe request are separate steps, each needing the owner's yes.
 */

/** One message's headers, as the scan would give them. Addresses lower case. */
export interface HeaderRow { threadId: string; from: string; to: string[]; sentByMe: boolean; at: string }

const HOUR = 3_600_000;

/**
 * For each person, the hours between the owner's message and that person's next message in the same thread.
 * Only a reply from someone the owner wrote TO counts, and only the first one after each of the owner's messages.
 */
export function replyLatencies(rows: readonly HeaderRow[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const threads = new Map<string, HeaderRow[]>();
  for (const r of rows) (threads.get(r.threadId) ?? threads.set(r.threadId, []).get(r.threadId)!).push(r);
  for (const t of threads.values()) {
    t.sort((a, b) => a.at.localeCompare(b.at));
    t.forEach((mine, i) => {
      if (!mine.sentByMe) return;
      for (const person of new Set(mine.to)) {
        const reply = t.slice(i + 1).find((x) => !x.sentByMe && x.from === person);
        // A later message of the owner's own to the same person first means this one was not what they answered.
        const ownAgain = t.slice(i + 1).find((x) => x.sentByMe && x.to.includes(person));
        if (!reply || (ownAgain && ownAgain.at < reply.at)) continue;
        const h = (Date.parse(reply.at) - Date.parse(mine.at)) / HOUR;
        if (Number.isFinite(h) && h >= 0) (out.get(person) ?? out.set(person, []).get(person)!).push(h);
      }
    });
  }
  return out;
}

export function medianOf(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Is the owner's unanswered message overdue? Twice the person's usual reply time, never less than a day. With fewer
 * than three past replies there is no "usual" to compare with: then three days, the same as the engine's default.
 */
export function silenceOverdue(sentAt: string, now: number, latenciesHours: readonly number[] | undefined): { overdue: boolean; usualHours: number | null; afterHours: number } {
  const usual = latenciesHours && latenciesHours.length >= 3 ? medianOf(latenciesHours) : null;
  const afterHours = usual === null ? 72 : Math.max(24, 2 * usual);
  return { overdue: (now - Date.parse(sentAt)) / HOUR > afterHours, usualHours: usual, afterHours };
}

/**
 * RFC 8058 one-click unsubscribe, checked strictly. All must hold, or nothing is offered:
 *   - List-Unsubscribe-Post is exactly "List-Unsubscribe=One-Click";
 *   - List-Unsubscribe carries an https address in angle brackets (a mailto alone is not one-click);
 *   - the message passed DKIM (the RFC requires the signature to cover these headers; Gmail's Authentication-Results
 *     "dkim=pass" is the closest check available without the raw signature);
 *   - the address is a public https host on the standard port: no IP literal, no localhost or internal name, no
 *     user name or password in it. The server will later send a POST there, so this is also a guard against being
 *     pointed at internal systems.
 */
export function oneClickUnsubscribe(h: { listUnsubscribe: string; listUnsubscribePost: string; authenticationResults: string }): { url: string; host: string } | null {
  if (h.listUnsubscribePost.trim().toLowerCase() !== "list-unsubscribe=one-click") return null;
  if (!/\bdkim=pass\b/i.test(h.authenticationResults)) return null;
  for (const m of h.listUnsubscribe.matchAll(/<\s*(https:\/\/[^>\s]+)\s*>/gi)) {
    let u: URL;
    try { u = new URL(m[1]!); } catch { continue; }
    const host = u.hostname.toLowerCase();
    const ipLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || host.includes(":");
    const internal = !host.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host);
    if (u.protocol !== "https:" || ipLiteral || internal || u.username || u.password || (u.port && u.port !== "443")) continue;
    return { url: u.toString(), host };
  }
  return null;
}
