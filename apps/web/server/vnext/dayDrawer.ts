/**
 * Phase 6 day drawer (pilot owner with XAVIOUR_VNEXT_BRIEF_PAGE=on): today's events and tomorrow's, read from Google
 * Calendar when the drawer opens, through the existing calendar.events access (no new scope). Nothing is stored.
 * Free windows are worked out on the client from these times. Only what the drawer shows leaves the server: title,
 * times, all-day, location and an https meeting link; never the description or the attendee list.
 */
import { fetchTodayEvents, type CalendarEvent } from "../google/calendar";
import { contextFor, getBroker } from "../google/accountContext";
import { isMissingCapability, needsReconnect, NOT_CONNECTED } from "../google/reconnect";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { briefPageFor } from "./briefShadow";
import type { ApiResult } from "./composeSend";
import type { UserSystem } from "./data";

const slim = (e: CalendarEvent) => ({ title: e.title, start: e.start, end: e.end, allDay: e.allDay, location: e.location, ...(e.link ? { link: e.link } : {}) });

/** With `offset` (a Focus card's own day, owner's plan item F): that one day's events, for clashes; else today and tomorrow. */
export async function dayDrawer(user: AuthenticatedUser, loaded: UserSystem, env: Record<string, string | undefined>, read: (ctx: Parameters<typeof fetchTodayEvents>[0], offset: number) => Promise<CalendarEvent[]> = fetchTodayEvents, offset: number | null = null): Promise<ApiResult> {
  if (!briefPageFor(user, env)) return { status: 404, body: { error: "not_found" } };
  const accountId = loaded.sys.accounts[0]?.accountId;
  if (!accountId) return { status: 404, body: { error: "not_found" } };
  try {
    const ctx = contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker());
    if (offset !== null) return { status: 200, body: { offset, events: (await read(ctx, offset)).map(slim) } };
    const [today, tomorrow] = await Promise.all([read(ctx, 0), read(ctx, 1)]);
    return { status: 200, body: { today: today.map(slim), tomorrow: tomorrow.map(slim) } };
  } catch (err) {
    if (isMissingCapability(err)) return { status: 200, body: { today: [], tomorrow: [], calendar: "not_connected" } };
    if (needsReconnect(err)) return NOT_CONNECTED;   // expired grant, or Google refused the token (401 / permission 403)
    throw err;
  }
}
