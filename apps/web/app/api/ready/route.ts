/**
 * Readiness probe — the task can serve real requests: the database answers, and (release 103) the pilot's Brief
 * system has been warmed (capped at 45 s after boot, so a slow warm-up never keeps the task out of service).
 * This is the ALB target-group health check, so it is cheap (SELECT 1, one
 * pooled connection) and does NOT call AWS per hit — Secrets Manager/KMS
 * outages surface as request-level temporary errors, not as target flapping.
 */
import { getAppPool } from "../../../server/db";
import { warmedOrCapped } from "../../../server/vnext/data";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    await getAppPool().query("SELECT 1");
    // Release 103 (XAV-71): not ready until the pilot's Brief system is warm (at most 45 s after boot), so the first
    // read after a deploy never rebuilds while the owner waits.
    if (!(await warmedOrCapped())) return Response.json({ ready: false, warming: true }, { status: 503 });
    return Response.json({ ready: true });
  } catch {
    // No error detail in the body — this endpoint is reachable via the ALB.
    return Response.json({ ready: false }, { status: 503 });
  }
}
