import { AskResponseSchema, type AskResponse } from "@xaviour/core/schemas";

/** Canned, state-aware-sounding responses for the ⌘K overlay (mock only). */
export function askResponseFor(text: string): AskResponse {
  const t = text.toLowerCase();
  let response: AskResponse;
  if (t.includes("sofia") || t.includes("deck")) {
    response = {
      prose:
        "I found Sofia's latest deck thread, your previous promise to review it tonight, and the three notes already prepared in Today. I can send a short, warm confirmation now without reopening the deck.",
      resultCard: {
        label: "Message prepared for Sofia",
        detail:
          "“I have it — I'll review the three remaining points tonight and send you focused notes before tomorrow morning.”",
        actions: [
          { key: "confirm", label: "Confirm message", outcome: "Queues the reply for your approval — nothing sends without you." },
        ],
      },
    };
  } else if (t.includes("flight") || t.includes("boarding") || t.includes("london")) {
    response = {
      prose:
        "Your British Airways flight leaves Dublin at 07:35 on Friday. Check-in opens Thursday morning. I'll surface the boarding pass here automatically as soon as it is available.",
      resultCard: {
        label: "Travel object found",
        detail: "BA-832 · Terminal 2 · seat 14C · Hotel Riverside linked to the same trip.",
        actions: [{ key: "keep", label: "Keep this ready", outcome: "Pins the trip in Signals until you land." }],
      },
    };
  } else if (t.includes("schedule") || t.includes("meeting") || t.includes("calendar")) {
    response = {
      prose:
        "I checked the people involved, your protected focus blocks and the existing commitments. Thursday at 10:30 is the cleanest available moment and does not fragment your afternoon.",
      resultCard: {
        label: "Calendar action prepared",
        detail: "Invite, context and a concise note are ready. Nothing has been sent.",
        actions: [{ key: "confirm-slot", label: "Confirm Thursday 10:30", outcome: "Prepares the confirmation for your approval." }],
      },
    };
  } else if (t.includes("waiting") || t.includes("owe") || t.includes("follow")) {
    response = {
      prose:
        "Two commitments are being watched. Marcus owes you the architecture diagram; you owe Elena a demo-access confirmation. Neither needs action this minute.",
      resultCard: {
        label: "No chasing needed",
        detail: "Marcus will surface tomorrow at 11:00 only if silent. Elena returns tomorrow at 09:00.",
        actions: [{ key: "keep-watching", label: "Keep watching", outcome: "No change — Xaviour keeps both loops warm." }],
      },
    };
  } else {
    response = {
      prose:
        "I understand the outcome. I'm resolving the relevant people, messages, files and timing now. I'll stop before anything irreversible and bring back only the smallest useful confirmation.",
      resultCard: {
        label: "Task understood",
        detail: "Context is being assembled across mail, calendar, files and relationship memory.",
        actions: [{ key: "prepare", label: "Prepare it", outcome: "Assembles the proposal for your review." }],
      },
    };
  }
  // Boundary rule: even mock model output validates against the schema.
  return AskResponseSchema.parse(response);
}
