/**
 * Inventory resilience under Gmail rate limits (2026-09-23): a throttled page holds the cursor so the
 * next pass resumes there (known ids are never fetched twice), a throttled refetch defers the id instead
 * of forgetting it, and a hard permission failure still surfaces at once.
 * Run: pnpm test:indexresilience
 */
import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import type { GoogleAccountContext } from "../google/accountContext";
import { GmailApiError, retryTiming } from "../google/gmail";
import { MailIndex } from "./indexer";

const ctx = { requireCapability() {}, accessToken: async () => "t", account: { id: "acc-idx" } } as unknown as GoogleAccountContext;
const origFetch = globalThis.fetch;
retryTiming.sleep = async () => {};
const gmailError = (status: number, reason: string) =>
  new Response(JSON.stringify({ error: { code: status, errors: [{ reason }] } }), { status });
const msg = (id: string) => Response.json({ id, threadId: `t-${id}`, labelIds: ["INBOX"], internalDate: "1700000000000", payload: { headers: [{ name: "From", value: "news@brand.example" }, { name: "Subject", value: "Sale" }] } });

/** A fake mailbox of `total` messages served in pages of 100; `throttled` ids fail with 403 rateLimitExceeded. */
function fakeGmail(total: number, throttled: Set<string>, log: string[]) {
  return async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages?")) {
      const q = new URLSearchParams(url.split("?")[1]!);
      const start = Number((q.get("pageToken") ?? "p0").slice(1));
      const ids = Array.from({ length: Math.min(100, total - start) }, (_, i) => ({ id: `m${start + i}` }));
      log.push(`list:${start}`);
      return Response.json({ messages: ids, nextPageToken: start + 100 < total ? `p${start + 100}` : undefined, resultSizeEstimate: total });
    }
    const id = url.split("/messages/")[1]!.split("?")[0]!;
    log.push(`get:${id}`);
    return throttled.has(id) ? gmailError(403, "rateLimitExceeded") : msg(id);
  };
}
const memStore = () => ({ load: async () => null, save: async () => {} });

describe("inventory under rate limits", () => {
  afterEach(() => { globalThis.fetch = origFetch; });

  it("a throttled page keeps what was read, holds the cursor on that page, and the next pass resumes without re-reading known ids", async () => {
    const log: string[] = [];
    const throttled = new Set(["m150"]);
    globalThis.fetch = fakeGmail(250, throttled, log);
    const idx = new MailIndex(memStore(), null);
    const p1 = await idx.advanceIndex(ctx, "me@x", "h1");
    assert.equal(p1.complete, false);
    assert.equal(p1.indexedCount, 199, "page 1 fully, page 2 all but the throttled id");
    assert.equal(log.filter((l) => l.startsWith("list:")).join(","), "list:0,list:100", "the pass stopped at the throttled page");
    // Gmail recovers: the next pass re-lists page 2 (one list call), fetches ONLY the missing id, then finishes.
    throttled.clear(); log.length = 0;
    const p2 = await idx.advanceIndex(ctx, "me@x", "h2");
    assert.equal(p2.complete, true); assert.equal(p2.indexedCount, 250);
    assert.equal(log.filter((l) => l.startsWith("list:")).join(","), "list:100,list:200");
    assert.deepEqual(log.filter((l) => l.startsWith("get:") && Number(l.slice(5)) < 200), ["get:m150"], "known ids were not fetched again");
  });

  it("a refetch throttled past retry defers the id instead of forgetting it, and retries it next pass", async () => {
    const log: string[] = [];
    const throttled = new Set(["m3"]);
    globalThis.fetch = fakeGmail(10, throttled, log);
    const idx = new MailIndex(memStore(), null);
    await idx.advanceIndex(ctx, "me@x", "h1"); // page throttled at m3 → 9 indexed, cursor held
    assert.equal(idx.getProgress().indexedCount, 9);
    throttled.clear();
    await idx.advanceIndex(ctx, "me@x", "h1"); // completes
    assert.equal(idx.getProgress().complete, true);
    // Now a refresh of known ids where one is throttled: it stays in the index and is deferred.
    throttled.add("m5"); log.length = 0;
    await idx.refreshIndexedIds(ctx, ["m4", "m5"], "me@x");
    assert.ok(idx.getIndexedMessages().some((m) => m.id === "m5"), "throttled id is NOT forgotten");
    assert.deepEqual(idx.deferredIds(), ["m5"]);
    throttled.clear(); log.length = 0;
    // The incremental pass first retries deferred ids (history lookup is stubbed by the fake: 404 → re-anchor path is not exercised here).
    globalThis.fetch = async (input) => { const url = String(input); if (url.includes("/history")) return gmailError(404, "notFound"); if (url.includes("/messages?")) return Response.json({ messages: [] }); return fakeGmail(10, throttled, log)(input); };
    await idx.advanceIndex(ctx, "me@x", "h3");
    assert.deepEqual(idx.deferredIds(), []);
    assert.ok(log.includes("get:m5"), "deferred id was retried");
  });

  it("a hard 403 (insufficientPermissions) is not retried and still fails the pass immediately", async () => {
    let gets = 0;
    globalThis.fetch = async (input) => { const url = String(input); if (url.includes("/messages?")) return Response.json({ messages: [{ id: "x" }], resultSizeEstimate: 1 }); gets++; return gmailError(403, "insufficientPermissions"); };
    const idx = new MailIndex(memStore(), null);
    await assert.rejects(idx.advanceIndex(ctx, "me@x", "h1"), (e: unknown) => e instanceof GmailApiError && !e.isRateLimit);
    assert.equal(gets, 1);
  });
});

describe("label backfill (0020)", () => {
  afterEach(() => { globalThis.fetch = origFetch; });
  it("inbox rows loaded without captured labels are refetched on the next incremental pass, bounded, and carry Gmail's labels afterwards", async () => {
    const log: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/history?")) { log.push("history"); return Response.json({ history: [], historyId: "h2" }); }
      const id = url.split("/messages/")[1]!.split("?")[0]!;
      log.push(`get:${id}`);
      return Response.json({ id, threadId: `t-${id}`, labelIds: ["INBOX", "CATEGORY_PROMOTIONS", "Label_9"], internalDate: "1700000000000", payload: { headers: [{ name: "From", value: "news@brand.example" }, { name: "Subject", value: "Sale" }] } });
    }) as typeof fetch;
    const item = (id: string, over: Record<string, unknown> = {}) => ({ id, threadId: `t-${id}`, fromName: "Brand", fromEmail: "news@brand.example", subject: "Sale", receivedAt: "2026-08-01T10:00:00.000Z", inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: false, labelIds: [], category: "promo", labelsMissing: true, ...over });
    const items = Object.fromEntries([
      ...Array.from({ length: 320 }, (_, i) => [`m${i}`, item(`m${i}`)]),
      ["archived", item("archived", { inInbox: false })],          // not in the inbox: never backfilled (nothing to tidy there)
      ["known", item("known", { labelsMissing: undefined })],     // labels already captured: not refetched
    ]);
    const saved: { id: string; labelIds: string[]; labelsMissing?: boolean }[] = [];
    const idx = new MailIndex({ load: async () => null, save: async () => {}, saveDelta: async (d) => { saved.push(...(d.upserts as typeof saved)); } }, { version: 1, complete: true, totalEstimate: 322, historyId: "h1", items } as never);
    assert.equal(idx.labelsMissingIds().length, 320);
    await idx.advanceIndex(ctx, "me@self.example", "h1");
    const gets = log.filter((l) => l.startsWith("get:"));
    assert.equal(gets.length, 300, "bounded per sync");
    assert.ok(!gets.includes("get:archived") && !gets.includes("get:known"));
    assert.equal(idx.labelsMissingIds().length, 20, "the rest wait for the next sync");
    const rows = idx.getIndexedMessages();
    const done = rows.find((m) => m.id === "m0")!;
    assert.deepEqual(done.labelIds, ["INBOX", "CATEGORY_PROMOTIONS", "Label_9"], "fresh metadata carries Gmail's labels");
    assert.equal(done.labelsMissing, undefined);
    await idx.flush();
    assert.equal(saved.filter((r) => r.labelIds.includes("CATEGORY_PROMOTIONS") && !r.labelsMissing).length, 300, "the refetched rows persist with their labels");
    await idx.advanceIndex(ctx, "me@self.example", "h2");
    assert.equal(idx.labelsMissingIds().length, 0);
  });
});
