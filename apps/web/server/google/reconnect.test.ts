/**
 * "Does this failure mean the owner must reconnect Google?" (reconnect.ts), including the two checks that guard the
 * production fault of 28 Nov 2026:
 *   - source guard: no route may go back to `instanceof` on these classes (it is false across Next's bundles);
 *   - built-bundle check: takes each copy of the two classes out of the BUILT app exactly as the compiler wrote it,
 *     shows that instanceof across two copies is false there, and that the name check knows every copy. It needs a
 *     build (`pnpm --filter @xaviour/web build`); without one it is skipped and says so. Run it before a release.
 *     What it does NOT prove: that each built route calls the check (the source guard and vnext.test.ts cover that).
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CalendarApiError } from "./calendar";
import { GmailApiError } from "./gmail";
import { MissingCapabilityError } from "./accountContext";
import { ReconnectRequiredError } from "../vault";
import { isGmailAuthFailure, isMissingCapability, isReconnectRequired, needsReconnect, NOT_CONNECTED } from "./reconnect";

const ROOT = join(import.meta.dirname, "..", "..");
const walk = (dir: string, keep: (f: string) => boolean, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== "node_modules") walk(p, keep, out); }
    else if (keep(p)) out.push(p);
  }
  return out;
};

describe("reconnect detection", () => {
  it("knows the real classes, and plain errors are not a reconnect", () => {
    assert.ok(isReconnectRequired(new ReconnectRequiredError("acc")) && needsReconnect(new ReconnectRequiredError("acc")));
    assert.ok(isMissingCapability(new MissingCapabilityError("calendarEvents")) && needsReconnect(new MissingCapabilityError("calendarEvents")));
    for (const e of [new Error("database down"), new TypeError("x"), null, undefined, "ReconnectRequiredError", { name: 7 }]) assert.equal(needsReconnect(e), false);
    assert.deepEqual(NOT_CONNECTED, { status: 409, body: { error: "Not connected", reconnectRequired: true } });
  });

  it("Gmail refusing the token is a reconnect; quota, not-found and server faults are not", () => {
    const g = (status: number, reason: string) => new GmailApiError("GET", "/users/me/messages/abc?format=full", status, reason, "X");
    assert.ok(isGmailAuthFailure(g(401, "authError")) && isGmailAuthFailure(g(401, "")));
    assert.ok(isGmailAuthFailure(g(403, "insufficientPermissions")) && isGmailAuthFailure(g(403, "ACCESS_TOKEN_SCOPE_INSUFFICIENT")));
    // A calendar read refused with 401 is the same dead token; any other calendar failure is not.
    assert.ok(needsReconnect(new CalendarApiError(401)));
    for (const s of [403, 404, 500]) assert.equal(needsReconnect(new CalendarApiError(s)), false);
    for (const e of [g(403, "rateLimitExceeded"), g(403, "userRateLimitExceeded"), g(403, "forbidden"), g(429, "rateLimitExceeded"), g(404, "notFound"), g(500, "backendError")]) assert.equal(needsReconnect(e), false, e.message);
  });

  it("an equal class defined somewhere else is recognised although instanceof says no", () => {
    class Copy extends Error { constructor() { super("Google connection needs to be re-authorized."); this.name = "ReconnectRequiredError"; } }
    const e = new Copy();
    assert.equal(e instanceof ReconnectRequiredError, false, "this is the production situation");
    assert.equal(needsReconnect(e), true);
  });

  it("source guard: no server or route code decides a reconnect with instanceof", () => {
    const files = [...walk(join(ROOT, "server"), (f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f)), ...walk(join(ROOT, "app"), (f) => /\.tsx?$/.test(f))];
    const bad = files.filter((f) => /instanceof\s+(ReconnectRequiredError|MissingCapabilityError)\b/.test(readFileSync(f, "utf8"))).map((f) => f.slice(ROOT.length + 1));
    assert.deepEqual(bad, [], "use needsReconnect / isReconnectRequired / isMissingCapability from server/google/reconnect.ts");
  });
});

describe("reconnect detection against the built app", () => {
  const built = join(ROOT, ".next", "server");
  // The class exactly as the compiler wrote it into a bundle (minified): `class X extends Error{constructor(a){super("…"),this.name="…"…}}`.
  const CLASS = (name: string) => new RegExp(`class [\\w$]+ extends Error\\{constructor\\([\\w$,]*\\)\\{super\\((?:"[^"]*"|\`[^\`]*\`)\\),this\\.name="${name}"[^}]*\\}\\}`, "g");

  it("every copy of the two error classes in the build is recognised, and the name check itself was built in", { skip: existsSync(built) ? false : "no build found: run `pnpm --filter @xaviour/web build` first" }, () => {
    const files = walk(built, (f) => f.endsWith(".js"));
    for (const name of ["ReconnectRequiredError", "MissingCapabilityError"]) {
      const copies: (new (...a: unknown[]) => Error)[] = [];
      for (const f of files) for (const src of readFileSync(f, "utf8").match(CLASS(name)) ?? []) copies.push(new Function(`return (${src})`)() as new (...a: unknown[]) => Error);
      assert.ok(copies.length >= 1, `${name}: no copy found in the build (the pattern no longer matches the compiler's output: update CLASS)`);
      console.log(`[built] ${name}: ${copies.length} cop${copies.length === 1 ? "y" : "ies"} in the build`);
      for (const C of copies) {
        const e = new C("acc-or-capability");
        assert.equal(e.name, name);
        assert.equal(needsReconnect(e), true, `${name} from a built bundle must be recognised`);
      }
      // With more than one copy, instanceof across copies is false: the reason the routes must not use it.
      if (copies.length > 1) assert.equal(new copies[0]!("x") instanceof copies[1]!, false);
    }
    // The name comparison was compiled into the server code (somewhere: this does not say which route calls it).
    assert.ok(files.some((f) => /"ReconnectRequiredError"===|==="ReconnectRequiredError"/.test(readFileSync(f, "utf8"))), "the name check is missing from the built server code");
  });
});
