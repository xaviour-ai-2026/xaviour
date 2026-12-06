/**
 * What a scoped bearer token may reach (XAV-101). One table, one decision, no imports: every authenticated route goes
 * through resolveUser (./index.ts), which asks this file before it hands a scoped token's user to the route.
 *
 * Why a table and not a check per route: a new route that nobody lists here is refused to scoped tokens by default
 * ("session"), so forgetting to think about tokens can never widen what a connected app reaches.
 *
 *   read     see the Brief, cards, people, history, the day; ask questions (Ask reads, it changes nothing)
 *   act      decide on cards, correct, pause or forget memory rules, archive a sender, start a sync, shape draft text
 *   send     anything that leaves the mailbox or writes a draft into it (prepare, send, reply draft, follow-up,
 *            unsubscribe). Not granted to any token in v1 (GRANTABLE below).
 *   session  only a signed-in browser or a full app session: consent, enrolment, token management, sign-out,
 *            the classic /api/data method calls, the older action routes, voice, feedback.
 */
export type TokenScope = "read" | "act" | "send";
export type RouteNeed = TokenScope | "session";

export const ALL_SCOPES: readonly TokenScope[] = ["read", "act", "send"];
/** What "Connect Lumen" may hand out today. `send` is deliberately absent (owner's decision, 6 Dec 2026). */
export const GRANTABLE: readonly TokenScope[] = ["read", "act"];

const ID = "[a-z]+-\\d{1,9}";
const POST_NEEDS: [RegExp, RouteNeed][] = [
  [/^\/api\/vnext\/tokens(\/|$)/, "session"],
  [/^\/api\/vnext\/(consent|enroll)$/, "session"],
  // Ask answers from the cards. Ask over Gmail (…/ask/gmail) searches the WHOLE mailbox, so it is not listed: session only.
  [/^\/api\/vnext\/ask$/, "read"],
  [new RegExp(`^/api/vnext/situations/${ID}/(reply-draft|follow-up)$`), "send"],
  [/^\/api\/vnext\/compose\/(prepare|send)$/, "send"],
  [/^\/api\/vnext\/tidy\/unsubscribe$/, "send"],
  [new RegExp(`^/api/vnext/situations/${ID}/(decision|correction|insight|rewrite|revise|suggested-reply|story)$`), "act"],
  // …/code (a sign-in code read out of an email) is NOT here on purpose: it stays a full-session route, so a leaked
  // app token can never fetch one-time codes.
  [/^\/api\/vnext\/(sync|compose|calibration|offer|onboarding\/seen|tidy\/archive-sender)$/, "act"],
  [/^\/api\/vnext\/memory\/[^/]{1,64}\/(forget|pause)$/, "act"],
];
const GET_NEEDS: [RegExp, RouteNeed][] = [
  // An explicit list, never a catch-all: a new GET route is closed to tokens until someone adds it here on purpose.
  // Deliberately absent: …/source/… (the full original email, which can hold sign-in codes and reset links),
  // consent, calibration, tidy and the token routes.
  [/^\/api\/vnext\/(situations|day|people|history|memory)$/, "read"],
  [new RegExp(`^/api/vnext/situations/${ID}$`), "read"],
  [/^\/api\/data$/, "read"],
  [/^\/api\/v1\/mobile\/situations(\/[^/]+)?$/, "read"],
  [/^\/api\/mobile\/auth\/session$/, "read"],
];

/** The scope a request needs. Anything not listed needs a full session. */
export function routeNeed(method: string, pathname: string): RouteNeed {
  const table = method === "GET" ? GET_NEEDS : method === "POST" ? POST_NEEDS : [];
  for (const [re, need] of table) if (re.test(pathname)) return need;
  return "session";
}

/** May a token holding `scopes` make this request? `null`/`undefined` scopes = a full session: always yes. */
export function scopesAllow(scopes: readonly string[] | null | undefined, method: string, pathname: string): boolean {
  if (scopes == null) return true;
  const need = routeNeed(method, pathname);
  return need !== "session" && scopes.includes(need);
}

/** Does this caller hold the scope (full sessions hold every scope)? For checks deeper than the route, e.g. sending. */
export const holdsScope = (user: { scopes?: readonly string[] | null } | null | undefined, scope: TokenScope): boolean =>
  !!user && (user.scopes == null || user.scopes.includes(scope));

/** Clean a requested scope list for minting: known, grantable, unique, in a fixed order. Null when nothing valid is asked. */
export function grantableScopes(asked: unknown): TokenScope[] | null {
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > ALL_SCOPES.length) return null;
  if (!asked.every((s) => typeof s === "string" && (GRANTABLE as readonly string[]).includes(s))) return null;
  return GRANTABLE.filter((s) => asked.includes(s));
}
