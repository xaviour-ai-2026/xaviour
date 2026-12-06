/**
 * Voice answers for the everyday questions, built from the account's OWN snapshot — the same
 * Today / Waiting / Review / Tidy / Live Now / Calendar state the Orbit shows — instead of the
 * single-thread Moment picker or a generic refusal. Deterministic and cheap: no model call.
 * Anything not recognised here goes to the Ask pipeline (people, threads, topics).
 *
 * Every answer is a short spoken paragraph: the count first, then the two or three most
 * useful specifics by name, never the whole list. Nothing here executes anything.
 */
import type { Snapshot } from "../pipeline/store";
import type { NarrativeSegmentDTO } from "../mobile/moments";
import type { CalendarEvent } from "../google/calendar";
import { appTimezone } from "../time/appTimezone";
import { tr, currentLanguage, currentDateLocale } from "../i18n/context";
import { fold } from "./normalize";

export type DayQuestion = "today" | "tomorrow" | "waiting" | "decisions" | "changed" | "summary" | "ignore";

const RE: Record<DayQuestion, RegExp> = {
  tomorrow: /\b(what('s| is| does)? (matters?|important|on|coming|happening|up|look like)[^.?]* tomorrow|tomorrow('s)? (plan|schedule|day|meetings|look)|how does tomorrow look|(anything|what) (for|about) tomorrow)\b/i,
  today: /\b(what('s| is| does)? (matters?|important|on|coming|happening|up)[^.?]* (today|now|this morning|this afternoon|right now)|what matters\??$|today('s)? (plan|schedule|day|meetings)|how does today look|what do i need to (do|know)( today| now)?|what needs me|what needs my attention)\b/i,
  waiting: /\b(what am i waiting (on|for)|who (am i waiting on|owes me|hasn'?t (replied|responded|come back))|(open|my) loops|anything (i'?m|i am) waiting (on|for)|what('s| is) (outstanding|pending) (from|with) (others|people|them))\b/i,
  decisions: /\b(what needs (my|a) (decision|call|approval|judgement|judgment)|what (decisions?|calls?) (do i|must i|should i) (make|take)|(any|what) decisions?( for me)?|what('s| is) (my call|up to me)|what (should|do) i decide)\b/i,
  changed: /\b(what('s| has| is)? (changed|new|different)( since| today| this morning| lately)?|anything new|any updates?|what (did i miss|have i missed)|what happened (while i was away|since))\b/i,
  summary: /\b(summari[sz]e (my |the )?(day|morning|inbox|mail|week)|(give me|i want|can i have) (a |the )?(summary|overview|rundown|brief)( of (my|the) day)?|brief me|catch me up|how('s| is) (my|the) (day|inbox|mail)( looking)?|where do (i|things) stand)\b/i,
  ignore: /\b(what can i (ignore|skip|leave|archive|tidy|clean( up)?)|what('s| is) (safe to (ignore|tidy|archive|clean)|noise|junk)|(anything|what) (i can|to) ignore|what doesn'?t (matter|need me)|what (should|can) i (not bother with|let go))\b/i,
};

/**
 * Spanish twins, tested against the folded transcript (lowercase, no accents: "mañana" → "manana").
 * "esta mañana" / "la mañana" mean "this morning", so they are excluded from tomorrow.
 */
const TOMORROW_ES = String.raw`(?<!\b(esta|la) )manana`;
const ES: Record<DayQuestion, RegExp> = {
  tomorrow: new RegExp(String.raw`\b(que (tengo|hay|importa|es importante|pasa|me espera|toca)\b[^.?]* ${TOMORROW_ES}|(agenda|plan|calendario|reuniones|dia) (de|para) ${TOMORROW_ES}|como (se ve|pinta|viene|luce) (el dia de )?${TOMORROW_ES}|(algo|que) (para|de) ${TOMORROW_ES})\b`, "i"),
  today: /\b(que (tengo|hay|importa|es importante|pasa|me espera|toca)\b[^.?]* (hoy|ahora|esta manana|esta tarde|ahora mismo)|^que (importa|es lo importante)$|(agenda|plan|calendario|reuniones) (de|para) hoy|como (se ve|pinta|viene|luce) (el dia de )?hoy|que (necesita|requiere) (mi )?atencion|que (tengo|necesito) que (hacer|saber)( hoy| ahora)?|que es lo (importante|urgente))\b/i,
  waiting: /\b((que|a quien|de quien|que respuestas?) (estoy|sigo) esperando|quien (me debe|no me ha (respondido|contestado))|(algo|alguien) (que|a quien) (este|estoy) esperando|que (tengo )?pendiente de (otros|los demas))\b/i,
  decisions: /\b(que (tengo|debo|necesito|hay) que (decidir|aprobar)|que (debo|necesito) (decidir|aprobar)|(que|hay|alguna|algunas) decisi(on|ones)( pendientes?| que tomar| para mi)?|que (necesita|requiere) (mi|una) (decision|aprobacion)|que depende de mi)\b/i,
  changed: /\b(que (ha cambiado|cambio|cambios hay|hay de nuevo|es nuevo)|(algo|hay algo) nuevo|novedad(es)?|que me (perdi|he perdido)|que (paso|ha pasado) (mientras|desde))\b/i,
  summary: /\b(resum(eme|e|ir|ime|ame) (mi |el |la )?(dia|manana|bandeja|correo|semana)|(dame|hazme|quiero|me das|me haces) (un |el )?(resumen|repaso|panorama)|ponme al dia|como (va|esta|viene) (mi|el|la) (dia|bandeja|correo)|en que punto estoy|informame)\b/i,
  ignore: /\b(que (puedo|podria|se puede) (ignorar|saltarme|saltar|dejar pasar|archivar|ordenar|limpiar)|que es (seguro|ruido|basura|spam)|(algo|que) (que )?(pueda|puedo) ignorar|que no (importa|me necesita|necesita mi atencion)|que (deberia|puedo) dejar de lado)\b/i,
};

export function classifyDayQuestion(text: string): DayQuestion | null {
  const t = text.trim().replace(/[.!]+$/, "");
  const f = fold(text);
  // Order matters: "what matters tomorrow" must not fall into "today"; "what changed" before summary.
  for (const q of ["tomorrow", "waiting", "decisions", "ignore", "changed", "summary", "today"] as DayQuestion[]) {
    if (RE[q].test(t) || ES[q].test(f)) return q;
  }
  return null;
}

const text = (value: string): NarrativeSegmentDTO => ({ kind: "text", value });
const em = (value: string): NarrativeSegmentDTO => ({ kind: "emphasis", value });
// English keeps en-GB times (tests read "08:00"); other languages use the request's date locale.
const timeOf = (e: CalendarEvent, tz: string) => e.allDay ? tr().voice.day.allDay : new Date(e.start).toLocaleTimeString(currentLanguage() === "en" ? "en-GB" : currentDateLocale(), { hour: "2-digit", minute: "2-digit", timeZone: tz });

export interface DayAnswerInput {
  snapshot: Snapshot;
  /** Tomorrow's calendar, fetched only for the tomorrow question. */
  tomorrowEvents?: CalendarEvent[];
  now?: number;
  tz?: string;
}

/** The spoken answer, or null when the snapshot cannot support the question. */
export function answerDayQuestion(q: DayQuestion, inp: DayAnswerInput): NarrativeSegmentDTO[] {
  const s = inp.snapshot;
  const tz = inp.tz ?? appTimezone();
  const pending = s.decisions.filter((d) => d.state === "pending");
  const waiting = s.waiting.filter((w) => w.state !== "resolved");
  const owed = waiting.filter((w) => w.direction === "you_owe");
  const theirs = waiting.filter((w) => !owed.includes(w));
  const signals = s.signals;
  const v = tr().voice;
  const say = v.day;
  const list = v.list;
  switch (q) {
    case "today": {
      const parts: NarrativeSegmentDTO[] = [];
      if (pending.length === 0 && waiting.length === 0 && signals.length === 0 && s.calendar.items.length === 0) {
        return [em(say.today.nothing), text(say.today.nothingDetail(s.summary.handledQuietly, s.review.length))];
      }
      if (pending.length > 0) parts.push(em(say.today.needYou(pending.length)), text(list(pending.slice(0, 3).map((d) => `${d.person.name} — ${d.headline}${d.chip?.label ? ` (${d.chip.label})` : ""}`)) + "."));
      if (s.calendar.items.length > 0) parts.push(text(say.today.calendar(list(s.calendar.items.slice(0, 3).map((i) => `${i.timeLabel} ${i.title}`)))));
      if (signals.length > 0) parts.push(text(say.today.liveNow(list(signals.slice(0, 2).map((g) => g.title)))));
      if (theirs.length > 0) parts.push(text(say.today.othersOwe(theirs.length)));
      parts.push(text(say.today.handledQuietly(s.summary.handledQuietly)));
      return parts;
    }
    case "tomorrow": {
      const parts: NarrativeSegmentDTO[] = [];
      const ev = inp.tomorrowEvents ?? [];
      if (ev.length > 0) parts.push(em(say.tomorrow.events(ev.length)), text(list(ev.slice(0, 3).map((e) => `${timeOf(e, tz)} ${e.title}`)) + "."));
      else parts.push(em(say.tomorrow.clear));
      // Spanish alternatives match chip labels / kickers written in Spanish; English is unchanged.
      const soon = pending.filter((d) => d.chip?.tone === "now" || d.chip?.tone === "soon" || /tomorrow|today|closes|deadline|by |ma[ñn]ana|hoy|cierra|vence|plazo/i.test(`${d.chip?.label ?? ""} ${d.kicker}`));
      if (soon.length > 0) parts.push(text(say.tomorrow.beforeThen(soon.length, list(soon.slice(0, 3).map((d) => `${d.person.name} — ${d.headline}`)))));
      else if (pending.length > 0) parts.push(text(say.tomorrow.notDue(pending.length)));
      const upcoming = signals.filter((g) => g.kind === "flight" || g.kind === "reservation" || g.kind === "event");
      if (upcoming.length > 0) parts.push(text(say.tomorrow.travel(list(upcoming.slice(0, 2).map((g) => g.title)))));
      if (theirs.length > 0) parts.push(text(say.tomorrow.owedToYou(theirs.length)));
      return parts;
    }
    case "waiting": {
      if (theirs.length === 0) return [em(say.waiting.none), text(owed.length ? say.waiting.owedByYou(owed.length) : say.waiting.allClosed)];
      return [em(say.waiting.loops(theirs.length)), text(list(theirs.slice(0, 4).map((w) => say.waiting.item(w.counterpart.name, w.subject, say.aging[w.aging] ?? w.aging))) + "."), ...(owed.length ? [text(say.waiting.andOwedByYou(owed.length))] : [])];
    }
    case "decisions": {
      if (pending.length === 0) return [em(say.decisions.none), text(s.review.length ? say.decisions.inReview(s.review.length) : "")].filter((p) => p.value);
      return [em(say.decisions.count(pending.length)), text(list(pending.slice(0, 4).map((d) => `${d.person.name} — ${d.headline}${d.chip?.label ? ` (${d.chip.label})` : ""}`)) + "."), text(say.decisions.eachWaits)];
    }
    case "changed": {
      const parts: NarrativeSegmentDTO[] = [em(say.changed.understood(s.summary.messagesUnderstood, s.summary.handledQuietly))];
      if (pending.length > 0) parts.push(text(say.changed.newNeedYou(pending.length, list(pending.slice(0, 2).map((d) => d.person.name)))));
      if (signals.length > 0) parts.push(text(say.today.liveNow(list(signals.slice(0, 2).map((g) => g.title)))));
      if (s.summary.agentStatus) parts.push(text(s.summary.agentStatus + "."));
      return parts;
    }
    case "summary": {
      return [
        em(say.summary.counts(pending.length, theirs.length, s.review.length)),
        ...(s.calendar.items.length ? [text(say.today.calendar(list(s.calendar.items.slice(0, 3).map((i) => `${i.timeLabel} ${i.title}`))))] : [text(say.summary.noMeetings)]),
        ...(pending.length ? [text(say.summary.firstUp(pending[0]!.person.name, pending[0]!.headline))] : []),
        text(say.summary.handledTidy(s.summary.handledQuietly, s.tidy.safeToTidy)),
      ];
    }
    case "ignore": {
      const cats = s.tidy.categories.filter((c) => c.count > 0);
      if (s.tidy.safeToTidy === 0) return [em(say.ignore.nothing), text(say.ignore.reason)];
      return [em(say.ignore.canTidy(s.tidy.safeToTidy)), text(list(cats.slice(0, 3).map((c) => `${c.count} ${c.label.toLowerCase()}`)) + "."), text(say.ignore.nothingMoves)];
    }
  }
}
