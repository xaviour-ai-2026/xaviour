/** moments strings (Spanish). Shape is checked against ../en/moments.ts via Dict in ../es.ts. */
type Slot = { time: string; allDay: boolean };

/** "a las 09:00", or the all-day text on its own. */
const at = (s: Slot) => (s.allDay ? s.time : `a las ${s.time}`);

export const moments = {
  allDay: "todo el día",
  when: {
    recently: "hace poco",
    today: "hoy",
    yesterday: "ayer",
    daysAgo: (n: number) => `hace ${n} días`,
    onDate: (date: string) => `el ${date}`,
  },
  schedule: {
    clear: "Mañana lo tienes libre,",
    one: (title: string, s: Slot) => `Mañana tienes una sola cosa — ${title} ${at(s)} —`,
    many: (n: number, title: string, s: Slot) => `Mañana tienes ${n} cosas, empezando por ${title} ${at(s)},`,
  },
  title: (who: string) => `${who} está esperando tu respuesta`,
  noSubject: "(sin asunto)",
  summary: (subject: string, when: string) => `${subject} · preguntó ${when}`,
  horizonAt: (s: Slot) => (s.allDay ? "Antes de mañana" : `Antes de las ${s.time} de mañana`),
  horizon: "Antes de mañana",
  narrative: {
    asked: (who: string, when: string) => `pero ${who} te preguntó algo ${when} y`,
    notReplied: "no le has respondido.",
    wroteHolding: "He escrito una respuesta breve para ganar tiempo.",
    or: "o",
  },
  evidence: {
    read: "Leído",
    needsYou: "Te necesita",
    mail: (from: string, when: string) => `Correo · ${from} · ${when}`,
    threadCount: (n: number) => `${n} mensajes en el hilo, ninguno tuyo desde entonces`,
    noReply: "No has respondido en este hilo",
    outstanding: "Correo · respuesta pendiente",
    events: (n: number) => (n === 1 ? "1 evento confirmado mañana" : `${n} eventos confirmados mañana`),
    noEvents: "Mañana no hay eventos confirmados",
    calendarFrom: (s: Slot) => (s.allDay ? `Calendario · ${s.time}` : `Calendario · desde las ${s.time}`),
    calendarPrimary: "Calendario · principal",
    prepared: "Respuesta breve preparada",
    nothingSent: "No se ha enviado nada",
  },
  draftAction: {
    label: "Guardar el borrador",
    done: "Hecho —",
    inGmail: "el borrador está en tu Gmail, esperándote.",
    nothingSent: "No se ha enviado nada.",
    confirmation: "Borrador guardado en Gmail",
    presenceState: "Listo",
    presenceDetail: (who: string) => `${who} · borrador preparado`,
  },
  holdAction: {
    label: "déjamelo a mí",
    held: "En espera.",
    watching: (who: string) => `Seguiré pendiente de este hilo y solo volveré a avisarte si ${who} escribe de nuevo —`,
    orFills: "o si mañana se llena la agenda.",
    confirmation: "En espera · nada preparado",
    presenceState: "Vigilando",
    presenceDetail: (who: string) => `${who} · hasta que vuelva a escribir`,
  },
  trace: {
    tag: (n: number) => `Ejecución en vivo · ${n} ${n === 1 ? "señal" : "señales"}`,
    title: "El único hilo abierto de mañana",
    explanation:
      "He revisado tu correo y tu calendario. Hay un hilo que sigue esperándote, y cómo se presenta mañana decide cuándo podrás responder con calma.",
  },
  draft: {
    greeting: (name: string) => `Hola, ${name}:`,
    thanks: "Gracias por tu mensaje; ya me estoy ocupando.",
    busy: "Mañana tengo reuniones parte del día, así que te daré una respuesta completa antes de que termine el día.",
    free: "Mañana te daré una respuesta completa.",
    signOff: "Un saludo,",
  },
};
