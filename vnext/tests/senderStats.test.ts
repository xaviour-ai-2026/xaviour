/**
 * Waiting by silence and one-click Tidy, the pure rules (phase 5 groundwork). No network, no storage.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { medianOf, oneClickUnsubscribe, replyLatencies, silenceOverdue, type HeaderRow } from "../src/brief/senderStats.ts";

const me = "owner@example.com", sam = "sam@client.example";
const row = (threadId: string, from: string, to: string[], at: string): HeaderRow => ({ threadId, from, to, sentByMe: from === me, at });

test("reply time counts the person's first answer after each of the owner's messages, per thread", () => {
  const rows = [
    row("t1", me, [sam], "2026-11-01T09:00:00Z"), row("t1", sam, [me], "2026-11-01T13:00:00Z"), // 4 h
    row("t1", sam, [me], "2026-11-01T15:00:00Z"),                                              // a second message, not a reply time
    row("t2", me, [sam], "2026-11-02T09:00:00Z"), row("t2", sam, [me], "2026-11-03T09:00:00Z"), // 24 h
    row("t3", me, [sam], "2026-11-04T09:00:00Z"), row("t3", me, [sam], "2026-11-05T09:00:00Z"), row("t3", sam, [me], "2026-11-05T11:00:00Z"), // only the 2 h after the later one
    row("t4", "stranger@other.example", [me], "2026-11-06T09:00:00Z"),
  ];
  assert.deepEqual(replyLatencies(rows).get(sam)?.sort((a, b) => a - b), [2, 4, 24]);
  assert.equal(replyLatencies(rows).has("stranger@other.example"), false, "someone the owner never wrote to has no reply time");
});

test("overdue is twice the usual time, at least a day; three days when there is no usual yet", () => {
  const now = Date.parse("2026-11-10T09:00:00Z");
  assert.equal(medianOf([2, 4, 24]), 4);
  assert.deepEqual(silenceOverdue("2026-11-09T09:00:00Z", now, [2, 4, 24]), { overdue: false, usualHours: 4, afterHours: 24 });
  assert.equal(silenceOverdue("2026-11-08T08:00:00Z", now, [2, 4, 24]).overdue, true);
  assert.deepEqual(silenceOverdue("2026-11-08T09:00:00Z", now, [30, 40, 50]), { overdue: false, usualHours: 40, afterHours: 80 });
  assert.deepEqual(silenceOverdue("2026-11-06T09:00:00Z", now, [5]), { overdue: true, usualHours: null, afterHours: 72 });
});

const good = { listUnsubscribe: "<mailto:u@news.example>, <https://news.example.com/u?t=abc>", listUnsubscribePost: "List-Unsubscribe=One-Click", authenticationResults: "mx.google.com; dkim=pass header.i=@news.example.com; spf=pass" };

test("one-click unsubscribe is offered only when every RFC 8058 condition holds", () => {
  assert.deepEqual(oneClickUnsubscribe(good), { url: "https://news.example.com/u?t=abc", host: "news.example.com" });
  assert.equal(oneClickUnsubscribe({ ...good, listUnsubscribePost: "" }), null, "no one-click header");
  assert.equal(oneClickUnsubscribe({ ...good, authenticationResults: "dkim=fail" }), null, "not DKIM-signed");
  assert.equal(oneClickUnsubscribe({ ...good, listUnsubscribe: "<mailto:u@news.example>" }), null, "mailto only");
  assert.equal(oneClickUnsubscribe({ ...good, listUnsubscribe: "<http://news.example.com/u>" }), null, "not https");
});

test("never a host that could point the server at internal systems", () => {
  for (const bad of ["https://10.0.0.5/u", "https://localhost/u", "https://[::1]/u", "https://intranet/u", "https://svc.internal/u", "https://user:pw@news.example.com/u", "https://news.example.com:8443/u"])
    assert.equal(oneClickUnsubscribe({ ...good, listUnsubscribe: `<${bad}>` }), null, bad);
});
