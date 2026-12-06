/** The request log line is one content-free record per call: route shape, method, status, duration; a throw logs 500. */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { logRequest, timed } from "./requestLog";

describe("request log", () => {
  it("writes one [req] line with route, method, status and ms, and never the URL's query or ids", async () => {
    const lines: string[] = [];
    const orig = console.log; console.log = (m: string) => { lines.push(String(m)); };
    try {
      logRequest("api/vnext/situations/{id}", "GET", 200, Date.now() - 5, { session: true });
      const r = await timed("api/data", new Request("https://app.example/api/data?refresh=1&email=x@y"), async () => new Response("ok", { status: 201 }));
      assert.equal(r.status, 201);
      await assert.rejects(timed("api/x", new Request("https://app.example/api/x", { method: "POST" }), async () => { throw new Error("boom"); }));
    } finally { console.log = orig; }
    assert.match(lines[0]!, /^\[req\] GET api\/vnext\/situations\/\{id\} 200 \d+ms session=true$/);
    assert.match(lines[1]!, /^\[req\] GET api\/data 201 \d+ms$/);
    assert.match(lines[2]!, /^\[req\] POST api\/x 500 \d+ms$/);
    assert.ok(lines.every((l) => !l.includes("refresh=1") && !l.includes("x@y")));
  });
});
