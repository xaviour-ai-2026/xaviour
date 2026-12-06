/** ask strings (Spanish): the Ask Xaviour overlay, answer surface and Quick Peek. */
import type { Dict } from "../en";

export const ask: Dict["ask"] = {
  overlay: {
    ariaLabel: "Pregúntale a Xaviour",
    close: "Cerrar · Esc",
    eyebrow: "Tu agente, en todo",
    greetingPending: (n: number) => `${n === 1 ? "Te espera una decisión" : `Te esperan ${n} decisiones`}. `,
    greetingPendingAccent: "¿Qué necesitas primero?",
    greetingFree: "Tu atención está libre. ",
    greetingFreeAccent: "¿De qué me encargo?",
    intro:
      "Pregunta sobre tu comunicación — a quién estás esperando, quién necesita respuesta, qué pasó con alguien — o pídeme que redacte una respuesta. Respondo con lo que ya sé; nada se envía.",
    you: "Tú",
    opening: "Abriendo…",
    errorLead: "No pude contactar con Xaviour para esto.",
    errorProse: "Tu respuesta anterior está un toque más arriba, en el historial, y no cambió nada — inténtalo de nuevo en un momento o reformula la pregunta.",
    context: "Contexto",
    placeholder: "Pregunta sobre tu correo…",
    send: "Enviar pregunta",
    hintKeys: "@ para mencionar a quien conozco · Intro para preguntar · Mayús+Intro para una nueva línea",
    hintSafety: "Nada se envía · las acciones necesitan tu confirmación",
  },
  history: {
    earlierMore: (n: number) => `Antes · ${n} más guardadas`,
    earlier: "Antes en esta conversación",
  },
  decision: {
    confirmed: "Confirmado",
    nothingSent: "Nada enviado",
    confirmedCheck: "Confirmado ✓",
    refine: "Afinar con Xaviour",
    needsConfirmation: "♢ Nada ocurre sin tu confirmación",
  },
  kind: {
    person: "Persona",
    thread: "Conversación",
    waiting: "En espera",
    decision: "Hoy",
    reservation: "Reserva",
    event: "Evento",
    draft: "Borrador",
    message: "Mensaje",
  },
  draft: {
    label: "Borrador",
    revision: (n: number) => `Revisión ${n}`,
    prepared: "Preparado para que lo revises",
    notSent: "no enviado",
    hint: "También en Hoy → Enfoque → Borrador. Di “hazlo más corto” o “más cálido” para revisarlo.",
  },
  grounding: {
    known: "De tus mensajes",
    inferred: "Deducción de Xaviour",
    mixed: "Mensajes + deducción",
    unknown: "No hay suficientes datos",
    evidence: "Fuentes",
  },
  // Each chip must match a Spanish route in server/ask/resolveEs.ts (waiting / missed / unanswered,
  // revise ×3, more / detail, history / draft / last_contact) — change them together.
  prompts: {
    openers: ["¿Qué estoy esperando?", "¿Algo importante que me perdí?", "¿A quién no he respondido?"],
    draft: ["Hazlo más corto", "Hazlo más cálido", "Más formal"],
    object: ["Cuéntame más sobre eso", "¿Se mencionó una hora?", "Abre el original"],
    person: ["Resume esta relación", "Redacta una respuesta", "¿Cuándo escribió por última vez?"],
  },
  contextDraft: "borrador en curso",
  peek: {
    title: "Vistazo rápido",
    revealCode: "Mostrar código",
    copied: "Copiado ✓",
    copyCode: "Copiar código",
    openOriginal: "Abrir original",
    askAbout: "Preguntar a Xaviour sobre esto",
  },
};
