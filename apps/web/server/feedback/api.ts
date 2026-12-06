/**
 * POST /api/feedback — the request handler, kept out of the route file so it is
 * testable with the real auth guard and an injected store.
 *
 * Order matters: same-origin guard + session FIRST (before the body is read),
 * then a bounded body, then the strict schema. The response is deliberately
 * small: {ok:true} or a fixed error code — nothing echoes user input.
 */
import { authorizeDataRequest, type DataAuthorization } from "../identity/dataRouteAuth";
import type { AuthenticatedUser } from "../identity";
import { resolveRequestLocale } from "../i18n/resolve";
import type { SupportedLocale } from "../../lib/i18n/locale";
import { buildRecord, FeedbackRateLimited, insertFeedback, parseFeedback, type FeedbackRecord } from "./feedback";

/** Hard cap on the raw body: 2000 chars of message (≤ 4 bytes each in UTF-8) plus small metadata. */
const MAX_BODY_BYTES = 10_000;

export interface FeedbackDeps {
  authorize: (request: Request, opts: { mutation: boolean }) => Promise<DataAuthorization>;
  insert: (user: AuthenticatedUser, rec: FeedbackRecord) => Promise<{ id: string }>;
  locale: (user: AuthenticatedUser, acceptLanguage: string | null) => Promise<SupportedLocale>;
  buildSha: () => string | null;
}

const defaults: FeedbackDeps = {
  authorize: authorizeDataRequest,
  insert: insertFeedback,
  locale: async (user, accept) => (await resolveRequestLocale(user, accept)).locale,
  buildSha: () => process.env.XAVIOUR_BUILD_SHA || null,
};

const json = (body: object, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function handleFeedback(request: Request, deps: FeedbackDeps = defaults): Promise<Response> {
  const auth = await deps.authorize(request, { mutation: true });
  if ("error" in auth) return auth.error;
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY_BYTES) return json({ error: "too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_feedback" }, 400);
  }
  const parsed = parseFeedback(body);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  try {
    const locale = parsed.value.includeContext ? await deps.locale(auth.user, request.headers.get("accept-language")) : "en";
    const rec = buildRecord(parsed.value, { locale, buildSha: deps.buildSha(), userAgent: request.headers.get("user-agent") });
    await deps.insert(auth.user, rec);
    return json({ ok: true }, 201);
  } catch (err) {
    if (err instanceof FeedbackRateLimited) return json({ error: "rate_limited" }, 429);
    console.error(`[feedback] ${err instanceof Error ? err.name : typeof err}`); // class only — never the message or payload
    return json({ error: "internal_error" }, 500);
  }
}
