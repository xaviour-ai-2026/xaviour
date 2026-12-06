/**
 * Spanish phrasings for the deterministic Ask intents (resolve.ts holds the
 * English table). Same intents, same downstream routes — a common Spanish
 * question ("¿qué estoy esperando?", "¿qué necesita mi atención?", "resume mi
 * relación con Ana") is answered from Xaviour's own state exactly like its
 * English twin, never sent to Bedrock just because of the language.
 *
 * Matching runs on an accent-free, lower-cased copy of the question (qué = que,
 * atención = atencion), so users may type with or without accents.
 */
import type { AskIntent } from "./resolve";

/** "¿Qué necesita mi atención?" → "que necesita mi atencion" (accents, ¿¡ and case removed). */
export function foldSpanish(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[¿¡]/g, "").toLowerCase().trim();
}

const RE_ES = {
  revise: /^(hazl[oa] |mas (cort[oa]|larg[oa]|formal|informal|calid[oa]|direct[oa]|amable|breve)|menos (formal|larg[oa])|acortal[oa]|reescribel[oa]|reescribe|reformula|suaviza|pulel[oa]|anade |agrega |quita |elimina |menciona |cambia |empieza con|termina con|firma con)/,
  draft: /\b(redacta|escribe|prepara|haz)\b.*\b(respuesta|borrador|correo|email|mensaje|seguimiento|recordatorio)\b|\b(responde|contesta|responderle|contestarle)\b|\b(responder|contestar) a\b|\bhaz un borrador\b/,
  schedule: /\b(agenda(r|me)?|programa(r)?|organiza(r)?|pon(lo|la|er)?\b.{0,60}\ben (mi |el )?calendario|anade\b.{0,60}\bal calendario|invitacion de calendario|crea (una |un )?(reunion|evento|llamada|cita)|(una |un )?(reunion|llamada|cafe|comida|cita) con)\b/,
  scheduleNot: /\b(reprogram\w*|cancel\w*|mover|mueve|posponer|cuando (es|fue)|a que hora)\b/,
  action: /\b(ignora(lo|la)?|silencia(lo|la)?|no (me )?(lo |la )?muestres|descarta(lo|la)?|resuelve(lo|la)?|cierra(lo|la)?|marca(lo|la)?|pospon(lo|la)?|recuerdame|archiva(lo|la)?|sigue esperando)\b/,
  waiting: /\b(esperando (respuesta|a|de|que)|que (estoy|sigo) esperando|a quien (estoy|sigo) esperando|me debe(n)?\b|no (me )?(ha|han) (respondido|contestado|escrito|vuelto a escribir)|sin respuesta de|sigo esperando|pendientes? de respuesta|todavia no (me )?(ha|han) (respondido|contestado))/,
  unanswered: /\b(a quien (no )?(le )?he (respondido|contestado)|quien (me )?esta esperando|quien espera (mi )?respuesta|(correos|mensajes|emails) sin (responder|contestar)|tengo que (responder|contestar)|debo (una )?respuesta|sin contestar)\b/,
  owed: /\b(prometi|me comprometi|dije que (le|les)?|quede en|que (le |les )?debo|que tengo que (entregar|enviar|mandar))\b/,
  history: /\b(resume|resumen|resumeme|historial|relacion|antecedentes|contexto de|todo (con|sobre|de)|quien es|como van las cosas con)\b/,
  last_contact: /\b(cuando (fue la ultima|me escribio|escribio|hable|hablamos|supe)|ultim[oa] (vez|mensaje|correo|email|contacto|respuesta)|hace cuanto)\b/,
  review: /\b(que (necesita|requiere) (mi )?atencion|necesita(n)? (mi )?(atencion|decision|revision)|que (tengo|hay) pendiente|que (debo|tengo que) (revisar|decidir|atender)|por revisar|pendientes de (revisar|decidir)|que me queda)\b/,
  // Also "calendar / upcoming" phrasings: the English table routes "today…" here too (the catch-up brief holds the day's events).
  missed: /\b(que hay de nuevo|algo (nuevo|urgente|importante|pendiente)|urgente|importante|ponme al dia|me perdi|mientras (estaba|estuve) fuera|hoy|prioridad|que tengo (para )?(hoy|manana)|agenda de (hoy|manana)|proxim[oa]s? (reuniones|citas|eventos))\b/,
  find: /\b(busca|encuentra|muestrame|ensename|donde (esta|estan)|localiza)\b/,
  state: /\b(que (paso|ha pasado|esta pasando) (con|en)|como (va|van|esta|quedo|salio)|en que (estado|punto)|estado de|novedades (de|sobre|con)|se (resolvio|soluciono|pago|confirmo|arreglo)|ya (se )?(resolvio|pagaron|pago|llego|respondieron|confirmaron)|alguna novedad|que se sabe de)\b/,
  topic: /\b(sabes algo (de|sobre)|hay (algun |algo |un )?(correo|mensaje|email)s? (de|sobre|acerca)|(correos|mensajes|emails) (de|sobre|acerca de) |busca en (mis )?(correos|mensajes|emails|bandeja))/,
  recall: /\b(te acuerdas|recuerdas|esa (reserva|reservacion|factura|orden)|la (reserva|reservacion) (de|que)|busca (mi|la|esa) (reserva|reservacion|factura|confirmacion|recibo))\b/,
  more: /^(cuentame mas( sobre (eso|esto|ello))?|mas( detalles| sobre (eso|esto|ello))?|sigue|continua|que mas|detalles|amplia|explica mas)[.?!]?$/,
  detail: /^(se (menciono|dijo|incluyo)|menciona|mencionaba|incluye|hay|habia|cuanto|a que hora|que fecha|cual es (la|el) (direccion|precio|referencia|numero|fecha))\b/,
};

/** A question that starts like this asks ABOUT a reply; it is not a request to write one. */
const ASKS_ABOUT = /^(he|ha|han|hemos|ya|cuando|quien|que|acaso)\b/;

/** Spanish follow-ups that point back at the session's current target/draft ("eso", "el borrador"). */
export const REFERS_BACK_ES = /\b(eso|esto|ello|el borrador|la respuesta|el hilo|la conversacion|la reserva|el mismo|la misma)\b/;

/**
 * Spanish intent classification — mirrors classifyIntent's ORDER of precedence
 * so the two tables can never route the same question differently.
 */
export function classifyIntentEs(text: string, hasDraft: boolean): { intent: AskIntent; instruction?: string } {
  const t = foldSpanish(text);
  const short = t.split(/\s+/).length;
  if (short <= 12 && (RE_ES.revise.test(t) || (hasDraft && /\b(mas corto|mas largo|mas formal|mas calido|mas breve)\b/.test(t))) && !RE_ES.draft.test(t)) return { intent: "revise", instruction: text.trim() };
  if (RE_ES.more.test(t)) return { intent: "more" };
  if (RE_ES.review.test(t)) return { intent: "review" };
  if (RE_ES.recall.test(t)) return { intent: "recall" };
  if (RE_ES.schedule.test(t) && !RE_ES.scheduleNot.test(t)) return { intent: "schedule" };
  if (RE_ES.topic.test(t) && !RE_ES.draft.test(t)) return { intent: "topic" };
  if (RE_ES.draft.test(t) && !ASKS_ABOUT.test(t)) return { intent: "draft" };
  if (RE_ES.owed.test(t)) return { intent: "owed_by_me" };
  if (RE_ES.unanswered.test(t)) return { intent: "unanswered" };
  if (RE_ES.waiting.test(t)) return { intent: "waiting" };
  if (RE_ES.last_contact.test(t)) return { intent: "last_contact" };
  if (RE_ES.history.test(t)) return { intent: "history" };
  if (RE_ES.action.test(t) && !RE_ES.state.test(t)) return { intent: "action", instruction: text.trim() };
  if (RE_ES.state.test(t)) return { intent: "state" };
  if (RE_ES.detail.test(t) && short <= 10) return { intent: "detail" };
  if (RE_ES.missed.test(t)) return { intent: "missed" };
  if (RE_ES.find.test(t)) return { intent: "find" };
  return { intent: "unknown" };
}

/** Spanish function words that must never be taken for a person/organisation name. */
export const ES_STOP = new Set("que cual cuales quien quienes cuando donde como cuanto por para con sin sobre entre desde hasta hacia de del la las el los un una unos unas mi mis tu tus su sus me te se le les lo nos ya hay esta este esto eso esa ese estos esas esos todo toda todos algo alguien nada nadie mas menos muy tambien pero porque aunque si no hoy ayer manana semana mes correo correos mensaje mensajes email emails respuesta respondido contestado esperando espero pendiente pendientes resume resumen relacion historial ultima ultimo vez borrador redacta escribe responde contesta reunion calendario agenda busca encuentra muestrame necesita atencion revisar decidir novedad novedades estado paso pasado dijo dije prometi debo debe deben tengo tiene tienen sabes hola gracias favor escribio escribe escribi envio mando respondio contesto hablamos hable llamo paso".split(" "));
