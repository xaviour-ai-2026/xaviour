/**
 * Generic 5xx responses for API routes (CASA F-05). Internal error text —
 * provider messages, SQL errors, stack traces — must never reach a client.
 * The route logs a one-line, content-free record server-side (error class
 * and message, which our own modules keep free of user content) and returns
 * a fixed, machine-readable body. Intentional 4xx validation responses are
 * unaffected: only the catch-all branches use this.
 */
export const INTERNAL_ERROR_BODY = { error: "internal_error", message: "Something went wrong on our side. Please try again." } as const;

/** One-line server-side record: route + error class + message. No bodies, no tokens (our errors carry none). */
export function logInternalError(route: string, err: unknown): void {
  const cls = err instanceof Error ? err.name : typeof err;
  // 400 chars: enough for our own structured provider errors (endpoint + status + reason), still one line.
  const msg = err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400);
  console.error(`[${route}] ${cls}: ${msg}`);
}

/** The body a route returns on an unexpected failure. Always the same shape; never derived from the error. */
export function internalErrorBody(): typeof INTERNAL_ERROR_BODY {
  return INTERNAL_ERROR_BODY;
}

/** Plain-Response variant for handlers that do not use NextResponse. */
export function internalErrorResponse(route: string, err: unknown, status = 500): Response {
  logInternalError(route, err);
  return Response.json(internalErrorBody(), { status });
}
