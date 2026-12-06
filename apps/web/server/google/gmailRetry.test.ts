/**
 * Rate-limit retry for Gmail READ calls: 403 rateLimitExceeded / 429 are
 * retried up to 3 attempts with backoff; other failures surface at once.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fetchMetadataBatch, fetchMessagesById, fetchProfile, GmailApiError, gmailGetsInFlight, MAX_CONCURRENT_GETS, rateLimitDelayMs, retryTiming } from "./gmail";
import type { GoogleAccountContext } from "./accountContext";
import { ReconnectRequiredError } from "../vault";

const ctx = { requireCapability() {}, accessToken: async () => "t", account: { id: "acc-retry" } } as unknown as GoogleAccountContext;
const origFetch = globalThis.fetch;
const sleeps: number[] = [];
retryTiming.sleep = async (ms: number) => { sleeps.push(ms); };
const gmailError = (status: number, reason: string, headers?: Record<string, string>) =>
  new Response(JSON.stringify({ error: { code: status, status: "PERMISSION_DENIED", errors: [{ reason }] } }), { status, headers });
const msg = (id: string) => Response.json({ id, threadId: `t-${id}`, labelIds: ["INBOX"], internalDate: "1700000000000", payload: { headers: [{ name: "From", value: "a@b.c" }, { name: "Subject", value: "s" }] } });

describe("gmail rate-limit retry", () => {
  afterEach(() => { globalThis.fetch = origFetch; });

  it("retries 403 rateLimitExceeded and succeeds on the third attempt", async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return calls < 3 ? gmailError(403, "rateLimitExceeded") : Response.json({ emailAddress: "a@b", historyId: "1" }); };
    const p = await fetchProfile(ctx);
    assert.equal(p.emailAddress, "a@b");
    assert.equal(calls, 3);
  });

  it("gives up after 6 attempts with a typed rate-limit error (429), backing off exponentially with jitter in between", async () => {
    let calls = 0; sleeps.length = 0;
    globalThis.fetch = async () => { calls++; return gmailError(429, "rateLimitExceeded"); };
    await assert.rejects(fetchProfile(ctx), (e: unknown) => e instanceof GmailApiError && e.isRateLimit && e.status === 429);
    assert.equal(calls, 6);
    assert.equal(sleeps.length, 5);
    // Each wait sits inside its own doubling window (half-to-full jitter of 1.5 s · 2^(n-1), capped at
    // 30 s), so waits never shrink. Pairwise "×1.2 growth" is not a property of the design — a full
    // wait followed by a half one is equal — and asserting it failed about 1 run in 6.
    sleeps.forEach((ms, i) => {
      const ceiling = Math.min(1500 * 2 ** i, 30_000);
      assert.ok(ms >= ceiling / 2 && ms <= ceiling, `wait ${i + 1} within its window: ${sleeps.join(",")}`);
      if (i > 0) assert.ok(ms >= sleeps[i - 1]!, `backoff never shrinks: ${sleeps.join(",")}`);
    });
    // The delay function itself: half-to-full jitter, capped at 30 s, Retry-After wins when present (bounded to 2 min).
    assert.equal(rateLimitDelayMs(1, undefined, () => 0), 750); assert.equal(rateLimitDelayMs(1, undefined, () => 1), 1500);
    assert.equal(rateLimitDelayMs(10, undefined, () => 1), 30_000);
    assert.equal(rateLimitDelayMs(1, 7_000), 7_000); assert.equal(rateLimitDelayMs(1, 999_999), 120_000);
  });

  it("respects Retry-After (seconds and HTTP-date) instead of its own backoff", async () => {
    let calls = 0; sleeps.length = 0;
    globalThis.fetch = async () => { calls++; return calls === 1 ? gmailError(403, "rateLimitExceeded", { "Retry-After": "9" }) : calls === 2 ? gmailError(429, "rateLimitExceeded", { "Retry-After": new Date(Date.now() + 5000).toUTCString() }) : Response.json({ emailAddress: "a@b", historyId: "1" }); };
    await fetchProfile(ctx);
    assert.equal(calls, 3);
    assert.equal(sleeps[0], 9000);
    assert.ok(sleeps[1]! > 3000 && sleeps[1]! <= 5000, `date-form Retry-After honoured: ${sleeps[1]}`);
  });

  it("never retries a reconnect demanded by the token broker (invalid_grant path)", async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({}); };
    const broken = { ...ctx, accessToken: async () => { throw new ReconnectRequiredError("acc-retry"); } } as unknown as GoogleAccountContext;
    await assert.rejects(fetchProfile(broken), (e: unknown) => e instanceof ReconnectRequiredError);
    assert.equal(calls, 0);
  });

  // XAV-99: a 401 means the token just used is dead. The cached copy is dropped so the next call asks Google again
  // (which then marks the account "reconnect required" if the grant is gone); nothing else is evicted, nothing retried.
  it("a 401 drops the cached token once and is not retried; other failures leave the token alone", async () => {
    let calls = 0, refused = 0;
    const watched = { ...ctx, accessToken: ctx.accessToken, requireCapability: ctx.requireCapability, tokenRefused: () => { refused++; } } as GoogleAccountContext;
    globalThis.fetch = async () => { calls++; return gmailError(401, "authError"); };
    await assert.rejects(fetchProfile(watched), (e: unknown) => (e as { name?: string; status?: number }).name === "GmailApiError" && (e as { status?: number }).status === 401);
    assert.deepEqual([calls, refused], [1, 1]);
    globalThis.fetch = async () => gmailError(404, "notFound");
    await assert.rejects(fetchProfile(watched));
    assert.equal(refused, 1, "a 404 is not a refused token");
  });

  it("caps Gmail GETs in flight per account at MAX_CONCURRENT_GETS even when a caller fans out wider", async () => {
    let peak = 0;
    globalThis.fetch = async (input) => {
      peak = Math.max(peak, gmailGetsInFlight("acc-retry"));
      await new Promise((r) => setTimeout(r, 5));
      const id = String(input).split("/messages/")[1]!.split("?")[0]!;
      return msg(id);
    };
    const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
    const out = await Promise.all([fetchMetadataBatch(ctx, ids, "me@x"), fetchMessagesById(ctx, ids, "me@x")]);
    assert.equal(out[0].length, 12); assert.equal(out[1].length, 12);
    assert.ok(peak <= MAX_CONCURRENT_GETS && peak >= 2, `peak in flight ${peak}`);
  });

  it("one message throttled past every retry is skipped and reported — the batch (and so the sync) does not fail", async () => {
    globalThis.fetch = async (input) => {
      const id = String(input).split("/messages/")[1]!.split("?")[0]!;
      return id === "m1" ? gmailError(403, "rateLimitExceeded") : msg(id);
    };
    const throttled: string[] = [];
    const out = await fetchMetadataBatch(ctx, ["m0", "m1", "m2"], "me@x", { onThrottled: (id) => throttled.push(id) });
    assert.deepEqual(out.map((m) => m.id), ["m0", "m2"]);
    assert.deepEqual(throttled, ["m1"]);
    // Without the opt-in, the same failure still propagates (precondition readers must not mistake it for "gone").
    await assert.rejects(fetchMetadataBatch(ctx, ["m0", "m1"], "me@x"), (e: unknown) => e instanceof GmailApiError && e.isRateLimit);
  });

  it("does not retry a non-rate-limit failure and carries the structured reason", async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return gmailError(403, "insufficientPermissions"); };
    await assert.rejects(fetchProfile(ctx), (e: unknown) => e instanceof GmailApiError && !e.isRateLimit && /reason=insufficientPermissions/.test(e.message));
    assert.equal(calls, 1);
  });
});
