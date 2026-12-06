/**
 * The five spaces, in the order and naming locked by the design contract
 * (xaviour-final-lock.html — visual authority per ARCHITECTURE §2 amendment,
 * Loop 5.1). The fifth space keeps the internal id "activity"; its
 * user-visible name is Tidy.
 */
import type { Dict } from "@/lib/i18n";

export const SPACES = [
  { id: "today" },
  { id: "review" },
  { id: "waiting" },
  { id: "people" },
  { id: "activity" },
] as const;

export type SpaceId = (typeof SPACES)[number]["id"];

/** The space's user-visible name in the resolved language (labels live in the shell dictionary). */
export function spaceLabel(t: Dict, id: SpaceId): string {
  return t.shell.nav.spaces[id];
}
