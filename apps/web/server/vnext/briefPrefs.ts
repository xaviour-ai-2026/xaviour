/**
 * Release 114: what a user tells Xaviour about their own mail, in three optional steps and a few later offers.
 *
 *   1. People who should never wait   → rows in vnext_vip_people (an address). Their cards rank first, are read first
 *                                        and no memory rule lowers them (the engine reads the list with the state).
 *   2. Senders to keep out of the way → an ordinary memory rule, kind "any" (vnext_memory_rules): the card is "quietly
 *                                        noted", the safety floor still holds, and Tidy lists the sender with a way back.
 *                                        Nothing is moved or deleted in Gmail.
 *   3. How much the bar at the top says → one word in users.preferences.islandLevel (needs | look | all).
 *
 * The candidates come from what Xaviour already holds from message HEADERS (who answers the user, how much each sender
 * sends and whether the user ever answered): no message text, no model. A save accepts only what was offered.
 *
 * Learned offers: after repeated card actions on one sender, or repeated replies to one person, the letter asks ONE
 * question, at most one a day; "no" is remembered (a revoked row), so the same question is not asked again.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { PgStateStore } from "../../../../vnext/src/state/pgStateStore.ts";
import { addressOf, senderDomainOf } from "../../../../vnext/src/brief/memoryRules.ts";
import { briefPageFor } from "./briefShadow";
import { askGmailRecord, askGmailStateOf } from "./askGmailCore";

type Env = Record<string, string | undefined>;
export type ApiResult = { status: number; body: unknown };
export type IslandLevel = "needs" | "look" | "all";
export const ISLAND_LEVELS: readonly IslandLevel[] = ["needs", "look", "all"];
/** What each level lets into the bar, by the engine's Live Now kinds. "all" is every kind (the behaviour before 114). */
const LEVEL_KINDS: Record<Exclude<IslandLevel, "all">, ReadonlySet<string>> = {
  needs: new Set(["deadline_soon", "send_in_flight", "code"]),
  look: new Set(["deadline_soon", "send_in_flight", "code", "appointment", "travel", "reservation"]),
};
/** Pure: the bar's items at this level. An unknown level is "all": nothing is hidden by a bad value. */
export function islandAt<T extends { kind: string }>(items: readonly T[], level: unknown): T[] {
  const allow = level === "needs" || level === "look" ? LEVEL_KINDS[level] : null;
  return allow ? items.filter((x) => allow.has(x.kind)) : [...items];
}

const PERSONAL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com"]);
const MACHINE = /(^|[._+-])(no-?reply|do-?not-?reply|notifications?|mailer|bounce|newsletter|news|info|support|billing|hello|team|updates?)([._+-]|@)/i;
const ADDRESS = /^[^@\s<>]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/, DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const SHOW = 6, MIN_REPLIES = 2, MIN_VOLUME = 12, LEARN_AFTER = 3, DAY_MS = 86_400_000, LATER_MS = 7 * DAY_MS;
const median = (h: readonly number[]) => { const s = [...h].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

export interface PersonRow { address: string; replies: number; usualHours: number | null; on: boolean }
export interface ListRow { domain: string; messages: number; replies: number; on: boolean }
/** Pure: who to offer as "never wait": real people who answered the user at least twice, most exchanges first. */
export function peopleCandidates(times: ReadonlyMap<string, readonly number[]>, vip: ReadonlySet<string>, self: ReadonlySet<string>): PersonRow[] {
  const row = (address: string, h: readonly number[]): PersonRow => ({ address, replies: h.length, usualHours: h.length >= 3 ? Math.round(median(h) * 10) / 10 : null, on: vip.has(address) });
  const byReplies = (a: PersonRow, b: PersonRow) => b.replies - a.replies || a.address.localeCompare(b.address);
  // Everyone already chosen is always listed, first and outside the cap (also someone accepted from an offer, with no
  // reply history): otherwise they could never be seen or taken off again (review of 114).
  const chosen = [...vip].filter((a) => ADDRESS.test(a)).map((a) => row(a, times.get(a) ?? [])).sort(byReplies);
  const others = [...times].filter(([a, h]) => !vip.has(a) && ADDRESS.test(a) && !self.has(a) && !MACHINE.test(a) && h.length >= MIN_REPLIES).map(([a, h]) => row(a, h)).sort(byReplies).slice(0, SHOW);
  return [...chosen, ...others];
}
/** Pure: which senders to offer keeping out: a lot of mail, never answered, not a mailbox provider, not a VIP's domain. */
export function listCandidates(volume: readonly { domain: string; messages: number; replies: number }[], muted: ReadonlySet<string>, vipDomains: ReadonlySet<string>): ListRow[] {
  return volume.filter((v) => DOMAIN.test(v.domain) && !PERSONAL.has(v.domain) && !vipDomains.has(v.domain) && (muted.has(v.domain) || (v.replies === 0 && v.messages >= MIN_VOLUME)))
    .map((v) => ({ ...v, on: muted.has(v.domain) })).sort((a, b) => b.messages - a.messages || a.domain.localeCompare(b.domain)).slice(0, SHOW);
}

/* ── stored state ── */
interface Prefs { /** Gmail follow-through (gmailFollow.ts): true = the user said yes to the notice; false = no, or switched off; absent = not asked yet (Gmail is left alone). */ gmailFollow?: boolean; /** Ask over Gmail (askGmail.ts): the answer to its one-time notice. */ askGmail?: unknown; briefCalibration?: { doneAt?: string; laterAt?: string }; islandLevel?: string; briefOffer?: { at: string; kind: "mute" | "vip"; subject: string } }
const g = globalThis as typeof globalThis & { __xaviourPrefs?: Map<string, { at: number; value: Prefs }> };
const cache = (g.__xaviourPrefs ??= new Map());
const keyOf = (u: { tenantId: string; userId: string }) => `${u.tenantId}|${u.userId}`;
const tx = withTenantTransaction;
const store = (user: AuthenticatedUser, client: unknown) => new PgStateStore(client as never, { tenantId: user.tenantId, userId: user.userId });
const has = async (client: { query: (q: string) => Promise<{ rows: { present?: boolean }[] }> }, table: string) => Boolean((await client.query(`SELECT to_regclass('public.${table}') IS NOT NULL AS present`)).rows[0]?.present);

/** The user's three small preference keys, cached for a minute per process. A database outage reads as "none". */
export async function prefsOf(user: AuthenticatedUser, now = Date.now()): Promise<Prefs> {
  const hit = cache.get(keyOf(user));
  if (hit && now - hit.at < 60_000) return hit.value;
  let value: Prefs = {};
  try { value = await tx(user, async ({ client, userId }) => ((await client.query<{ p: Prefs | null }>("SELECT jsonb_build_object('gmailFollow', preferences -> 'gmailFollow', 'askGmail', preferences -> 'askGmail', 'briefCalibration', preferences -> 'briefCalibration', 'islandLevel', preferences -> 'islandLevel', 'briefOffer', preferences -> 'briefOffer') AS p FROM users WHERE id = $1", [userId])).rows[0]?.p ?? {})); } catch { return hit?.value ?? {}; }
  cache.set(keyOf(user), { at: now, value });
  return value;
}
/** The stored answer to the Gmail notice, read fresh (no cache): gmailFollow.ts asks this before every Gmail write, so
 *  a "no" or a switch-off holds at once. Throws when the database cannot be read (the caller treats that as "no"). */
export const followStored = (user: AuthenticatedUser): Promise<unknown> => prefStored(user, "gmailFollow");
/** One stored preference, read fresh. The key is one of ours, never a caller's text. */
export async function prefStored(user: AuthenticatedUser, key: "gmailFollow" | "askGmail"): Promise<unknown> {
  return tx(user, async ({ client, userId }) => (await client.query<{ v: unknown }>("SELECT preferences -> $2::text AS v FROM users WHERE id = $1", [userId, key])).rows[0]?.v ?? null);
}
async function setPref(user: AuthenticatedUser, patch: Partial<Record<keyof Prefs, unknown>>, now = Date.now()): Promise<void> {
  const drop = Object.keys(patch).filter((k) => patch[k as keyof Prefs] === null), keep = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null));
  await tx(user, async ({ client, userId }) => { await client.query("UPDATE users SET preferences = (preferences || $2::jsonb) - $3::text[], updated_at = now() WHERE id = $1", [userId, JSON.stringify(keep), drop]); });
  void now; cache.delete(keyOf(user));   // the next read takes the stored truth (never an old entry stamped as fresh)
}
/** Tests: forget what was cached. */
export function resetPrefsCache(): void { cache.clear(); }

interface Held { times: Map<string, number[]>; vip: Set<string>; declinedVip: Set<string>; self: Set<string>; volume: { domain: string; messages: number; replies: number }[]; muted: Set<string>; everRuled: Set<string> }
/** Everything the cards and the offers need, in one transaction. Tables from before migration 0030 read as empty. */
async function held(user: AuthenticatedUser): Promise<Held> {
  return tx(user, async ({ client }) => {
    const p = [user.tenantId, user.userId], q = client.query.bind(client) as (s: string, a?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
    const out: Held = { times: new Map(), vip: new Set(), declinedVip: new Set(), self: new Set(), volume: [], muted: new Set(), everRuled: new Set() };
    if (await has(client as never, "vnext_contact_reply_times")) for (const r of (await q("SELECT address, hours FROM vnext_contact_reply_times WHERE tenant_id = $1 AND user_id = $2", p)).rows) out.times.set(String(r.address).toLowerCase(), (r.hours as number[]).map(Number));
    if (await has(client as never, "vnext_vip_people")) for (const r of (await q("SELECT address, revoked_at IS NULL AS live FROM vnext_vip_people WHERE tenant_id = $1 AND user_id = $2", p)).rows) (r.live ? out.vip : out.declinedVip).add(String(r.address));
    for (const a of out.vip) out.declinedVip.delete(a);
    for (const r of (await q("SELECT address FROM vnext_self_identities WHERE tenant_id = $1 AND user_id = $2", p).catch(() => ({ rows: [] }))).rows) out.self.add(String(r.address).toLowerCase());
    if (await has(client as never, "vnext_sender_volume")) out.volume = (await q("SELECT sender_domain, messages_12m, owner_replies FROM vnext_sender_volume WHERE tenant_id = $1 AND user_id = $2 ORDER BY messages_12m DESC LIMIT 200", p)).rows.map((r) => ({ domain: String(r.sender_domain), messages: Number(r.messages_12m), replies: Number(r.owner_replies) }));
    if (await has(client as never, "vnext_memory_rules")) for (const r of (await q("SELECT sender_domain, revoked_at IS NULL AS live FROM vnext_memory_rules WHERE tenant_id = $1 AND user_id = $2 AND kind_of_thing = 'any'", p)).rows) { out.everRuled.add(String(r.sender_domain)); if (r.live) out.muted.add(String(r.sender_domain)); }
    return out;
  });
}
const vipDomainsOf = (vip: ReadonlySet<string>) => new Set([...vip].map((a) => senderDomainOf(a)).filter(Boolean));

/** GET /api/vnext/calibration: what the three cards show. */
export async function calibrationView(user: AuthenticatedUser, env: Env = process.env): Promise<ApiResult> {
  if (!briefPageFor(user, env)) return { status: 404, body: { error: "not_found" } };
  const [h, prefs] = [await held(user), await prefsOf(user)];
  return { status: 200, body: { people: peopleCandidates(h.times, h.vip, h.self), lists: listCandidates(h.volume, h.muted, vipDomainsOf(h.vip)), level: ISLAND_LEVELS.includes(prefs.islandLevel as IslandLevel) ? prefs.islandLevel : "all", done: Boolean(prefs.briefCalibration?.doneAt) } };
}

const strings = (v: unknown, max: number): string[] | null => (Array.isArray(v) && v.length <= max + 50 && v.every((x) => typeof x === "string" && x.length <= 254) ? [...new Set(v as string[])].map((x) => x.toLowerCase()) : null);
/**
 * POST /api/vnext/calibration: one step. { people: [addresses] } | { lists: [domains] } | { level } | { finish: true } |
 * { later: true }. People and lists are the WHOLE choice for that card: what is listed is switched on, an offered
 * candidate that is left out is switched off. Anything that was not offered is refused, so nothing arbitrary is stored.
 * Returns whether the user's Brief must be rebuilt (the caller does that).
 */
export async function calibrationSave(user: AuthenticatedUser, body: unknown, env: Env = process.env, now = Date.now()): Promise<ApiResult & { rebuild?: boolean }> {
  if (!briefPageFor(user, env)) return { status: 404, body: { error: "not_found" } };
  const b = (body ?? {}) as Record<string, unknown>, bad = (r: string): ApiResult => ({ status: 400, body: { error: "invalid_request", reasons: [r] } });
  const iso = new Date(now).toISOString();
  if (b.later === true) { await setPref(user, { briefCalibration: { laterAt: iso } }, now); return { status: 200, body: { ok: true } }; }
  if (b.finish === true) { await setPref(user, { briefCalibration: { doneAt: iso } }, now); return { status: 200, body: { ok: true } }; }
  // XAV-101: these two are the owner's own consent (search all of Gmail; archive in Gmail on Done). A connected app's
  // token may not give or withdraw them: only a full session (the browser or the iOS sign-in) can.
  if ((typeof b.askGmail === "boolean" || typeof b.follow === "boolean") && user.scopes != null) return { status: 403, body: { error: "insufficient_scope" } };
  if (typeof b.askGmail === "boolean") { await setPref(user, { askGmail: askGmailRecord(b.askGmail, now) }, now); return { status: 200, body: { ok: true, askGmail: b.askGmail } }; }   // the Ask notice's answer, and its Settings switch
  if (typeof b.follow === "boolean") { await setPref(user, { gmailFollow: b.follow }, now); return { status: 200, body: { ok: true, follow: b.follow } }; }   // the one-time notice's answer, and the Settings switch
  if (b.level !== undefined) {
    if (!ISLAND_LEVELS.includes(b.level as IslandLevel)) return bad("LEVEL");
    await setPref(user, { islandLevel: b.level }, now);
    return { status: 200, body: { ok: true, level: b.level } };
  }
  const h = await held(user);
  if (b.people !== undefined) {
    const want = strings(b.people, SHOW), offered = peopleCandidates(h.times, h.vip, h.self);
    if (!want || !want.every((a) => offered.some((o) => o.address === a))) return bad("PEOPLE");
    const add = want.filter((a) => !h.vip.has(a)), drop = offered.filter((o) => o.on && !want.includes(o.address)).map((o) => o.address);
    await tx(user, async ({ client }) => {
      for (const a of add) await client.query("INSERT INTO vnext_vip_people (tenant_id, user_id, address, source) VALUES ($1, $2, $3, 'owner_calibration') ON CONFLICT DO NOTHING", [user.tenantId, user.userId, a]);
      if (drop.length) await client.query("UPDATE vnext_vip_people SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND address = ANY($3::text[]) AND revoked_at IS NULL", [user.tenantId, user.userId, drop]);
    });
    return { status: 200, body: { ok: true, people: want.length }, rebuild: add.length + drop.length > 0 };
  }
  if (b.lists !== undefined) {
    const want = strings(b.lists, SHOW), offered = listCandidates(h.volume, h.muted, vipDomainsOf(h.vip));
    if (!want || !want.every((d) => offered.some((o) => o.domain === d))) return bad("LISTS");
    const add = want.filter((d) => !h.muted.has(d)), drop = offered.filter((o) => o.on && !want.includes(o.domain)).map((o) => o.domain);
    await tx(user, async ({ client }) => {
      const s = store(user, client);
      for (const d of add) await s.addMemoryRule({ senderDomain: d, kind: "any", situationKey: null, source: "owner_calibration" });
      if (drop.length) await client.query("UPDATE vnext_memory_rules SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND sender_domain = ANY($3::text[]) AND kind_of_thing = 'any' AND revoked_at IS NULL", [user.tenantId, user.userId, drop]);
    });
    return { status: 200, body: { ok: true, lists: want.length }, rebuild: add.length + drop.length > 0 };
  }
  return bad("STEP");
}

/* ── learned offers ── */
export interface Offer { kind: "mute" | "vip"; subject: string }
/**
 * Pure: the one question to ask, if any. Mute: a sender the user marked LEARN_AFTER cards "not relevant" for in 30 days
 * (an ordinary "Done" is not a signal), with no
 * rule ever made or declined for it. Vip: a person the user wrote to in LEARN_AFTER conversations they also wrote in,
 * not yet confirmed or declined. The stronger signal wins; mute before vip on a tie.
 */
export function pickOffer(dismissed: ReadonlyMap<string, number>, repliedTo: ReadonlyMap<string, number>, h: Pick<Held, "vip" | "declinedVip" | "self" | "everRuled"> & { volume?: Held["volume"] }): Offer | null {
  const vipDomains = vipDomainsOf(h.vip);
  // Never an organisation the user belongs to or answers: their own domains, anyone they wrote back to lately, and any
  // sender the header scan saw them answer (review of 114: three "not relevant" must not offer to hide a client).
  const answered = new Set([...vipDomainsOf(h.self), ...vipDomainsOf(new Set(repliedTo.keys())), ...(h.volume ?? []).filter((v) => v.replies > 0).map((v) => v.domain)]);
  const mute = [...dismissed].filter(([d, n]) => n >= LEARN_AFTER && DOMAIN.test(d) && !PERSONAL.has(d) && !h.everRuled.has(d) && !vipDomains.has(d) && !answered.has(d)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const vip = [...repliedTo].filter(([a, n]) => n >= LEARN_AFTER && ADDRESS.test(a) && !MACHINE.test(a) && !h.self.has(a) && !h.vip.has(a) && !h.declinedVip.has(a)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (mute && (!vip || mute[1] >= vip[1])) return { kind: "mute", subject: mute[0] };
  return vip ? { kind: "vip", subject: vip[0] } : null;
}
/** What the user did in the last 30 days, counted from the journal and the event log (addresses and dates only). */
async function signals(user: AuthenticatedUser): Promise<{ dismissed: Map<string, number>; repliedTo: Map<string, number> }> {
  return tx(user, async ({ client }) => {
    const p = [user.tenantId, user.userId], dismissed = new Map<string, number>(), repliedTo = new Map<string, number>();
    // The card's first message names the sender; one count per card, however many times it was pressed.
    const d = await client.query<{ author: string }>("SELECT DISTINCT a.situation_key, e.author FROM vnext_user_actions a JOIN vnext_event_log e ON e.tenant_id = a.tenant_id AND e.user_id = a.user_id AND e.id = a.situation_key WHERE a.tenant_id = $1 AND a.user_id = $2 AND a.action = 'not_important' AND a.created_at > now() - interval '30 days' AND e.type = 'message.received'", p);
    for (const r of d.rows) { const dom = senderDomainOf(r.author); if (dom) dismissed.set(dom, (dismissed.get(dom) ?? 0) + 1); }
    // Conversations the user wrote in during the last 30 days, and who else wrote in them.
    const s = await client.query<{ author: string }>("SELECT DISTINCT r.container_id, r.author FROM vnext_event_log s JOIN vnext_event_log r ON r.tenant_id = s.tenant_id AND r.user_id = s.user_id AND r.container_id = s.container_id AND r.type = 'message.received' WHERE s.tenant_id = $1 AND s.user_id = $2 AND s.type = 'message.sent' AND s.occurred_at > now() - interval '30 days'", p);
    for (const r of s.rows) { const a = addressOf(r.author); if (a) repliedTo.set(a, (repliedTo.get(a) ?? 0) + 1); }
    return { dismissed, repliedTo };
  });
}
/** Pure: what the page is told about the Gmail follow-through. Answered (yes or no) → that answer; not answered yet →
 *  "ask" (the one-time notice), and Gmail is left alone until a yes. Anything that is not a plain yes/no counts as unanswered. */
export const followHeader = (stored: unknown): { gmailFollow: boolean } | { gmailAsk: true } => (typeof stored === "boolean" ? { gmailFollow: stored } : { gmailAsk: true });
/**
 * For the list read: the invitation flag, the bar's level and today's one offer. An offer is chosen at most once a
 * day and stays the same until answered; none while the calibration invitation itself is still showing. Never throws.
 */
export async function prefsHeader(user: AuthenticatedUser, env: Env = process.env, now = Date.now()): Promise<{ calibrate?: true; islandLevel?: IslandLevel; offer?: Offer; gmailFollow?: boolean; gmailAsk?: true; askGmail?: "on" | "off" | "ask" }> {
  let level: { islandLevel?: IslandLevel; gmailFollow?: boolean; gmailAsk?: true; askGmail?: "on" | "off" | "ask" } = {};
  try {
    if (!briefPageFor(user, env)) return {};
    const prefs = await prefsOf(user, now), cal = prefs.briefCalibration ?? {};
    if (ISLAND_LEVELS.includes(prefs.islandLevel as IslandLevel)) level = { islandLevel: prefs.islandLevel as IslandLevel };
    level = { ...level, ...followHeader(prefs.gmailFollow), askGmail: askGmailStateOf(prefs.askGmail) };
    if (!cal.doneAt && !(cal.laterAt && now - Date.parse(cal.laterAt) < LATER_MS)) return { ...level, calibrate: true };
    const last = prefs.briefOffer;
    if (last && now - Date.parse(last.at) < DAY_MS) return { ...level, ...(last.subject ? { offer: { kind: last.kind, subject: last.subject } } : {}) };
    const [h, sig] = [await held(user), await signals(user)];
    const offer = pickOffer(sig.dismissed, sig.repliedTo, h);
    const asked = { at: new Date(now).toISOString(), kind: offer?.kind ?? ("mute" as const), subject: offer?.subject ?? "" };   // also "nothing today": looked once a day
    // If the write fails, this process still remembers it looked today, so the counting is not repeated on every read.
    await setPref(user, { briefOffer: asked }, now).catch(() => { cache.set(keyOf(user), { at: now, value: { ...prefs, briefOffer: asked } }); });
    return { ...level, ...(offer ? { offer } : {}) };
  } catch { return level; }   // the bar's level, once read, is never lost to a failure further on
}
/** POST /api/vnext/offer { kind, subject, accept }: answer today's question. Only the question that was asked is accepted. */
export async function offerAnswer(user: AuthenticatedUser, body: unknown, env: Env = process.env, now = Date.now()): Promise<ApiResult & { rebuild?: boolean }> {
  if (!briefPageFor(user, env)) return { status: 404, body: { error: "not_found" } };
  const b = (body ?? {}) as Record<string, unknown>, asked = (await prefsOf(user, now)).briefOffer;
  if (typeof b.accept !== "boolean" || !asked?.subject || b.kind !== asked.kind || b.subject !== asked.subject) return { status: 400, body: { error: "invalid_request", reasons: ["OFFER"] } };
  const live = b.accept ? "NULL" : "now()";   // "no" is kept as a revoked row: asked and declined, not asked again
  await tx(user, async ({ client }) => {
    if (asked.kind === "vip") await client.query(`INSERT INTO vnext_vip_people (tenant_id, user_id, address, source, revoked_at) VALUES ($1, $2, $3, 'owner_action_learned', ${live}) ON CONFLICT DO NOTHING`, [user.tenantId, user.userId, asked.subject]);
    else await client.query(`INSERT INTO vnext_memory_rules (tenant_id, user_id, sender_domain, kind_of_thing, source, revoked_at) VALUES ($1, $2, $3, 'any', 'owner_action_learned', ${live}) ON CONFLICT DO NOTHING`, [user.tenantId, user.userId, asked.subject]);
  });
  await setPref(user, { briefOffer: { at: asked.at, kind: asked.kind, subject: "" } }, now);   // answered: nothing more today
  return { status: 200, body: { ok: true, accepted: b.accept }, rebuild: b.accept };
}

/** GET /api/vnext/tidy/kept-out: the senders kept out of the Brief (memory rules of kind "any"), for Tidy's list. */
export async function keptOut(user: AuthenticatedUser, env: Env = process.env): Promise<ApiResult> {
  if (!briefPageFor(user, env)) return { status: 404, body: { error: "not_found" } };
  const rules = await tx(user, ({ client }) => store(user, client).listMemoryRules());
  return { status: 200, body: { senders: rules.filter((r) => r.kind === "any" && !r.paused).map((r) => ({ id: r.id, senderDomain: r.senderDomain })) } };
}
