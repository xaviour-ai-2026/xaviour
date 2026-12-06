/**
 * One content-free line per API request: route, method, status, milliseconds, and whether a session was present. Never
 * a query string, a body, an address or an id. This is the production request log the audit found missing (24 Oct):
 * a CloudWatch Logs Insights query over `[req]` gives traffic, error rate and latency per route without ALB access logs.
 */
export function logRequest(route: string, method: string, status: number, startedMs: number, extra: Record<string, string | number | boolean> = {}): void {
  const parts = Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(" ");
  console.log(`[req] ${method} ${route} ${status} ${Date.now() - startedMs}ms${parts ? " " + parts : ""}`);
}

/** Wrap a handler: logs the line whatever it returns or throws (a throw is logged as 500 and re-thrown). */
export async function timed(route: string, request: Request, fn: () => Promise<Response>): Promise<Response> {
  const started = Date.now();
  try {
    const res = await fn();
    logRequest(route, request.method, res.status, started);
    return res;
  } catch (err) {
    logRequest(route, request.method, 500, started);
    throw err;
  }
}
