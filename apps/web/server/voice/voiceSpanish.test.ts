/**
 * Spanish voice: Spanish questions take the same deterministic routes as their English twins
 * (accent-insensitive), and the spoken replies are Spanish inside a Spanish request scope. Pure.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Snapshot } from "../pipeline/store";
import type { CalendarEvent } from "../google/calendar";
import { runWithLocale } from "../i18n/context";
import { classifyDayQuestion, answerDayQuestion, type DayQuestion } from "./dayAnswers";
import { classifyTurn } from "./turnClass";
import { voiceIntent } from "./intent";

const es = <T>(fn: () => T): T => runWithLocale({ language: "es", locale: "es-ES" }, fn);
const flat = (segs: { value: string }[]) => segs.map((s) => s.value).join(" ");

test("Spanish day questions route like their English twins", () => {
  const twins: [string, string, DayQuestion][] = [
    ["¿Qué tengo mañana?", "What matters tomorrow?", "tomorrow"],
    ["¿Cómo pinta mañana?", "How does tomorrow look", "tomorrow"],
    ["¿Qué tengo hoy?", "What matters today?", "today"],
    ["¿Qué importa?", "what matters", "today"],
    ["¿Qué necesita mi atención?", "what needs my attention", "today"],
    ["¿Qué estoy esperando?", "What am I waiting on?", "waiting"],
    ["¿Quién me debe una respuesta?", "who owes me a reply", "waiting"],
    ["¿Qué tengo que decidir?", "What needs my decision?", "decisions"],
    ["¿Hay decisiones para mí?", "any decisions for me", "decisions"],
    ["¿Qué ha cambiado?", "What changed?", "changed"],
    ["¿Algo nuevo?", "anything new", "changed"],
    ["¿Qué me he perdido?", "what did I miss", "changed"],
    ["Resúmeme el día", "Summarize my day", "summary"],
    ["Ponme al día", "catch me up", "summary"],
    ["¿Qué puedo ignorar?", "What can I ignore?", "ignore"],
    ["¿Qué es seguro ordenar?", "what's safe to tidy", "ignore"],
  ];
  for (const [spanish, english, expected] of twins) {
    assert.equal(classifyDayQuestion(english), expected, english);
    assert.equal(classifyDayQuestion(spanish), expected, spanish);
  }
  for (const q of ["¿Qué dijo Laura sobre la presentación?", "Redacta una respuesta para Rea", "Cuéntame de Nordwind"]) {
    assert.equal(classifyDayQuestion(q), null, q);
  }
});

test("Spanish matching is accent- and case-insensitive; 'esta mañana' is not tomorrow", () => {
  for (const q of ["que tengo manana", "QUÉ TENGO MAÑANA", "¿Qué tengo mañana?", "Que tengo mañana."]) {
    assert.equal(classifyDayQuestion(q), "tomorrow", q);
  }
  assert.equal(classifyDayQuestion("¿Qué tengo esta mañana?"), "today");
  assert.equal(classifyDayQuestion("¿que ha cambiado esta manana?"), "changed");
});

test("Spanish small talk, mic tests and fragments never reach the mailbox", () => {
  for (const q of ["¿Me oyes?", "Probando, probando.", "¿Se oye?", "uno, dos, tres"]) assert.equal(classifyTurn(q).kind, "noise", q);
  for (const q of ["Hola", "Hola Xaviour", "Buenos días", "Gracias", "Muchas gracias", "¿Qué tal?", "¿Cómo estás?", "Adiós", "Perdón", "¿Quién eres?", "¿Qué puedes hacer?"]) {
    assert.equal(classifyTurn(q).kind, "conversational", q);
  }
  for (const q of ["¿Nordwind?", "la factura", "¿Qué?"]) assert.equal(classifyTurn(q).kind, "ambiguous", q);
  for (const q of ["¿Qué tengo mañana?", "¿Qué estoy esperando?", "¿Qué dijo Laura sobre la presentación?", "Hola, ¿qué tengo hoy?", "gracias, ¿qué sigue?"]) {
    assert.equal(classifyTurn(q).kind, "request", q);
  }
});

test("Spanish intents map onto the same capabilities as English", () => {
  const twins: [string, string, ReturnType<typeof voiceIntent>][] = [
    ["Redacta una respuesta", "draft a reply", "draft"],
    ["Hazme un borrador", "make a draft", "draft"],
    ["Respóndeles", "reply to them", "draft"],
    ["Dales hasta mañana", "give them until tomorrow", "hold"],
    ["Déjalo conmigo", "leave it with me", "hold"],
    ["Todavía no", "not yet", "hold"],
    ["¿Qué me he perdido?", "what did I miss", "brief"],
    ["Resérvame un vuelo a Berlín", "book me a flight to Berlin", "unclear"],
  ];
  for (const [spanish, english, expected] of twins) {
    assert.equal(voiceIntent(english), expected, english);
    assert.equal(voiceIntent(spanish), expected, spanish);
  }
  assert.notEqual(voiceIntent("Déjalo conmigo"), "draft");
});

const snapshot = {
  summary: { messagesUnderstood: 412, handledQuietly: 27, agentStatus: "" },
  decisions: [
    { state: "pending", person: { name: "Rea Halden" }, kicker: "cierra mañana", headline: "Cedar Dental cierra mañana", chip: { tone: "calm", label: "cierra mañana" } },
    { state: "pending", person: { name: "Ignacio" }, kicker: "reembolso", headline: "Reembolso de 214 €", chip: { tone: "calm", label: "sin prisa" } },
  ],
  waiting: [
    { direction: "owed_to_you", state: "watching", aging: "overdue", counterpart: { name: "Jonas Weber" }, subject: "Kestrel contract" },
    { direction: "you_owe", state: "watching", aging: "calm", counterpart: { name: "Laura" }, subject: "Deck" },
  ],
  review: [{}, {}, {}],
  tidy: { safeToTidy: 184, categories: [{ label: "Promociones", count: 120 }, { label: "Boletines", count: 64 }] },
  signals: [{ kind: "flight", title: "Ryanair W5KHSG" }],
  calendar: { items: [{ timeLabel: "11:30", title: "Partner sync" }] },
} as unknown as Snapshot;

test("day answers are Spanish in a Spanish request, English outside it; data stays as-is", () => {
  const tomorrow: CalendarEvent[] = [{ id: "e", title: "Flight to Madrid", start: "2026-09-26T07:00:00.000Z", end: "2026-09-26T09:00:00.000Z", allDay: false, location: "", attendeeCount: 0, description: "" }];
  es(() => {
    assert.match(flat(answerDayQuestion("tomorrow", { snapshot, tomorrowEvents: tomorrow, tz: "Europe/Dublin" })),
      /Mañana tienes 1 evento: 08:00 Flight to Madrid\. Antes de eso, 1 decisión: Rea Halden — Cedar Dental cierra mañana\. Viajes y reservas: Ryanair W5KHSG\. Todavía te deben 1 respuesta\./);
    assert.match(flat(answerDayQuestion("today", { snapshot })), /^2 cosas requieren tu atención: Rea Halden — .* e Ignacio — Reembolso de 214 € \(sin prisa\)\. Calendario: 11:30 Partner sync\. En vivo: Ryanair W5KHSG\. 1 asunto a la espera de otros\. 27 gestionados en silencio\.$/);
    assert.match(flat(answerDayQuestion("waiting", { snapshot })), /1 asunto pendiente: Jonas Weber sobre Kestrel contract \(con retraso\)\. Y debes 1 respuesta\./);
    assert.match(flat(answerDayQuestion("decisions", { snapshot })), /2 decisiones: .*Cada una espera tu confirmación\./);
    assert.match(flat(answerDayQuestion("changed", { snapshot })), /412 mensajes comprendidos, 27 gestionados en silencio\. 2 novedades requieren tu atención: Rea Halden e Ignacio\./);
    assert.match(flat(answerDayQuestion("summary", { snapshot })), /2 decisiones, 1 asunto pendiente, 3 elementos por revisar\. Calendario: 11:30 Partner sync\. Primero: Rea Halden/);
    assert.match(flat(answerDayQuestion("ignore", { snapshot })), /184 mensajes se pueden ordenar con seguridad: 120 promociones y 64 boletines\. Nada se mueve hasta que lo apruebes\./);
    const empty = { ...snapshot, decisions: [], waiting: [], signals: [], review: [], calendar: { items: [] }, tidy: { safeToTidy: 0, categories: [] } } as unknown as Snapshot;
    assert.match(flat(answerDayQuestion("today", { snapshot: empty })), /Hoy no hay nada pendiente para ti\./);
    assert.match(flat(answerDayQuestion("waiting", { snapshot: empty })), /No estás esperando a nadie\. Todos los asuntos están cerrados\./);
  });
  // Outside any request scope the same answer is English, byte for byte as before.
  assert.match(flat(answerDayQuestion("waiting", { snapshot })), /^1 open loop: Jonas Weber on Kestrel contract \(overdue\)\. And 1 reply owed by you\.$/);
});

test("a Spanish question answered in a Spanish request gives the same route and a Spanish reply", () => {
  es(() => {
    const q = classifyDayQuestion("¿Qué estoy esperando?");
    assert.equal(q, classifyDayQuestion("What am I waiting on?"));
    assert.match(flat(answerDayQuestion(q!, { snapshot })), /^1 asunto pendiente:/);
  });
});

test("turn replies are Spanish in a Spanish request, whichever language was spoken", () => {
  es(() => {
    assert.equal(classifyTurn("Hola").reply, "Hola. ¿Qué quieres saber?");
    assert.equal(classifyTurn("Gracias").reply, "De nada. ¿Algo más?");
    assert.equal(classifyTurn("thanks").reply, "De nada. ¿Algo más?");
    assert.equal(classifyTurn("¿Me oyes?").reply, "Te escucho. ¿En qué te puedo ayudar?");
    assert.equal(classifyTurn("¿Nordwind?").reply, "¿Qué quieres saber sobre “Nordwind”?");
    assert.equal(classifyTurn("¿Qué?").reply, "¿Qué quieres saber?");
    assert.match(classifyTurn("¿Quién eres?").reply!, /^Soy Xaviour\./);
    assert.equal(classifyTurn("").reply, "No pude entenderte. ¿Puedes repetirlo?");
  });
  assert.equal(classifyTurn("Hola").reply, "Hi. What would you like to know?");
  assert.equal(classifyTurn("Nordwind?").reply, "What would you like to know about “Nordwind”?");
});
