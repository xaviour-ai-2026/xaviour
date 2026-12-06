/**
 * Ask v3 — retrieval planner + archive search tests. No Bedrock, no Gmail. Run: pnpm test:search
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { IndexedMessage } from "../pipeline/indexer";
import type { AdjudicationProvider, ProviderResult } from "../ai/adjudicator";
import { archiveSearch, lexicalSearch, queryTerms } from "./search";
import { classifyIntent, planSource } from "./resolve";
import { answerTopic, refineWithin } from "./answer";

const NOW = Date.parse("2026-08-19T12:00:00Z");
let n = 0;
const idx = (fromName: string, fromEmail: string, subject: string, receivedAt: string, sentByMe = false): IndexedMessage => ({ id: `m${++n}`, threadId: `t${n}`, fromName, fromEmail, subject, receivedAt, inInbox: true, unread: false, sentByMe, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [], category: "human" });
const index = [
  idx("noreply", "noreply@myaccount.energyservice.example", "REN Verification Code", "2026-07-31T09:00:00Z"),
  idx("Regional Energy Networks", "info@regionalenergy.example", "Your registration appointment", "2026-06-02T09:00:00Z"),
  idx("Hello Brightsmile", "hello@brightsmile.example", "Re: Follow-up: Parent consent form", "2026-07-22T09:00:00Z"),
  idx("N26", "support@n26.com", "Your card is on its way", "2026-08-10T09:00:00Z"),
  idx("Greenleaf Health", "orders@greenleafhealth.example", "Your order has shipped", "2026-08-15T09:00:00Z"),
  idx("Alex Hartley", "me@x.ie", "Re: REN", "2026-08-01T09:00:00Z", true),
];

test("planner: state questions never become mailbox searches; topic/acronym questions go to the archive; follow-ups stay on the object", () => {
  assert.equal(classifyIntent("What are my pending emails to review?", false).intent, "review");
  assert.equal(planSource("review", "What are my pending emails to review?", false), "xaviour_state");
  assert.equal(planSource("missed", "Anything important I missed?", false), "xaviour_state");
  assert.equal(classifyIntent("Check my emails for energy coming from REN.", false).intent, "topic");
  assert.equal(classifyIntent("Is there any email about energy?", false).intent, "topic");
  assert.equal(planSource("topic", "Is there any email about energy?", false), "topic_or_archive");
  assert.equal(planSource("state", "Did it resolve?", true), "current_object_followup");
  assert.equal(planSource("last_contact", "When was the last email from REN?", false), "person_or_org");
});

test("query terms: stopwords dropped, acronyms kept, plurals folded", () => {
  assert.deepEqual(queryTerms("Check my emails for energy coming from REN."), ["energy", "ren"]);
  assert.deepEqual(queryTerms("Is there any email about reservations?"), ["reservation"]);
});

test("lexical search: whole words only (no REN inside Parent), acronym of a sender name, subject + sender scored, my own mail excluded", () => {
  const hits = lexicalSearch(index, ["ren"], { now: NOW });
  assert.deepEqual(hits.map((h) => h.m.subject).sort(), ["REN Verification Code", "Your registration appointment"]);
  assert.match(hits.map((h) => h.why.join()).join(), /acronym of “Regional Energy Networks”/);
  assert.ok(!hits.some((h) => /Parent/.test(h.m.subject)));
  const imm = lexicalSearch(index, ["energy", "ren"], { now: NOW });
  assert.equal(imm[0]!.m.fromName, "Regional Energy Networks"); // sender name + domain + acronym beats subject-only
});

test("archive search: weak result stays weak (no substitution) and the answer says what was searched; expansion is one bounded call that only adds terms", async () => {
  const weak = await archiveSearch(index, "any email about parking fines?", { now: NOW });
  assert.equal(weak.confident, false); assert.equal(weak.bedrock, false);
  const a = answerTopic("any email about parking fines?", weak, "topic", NOW);
  assert.match(a.lead!, /couldn't find a confident match for “parking fine”/); assert.equal(a.grounding, "unknown"); assert.equal(a.suggest, "search_more");
  let calls = 0;
  const expand: AdjudicationProvider = { modelId: "stub", judge: async () => { throw new Error("unused"); }, complete: async (): Promise<ProviderResult> => { calls++; return { text: '["energy", "registration appointment", "REN"]', usage: { inputTokens: 50, outputTokens: 20 }, modelId: "stub" }; } };
  const r = await archiveSearch(index, "any email about the power people?", { now: NOW, expand, record: () => {} });
  assert.equal(calls, 1); assert.equal(r.bedrock, true);
  assert.equal(r.confident, false); // variants found candidates, but the user's own words didn't hit → reported as weak, offered "Search more broadly"
  assert.equal(r.hits[0]!.m.fromName, "Regional Energy Networks");
  // Variants surface candidates but cannot make a result confident on their own: "Zentrix Holdings" + generic variants → still weak.
  const generic: AdjudicationProvider = { modelId: "stub", judge: async () => { throw new Error("unused"); }, complete: async (): Promise<ProviderResult> => ({ text: '["Zentrix", "Inc", "Ltd", "holdings", "support"]', usage: { inputTokens: 40, outputTokens: 15 }, modelId: "stub" }) };
  const z = await archiveSearch([...index, idx("SKYLIFT AI PTE. LTD.", "billing@skylift.example", "Your receipt from SKYLIFT AI PTE. LTD.", "2026-08-09T09:00:00Z")], "When was the last email from Zentrix Holdings?", { now: NOW, expand: generic, record: () => {} });
  assert.equal(z.confident, false);
  const weakAns = answerTopic("power people", r, "last_contact", NOW);
  assert.match(weakAns.lead!, /^No direct match for “power people” — but related mail exists\./); assert.equal(weakAns.grounding, "inferred"); assert.equal(weakAns.objects?.[0]?.title, "Your registration appointment");
  const ok = answerTopic("ren", await archiveSearch(index, "last email from REN", { now: NOW }), "last_contact", NOW);
  assert.match(ok.lead!, /^The last one was /); assert.equal(ok.objects?.[0]?.kind, "message");
});

test("final polish: natural search phrasings route to the archive; assistant-voice lead shows ≤5 cards + See all; refinement filters within the last results", async () => {
  for (const q of ["Do you know about the REN emails?", "What about energy emails?", "REN emails?", "Show me the response to my energy query."]) assert.equal(classifyIntent(q, false).intent, "topic", q);
  assert.equal(classifyIntent("When was the last one?", false).intent, "last_contact");
  assert.equal(classifyIntent("Was there a verification code?", false).intent, "detail");
  const many = [...index, ...Array.from({ length: 8 }, (_, i) => idx("noreply", "noreply@myaccount.energyservice.example", "REN Verification Code", `2026-07-0${(i % 9) + 1}T09:00:00Z`))];
  const r = await archiveSearch(many, "Do you know about the REN emails?", { now: NOW });
  const a = answerTopic("REN emails", r, "topic", NOW);
  assert.match(a.lead!, /^I found the ren emails you meant — the best match is from Regional Energy Networks, /);
  assert.match(a.prose, /^The latest related one is “REN Verification Code” from myaccount\.energyservice\.example/);
  assert.ok((a.objects?.length ?? 0) <= 5); assert.equal(a.seeAll, true);
  const within = refineWithin(r.hits, ["verification", "code"], new Map());
  assert.ok(within.length >= 1); assert.equal(within[0]!.m.subject, "REN Verification Code");
  assert.equal(refineWithin(r.hits, ["parking"], new Map()).length, 0);
  const last = answerTopic("when was the last one?", r, "last_contact", NOW, "ren");
  assert.match(last.lead!, /^The last one was /);
});

test("retrieval-first: typos and prefixes match (northgte → Northgate, complain → complaint); partial coverage asks one informed question with both sides; diverse topic hits ask which one", async () => {
  const ix = [
    idx("Northgate Hospital", "info@northgatehospital.example", "Secure Email: Discharge Summary", "2026-05-01T09:00:00Z"),
    idx("Northgate Hospital", "claims@northgatehospital.example", "Re: Second escalation – insurer has not received claim", "2026-06-01T09:00:00Z"),
    idx("Hartley, Alexander", "me@amazon.com", "Formal Complaint – Breach of Written Payment Commitment", "2026-04-01T09:00:00Z"),
    ...index,
  ];
  const r = await archiveSearch(ix, "do you recall about a complain I did with northgte hospital?", { now: NOW });
  assert.deepEqual(r.terms, ["complain", "northgte", "hospital"]);
  assert.ok(r.hits[0]!.why.some((w) => /≈“northgte”/.test(w)), "fuzzy sender match");
  const a = answerTopic("q", r, "topic", NOW);
  assert.match(a.lead!, /^I see northgte hospital mail, but none of it mentions “complain”\./);
  assert.equal(a.choose, true); assert.ok((a.objects?.length ?? 0) >= 2);
  assert.ok(a.objects!.some((o) => /Formal Complaint/.test(o.title)), "the other side (complaint elsewhere) is offered");
  const vague = await archiveSearch([idx("Clinic A", "a@a.ie", "Appointment reminder", "2026-08-01T09:00:00Z"), idx("Clinic B", "b@b.ie", "Your appointment", "2026-07-20T09:00:00Z"), idx("Dentist C", "c@c.ie", "Appointment confirmed", "2026-07-10T09:00:00Z")], "any email about an appointment?", { now: NOW });
  assert.match(answerTopic("q", vague, "topic", NOW).lead!, /which one\?$/);
});

test("query distillation: anchors (entity/topic) vs clues (place/status/modality/generic) — Gmail gets 1–3 strong words, never the whole sentence", async () => {
  const { buildGmailQueries, distillQuery } = await import("./gmailSearch");
  const d = distillQuery("application for grant from energy Ireland/REN, maybe application completed");
  assert.equal(d.anchors[0], "grant"); assert.ok(d.anchors.length <= 3);
  assert.equal(d.object, "application");
  assert.ok(!d.anchors.includes("completed") && !d.anchors.includes("ireland") && !d.anchors.includes("maybe"));
  assert.ok(d.clues.includes("completed") || d.clues.includes("ren"));
  assert.ok(!d.anchors.some((a) => /\s/.test(a)), "Ireland/REN splits into separate words");
  assert.ok(d.clues.includes("ireland") && !d.anchors.includes("ireland"));
  const qs = buildGmailQueries("application for grant from energy Ireland/REN, maybe application completed");
  assert.equal(qs.find((x) => x.kind === "primary")?.q, "grant");
  assert.equal(qs.find((x) => x.kind === "object")?.q, "grant application");
  assert.ok(qs.every((x) => !/maybe|completed|might/.test(x.q)));
  const b = buildGmailQueries("do you remember a complaint I did with Northgate Hospital?");
  assert.equal(b.find((x) => x.kind === "anchors")?.q.split(" ").sort().join(" "), "complaint hospital northgate");
  assert.equal(b.find((x) => x.kind === "primary")?.q, "northgate");
  assert.equal(b.find((x) => x.kind === "mine")?.q, "from:me northgate");
  assert.deepEqual(buildGmailQueries("REN emails?").map((x) => x.q), ["ren"]);
  assert.deepEqual(buildGmailQueries("???"), []);
});
