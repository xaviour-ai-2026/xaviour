/**
 * Fixed-window request limiter (in memory, per task). Production runs one app task, so a per-process window is the
 * whole picture; with more tasks each keeps its own window (limits loosen proportionally, never tighten wrongly).
 * Used only behind XAVIOUR_BETA_ONBOARDING: sign-in starts per client IP, vNext API calls per signed-in user.
 */
export interface Limiter { allow(key: string, now?: number): boolean }

export function fixedWindow(limit: number, windowMs: number, maxKeys = 10_000): Limiter {
  const hits = new Map<string, { start: number; n: number }>();
  return {
    allow(key, now = Date.now()) {
      const w = hits.get(key);
      if (!w || now - w.start >= windowMs) {
        if (!w && hits.size >= maxKeys) hits.clear(); // bounded memory: a flood of new keys resets the table, never grows it
        hits.set(key, { start: now, n: 1 });
        return true;
      }
      w.n++;
      return w.n <= limit;
    },
  };
}

/** The client address the load balancer saw: ALB appends it as the LAST X-Forwarded-For entry (earlier ones are client-supplied). */
export function clientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for") ?? "";
  const last = xff.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return last ?? "unknown";
}

/** Sign-in starts: 30 per 10 minutes per IP — far above a person, a stop for scripts hammering Google's consent. */
export const signinLimiter = fixedWindow(30, 10 * 60_000);
/** vNext API: 240 per minute per user — the Dock polls every 3–6 s and acts in bursts; a loop or script stops here. */
export const apiLimiter = fixedWindow(240, 60_000);

export const tooMany = (): Response =>
  new Response(JSON.stringify({ error: "rate_limited", message: "Too many requests. Please wait a moment and try again." }), {
    status: 429, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "60" },
  });
