/**
 * Prints the synthetic customer scenario as the system recorded it: one line per TurnRecord,
 * then the canvas before and after the user's decision. Run with `npm run walkthrough`.
 * Content-free by construction: turn records hold codes and counts, never message text.
 */
import { decide } from "../src/decisionApi.ts";
import { openDecision } from "../src/orchestrator.ts";
import { canvas } from "../src/projection.ts";
import type { TurnRecord } from "../src/types.ts";
import { approvePayload, arrive, build, main, OBJECTS, SCENARIO, SESSION } from "./fixture.ts";

const line = (t: TurnRecord): string => {
  const caps = t.capabilities.map((c) => `${c.capabilityId}[${c.modelClass}]=${c.outcome}(${c.items})`).join(" ");
  const g = t.guardian ? ` | guardian ${t.guardian.mode} ${t.guardian.verdict} replans=${t.guardian.replans} [${t.guardian.codes.join(",")}]` : "";
  const notes = t.notes.length ? ` | notes ${t.notes.join(" ")}` : "";
  return `${t.id.padEnd(8)} ${t.situationId} ${t.trigger.padEnd(38)} ${t.stateFrom}->${t.stateTo} v${t.versionIn}->v${t.versionOut} ctx=${t.contextVersion}\n         ${caps}${g}${notes}`;
};

const sys = build();
arrive(sys, SCENARIO.map((id) => OBJECTS[id]!));
const sit = main(sys);
console.log("== After six events from four sources (no draft yet: drafting is on demand) ==");
sys.turns.forEach((t) => console.log(line(t)));
const opened = sys.turns.length;
openDecision(sys, sit.id);
console.log("\n== The user opens the decision ==");
sys.turns.slice(opened).forEach((t) => console.log(line(t)));
const before = canvas(sys, SESSION);
console.log(`\ncanvas: ${before.status} · "${before.message}" · presences ${JSON.stringify(before.presences)}`);

const seen = sys.turns.length;
const result = decide(sys, SESSION, approvePayload(sys, sit.id));
console.log(`\n== User approves proposal v${sys.proposals.latest(sit.id)!.version} -> ${JSON.stringify(result)} ==`);
sys.turns.slice(seen).forEach((t) => console.log(line(t)));
const after = canvas(sys, SESSION);
console.log(`\ncanvas: ${after.status} · "${after.message}" · presences ${JSON.stringify(after.presences)} · quiet work ${after.quietWork}`);
console.log(`provider calls: ${JSON.stringify(sys.provider.calls)} · model calls: ${sys.model.calls} (strong: ${sys.model.draftCalls}) · receipts: ${sys.receipts.length}`);
