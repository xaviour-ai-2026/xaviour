/**
 * Feedback payload — shared constants and the pure client-side builder.
 *
 * Pure (no React, no server imports) so both the form and the server validator
 * use the same allow-lists, and tests can pin exactly what leaves the browser:
 * type + message always; section/route/platform only when context is on.
 * Nothing here can carry email content — the only free text is what the
 * tester typed.
 */
export const FEEDBACK_TYPES = ["bug", "idea", "confusing", "other"] as const;
export const FEEDBACK_SECTIONS = ["today", "review", "waiting", "people", "tidy", "live", "ask", "compose", "settings", "other"] as const;
export const MAX_FEEDBACK_CHARS = 2000;

export type FeedbackType = (typeof FEEDBACK_TYPES)[number];
export type FeedbackSection = (typeof FEEDBACK_SECTIONS)[number];

export interface FeedbackForm {
  type: FeedbackType;
  message: string;
  includeContext: boolean;
}

export interface FeedbackPayload {
  type: FeedbackType;
  message: string;
  includeContext: boolean;
  context?: { section: FeedbackSection; route: string; platform: "desktop" | "mobile" };
}

/** Map the shell's space id (Tidy's internal id is "activity") to the feedback section. */
export function sectionForSpace(space: string | null | undefined): FeedbackSection {
  if (space === "activity") return "tidy";
  return (FEEDBACK_SECTIONS as readonly string[]).includes(space ?? "") ? (space as FeedbackSection) : "other";
}

export function messageProblem(message: string): "required" | "tooLong" | null {
  const m = message.trim();
  if (!m) return "required";
  if (m.length > MAX_FEEDBACK_CHARS) return "tooLong";
  return null;
}

/** What the browser sends. The route is the PATH only — query strings and fragments never leave. */
export function buildFeedbackPayload(form: FeedbackForm, env: { section: FeedbackSection; pathname: string; isMobile: boolean }): FeedbackPayload {
  const base = { type: form.type, message: form.message.trim(), includeContext: form.includeContext };
  if (!form.includeContext) return base;
  const route = env.pathname.split(/[?#]/)[0] || "/";
  return { ...base, context: { section: env.section, route: route.slice(0, 120), platform: env.isMobile ? "mobile" : "desktop" } };
}
