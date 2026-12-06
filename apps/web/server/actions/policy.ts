/**
 * THE action policy table — data, not scattered conditionals — plus the pure
 * deterministic evaluator over it.
 *
 * Note what `evaluatePolicy` does NOT take: AI confidence. There is no
 * parameter through which a model score can influence prohibition, capability,
 * confirmation, ownership, staleness or idempotency. A model can only ever
 * affect WHICH proposal gets created, never whether it is allowed to run.
 *
 * Executable today: the reversible Gmail label/archive/read-state family,
 * CREATE_DRAFT, COMPOSE_DRAFT, and SEND_EMAIL (confirmation-gated, enabled
 * for the Phase 5 composer). TRASH_MESSAGE and every Calendar write keep
 * their policy contracts defined here (one coherent vocabulary) but stay
 * `executable: false` — the executor refuses them structurally.
 */
import type { AccountCapabilities } from "../vault";
import type { ActionType } from "./types";

export type Disposition =
  | "AUTOMATIC"              // read-only, no confirmation
  | "POLICY_CONTROLLED"      // reversible mutation, allowed under user-approved policy
  | "PROPOSABLE"             // may be produced/stored, no external communication
  | "CONFIRMATION_REQUIRED"  // explicit per-action confirmation record needed
  | "CONFIRMATION_OR_RULE"   // confirmation, or an explicit standing user rule
  | "PROHIBITED";            // never, in any phase

export type PolicyOutcome =
  | "AUTOMATIC"
  | "ALLOWED_BY_RULE"
  | "ALLOWED_BY_POLICY"
  | "CONFIRMATION_REQUIRED"
  | "PROHIBITED"
  | "NOT_EXECUTABLE_IN_PHASE"
  | "MISSING_CAPABILITY"
  | "INVALID_ACCOUNT"
  | "INVALID_RESOURCE"
  | "STALE_RESOURCE"
  | "DUPLICATE"
  | "ALREADY_EXECUTED"
  | "DAILY_LIMIT";           // outbound volume ceiling reached (engine.ts dailySendCap)

export interface ActionPolicy {
  type: ActionType;
  disposition: Disposition;
  /** Undoable through a Xaviour-implemented inverse action. */
  reversible: boolean;
  /** Executable in THIS phase (Phase 3). */
  executable: boolean;
  /** Granted-scope capability required, from the Phase 1 vault record. */
  capability: keyof AccountCapabilities | null;
  /** Consequential = durable idempotency + execution record mandatory. */
  consequential: boolean;
  /**
   * Only a HUMAN composer path may propose this action.
   *
   * What this genuinely guarantees: Xaviour's own model/automation code paths
   * (ask, moments, the Tidy lane) pass their origin as a server-side literal,
   * so none of them can reach free-form recipients or a send — a whole class
   * of "the AI mailed someone" bug is structurally impossible.
   *
   * What it does NOT guarantee: the origin arrives from the browser on the
   * generic propose route, so it is not a defence against a compromised page
   * — any same-origin script with the session could claim to be the composer.
   * The real protection for anything leaving the mailbox is the explicit,
   * single-use confirmation record plus the revision-pinned send preview.
   */
  humanOnly?: boolean;
  /**
   * This action carries raw user-written body content. Such content is
   * EPHEMERAL SERVER data (Phase 2 classification): the engine strips it from
   * the persisted proposal, keeps only a length + SHA-256 in the ledger, and
   * restores it at execution time. Set this on any future bodied action or it
   * will silently persist raw content — the miss is invisible otherwise.
   */
  hasEphemeralBody?: boolean;
  /** Google scope this action consumes — feeds the CASA scope→benefit matrix. */
  scope: string;
  benefit: string;
}

const GMAIL = "https://www.googleapis.com/auth/gmail.modify";
/** The one Calendar scope requested: events.list (read) and the confirmed events.insert. */
const CAL_EVENTS = "https://www.googleapis.com/auth/calendar.events";
// The scope the dormant CHECK_FREE_BUSY action WOULD need. NOT requested: the
// matrix records the future requirement; flipping it executable later must
// re-add the scope deliberately.
const CAL_FB = "https://www.googleapis.com/auth/calendar.events.freebusy";

export const ACTION_POLICY: Record<ActionType, ActionPolicy> = {
  READ_MESSAGE: { type: "READ_MESSAGE", disposition: "AUTOMATIC", reversible: true, executable: true, capability: "gmail", consequential: false, scope: GMAIL, benefit: "Read the mail Xaviour is reasoning about." },
  SEARCH_MESSAGES: { type: "SEARCH_MESSAGES", disposition: "AUTOMATIC", reversible: true, executable: true, capability: "gmail", consequential: false, scope: GMAIL, benefit: "Find the messages behind a question or commitment." },

  APPLY_LABEL: { type: "APPLY_LABEL", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "File mail under a Xaviour label the user can always reverse." },
  REMOVE_LABEL: { type: "REMOVE_LABEL", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "Take a Xaviour label back off a message." },
  ARCHIVE_MESSAGE: { type: "ARCHIVE_MESSAGE", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "Clear settled mail out of the inbox without deleting anything." },
  UNARCHIVE_MESSAGE: { type: "UNARCHIVE_MESSAGE", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "Undo an archive: the message returns to the inbox exactly as it was." },
  MARK_READ: { type: "MARK_READ", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "Quiet mail the user has already dealt with." },
  MARK_UNREAD: { type: "MARK_UNREAD", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "Bring something back to the user's attention." },

  CREATE_DRAFT: { type: "CREATE_DRAFT", disposition: "PROPOSABLE", reversible: true, executable: true, capability: "gmail", consequential: true, hasEphemeralBody: true, scope: GMAIL, benefit: "Prepare a reply the user reviews; nothing leaves the mailbox." },
  // Manual compose (user-typed recipients). Same "nothing leaves the mailbox"
  // guarantee as CREATE_DRAFT, so the same non-consequential-feeling flow —
  // no confirmation wall for saving a draft.
  COMPOSE_DRAFT: { type: "COMPOSE_DRAFT", disposition: "PROPOSABLE", reversible: true, executable: true, capability: "gmail", consequential: true, humanOnly: true, hasEphemeralBody: true, scope: GMAIL, benefit: "Save an email the user wrote as a Gmail draft; nothing is sent." },

  // Enabled for the composer flow: irreversible, so ALWAYS behind an explicit
  // per-send confirmation record — no rule path, no policy path.
  SEND_EMAIL: { type: "SEND_EMAIL", disposition: "CONFIRMATION_REQUIRED", reversible: false, executable: true, capability: "gmail", consequential: true, humanOnly: true, scope: GMAIL, benefit: "Send the exact draft the user reviewed and explicitly confirmed." },
  // Release 111 (owner's decision, 19 Nov 2026): Trash is enabled for Tidy's "Move to Trash". humanOnly: only a
  // request of the user's own origin can even be proposed, and it always needs a confirmation (or a rule). Its
  // inverse, RESTORE_MESSAGE, works while Gmail still holds the message (30 days). The generic /api/actions routes
  // refuse both types: the only way to Trash is an approved Tidy cleanup (pipeline/actions.ts runTidyLane).
  TRASH_MESSAGE: { type: "TRASH_MESSAGE", disposition: "CONFIRMATION_OR_RULE", reversible: true, executable: true, capability: "gmail", consequential: true, humanOnly: true, scope: GMAIL, benefit: "Move mail to Trash, recoverable for 30 days." },
  RESTORE_MESSAGE: { type: "RESTORE_MESSAGE", disposition: "POLICY_CONTROLLED", reversible: true, executable: true, capability: "gmail", consequential: true, scope: GMAIL, benefit: "Bring a trashed message back to the inbox." },

  READ_CALENDAR: { type: "READ_CALENDAR", disposition: "AUTOMATIC", reversible: true, executable: true, capability: "calendarEvents", consequential: false, scope: CAL_EVENTS, benefit: "Show the day's real commitments beside the mail." },
  CHECK_FREE_BUSY: { type: "CHECK_FREE_BUSY", disposition: "AUTOMATIC", reversible: true, executable: false, capability: "calendarEvents", consequential: false, scope: CAL_FB, benefit: "Answer scheduling questions without exposing event detail (Phase 7)." },
  // Phase 3A: executable, ALWAYS behind an explicit per-proposal confirmation
  // record. Reversible in principle (a cancel is its inverse) but no inverse
  // is recorded until CANCEL_CALENDAR_EVENT ships, so undo refuses honestly.
  CREATE_CALENDAR_EVENT: { type: "CREATE_CALENDAR_EVENT", disposition: "CONFIRMATION_REQUIRED", reversible: true, executable: true, capability: "calendarEvents", consequential: true, scope: CAL_EVENTS, benefit: "Put the meeting the user confirmed in their calendar and invite the attendees." },
  UPDATE_CALENDAR_EVENT: { type: "UPDATE_CALENDAR_EVENT", disposition: "CONFIRMATION_REQUIRED", reversible: true, executable: false, capability: "calendarEvents", consequential: true, scope: CAL_EVENTS, benefit: "Apply an agreed change to an event (Phase 7)." },
  CANCEL_CALENDAR_EVENT: { type: "CANCEL_CALENDAR_EVENT", disposition: "CONFIRMATION_REQUIRED", reversible: true, executable: false, capability: "calendarEvents", consequential: true, scope: CAL_EVENTS, benefit: "Cancel a meeting the user decided to drop (Phase 7)." },
};

export interface PolicyInput {
  type: ActionType;
  capabilities: AccountCapabilities;
  /** Vault account health — revoked/reconnect-required accounts never act. */
  accountUsable: boolean;
  /** A live, unconsumed confirmation record exists for THIS proposal. */
  hasConfirmation: boolean;
  /** An explicit standing user rule permits this action for this resource. */
  hasUserRule?: boolean;
}

export interface PolicyDecision {
  outcome: PolicyOutcome;
  /** May the executor proceed to touch Google? */
  allowed: boolean;
  confirmationRequired: boolean;
  reason: string;
}

/**
 * Deterministic policy evaluation. Order matters and is deliberately
 * fail-closed: prohibition → phase gate → account health → capability →
 * confirmation. Nothing later can re-open something an earlier gate closed.
 */
export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const policy = ACTION_POLICY[input.type];
  if (!policy) {
    return { outcome: "PROHIBITED", allowed: false, confirmationRequired: false, reason: "Unknown action type." };
  }

  if (policy.disposition === "PROHIBITED") {
    return { outcome: "PROHIBITED", allowed: false, confirmationRequired: false, reason: `${input.type} is prohibited in Xaviour.` };
  }
  if (!policy.executable) {
    return {
      outcome: "NOT_EXECUTABLE_IN_PHASE",
      allowed: false,
      confirmationRequired: policy.disposition === "CONFIRMATION_REQUIRED" || policy.disposition === "CONFIRMATION_OR_RULE",
      reason: `${input.type} is defined but not executable in this phase.`,
    };
  }
  if (!input.accountUsable) {
    return { outcome: "INVALID_ACCOUNT", allowed: false, confirmationRequired: false, reason: "Google account is revoked or needs reconnecting." };
  }
  if (policy.capability && !input.capabilities[policy.capability]) {
    return { outcome: "MISSING_CAPABILITY", allowed: false, confirmationRequired: false, reason: `Missing granted scope for ${policy.capability}; reconnect to grant it.` };
  }

  switch (policy.disposition) {
    case "AUTOMATIC":
      return { outcome: "AUTOMATIC", allowed: true, confirmationRequired: false, reason: "Read-only action." };
    case "POLICY_CONTROLLED":
    case "PROPOSABLE":
      return { outcome: "ALLOWED_BY_POLICY", allowed: true, confirmationRequired: false, reason: "Reversible action allowed under user-approved policy." };
    case "CONFIRMATION_OR_RULE":
      if (input.hasUserRule) return { outcome: "ALLOWED_BY_RULE", allowed: true, confirmationRequired: false, reason: "Permitted by an explicit standing user rule." };
    // falls through — no rule means an explicit confirmation is required
    case "CONFIRMATION_REQUIRED":
      return input.hasConfirmation
        ? { outcome: "AUTOMATIC", allowed: true, confirmationRequired: true, reason: "Explicit confirmation present." }
        : { outcome: "CONFIRMATION_REQUIRED", allowed: false, confirmationRequired: true, reason: "This action requires explicit confirmation." };
  }
}

/** Actions a proposal may be created for at all (everything in the vocabulary). */
export const isKnownAction = (t: string): t is ActionType => t in ACTION_POLICY;
