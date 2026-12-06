/** voice strings (Spanish). Shape is checked against ../en/voice.ts via Dict in ../es.ts. */
const pl = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
/** Spanish "y" becomes "e" before an i- sound ("Rea e Inés"), but not before "hie"/"hia" ("y hielo"). */
const and = (next: string) => (/^h?[ií](?![aeouáéóú])/i.test(next) ? " e " : " y ");

export const voice = {
  list: (items: readonly string[]) => (items.length <= 1 ? items.join("") : items.slice(0, -1).join(", ") + and(items[items.length - 1]!) + items[items.length - 1]),
  day: {
    allDay: "todo el día",
    aging: { overdue: "con retraso", warming: "tardando", calm: "a tiempo" } as Record<string, string>,
    today: {
      nothing: "Hoy no hay nada pendiente para ti.",
      nothingDetail: (handled: number, review: number) => `${handled} gestionados en silencio; ${review} esperando revisión cuando tengas un momento.`,
      needYou: (count: number) => (count === 1 ? "1 cosa requiere tu atención:" : `${count} cosas requieren tu atención:`),
      calendar: (items: string) => `Calendario: ${items}.`,
      liveNow: (items: string) => `En vivo: ${items}.`,
      othersOwe: (count: number) => `${pl(count, "asunto", "asuntos")} a la espera de otros.`,
      handledQuietly: (handled: number) => `${handled} gestionados en silencio.`,
    },
    tomorrow: {
      events: (count: number) => `Mañana tienes ${pl(count, "evento", "eventos")}:`,
      clear: "Mañana tienes el calendario libre.",
      beforeThen: (count: number, items: string) => `Antes de eso, ${pl(count, "decisión", "decisiones")}: ${items}.`,
      notDue: (count: number) => (count === 1 ? "1 decisión sigue abierta, pero no vence mañana." : `${count} decisiones siguen abiertas, pero no vencen mañana.`),
      travel: (items: string) => `Viajes y reservas: ${items}.`,
      owedToYou: (count: number) => `Todavía te deben ${pl(count, "respuesta", "respuestas")}.`,
    },
    waiting: {
      none: "No estás esperando a nadie.",
      owedByYou: (count: number) => `Debes ${pl(count, "respuesta", "respuestas")}.`,
      allClosed: "Todos los asuntos están cerrados.",
      loops: (count: number) => `${pl(count, "asunto pendiente", "asuntos pendientes")}:`,
      item: (name: string, subject: string, aging: string) => `${name} sobre ${subject} (${aging})`,
      andOwedByYou: (count: number) => `Y debes ${pl(count, "respuesta", "respuestas")}.`,
    },
    decisions: {
      none: "Ahora mismo no hay nada que decidir.",
      inReview: (count: number) => (count === 1 ? "Hay 1 elemento en Revisar esperando tu veredicto cuando tengas tiempo." : `Hay ${count} elementos en Revisar esperando tu veredicto cuando tengas tiempo.`),
      count: (count: number) => `${pl(count, "decisión", "decisiones")}:`,
      eachWaits: "Cada una espera tu confirmación.",
    },
    changed: {
      understood: (messages: number, handled: number) => `${messages} mensajes comprendidos, ${handled} gestionados en silencio.`,
      newNeedYou: (count: number, names: string) => (count === 1 ? `1 novedad requiere tu atención: ${names}.` : `${count} novedades requieren tu atención: ${names}.`),
    },
    summary: {
      counts: (decisions: number, loops: number, review: number) =>
        `${pl(decisions, "decisión", "decisiones")}, ${pl(loops, "asunto pendiente", "asuntos pendientes")}, ${pl(review, "elemento por revisar", "elementos por revisar")}.`,
      noMeetings: "Hoy no tienes reuniones.",
      firstUp: (name: string, headline: string) => `Primero: ${name} — ${headline}.`,
      handledTidy: (handled: number, tidy: number) => `${handled} gestionados en silencio; ${tidy} listos para ordenar.`,
    },
    ignore: {
      nothing: "No hay nada pendiente de ordenar.",
      reason: "Todo lo que queda en tu bandeja de entrada tiene un motivo para estar ahí.",
      canTidy: (count: number) => (count === 1 ? "1 mensaje se puede ordenar con seguridad:" : `${count} mensajes se pueden ordenar con seguridad:`),
      nothingMoves: "Nada se mueve hasta que lo apruebes.",
    },
  },
  turn: {
    noise: "Te escucho. ¿En qué te puedo ayudar?",
    empty: "No pude entenderte. ¿Puedes repetirlo?",
    bareQuestion: "¿Qué quieres saber?",
    aboutTopic: (topic: string) => `¿Qué quieres saber sobre “${topic}”?`,
    meta: "Soy Xaviour. Pregúntame qué es importante hoy, qué estás esperando o por cualquier persona de tu correo.",
    thanks: "De nada. ¿Algo más?",
    bye: "De acuerdo. Aquí estoy cuando me necesites.",
    howAreYou: "Todo bien y al día. ¿Qué quieres saber?",
    sorry: "No pasa nada. ¿Qué quieres saber?",
    hi: "Hola. ¿Qué quieres saber?",
  },
  interpret: {
    allowanceExceeded: "Se agotó tu tiempo de voz de esta semana. Se renueva en un periodo móvil de siete días.",
    notFound: "Te escuché, pero no encontré eso en tu correo ni en tu calendario.",
    notFoundTry: "Intenta preguntar qué es importante hoy, qué estás esperando,",
    notFoundName: "o di el nombre de una persona o un asunto.",
    nothingNow: "Ahora mismo no hay nada pendiente para ti.",
    underControl: "Tu correo está respondido y mañana está bajo control.",
    drafted: "Listo, ya está escrito.",
  },
};
