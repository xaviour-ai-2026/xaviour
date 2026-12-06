/**
 * Ask Xaviour in Spanish — the deterministic answer builders read the request's
 * language (AsyncLocalStorage) and reply in Spanish, while email data inside the
 * answer (subjects, names, headlines) stays exactly as it arrived. Outside a
 * request the same builders still answer in English.
 * Run: pnpm test:askes
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Decision, WaitingItem } from "@xaviour/core/schemas";
import { runWithLocale } from "../i18n/context";
import { answerTopic, answerUnanswered, answerWaiting } from "./answer";
import { actionFor } from "./ask";
import type { AskFacts } from "./context";
import { describeSchedule } from "./schedule";

const NOW = Date.parse("2026-08-19T12:00:00Z");
const es = <T>(fn: () => T): T => runWithLocale({ language: "es", locale: "es-ES" }, fn);
const facts = (over: Partial<AskFacts>): AskFacts => ({ waiting: [], decisions: [], threads: [], mySent: [], calendar: [], sources: [], bodiesFetched: 0, waitingLabels: new Map(), ...over });
const waiting: WaitingItem[] = [{
  waitingId: "w1", direction: "owed_to_you", state: "watching", aging: "warming", counterpart: { personId: "p-sav", name: "Harrowby Property", role: "", initials: "SP" },
  subject: "Contractor visit", narrative: "Harrowby said their contractor would contact you.", waitingSince: "2026-08-14T09:00:00Z",
  nextStep: { at: "2026-08-21T09:00:00Z", description: "Review if still silent" }, softReview: { at: "2026-08-21T09:00:00Z", days: 7, due: false }, draftedNudge: "",
  sourceRef: { providerMessageId: "m-sav", providerConversationId: "t-sav", sender: "info@harrowby.example", receivedAt: "2026-08-14T09:00:00Z" },
}];
const decision = (p: Partial<Decision> & { decisionId: string; sender: string; name: string }): Decision => ({
  state: "pending", person: { personId: `p-${p.sender}`, name: p.name, role: "", initials: "X" }, urgency: "", kicker: "", headline: p.headline ?? "Payment failed", narrative: "KOBU said the payment failed.", workSteps: [],
  recommendedAction: { title: "Reply", buttonLabel: "Reply", outcome: "" }, alternatives: [], nextUp: "", confidence: 80, reasons: [], evidenceExcerpt: "",
  sourceRef: { providerMessageId: `m-${p.sender}`, providerConversationId: `t-${p.sender}`, sender: p.sender, receivedAt: "2026-08-16T09:00:00Z" }, ...p,
});

test("waiting answer in Spanish: Xaviour's words translated, the subject and name untouched", () => {
  const f = facts({ target: { label: "Harrowby", emails: ["info@harrowby.example"], matchedBy: "sender" }, waiting });
  const a = es(() => answerWaiting(f, NOW));
  assert.equal(a.lead, "Harrowby Property te debe la próxima novedad.");
  assert.match(a.prose, /^Harrowby Property — “Contractor visit”: /);
  assert.match(a.prose, /No se indicó ningún plazo\. Esperando desde hace 5 días\.$/);
  assert.deepEqual(a.objects?.[0]?.meta, ["desde 14 ago", "esperando desde hace 5 días", "sin plazo indicado"]);
  // Same builder outside a request: English, byte-for-byte as before.
  assert.equal(answerWaiting(f, NOW).lead, "Harrowby Property owes you the next update.");
});

test("unanswered answer in Spanish keeps names and headlines as data", () => {
  const ds = [decision({ decisionId: "d-1", sender: "a@x.ie", name: "Ann Lee", replyDisposition: { disposition: "reply_needed", why: ["They ask a direct question."] } }), decision({ decisionId: "d-3", sender: "c@x.ie", name: "Cal Dee", replyDisposition: { disposition: "uncertain", why: [] } })];
  const a = es(() => answerUnanswered(facts({ decisions: ds }), NOW));
  assert.equal(a.lead, "Una persona necesita una respuesta, 1 posiblemente.");
  assert.match(a.prose, /^• Ann Lee — Payment failed, hace 3 días\n/);
  assert.match(a.prose, /Posiblemente \(no hay pruebas suficientes en ningún sentido — tú decides\):\n• Cal Dee/);
  assert.deepEqual(a.objects?.map((o) => o.meta?.[0]), ["necesita respuesta", "posiblemente"]);
});

test("search miss, action labels and the calendar card follow the request language", () => {
  const miss = es(() => answerTopic("any email about Northgate?", { terms: ["northgate"], variantsTried: ["northgate"], hits: [], confident: false, scanned: 1234, fields: ["sender", "subject"] }, "topic", NOW));
  assert.equal(miss.lead, "Todavía no encuentro una coincidencia fiable para “northgate”.");
  assert.match(miss.prose, /^He buscado en 1234 mensajes indexados/);
  assert.equal(es(() => actionFor("create_event", {})).label, "Confirmar y añadir al calendario");
  assert.equal(actionFor("create_event", {}).label, "Confirm & add to calendar");
  const card = es(() => describeSchedule({ summary: "Team sync", start: "", end: "", attendees: ["amara@x.ie"], whenLabel: "Jueves 3 de septiembre, 10:00–10:30" }));
  assert.equal(card.detail, "Team sync · Jueves 3 de septiembre, 10:00–10:30 · invitar a amara@x.ie");
  assert.equal(card.prose, "“Team sync” — Jueves 3 de septiembre, 10:00–10:30, con invitación a amara@x.ie. No habrá nada en tu calendario hasta que confirmes.");
});
