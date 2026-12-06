/**
 * Reading evaluation (V4 e2e, 26 Oct): the same SYNTHETIC messages read with the previous extract prompt (no writer /
 * reader line) and the current one (writer / reader line + direction rules), on the live Bedrock model. Shows, per
 * message, asks / commitment owners / answers, and whether each meets the expectation. No mailbox, no database.
 *   AWS_PROFILE=<your-profile> node --no-deprecation --import ./tools/register.ts tools/reading-eval.ts [runs]
 */
import { BedrockBackend } from "../src/shadow/bedrockBackend.ts";
import { EXTRACT_SYSTEM, parseExtractOutput } from "../src/shadow/modelRouter.ts";

const PREVIOUS = EXTRACT_SYSTEM.replace(/The first line names[\s\S]*?Topics must come from/, `Rules: "asks" are requests made OF THE READER (the account owner) in this message. "commitments" are things someone says they will do.
"answers" lists topics this message settles. Topics must come from`);

// Reader = PERSON_1 always. Each case: writer, text, and what a correct reading contains.
// answers: null = not judged (an answer from the other side to something the reader asked is legitimate).
type Expect = { asks: boolean; readerCommits: boolean; answers: string[] | null };
const CASES: { name: string; writer: string; text: string; expect: Expect }[] = [
  { name: "Jonas sends v2 (delivered work)", writer: "PERSON_2", text: "Hi PERSON_1,\n\nAttached is v2 of the proposal with the pricing section reworked as discussed.\n\nPERSON_2", expect: { asks: false, readerCommits: false, answers: null } },
  { name: "Reader asks Jonas for feedback", writer: "PERSON_1", text: "Thanks PERSON_2. I have read v2. Could you send me your feedback on the two open questions in section 3 by Friday? I would like to take it to the board next week.\n\nPERSON_1", expect: { asks: true, readerCommits: false, answers: [] } },
  { name: "Sam asks to confirm the time", writer: "PERSON_3", text: "Hi PERSON_1,\n\nCould you confirm whether the workshop on Thursday still starts at 14:00? I need to book the room today.\n\nThanks,\nPERSON_3", expect: { asks: true, readerCommits: false, answers: [] } },
  { name: "Reader confirms the time", writer: "PERSON_1", text: "Hi PERSON_3,\n\nYes, Thursday at 14:00 still works for me.\n\nThanks", expect: { asks: false, readerCommits: false, answers: ["timeline"] } },
  { name: "Reader: I'll get back to you", writer: "PERSON_1", text: "Hi PERSON_3,\n\nLet me check my calendar and get back to you on Thursday.\n\nThanks", expect: { asks: false, readerCommits: true, answers: [] } },
  { name: "Elin: order in production", writer: "PERSON_4", text: "Hi PERSON_1,\n\nYour order (500 brochures) is in production. Delivery is estimated for next week.\n\nPERSON_4", expect: { asks: false, readerCommits: false, answers: null } },
  { name: "Expense report approved", writer: "PERSON_5", text: "Your expense report has been approved and will be paid with the next run.", expect: { asks: false, readerCommits: false, answers: [] } },
];
const TOKENS = ["PERSON_1", "PERSON_2", "PERSON_3", "PERSON_4", "PERSON_5"];

const backend = new BedrockBackend();
await backend.probe();
const runs = Number(process.argv[2] ?? 1);
const score = { previous: 0, current: 0 }, total = CASES.length * runs;
for (const c of CASES) {
  for (const [label, system, text] of [["previous", PREVIOUS, c.text], ["current", EXTRACT_SYSTEM, `[Written by ${c.writer}${c.writer === "PERSON_1" ? " (the reader)" : ""}. The reader is PERSON_1.]\n${c.text}`]] as const) {
    for (let i = 0; i < runs; i++) {
      const r = await backend.complete({ modelClass: "small", purpose: "comm.understand", system, user: `Tokens in use: ${TOKENS.join(", ")}\n\nMessage:\n${text}`, maxOutputTokens: 400 });
      const o = parseExtractOutput(r.text, TOKENS);
      const got: { asks: boolean; readerCommits: boolean; answers: string[] } = { asks: (o?.asks.length ?? 0) > 0, readerCommits: (o?.commitments ?? []).some((x) => x.ownerToken === "PERSON_1"), answers: o?.answers ?? [] };
      const ok = o !== null && got.asks === c.expect.asks && got.readerCommits === c.expect.readerCommits && (c.expect.answers === null || (c.expect.answers.every((t) => got.answers.includes(t)) && (c.expect.answers.length > 0 || got.answers.length === 0)));
      if (ok) score[label]++;
      console.log(`${ok ? "ok  " : "MISS"} ${label.padEnd(8)} ${c.name.padEnd(34)} asks=${got.asks} readerCommits=${got.readerCommits} answers=[${got.answers.join(",")}]`);
    }
  }
}
console.log(`previous ${score.previous}/${total} · current ${score.current}/${total}`);
