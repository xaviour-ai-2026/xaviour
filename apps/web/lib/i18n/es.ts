/**
 * The Spanish dictionary. Typed as Dict, so a missing or misshapen key in any
 * namespace is a compile error — Spanish can never silently fall back to English.
 */
import type { Dict } from "./en";
import { common } from "./es/common";
import { shell } from "./es/shell";
import { today } from "./es/today";
import { review } from "./es/review";
import { waiting } from "./es/waiting";
import { people } from "./es/people";
import { tidy } from "./es/tidy";
import { signals } from "./es/signals";
import { ask } from "./es/ask";
import { compose } from "./es/compose";
import { access } from "./es/access";
import { snapshot } from "./es/snapshot";
import { answers } from "./es/answers";
import { voice } from "./es/voice";
import { moments } from "./es/moments";
import { engine } from "./es/engine";
import { feedback } from "./es/feedback";

export const es: Dict = { common, shell, today, review, waiting, people, tidy, signals, ask, compose, access, snapshot, answers, voice, moments, engine, feedback };
