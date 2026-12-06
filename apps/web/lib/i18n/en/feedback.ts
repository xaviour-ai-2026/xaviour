/** In-app feedback strings (English). */
export const feedback = {
  entry: "Send feedback",
  title: "Send feedback",
  subtitle: "Early access — tell us what works and what doesn't.",
  typeLabel: "Type",
  types: { bug: "Bug", idea: "Idea", confusing: "Confusing", other: "Other" },
  messageLabel: "Message",
  placeholder: "What happened, or what would make Xaviour better?",
  counter: (n: number, max: number) => `${n} / ${max}`,
  includeContext: "Include current screen context",
  contextHint: "Adds the section, route, language, app version and device type — never your email content.",
  send: "Send",
  sending: "Sending…",
  cancel: "Cancel",
  sent: "Thanks — your feedback has been sent.",
  close: "Close",
  errors: {
    required: "Please write a message.",
    tooLong: (max: number) => `Please keep it under ${max} characters.`,
    rateLimited: "You've sent a lot of feedback in the last hour. Please try again later.",
    failed: "Couldn't send your feedback. Please try again.",
  },
};
