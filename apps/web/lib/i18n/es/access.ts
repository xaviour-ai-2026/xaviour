/** access strings (Spanish): the signed-out gate and the Gmail/Calendar connect onboarding. */
import type { Dict } from "../en";

export const access: Dict["access"] = {
  footer: { privacy: "Privacidad", terms: "Términos", googleData: "Datos de Google" },
  gate: {
    tagline: "Decisiones, no correos.",
    signIn: "Inicia sesión para continuar.",
    continueWithGoogle: "Continuar con Google",
    full: "El Acceso Anticipado de Xaviour está completo por ahora. Pronto abriremos más plazas.",
    denied: "El Acceso Anticipado es solo por invitación. Esa cuenta de Google no está en la lista de invitados.",
    error: "No se completó el inicio de sesión. Inténtalo de nuevo.",
    limited: "Acceso Anticipado — plazas limitadas.",
    request: "Solicitar acceso anticipado",
    greeting: "Hola.",
    open: "Beta abierta: las cuentas nuevas son bienvenidas.",
    fullOpen: "La beta está completa por ahora. Pronto abriremos más plazas.",
  },
  // Google-verification copy: a faithful translation of the English claims (no claim added or softened);
  // Google's own policy names are kept in English in parentheses so reviewers can match them.
  connect: {
    titleConnect: "Conecta Gmail y Calendar",
    titleReconnect: "Vuelve a conectar Gmail y Calendar",
    introConnect: "Xaviour usa Gmail y Calendar para entender qué necesita tu atención, preparar borradores, organizar tu comunicación y ayudarte a actuar.",
    introReconnect: "Xaviour ya no puede acceder a tu Gmail ni a tu Calendar — la conexión se desconectó o se revocó. Vuelve a aprobar el acceso para continuar.",
    canUseTitle: "QUÉ PUEDE USAR XAVIOUR",
    canUse: [
      "Los mensajes de Gmail y los metadatos necesarios para entender las conversaciones",
      "Los eventos y la disponibilidad de Calendar",
      "Acciones de Gmail como borradores, etiquetas y envíos — cuando tú las apruebas",
      "Acciones de Calendar — cuando tú las apruebas explícitamente",
    ],
    handledTitle: "CÓMO SE TRATAN TUS DATOS",
    handled: [
      "El acceso a Google se guarda de forma segura en los servidores de Xaviour; los tokens de actualización están cifrados",
      "Xaviour no vende tus datos",
      "El contenido original de los correos no se conserva más allá de lo que necesita cada función",
      "Los modelos de IA nunca reciben tus credenciales de Google",
      "Las acciones importantes — como enviar un correo — requieren tu confirmación",
    ],
    controlsTitle: "TUS CONTROLES",
    controls: [
      "Desconecta Google de Xaviour en cualquier momento",
      "Revoca el acceso desde la configuración de tu cuenta de Google",
      "Xaviour mantiene un registro de auditoría de las acciones que realiza",
    ],
    error: "Esa conexión no se completó. No se guardó nada — inténtalo de nuevo.",
    limitedUse:
      "El uso que hace Xaviour de los datos de Google cumple la Política de Datos de Usuario de los Servicios de las API de Google (Google API Services User Data Policy), incluidos sus requisitos de Uso Limitado (Limited Use) — nunca se venden, nunca se usan para publicidad ni para entrenar modelos de IA generalizados.",
    howGoogleData: "Cómo usa Xaviour los datos de Google",
    signOut: "Cerrar sesión",
  },
};
