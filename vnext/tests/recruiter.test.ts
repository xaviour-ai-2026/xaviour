/**
 * The missed interview invitation (audit 12 Nov 2026). A company the user applied to had sent one machine mail (the
 * application acknowledgement). A named person there then sent a calendar invitation to an interview. The broadcast
 * guard read "first-time person at an organisation that otherwise sends machine mail" as a mailing and dropped the
 * request, so the invitation was filed. A calendar invitation names its invitee in the subject; a mailing does not.
 * Owner pilot (behind `reconcile`). The standing mailing scenario ("hike") must stay exactly as it was.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectSituation } from "../src/clientProjection.ts";
import { buildScenarios, SCENARIO_SESSION, type ScenarioMail } from "../src/api/scenarios.ts";

const SELF = "sam@syncorp.example";
const ask = (what: string) => ({ asks: [{ topics: [], what, dueStated: false }] });
const APPLIED: ScenarioMail = { key: "applied", from: "no-reply@brightpay.example", subject: "Thanks for applying to Brightpay!", category: "notification", hoursAgo: 260 };
const INVITE: ScenarioMail = { key: "invite", from: "dana.cole@brightpay.example", category: "human", hoursAgo: 2,
  subject: `Invitation from an unknown sender: Zoom with Brightpay - Solutions Architect @ Wed 18 Nov 2026 1:30pm - 2pm (GMT) (${SELF})`,
  body: "You have been invited to a Zoom interview for the Solutions Architect role.", reading: ask("Join the Zoom interview on 18 Nov") };
const MAILING: ScenarioMail = { key: "meetup", from: "mia@gathercrowd.example", category: "human", hoursAgo: 2, subject: "Community meetup this Friday: are you in?",
  body: "Hi friend! Join us this Friday. Can you make it?", reading: ask("Join the Friday meetup") };
const MAILING_NEWS: ScenarioMail = { key: "meetup-news", from: "news@gathercrowd.example", subject: "Gathercrowd monthly", category: "newsletter", hoursAgo: 300 };

function card(key: string, reconcile: boolean) {
  const sys = buildScenarios(undefined, { extra: [APPLIED, INVITE, MAILING_NEWS, MAILING], reconcile });
  const sid = sys.correlator.situationOf(sys.scenarioIds!.get(key) ?? sys.log.byObject(`scen-${key}`)!.id)!;
  const c = projectSituation(sys, SCENARIO_SESSION, sid)!;
  return [c.engagement, c.candidateSection];
}

test("RM1 an interview invitation that names the user is not a mailing: it is put in front of them (switch on)", () => {
  const [engagement, section] = card("invite", true);
  assert.notEqual(engagement, "unsolicited");
  assert.ok(section === "NOW" || section === "DECIDE", `shown to the user, got ${section}`);
});

test("RM3 the address is matched as a whole address, also at the end of a sentence; a look-alike is not the user", () => {
  const withSubject = (subject: string) => { const sys = buildScenarios(undefined, { extra: [APPLIED, { ...INVITE, subject }], reconcile: true });
    return projectSituation(sys, SCENARIO_SESSION, sys.correlator.situationOf(sys.scenarioIds!.get("invite")!)!)!.engagement; };
  assert.notEqual(withSubject(`Interview invitation for ${SELF}.`), "unsolicited", "a full stop after the address");
  assert.equal(withSubject(`Interview invitation for x.${SELF}`), "unsolicited", "another mailbox ending in the same letters");
  assert.equal(withSubject(`Interview invitation for ${SELF}.evil.example`), "unsolicited", "the address as a prefix of another domain");
});

test("RM2 mailings stay quiet, and nothing changes with the switch off", () => {
  assert.deepEqual(card("meetup", true), ["unsolicited", "HANDLED"], "a mailing from a list organisation, no address in the subject");
  assert.deepEqual(card("hike", true), ["unsolicited", "HANDLED"], "the standing mailing scenario");
  assert.deepEqual(card("invite", false), ["unsolicited", "HANDLED"], "switch off: exactly as before");
});
