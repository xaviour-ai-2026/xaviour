/**
 * Turn classification: only a request may reach the mailbox. Pure.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyTurn } from "./turnClass";

test("noise: mic tests, fillers and empty transcripts never become a request", () => {
  for (const q of ["Hey, testing, testing.", "Okay, testing, testing.", "test test", "Testing.", "mic check",
                   "Can you hear me?", "is this thing on", "one two three", "um", "uh, so, yeah", "", "   "]) {
    const c = classifyTurn(q);
    assert.equal(c.kind, "noise", JSON.stringify(q));
    assert.ok(c.reply && c.reply.length < 80, q);
  }
  assert.equal(classifyTurn("testing testing").reply, "I can hear you. What would you like me to help with?");
});

test("conversational: social and meta talk gets a short natural reply", () => {
  for (const q of ["Hello?", "hey", "Hi Xaviour", "good morning", "what's up", "Thanks.", "thank you", "okay great",
                   "how are you", "how are you today", "who are you", "what can you do", "what can you do for me",
                   "bye", "never mind", "sorry"]) {
    const c = classifyTurn(q);
    assert.equal(c.kind, "conversational", q);
    assert.ok(c.reply, q);
  }
  assert.match(classifyTurn("thanks").reply!, /welcome/);
  assert.match(classifyTurn("what can you do").reply!, /Xaviour/);
});

test("ambiguous: a bare topic gets one clarification, not a mailbox search", () => {
  for (const q of ["Nordwind?", "Laura", "the deck", "Cedar Dental", "what?", "about the invoice"]) {
    const c = classifyTurn(q);
    assert.equal(c.kind, "ambiguous", q);
    assert.ok(c.reply && /\?$/.test(c.reply), q);
  }
  // The topic is read back exactly as heard: casing and every word kept.
  assert.equal(classifyTurn("Nordwind?").reply, "What would you like to know about “Nordwind”?");
  assert.equal(classifyTurn("the deck").reply, "What would you like to know about “the deck”?");
  assert.equal(classifyTurn("Cedar Dental.").reply, "What would you like to know about “Cedar Dental”?");
});

test("request: anything with an ask shape goes to routing, and every day question always does", () => {
  for (const q of ["What matters tomorrow?", "what matters", "what am I waiting on", "any decisions for me",
                   "what can I ignore", "What did Laura say about the deck?", "draft a reply to Rea",
                   "tell me about Nordwind", "anything from the bank", "did Steven send the statement",
                   "hey, what did Laura say about the deck", "testing the new deck with Rea", "show me Laura's mail",
                   "remind me about the invoice", "is the Cedar Dental thing done", "thanks, what's next"]) {
    assert.equal(classifyTurn(q).kind, "request", q);
  }
});
