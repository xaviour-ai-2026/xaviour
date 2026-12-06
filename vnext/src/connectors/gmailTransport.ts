/**
 * Gmail READ transport for the vNext shadow (Phase 3A). GET is the only verb this module can emit.
 * Why a separate transport: the production client in apps/web mixes reads and writes behind one token
 * context. The shadow must be unable to write even by mistake, so it has its own tiny HTTP layer whose
 * single fetch call sets no method (fetch defaults to GET), exposes no method parameter, and logs every
 * call content-free (endpoint shape, status, latency, estimated quota units). Nothing here writes to
 * Gmail; nothing here stores a body; nothing here logs an address, an id or a query string.
 * Retry policy mirrors apps/web/server/google/gmail.ts (rate limits only; 5xx once), with injectable
 * timing so tests run instantly.
 */

export const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

/** Minimal shape of a fetch response this transport needs; lets tests script responses without the network. */
export interface ReadResponse { status: number; ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> }
export type ReadFetch = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<ReadResponse>;

export type ReadFailureKind = "rate_limited" | "not_found" | "auth" | "transient" | "other";
/** Typed read failure: status, Google's reason and the endpoint SHAPE only. Never a token, header, address or body. */
export class GmailReadError extends Error {
  readonly kind: ReadFailureKind;
  readonly status: number;
  readonly reason: string;
  readonly retryAfterMs: number | undefined;
  constructor(kind: ReadFailureKind, shape: string, status: number, reason: string, retryAfterMs?: number) {
    super(`Gmail GET ${shape} failed (${status}) kind=${kind} reason=${reason}`);
    this.name = "GmailReadError"; this.kind = kind; this.status = status; this.reason = reason; this.retryAfterMs = retryAfterMs;
  }
}

/** One content-free line of the request log. `path` is the endpoint shape with ids and query string removed. */
export interface RequestLogEntry { at: string; method: "GET"; path: string; status: number; latencyMs: number; quotaUnits: number; attempt: number }

/**
 * Gmail per-method quota units. [UNVERIFIED] Taken from memory of Google's published usage-limits table;
 * must be checked against the current documentation before any cap is fixed on these figures.
 */
export const QUOTA_UNITS: Record<string, number> = { "/profile": 1, "/messages": 5, "/messages/{id}": 5, "/history": 2, "/threads/{id}": 10 };

/** `/messages/18c4...?format=metadata` becomes `/messages/{id}`: the shape is logged, the id and query are not. */
export function endpointShape(path: string): string {
  return path.split("?")[0]!.replace(/^\/(messages|threads|drafts|labels)\/[^/]+/, "/$1/{id}");
}

const RETRY_ATTEMPTS = 6;
const RETRY_BASE_MS = 1500;
const RETRY_MAX_MS = 30_000;
const RETRY_AFTER_MAX_MS = 120_000;
const TRANSIENT_ATTEMPTS = 2;

/** Wait before the next attempt: Retry-After when given, else exponential half-to-full jitter. */
export function retryDelayMs(attempt: number, retryAfterMs: number | undefined, random: () => number): number {
  if (retryAfterMs !== undefined && retryAfterMs > 0) return Math.min(retryAfterMs, RETRY_AFTER_MAX_MS);
  const ceiling = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
  return ceiling / 2 + random() * (ceiling / 2);
}

function retryAfterOf(res: ReadResponse): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return secs > 0 ? secs * 1000 : undefined;
  const at = Date.parse(h);
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : undefined;
}

async function failureOf(shape: string, res: ReadResponse): Promise<GmailReadError> {
  let reason = "unknown";
  try {
    const body = (await res.json()) as { error?: { errors?: { reason?: string }[] } };
    reason = body.error?.errors?.[0]?.reason ?? "none";
  } catch { /* non-JSON body: status alone */ }
  const rateLimited = res.status === 429 || (res.status === 403 && /^(rateLimitExceeded|userRateLimitExceeded)$/.test(reason));
  const kind: ReadFailureKind = rateLimited ? "rate_limited" : res.status === 404 ? "not_found" : res.status === 401 ? "auth" : res.status >= 500 ? "transient" : "other";
  return new GmailReadError(kind, shape, res.status, reason, retryAfterOf(res));
}

/** The one interface the adapter sees. There is no `post`, no `patch`, no `delete`, and no method parameter. */
export interface GmailReadTransport { get<T>(path: string): Promise<T> }

export interface TransportOptions {
  /** Bearer token supplier (the production token broker, read through the vNext adapter). Never stored here. */
  token: () => Promise<string>;
  fetchImpl?: ReadFetch;
  log?: RequestLogEntry[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
  random?: () => number;
  /** Per-request ceiling. A socket that never answers must not hang the run (and the canvas) forever. Default 30 s. */
  requestTimeoutMs?: number;
}

/** A request that never completed (abort, DNS, reset): status 0, retried like any transient failure. */
const networkFailure = (shape: string, err: unknown) =>
  new GmailReadError("transient", shape, 0, (err as { name?: string })?.name === "TimeoutError" ? "timeout" : "network");

export class HttpGmailReadTransport implements GmailReadTransport {
  readonly log: RequestLogEntry[];
  private readonly opts: Required<TransportOptions>;
  constructor(opts: TransportOptions) {
    this.log = opts.log ?? [];
    this.opts = {
      token: opts.token,
      fetchImpl: opts.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as Promise<ReadResponse>),
      log: this.log,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: opts.now ?? (() => new Date().toISOString()),
      random: opts.random ?? Math.random,
      requestTimeoutMs: opts.requestTimeoutMs ?? 30_000,
    };
  }

  async get<T>(path: string): Promise<T> {
    const shape = endpointShape(path);
    const units = QUOTA_UNITS[shape] ?? 5;
    let transientLeft = TRANSIENT_ATTEMPTS;
    for (let attempt = 1; ; attempt++) {
      const token = await this.opts.token();
      const started = Date.now();
      // The ONLY network call in the vNext connector. No `method` key: fetch's default is GET, and the
      // init object is built here, from nothing the caller controls.
      let res: ReadResponse | null = null;
      let failed: GmailReadError | null = null;
      try {
        res = await this.opts.fetchImpl(`${GMAIL_API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(this.opts.requestTimeoutMs) });
      } catch (e) { failed = networkFailure(shape, e); }
      this.log.push({ at: this.opts.now(), method: "GET", path: shape, status: res?.status ?? 0, latencyMs: Date.now() - started, quotaUnits: units, attempt });
      if (res?.ok) return (await res.json()) as T;
      const err = failed ?? await failureOf(shape, res!);
      if (err.kind === "rate_limited" && attempt < RETRY_ATTEMPTS) { await this.opts.sleep(retryDelayMs(attempt, err.retryAfterMs, this.opts.random)); continue; }
      if (err.kind === "transient" && transientLeft-- > 0) { await this.opts.sleep(retryDelayMs(1, undefined, this.opts.random)); continue; }
      throw err;
    }
  }
}
