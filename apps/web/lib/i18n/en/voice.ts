/** voice strings (English): spoken replies built by server/voice (day answers, small talk, fallbacks). */
const n = (count: number, one: string, many = one + "s") => `${count} ${count === 1 ? one : many}`;

export const voice = {
  /** "a, b and c" — the spoken list joiner. */
  list: (items: readonly string[]) => (items.length <= 1 ? items.join("") : items.slice(0, -1).join(", ") + " and " + items[items.length - 1]),
  day: {
    allDay: "all day",
    /** Waiting-item aging codes, read aloud in brackets. */
    aging: { overdue: "overdue", warming: "warming", calm: "calm" } as Record<string, string>,
    today: {
      nothing: "Nothing needs you today.",
      nothingDetail: (handled: number, review: number) => `${handled} handled quietly; ${review} waiting for review when you have a moment.`,
      needYou: (count: number) => `${n(count, "thing")} need${count === 1 ? "s" : ""} you:`,
      calendar: (items: string) => `Calendar: ${items}.`,
      liveNow: (items: string) => `Live now: ${items}.`,
      othersOwe: (count: number) => `${n(count, "open loop")} waiting on others.`,
      handledQuietly: (handled: number) => `${handled} handled quietly.`,
    },
    tomorrow: {
      events: (count: number) => `Tomorrow you have ${n(count, "event")}:`,
      clear: "Tomorrow's calendar is clear.",
      beforeThen: (count: number, items: string) => `Before then, ${n(count, "decision")}: ${items}.`,
      notDue: (count: number) => `${n(count, "decision")} still open but not due tomorrow.`,
      travel: (items: string) => `Travel and bookings: ${items}.`,
      owedToYou: (count: number) => `${n(count, "reply", "replies")} still owed to you.`,
    },
    waiting: {
      none: "You are not waiting on anyone.",
      owedByYou: (count: number) => `${n(count, "reply", "replies")} owed by you.`,
      allClosed: "Every loop is closed.",
      loops: (count: number) => `${n(count, "open loop")}:`,
      item: (name: string, subject: string, aging: string) => `${name} on ${subject} (${aging})`,
      andOwedByYou: (count: number) => `And ${n(count, "reply", "replies")} owed by you.`,
    },
    decisions: {
      none: "Nothing needs a decision right now.",
      inReview: (count: number) => `${count} items are in Review for your verdict when you have time.`,
      count: (count: number) => `${n(count, "decision")}:`,
      eachWaits: "Each one waits for your confirmation.",
    },
    changed: {
      understood: (messages: number, handled: number) => `${messages} messages understood, ${handled} handled quietly.`,
      newNeedYou: (count: number, names: string) => `${n(count, "new thing")} need${count === 1 ? "s" : ""} you: ${names}.`,
    },
    summary: {
      counts: (decisions: number, loops: number, review: number) => `${n(decisions, "decision")}, ${n(loops, "open loop")}, ${n(review, "review item")}.`,
      noMeetings: "No meetings today.",
      firstUp: (name: string, headline: string) => `First up: ${name} — ${headline}.`,
      handledTidy: (handled: number, tidy: number) => `${handled} handled quietly; ${tidy} ready to tidy.`,
    },
    ignore: {
      nothing: "Nothing is waiting to be tidied.",
      reason: "Everything left in your inbox has a reason to be there.",
      canTidy: (count: number) => `${n(count, "message")} can be tidied safely:`,
      nothingMoves: "Nothing moves until you approve it.",
    },
  },
  turn: {
    noise: "I can hear you. What would you like me to help with?",
    empty: "I didn't catch that. Try again?",
    bareQuestion: "What would you like to know?",
    aboutTopic: (topic: string) => `What would you like to know about “${topic}”?`,
    meta: "I'm Xaviour. Ask me what matters today, what you're waiting on, or about anyone in your mail.",
    thanks: "You're welcome. Anything else?",
    bye: "Okay. I'm here when you need me.",
    howAreYou: "All good and up to date. What would you like to know?",
    sorry: "No problem. What would you like to know?",
    hi: "Hi. What would you like to know?",
  },
  interpret: {
    allowanceExceeded: "You have used this week's voice time. It resets on a rolling seven-day window.",
    notFound: "I heard you, but I could not find that in your mail or calendar.",
    notFoundTry: "Try asking what matters today, what you are waiting on,",
    notFoundName: "or name a person or a subject.",
    nothingNow: "Nothing needs you right now.",
    underControl: "Your mail is answered and tomorrow is under control.",
    drafted: "I have written it.",
  },
};
