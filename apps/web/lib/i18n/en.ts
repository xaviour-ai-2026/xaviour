/**
 * The English dictionary — the reference shape. Every namespace lives in its own
 * file under ./en (one per product area) so no single file grows unbounded;
 * ../es.ts must match this shape exactly (enforced by the Dict type).
 */
import { common } from "./en/common";
import { shell } from "./en/shell";
import { today } from "./en/today";
import { review } from "./en/review";
import { waiting } from "./en/waiting";
import { people } from "./en/people";
import { tidy } from "./en/tidy";
import { signals } from "./en/signals";
import { ask } from "./en/ask";
import { compose } from "./en/compose";
import { access } from "./en/access";
import { snapshot } from "./en/snapshot";
import { answers } from "./en/answers";
import { voice } from "./en/voice";
import { moments } from "./en/moments";
import { engine } from "./en/engine";
import { feedback } from "./en/feedback";

export const en = { common, shell, today, review, waiting, people, tidy, signals, ask, compose, access, snapshot, answers, voice, moments, engine, feedback };

/** Literal string types widened to `string`; interpolation functions keep their parameters. */
export type Widen<T> = T extends string
  ? string
  : T extends (...args: infer A) => string
    ? (...args: A) => string
    : T extends readonly (infer U)[]
      ? readonly Widen<U>[]
      : { [K in keyof T]: Widen<T[K]> };

export type Dict = Widen<typeof en>;
