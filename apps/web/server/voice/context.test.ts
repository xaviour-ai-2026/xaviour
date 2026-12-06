/**
 * Voice context: what the phone was showing, parsed strictly and used only to prefer
 * the situation in focus. Pure: no Gmail, no OpenAI.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVoiceContext } from "./context";
import { pickThreadNeedingReply } from "../mobile/moments";
import type { NormalizedMessage } from "../types";

test("parses known keys with a safe charset and ignores everything else", () => {
  assert.deepEqual(parseVoiceContext("screen=today;situation=d-18f3abc;signal=flight"), {
    screen: "today", situationId: "d-18f3abc", focusMessageId: "18f3abc", signal: "flight",
  });
  assert.deepEqual(parseVoiceContext("screen=Home"), { screen: "home" });
  assert.deepEqual(parseVoiceContext("situation=act-lease"), { situationId: "act-lease" }, "only d-<id> cards name a message");
  assert.deepEqual(parseVoiceContext("evil=<script>;screen=today;situation=../../x"), { screen: "today" });
  assert.deepEqual(parseVoiceContext(null), {});
  assert.deepEqual(parseVoiceContext("x".repeat(300)), {}, "bounded length");
});

const daysAgo = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
function msg(id: string, threadId: string, from: string, name: string, receivedAt: string): NormalizedMessage {
  return {
    id, threadId, from: { name, email: from }, to: ["me@example.com"], subject: `Question about ${threadId}`,
    snippet: "", bodyText: "Could you let me know when you can? Thanks.", receivedAt, labelIds: ["INBOX", "UNREAD"],
    hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: false,
  };
}

test("the focused thread is preferred when it still needs a reply; unknown ids change nothing", () => {
  const newer = msg("m-new", "t-new", "olivia.brennan@partner.example", "Olivia Brennan", daysAgo(1));
  const older = msg("m-old", "t-old", "sean.kelly@client.example", "Sean Kelly", daysAgo(2));
  const messages = [newer, older];
  const plain = pickThreadNeedingReply(messages, Date.now());
  assert.ok(plain, "fixture threads are eligible");
  assert.equal(plain!.latest.id, "m-new", "newest first by default");
  const focused = pickThreadNeedingReply(messages, Date.now(), "m-old");
  assert.equal(focused!.latest.id, "m-old", "the situation in focus wins");
  const unknown = pickThreadNeedingReply(messages, Date.now(), "not-mine");
  assert.equal(unknown!.latest.id, "m-new", "an id outside this account's mail is ignored");
});
