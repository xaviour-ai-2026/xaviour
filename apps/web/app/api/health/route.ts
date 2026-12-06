/**
 * Liveness probe — the process is up and serving. Deliberately touches NOTHING
 * (no DB, no AWS): a dependency outage must not make ECS kill healthy tasks.
 */
export const dynamic = "force-dynamic";

/** `build` is the git SHA inlined at build time (XAVIOUR_BUILD_SHA): the release check compares it with the one expected. */
export function GET(): Response {
  return Response.json({ ok: true, build: process.env.XAVIOUR_BUILD_SHA || null });
}
