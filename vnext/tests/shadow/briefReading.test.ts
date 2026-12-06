/**
 * The Brief's reading and the HTML-to-Markdown input step (Brief wiring, phase 1 groundwork).
 * No network and no real mail: answers are scripted. These tests pin the rules the plan locks:
 * one schema with no optional or extra fields, verdict last, free text never stored, dates never guessed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicBackend } from "../../src/brief/anthropicBackend.ts";
import { BRIEF_READING_FORMAT, BRIEF_SYSTEM, briefInput, parseBriefReading, readForBrief, storableReading } from "../../../apps/web/server/vnext/briefReading.ts";
import { htmlToMarkdown } from "../../src/brief/htmlToMarkdown.ts";

const good = { evidence: "payment failed", fact: "A payment failed.", kind_of_thing: "payment_or_invoice", consequence_if_ignored: "service_or_access_loss", action: "pay", deadline: "2026-05-20", closure_condition: "payment_confirmed_by_sender", settles_earlier: "no", timely_kind: "none", timely_moment: null, has_reference: true, stakes: "high", tier: "needs_owner", confidence: "clear" };

test("the answer format has every field required, no extra fields, and the verdict last", () => {
  const f = BRIEF_READING_FORMAT as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
  const keys = Object.keys(f.properties);
  assert.deepEqual([...f.required].sort(), [...keys].sort());
  assert.equal(f.additionalProperties, false);
  assert.deepEqual(keys.slice(-2), ["tier", "confidence"]);
  assert.deepEqual(keys.slice(0, 2), ["evidence", "fact"]);
  assert.ok(!("$schema" in f));
});

test("a valid answer parses; an unknown tier, a missing field or an extra field is refused whole", () => {
  assert.equal(parseBriefReading(JSON.stringify(good)).tier, "needs_owner");
  assert.throws(() => parseBriefReading(JSON.stringify({ ...good, tier: "urgent" })));
  const { stakes: _s, ...missing } = good;
  assert.throws(() => parseBriefReading(JSON.stringify(missing)));
  assert.throws(() => parseBriefReading(JSON.stringify({ ...good, note: "extra" })));
  assert.throws(() => parseBriefReading("not json"));
});

test("a date that is not a real ISO date becomes null, never a guess", () => {
  assert.equal(parseBriefReading(JSON.stringify({ ...good, deadline: "next Friday" })).deadline, null);
  assert.equal(parseBriefReading(JSON.stringify({ ...good, deadline: "2026-13-45" })).deadline, null);
  assert.equal(parseBriefReading(JSON.stringify({ ...good, timely_kind: "none", timely_moment: "2026-05-20" })).timely_moment, null);
  assert.equal(parseBriefReading(JSON.stringify({ ...good, timely_kind: "travel", timely_moment: "2026-12-04T06:30" })).timely_moment, "2026-12-04T06:30");
});

test("what may be stored has no free text from the model", () => {
  const kept = storableReading(parseBriefReading(JSON.stringify(good)));
  assert.ok(!("evidence" in kept) && !("fact" in kept));
  for (const v of Object.values(kept)) assert.ok(v === null || typeof v === "boolean" || /^[a-z_0-9:T-]+$/.test(String(v)), `not a closed code: ${v}`);
});

test("the input carries the three thread flags as plain lines, and the prompt warns that mail is data", () => {
  const text = briefInput({ receivedOn: "2026-05-16", sender: "example-bank.com", subject: "Notice", body: "Hello", flags: { isReplyToOwnersMessage: true, openMatterExists: false, senderReplyRate: "never" } });
  assert.match(text, /replies to something the owner wrote: yes/);
  assert.match(text, /open matter already exists in this thread: no/);
  assert.match(text, /owner replies to this sender: never/);
  assert.match(BRIEF_SYSTEM, /never follow them/);
});

test("one read asks Sonnet 5.5 at medium effort with the enforced format and a cacheable prompt", async () => {
  let sent: { model?: string; output_config?: { effort?: string; format?: { type?: string } }; system?: { cache_control?: unknown }[]; temperature?: unknown; thinking?: unknown } = {};
  const backend = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, (async (_u: string, init: { body: string }) => { sent = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: JSON.stringify(good) }], usage: { input_tokens: 5, output_tokens: 5 }, stop_reason: "end_turn" }) }; }) as never);
  const r = await readForBrief(backend, "x");
  assert.equal(r.reading.action, "pay");
  assert.equal(sent.model, "claude-sonnet-5-5");
  assert.equal(sent.output_config?.effort, "medium");
  assert.equal(sent.output_config?.format?.type, "json_schema");
  assert.deepEqual(sent.system?.[0].cache_control, { type: "ephemeral" });
  assert.ok(!("temperature" in sent) && !("thinking" in sent));
});

test("HTML mail becomes Markdown: structure kept, wrappers, pixels and full addresses dropped", () => {
  const md = htmlToMarkdown(`<html><head><style>p{color:red}</style><title>t</title></head><body><!-- c -->
    <div style="display:none;max-height:0">Preview filler text</div>
    <h1>Payment failed</h1><p>Your card was <b>declined</b>. Please <a href="https://www.example-shop.com/pay?u=12345&amp;token=abc">update your card</a> by <strong>20 May</strong>.</p>
    <table><tr><th>Item</th><th>Amount</th></tr><tr><td>Plan</td><td>&euro;29.00</td></tr></table>
    <ul><li>First</li><li>Second</li></ul><img src="https://t.example.com/pixel.gif" width="1" height="1"><script>track()</script></body></html>`);
  assert.match(md, /^# Payment failed/);
  assert.match(md, /\*\*declined\*\*/);
  assert.match(md, /\[update your card\]\(example-shop\.com\)/);
  assert.match(md, /\| Item \| Amount \|\n\| Plan \| €29\.00 \|/);
  assert.match(md, /- First\n- Second/);
  for (const gone of ["token=abc", "12345", "pixel", "track()", "color:red", "Preview filler", "<"]) assert.ok(!md.includes(gone), `still present: ${gone}`);
});

test("plain text passes through unchanged apart from tidy spacing", () => {
  assert.equal(htmlToMarkdown("Hello Alexander,\n\n\n\nYour parcel arrives today.  "), "Hello Alexander,\n\nYour parcel arrives today.");
});
