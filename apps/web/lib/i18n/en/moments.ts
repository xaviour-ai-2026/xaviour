/**
 * moments strings (English): the mobile "tomorrow" Moment — title, narrative,
 * evidence, action labels and the prepared holding reply. A `slot` is the first
 * event's start: `time` is "HH:MM" or the allDay text, `allDay` says which.
 */
type Slot = { time: string; allDay: boolean };

export const moments = {
  allDay: "all day",
  when: {
    recently: "recently",
    today: "today",
    yesterday: "yesterday",
    daysAgo: (n: number) => `${n} days ago`,
    onDate: (date: string) => date,
  },
  schedule: {
    clear: "Tomorrow is clear,",
    one: (title: string, s: Slot) => `Tomorrow holds one thing — ${title} at ${s.time} —`,
    many: (n: number, title: string, s: Slot) => `Tomorrow holds ${n} things, starting with ${title} at ${s.time},`,
  },
  title: (who: string) => `${who} is waiting on your reply`,
  noSubject: "(no subject)",
  summary: (subject: string, when: string) => `${subject} · asked ${when}`,
  horizonAt: (s: Slot) => `Before ${s.time} tomorrow`,
  horizon: "Before tomorrow",
  narrative: {
    asked: (who: string, when: string) => `but ${who} asked you something ${when} and`,
    notReplied: "you have not replied.",
    wroteHolding: "I have written a short holding reply.",
    or: "or",
  },
  evidence: {
    read: "Read",
    needsYou: "Needs you",
    mail: (from: string, when: string) => `Mail · ${from} · ${when}`,
    threadCount: (n: number) => `${n} messages in the thread, none from you since`,
    noReply: "No reply from you on this thread",
    outstanding: "Mail · reply still outstanding",
    events: (n: number) => `${n} confirmed event${n === 1 ? "" : "s"} tomorrow`,
    noEvents: "Tomorrow has no confirmed events",
    calendarFrom: (s: Slot) => `Calendar · from ${s.time}`,
    calendarPrimary: "Calendar · primary",
    prepared: "Prepared a holding reply",
    nothingSent: "Nothing has been sent",
  },
  draftAction: {
    label: "Save the draft",
    done: "Done —",
    inGmail: "the draft is in your Gmail, waiting for you.",
    nothingSent: "Nothing has been sent.",
    confirmation: "Draft saved to Gmail",
    presenceState: "Ready",
    presenceDetail: (who: string) => `${who} · draft prepared`,
  },
  holdAction: {
    label: "leave it with me",
    held: "Held.",
    watching: (who: string) => `I will keep watching this thread and only come back if ${who} follows up —`,
    orFills: "or if tomorrow fills up.",
    confirmation: "Holding · nothing prepared",
    presenceState: "Watching",
    presenceDetail: (who: string) => `${who} · until they follow up`,
  },
  trace: {
    tag: (n: number) => `Live run · ${n} signal${n === 1 ? "" : "s"}`,
    title: "Tomorrow's one open thread",
    explanation:
      "Read across your mail and your calendar. One thread is still waiting on you, and tomorrow's shape decides how soon you can answer properly.",
  },
  /** The prepared holding reply — Xaviour's own template, which the user edits before anything is sent. */
  draft: {
    greeting: (name: string) => `Hi ${name},`,
    thanks: "Thanks for this — picking it up now.",
    busy: "I'm in meetings for part of tomorrow, so I'll come back to you with a proper answer before the end of the day.",
    free: "I'll come back to you with a proper answer tomorrow.",
    signOff: "Best,",
  },
};
