/** In-app feedback strings (Spanish). Shape is checked against ../en/feedback.ts via Dict in ../es.ts. */
export const feedback = {
  entry: "Enviar comentarios",
  title: "Enviar comentarios",
  subtitle: "Acceso anticipado — cuéntanos qué funciona y qué no.",
  typeLabel: "Tipo",
  types: { bug: "Error", idea: "Idea", confusing: "Confuso", other: "Otro" },
  messageLabel: "Mensaje",
  placeholder: "¿Qué pasó, o qué haría mejor a Xaviour?",
  counter: (n: number, max: number) => `${n} / ${max}`,
  includeContext: "Incluir el contexto de la pantalla actual",
  contextHint: "Añade la sección, la ruta, el idioma, la versión de la app y el tipo de dispositivo — nunca el contenido de tus correos.",
  send: "Enviar",
  sending: "Enviando…",
  cancel: "Cancelar",
  sent: "Gracias — hemos recibido tus comentarios.",
  close: "Cerrar",
  errors: {
    required: "Escribe un mensaje.",
    tooLong: (max: number) => `Mantenlo por debajo de ${max} caracteres.`,
    rateLimited: "Has enviado muchos comentarios en la última hora. Inténtalo más tarde.",
    failed: "No se pudieron enviar tus comentarios. Inténtalo de nuevo.",
  },
};
