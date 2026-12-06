/**
 * Brief phase 5 (16 Nov 2026; owner's decisions a-d): the one-time 12-month header scan, and one-click Unsubscribe.
 * Pilot owner only: the XAVIOUR_VNEXT_RECONCILE_USER pair with XAVIOUR_VNEXT_BRIEF_TIDY=on. Off, nothing here runs.
 *
 * The scan (decision b): one page of threads per ingest run (headers only, format=metadata; no body, no model), until
 * 12 months are read. Per page it adds each person's reply times (vnext/src/brief/senderStats.ts) and the senders whose
 * messages pass the strict RFC 8058 one-click check. Its place is kept per account (vnext_header_scan, migration 0027).
 *
 * Unsubscribe (decision c): one explicit tap per sender. At tap time the newest message's headers are re-read and
 * re-checked (one-click header, https, DKIM pass, public host); the host's addresses are looked up and refused if any is
 * private, loopback or link-local; then ONE POST "List-Unsubscribe=One-Click", no redirects followed, 5-second limit.
 * The outcome is recorded. The unsubscribe address is never stored or logged (it carries a personal token).
 * Archive Tidy (pipeline/tidy.ts) is untouched and stays beside it (decision d).
 */
import { lookup } from "node:dns/promises";
import { medianOf, oneClickUnsubscribe, replyLatencies, type HeaderRow } from "../../../../vnext/src/brief/senderStats.ts";
import { senderDomainOf } from "../../../../vnext/src/brief/memoryRules.ts";
import { withTenantTransaction } from "../db";
import { contextFor, getBroker } from "../google/accountContext";
import { fetchScanThread, fetchUnsubscribeHeaders, listThreadIds, type ScanMessage } from "../google/gmail";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { briefUser } from "./gate";

type Env = Record<string, string | undefined>;
// Owner's ask (16 Nov 2026): 250 conversations per background run until the 12-month scan finishes (it was 40).
// Headers only (format=metadata, 10 Gmail quota units each), three at a time: about 200 units a second at most,
// under Gmail's 250 per user per second. Background runs do not hold the page's lock, so the Brief never waits on it.
const THREADS_PER_RUN = 250;
const FETCH_AT_ONCE = 3;
const KEEP_SAMPLES = 50;

export function tidyOn(user: { tenantId: string; userId: string }, env: Env = process.env): boolean {
  return briefUser(user, env) && env.XAVIOUR_VNEXT_BRIEF_TIDY === "on";
}

/** What one page of threads adds. Pure, for tests. */
export function aggregatePage(messages: readonly ScanMessage[]): { latencies: Map<string, number[]>; offers: Map<string, { latestId: string; latestAt: string; count: number }> } {
  const rows: HeaderRow[] = messages.map((m) => ({ threadId: m.threadId, from: m.from, to: m.to, sentByMe: m.sentByMe, at: m.at }));
  const offers = new Map<string, { latestId: string; latestAt: string; count: number }>();
  for (const m of messages) {
    if (m.sentByMe || !oneClickUnsubscribe(m)) continue;
    const d = senderDomainOf(m.from);
    if (!d) continue;
    const o = offers.get(d) ?? { latestId: m.id, latestAt: m.at, count: 0 };
    o.count++;
    if (m.at >= o.latestAt) { o.latestId = m.id; o.latestAt = m.at; }
    offers.set(d, o);
  }
  return { latencies: replyLatencies(rows), offers };
}

/**
 * Release 114 (migration 0030): per sender domain, how many emails arrived and how many of those CONVERSATIONS the
 * owner wrote in afterwards ("you never replied" is replies === 0). From the same headers, nothing more. Pure, for tests.
 * The owner's own messages are told by the account's primary address, so a reply sent from an alias is not counted.
 */
export function volumePage(messages: readonly ScanMessage[]): Map<string, { messages: number; replies: number; latestAt: string }> {
  const out = new Map<string, { messages: number; replies: number; latestAt: string }>();
  const threads = new Map<string, ScanMessage[]>();
  for (const m of messages) threads.set(m.threadId, [...(threads.get(m.threadId) ?? []), m]);
  for (const list of threads.values()) {
    const mine = list.filter((m) => m.sentByMe).map((m) => m.at).sort();
    const answered = new Set<string>();
    for (const m of list) {
      if (m.sentByMe) continue;
      const d = senderDomainOf(m.from);
      if (!d) continue;
      const o = out.get(d) ?? { messages: 0, replies: 0, latestAt: m.at };
      o.messages++;
      if (m.at > o.latestAt) o.latestAt = m.at;
      if (!answered.has(d) && mine.some((at) => at > m.at)) { answered.add(d); o.replies++; }
      out.set(d, o);
    }
  }
  return out;
}
/**
 * Which scan a row is (vnext_header_scan.scan_version): "legacy" = the scan as it was before 114, still under way: it
 * finishes as it started; "all" = a new account's scan, which fills everything; "volume" = one more pass for an account
 * whose first scan had finished, filling ONLY the sender counts (so reply times and offers are not counted twice).
 */
export type ScanMode = "legacy" | "all" | "volume";
export function scanModeOf(row: { version: number; done: boolean } | null): { mode: ScanMode; restart: boolean; finished: boolean } {
  if (!row) return { mode: "all", restart: false, finished: false };
  if (row.version === 1) return row.done ? { mode: "volume", restart: true, finished: false } : { mode: "legacy", restart: false, finished: false };
  return { mode: row.version === 3 ? "volume" : "all", restart: false, finished: row.done };
}

const tablesPresent = async (client: { query: (q: string) => Promise<{ rows: { present?: boolean }[] }> }) =>
  Boolean((await client.query("SELECT to_regclass('public.vnext_header_scan') IS NOT NULL AS present")).rows[0]?.present);

/** One step of the scan for one account. Returns how many threads it read; 0 when finished, off or not migrated. */
export async function scanStep(user: AuthenticatedUser, account: { accountId: string; email: string }, env: Env = process.env): Promise<{ threads: number; done: boolean }> {
  if (!tidyOn(user, env)) return { threads: 0, done: false };
  const state = await withTenantTransaction(user, async ({ client }) => {
    if (!(await tablesPresent(client))) return null;
    // Before migration 0030 there is no version and no sender-count table: the scan runs exactly as it did.
    const v2 = Boolean((await client.query("SELECT to_regclass('public.vnext_sender_volume') IS NOT NULL AS present")).rows[0]?.present);
    const r = await client.query(`SELECT page_token, done_at, ${v2 ? "scan_version" : "1 AS scan_version"} FROM vnext_header_scan WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3`, [user.tenantId, user.userId, account.accountId]);
    const row = r.rows[0] as { page_token: string | null; done_at: Date | null; scan_version: number } | undefined;
    if (!v2) return { token: row?.page_token ?? undefined, mode: "legacy" as ScanMode, finished: Boolean(row?.done_at), version: 1 };
    const at = scanModeOf(row ? { version: Number(row.scan_version), done: Boolean(row.done_at) } : null);
    // The first scan had finished: start the one extra pass from the top (its own version, so this happens once).
    if (at.restart) await client.query("UPDATE vnext_header_scan SET page_token = NULL, done_at = NULL, threads_done = 0, scan_version = 3 WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3", [user.tenantId, user.userId, account.accountId]);
    return { token: at.restart ? undefined : row?.page_token ?? undefined, mode: at.mode, finished: at.finished, version: !row ? 2 : at.restart ? 3 : Number(row.scan_version) };
  });
  if (!state || state.finished) return { threads: 0, done: Boolean(state?.finished) };
  const vault = await getVault(), broker = await getBroker();
  const ctx = contextFor(await vault.requireOwnedAccount(user, account.accountId), broker);
  const page = await listThreadIds(ctx, "newer_than:12m", THREADS_PER_RUN, state.token);
  const messages: ScanMessage[] = [];
  for (let i = 0; i < page.ids.length; i += FETCH_AT_ONCE) {
    const batch = await Promise.all(page.ids.slice(i, i + FETCH_AT_ONCE).map((id) => fetchScanThread(ctx, id, account.email)));
    for (const ms of batch) messages.push(...ms);
  }
  const full = state.mode !== "volume", { latencies, offers } = full ? aggregatePage(messages) : { latencies: new Map<string, number[]>(), offers: new Map<string, { latestId: string; latestAt: string; count: number }>() };
  const volume = state.mode === "legacy" ? new Map<string, { messages: number; replies: number; latestAt: string }>() : volumePage(messages);
  await withTenantTransaction(user, async ({ client }) => {
    const p = [user.tenantId, user.userId];
    for (const [address, hours] of latencies) {
      await client.query(`INSERT INTO vnext_contact_reply_times (tenant_id, user_id, address, hours) VALUES ($1, $2, $3, $4)
        ON CONFLICT (tenant_id, user_id, address) DO UPDATE SET hours = (vnext_contact_reply_times.hours || EXCLUDED.hours)[greatest(1, cardinality(vnext_contact_reply_times.hours || EXCLUDED.hours) - ${KEEP_SAMPLES - 1}):], updated_at = now()`,
        [...p, address, hours.slice(-KEEP_SAMPLES)]);
    }
    for (const [domain, o] of offers) {
      await client.query(`INSERT INTO vnext_unsubscribe_offers (tenant_id, user_id, google_account_id, sender_domain, latest_message_id, latest_at, messages_12m) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (tenant_id, user_id, sender_domain) DO UPDATE SET messages_12m = vnext_unsubscribe_offers.messages_12m + EXCLUDED.messages_12m,
          latest_message_id = CASE WHEN EXCLUDED.latest_at > vnext_unsubscribe_offers.latest_at THEN EXCLUDED.latest_message_id ELSE vnext_unsubscribe_offers.latest_message_id END,
          google_account_id = CASE WHEN EXCLUDED.latest_at > vnext_unsubscribe_offers.latest_at THEN EXCLUDED.google_account_id ELSE vnext_unsubscribe_offers.google_account_id END,
          latest_at = greatest(EXCLUDED.latest_at, vnext_unsubscribe_offers.latest_at)`,
        [...p, account.accountId, domain, o.latestId, o.latestAt, o.count]);
    }
    for (const [domain, v] of volume) {
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.length > 120) continue;   // the table's own rule: an odd header never fails the page
      await client.query(`INSERT INTO vnext_sender_volume (tenant_id, user_id, sender_domain, messages_12m, owner_replies, latest_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (tenant_id, user_id, sender_domain) DO UPDATE SET messages_12m = vnext_sender_volume.messages_12m + EXCLUDED.messages_12m, owner_replies = vnext_sender_volume.owner_replies + EXCLUDED.owner_replies,
          latest_at = greatest(EXCLUDED.latest_at, vnext_sender_volume.latest_at), updated_at = now()`, [...p, domain, v.messages, v.replies, v.latestAt]);
    }
    const done = !page.nextPageToken;
    if (state.version > 1) await client.query("INSERT INTO vnext_header_scan (tenant_id, user_id, google_account_id, scan_version) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [...p, account.accountId, state.version]);   // a new account's row carries its version from the start
    await client.query(`INSERT INTO vnext_header_scan (tenant_id, user_id, google_account_id, page_token, threads_done, done_at) VALUES ($1, $2, $3, $4, $5, ${done ? "now()" : "NULL"})
      ON CONFLICT (tenant_id, user_id, google_account_id) DO UPDATE SET page_token = EXCLUDED.page_token, threads_done = vnext_header_scan.threads_done + EXCLUDED.threads_done, done_at = EXCLUDED.done_at`,
      [...p, account.accountId, page.nextPageToken ?? null, page.ids.length]);
  });
  return { threads: page.ids.length, done: !page.nextPageToken };
}

/** Each person's reply times, for "silent longer than usual". Empty when off or not migrated. */
export async function loadReplyTimes(user: AuthenticatedUser, env: Env = process.env): Promise<Map<string, number[]> | undefined> {
  if (!tidyOn(user, env)) return undefined;
  return withTenantTransaction(user, async ({ client }) => {
    if (!(await tablesPresent(client))) return undefined;
    const r = await client.query("SELECT address, hours FROM vnext_contact_reply_times WHERE tenant_id = $1 AND user_id = $2", [user.tenantId, user.userId]);
    return new Map(r.rows.map((x: { address: string; hours: number[] }) => [x.address, x.hours.map(Number)]));
  });
}

/** IPv4 or IPv6 addresses a server must never be sent to. Pure, for tests. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip.replace(/^::ffff:/i, ""));
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  return x === "::" || x === "::1" || x.startsWith("fe80:") || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("ff");
}

export type UnsubscribeOutcome = "sent" | "refused_by_sender" | "no_longer_offered" | "unsafe_address" | "timeout" | "network_error";
export interface UnsubscribeDeps {
  headers(user: AuthenticatedUser, accountId: string, messageId: string): Promise<{ listUnsubscribe: string; listUnsubscribePost: string; authenticationResults: string } | null>;
  resolve(host: string): Promise<string[]>;
  post(url: string): Promise<number>;
}
const realDeps: UnsubscribeDeps = {
  headers: async (user, accountId, messageId) => fetchUnsubscribeHeaders(contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker()), messageId),
  resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  post: async (url) => (await fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click", signal: AbortSignal.timeout(5000) })).status,
};

/** One explicit tap: decide, send at most one request, record the outcome. */
export async function unsubscribe(user: AuthenticatedUser, senderDomain: string, env: Env = process.env, deps: UnsubscribeDeps = realDeps, db = withTenantTransaction): Promise<{ status: number; body: unknown }> {
  if (!tidyOn(user, env) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(senderDomain)) return { status: 404, body: { error: "not_found" } };
  const row = await db(user, async ({ client }) => {
    if (!(await tablesPresent(client))) return null;
    return (await client.query("SELECT google_account_id, latest_message_id FROM vnext_unsubscribe_offers WHERE tenant_id = $1 AND user_id = $2 AND sender_domain = $3", [user.tenantId, user.userId, senderDomain])).rows[0] as { google_account_id: string; latest_message_id: string } | undefined;
  });
  if (!row) return { status: 404, body: { error: "not_found" } };
  let outcome: UnsubscribeOutcome, httpStatus: number | null = null;
  const offer = oneClickUnsubscribe((await deps.headers(user, String(row.google_account_id), row.latest_message_id)) ?? { listUnsubscribe: "", listUnsubscribePost: "", authenticationResults: "" });
  if (!offer) outcome = "no_longer_offered";
  else {
    let addresses: string[] = [];
    try { addresses = await deps.resolve(offer.host); } catch { addresses = []; }
    if (!addresses.length || addresses.some(isPrivateAddress)) outcome = "unsafe_address";
    else {
      try { httpStatus = await deps.post(offer.url); outcome = httpStatus >= 200 && httpStatus < 300 ? "sent" : "refused_by_sender"; }
      catch (e) { outcome = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError" ? "timeout" : "network_error"; }
    }
  }
  await db(user, async ({ client }) => {
    await client.query("UPDATE vnext_unsubscribe_offers SET tapped_at = now(), outcome = $4, http_status = $5 WHERE tenant_id = $1 AND user_id = $2 AND sender_domain = $3", [user.tenantId, user.userId, senderDomain, outcome, httpStatus]);
  });
  console.log(`[vnext] unsubscribe ${outcome}${httpStatus ? ` (${httpStatus})` : ""}`);
  return { status: 200, body: { outcome, httpStatus } };
}

/** The account an unsubscribe offer came from, or null (no offer, switch off, not migrated). For "archive what is there". */
export async function offerAccount(user: AuthenticatedUser, senderDomain: string, env: Env = process.env, db = withTenantTransaction): Promise<string | null> {
  if (!tidyOn(user, env) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(senderDomain)) return null;
  return db(user, async ({ client }) => {
    if (!(await tablesPresent(client))) return null;
    const r = (await client.query("SELECT google_account_id FROM vnext_unsubscribe_offers WHERE tenant_id = $1 AND user_id = $2 AND sender_domain = $3", [user.tenantId, user.userId, senderDomain])).rows[0] as { google_account_id: string } | undefined;
    return r ? String(r.google_account_id) : null;
  });
}

/** The Tidy list: senders that offer one-click unsubscribe, most mail first. */
export async function unsubscribeOffers(user: AuthenticatedUser, env: Env = process.env): Promise<{ status: number; body: unknown }> {
  if (!tidyOn(user, env)) return { status: 404, body: { error: "not_found" } };
  return withTenantTransaction(user, async ({ client }) => {
    if (!(await tablesPresent(client))) return { status: 200, body: { offers: [], scan: null } };
    const offers = (await client.query("SELECT sender_domain, messages_12m, latest_at, outcome FROM vnext_unsubscribe_offers WHERE tenant_id = $1 AND user_id = $2 ORDER BY messages_12m DESC LIMIT 40", [user.tenantId, user.userId])).rows
      .map((r: { sender_domain: string; messages_12m: number; latest_at: Date; outcome: string | null }) => ({ senderDomain: r.sender_domain, messages: Number(r.messages_12m), latestAt: r.latest_at.toISOString(), outcome: r.outcome }));
    const scan = (await client.query("SELECT sum(threads_done)::int AS threads, bool_and(done_at IS NOT NULL) AS done FROM vnext_header_scan WHERE tenant_id = $1 AND user_id = $2", [user.tenantId, user.userId])).rows[0];
    return { status: 200, body: { offers, scan: { threads: Number(scan?.threads ?? 0), done: Boolean(scan?.done) } } };
  });
}


/**
 * People view (Brief page): how fast each person usually answers the owner, from the phase 5 header scan. Pure, for
 * tests. "Usual" needs three replies or more (the same rule as silenceOverdue); fewer is shown as "too few replies".
 */
export function peopleFrom(times: ReadonlyMap<string, readonly number[]>, limit = 60): { address: string; replies: number; usualHours: number | null }[] {
  return [...times].map(([address, hours]) => ({ address, replies: hours.length, usualHours: hours.length >= 3 ? Math.round(medianOf(hours)! * 10) / 10 : null }))
    .sort((a, b) => b.replies - a.replies || a.address.localeCompare(b.address)).slice(0, limit);
}

/** GET /api/vnext/people: the reply cadence of the people the owner writes to. Off (404) unless the Tidy switch is on. */
export async function people(user: AuthenticatedUser, env: Env = process.env): Promise<{ status: number; body: unknown }> {
  if (!tidyOn(user, env)) return { status: 404, body: { error: "not_found" } };
  const times = await loadReplyTimes(user, env);
  return { status: 200, body: { people: times ? peopleFrom(times) : [], ready: Boolean(times) } };
}
