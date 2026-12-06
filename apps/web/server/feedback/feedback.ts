/**
 * In-app feedback — validation, safe context and persistence (migration 0015).
 *
 * What a tester can send: a type from a fixed list and their own message
 * (≤ 2000 chars). With "include current screen context" on, only allow-listed
 * metadata is added: the Xaviour section, the app route (path only), platform
 * (client), and — derived on the SERVER — locale, build SHA and browser family.
 * Identity (tenant/user) comes only from the session; the request schema is
 * strict, so a client that tries to send tenantId/userId/subject/body is
 * rejected outright. Messages are stored as plain text and never rendered as HTML.
 */
import { z } from "zod";
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import type { SupportedLocale } from "../../lib/i18n/locale";

import { FEEDBACK_SECTIONS, FEEDBACK_TYPES, MAX_FEEDBACK_CHARS, type FeedbackSection, type FeedbackType } from "../../lib/feedback/payload";

export { FEEDBACK_SECTIONS, FEEDBACK_TYPES, MAX_FEEDBACK_CHARS };
/** Per-user ceiling — plenty for real testers, a stop for a stuck client or a script. */
export const FEEDBACK_PER_HOUR = 20;


const RequestSchema = z
  .object({
    type: z.enum(FEEDBACK_TYPES),
    message: z.string(),
    includeContext: z.boolean(),
    context: z
      .object({
        section: z.enum(FEEDBACK_SECTIONS),
        route: z.string().max(200),
        platform: z.enum(["desktop", "mobile"]),
      })
      .strict()
      .optional(),
  })
  .strict();

export type FeedbackRequest = z.infer<typeof RequestSchema>;

/** Plain text only: drop control characters (keep newlines/tabs), normalise, trim. */
export function cleanMessage(raw: string): string {
  return raw.normalize("NFC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}

/** Path only (no query string, no fragment — those can carry ids); anything unusual is dropped. */
export function cleanRoute(raw: string): string | null {
  const path = raw.split(/[?#]/)[0] ?? "";
  return /^\/[A-Za-z0-9/_-]{0,119}$/.test(path) ? path : null;
}

/** Coarse browser family from the User-Agent, derived on the server (never trusted from the body). */
export function browserFamily(userAgent: string | null): "chrome" | "safari" | "firefox" | "edge" | "other" {
  const ua = userAgent ?? "";
  if (/Edg\//.test(ua)) return "edge";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Chrome\/|CriOS\//.test(ua)) return "chrome";
  if (/Safari\//.test(ua)) return "safari";
  return "other";
}

export type ParseResult = { ok: true; value: FeedbackRequest & { message: string } } | { ok: false; error: "invalid_feedback" | "message_required" | "message_too_long" };

export function parseFeedback(body: unknown): ParseResult {
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: "invalid_feedback" };
  const message = cleanMessage(parsed.data.message);
  if (!message) return { ok: false, error: "message_required" };
  if (message.length > MAX_FEEDBACK_CHARS) return { ok: false, error: "message_too_long" };
  return { ok: true, value: { ...parsed.data, message } };
}

export interface FeedbackRecord {
  type: FeedbackType;
  message: string;
  contextIncluded: boolean;
  section: FeedbackSection | null;
  route: string | null;
  locale: SupportedLocale | null;
  buildSha: string | null;
  clientPlatform: "desktop" | "mobile" | null;
  browserFamily: ReturnType<typeof browserFamily> | null;
}

/** Context off → only the basics (type + message). Context on → allow-listed metadata, server-derived where possible. */
export function buildRecord(input: FeedbackRequest & { message: string }, server: { locale: SupportedLocale; buildSha: string | null; userAgent: string | null }): FeedbackRecord {
  const base = { type: input.type, message: input.message };
  if (!input.includeContext) {
    return { ...base, contextIncluded: false, section: null, route: null, locale: null, buildSha: null, clientPlatform: null, browserFamily: null };
  }
  const sha = server.buildSha && /^[0-9a-f]{7,40}$/.test(server.buildSha) ? server.buildSha : null;
  return {
    ...base,
    contextIncluded: true,
    section: input.context?.section ?? null,
    route: input.context ? cleanRoute(input.context.route) : null,
    locale: server.locale,
    buildSha: sha,
    clientPlatform: input.context?.platform ?? null,
    browserFamily: browserFamily(server.userAgent),
  };
}

export class FeedbackRateLimited extends Error {}

/**
 * Insert inside the caller's tenant transaction: tenant_id/user_id come from the
 * transaction context (the session), and FORCE RLS re-checks both on write.
 */
export async function insertFeedback(user: AuthenticatedUser, rec: FeedbackRecord): Promise<{ id: string }> {
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const recent = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM user_feedback WHERE user_id = $1 AND created_at > now() - interval '1 hour'`, [userId]);
    if (Number(recent.rows[0]?.n ?? 0) >= FEEDBACK_PER_HOUR) throw new FeedbackRateLimited("feedback rate limit");
    const r = await client.query<{ id: string }>(
      `INSERT INTO user_feedback (tenant_id, user_id, type, message, context_included, section, route, locale, build_sha, client_platform, browser_family)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [tenantId, userId, rec.type, rec.message, rec.contextIncluded, rec.section, rec.route, rec.locale, rec.buildSha, rec.clientPlatform, rec.browserFamily],
    );
    return { id: r.rows[0]!.id };
  });
}
