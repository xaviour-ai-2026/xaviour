/**
 * Next.js server start-up hook. Three jobs, all bounded and non-blocking (the third, the Living Dock background sync, is below):
 *   1. re-adopt Tidy background jobs a previous ECS task left running (state in Postgres; loop per process);
 *   2. start the Auto Handle scheduler (server/jobs/autoHandle.ts) — the EARLY-ACCESS trigger that makes
 *      "Keep my inbox tidy" run without a client open. It waits a minute, then ticks every ~30 min, one
 *      pass at a time, under the per-account fenced lease; SIGTERM stops it cleanly.
 * Nothing runs on the edge runtime or at build time.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { resumeAll } = await import("./server/jobs/pump");
  await resumeAll();
  const { startAutoHandleScheduler, stopAutoHandleScheduler } = await import("./server/jobs/autoHandle");
  if (startAutoHandleScheduler()) {
    console.log("[auto-handle] scheduler armed (early-access, in-process, ~30 min)");
    process.once("SIGTERM", stopAutoHandleScheduler);
    process.once("SIGINT", stopAutoHandleScheduler);
  }
  // Release 103 (XAV-71): build the pilot's Brief system while the task boots, so the first read after a deploy is warm;
  //    /api/ready waits for it (capped), so traffic arrives once it is done. Like the owner's first read (it may settle
  //    a send left mid-way); never throws.
  if (process.env.XAVIOUR_VNEXT_BRIEF_PAGE === "on") {
    const { warmPilot, warmOthers } = await import("./server/vnext/data");
    // Release 112: the other enrolled users are warmed after the pilot, in the background (never holding /api/ready).
    let stopping = false; process.once("SIGTERM", () => { stopping = true; });
    void warmPilot().then(async () => { const { enumerateVnextAccounts } = await import("./server/jobs/vnextSync"); const { briefPageFor } = await import("./server/vnext/briefShadow"); return warmOthers(enumerateVnextAccounts, process.env, () => stopping, (u) => briefPageFor(u)); }).catch(() => undefined);
  }
  // 3. Living Dock background sync (td78, server/jobs/vnextSync.ts): Gmail read-only, every ~15 min, behind
  //    XAVIOUR_VNEXT_BACKGROUND_SYNC=on.
  const { startVnextSyncScheduler, stopVnextSyncScheduler } = await import("./server/jobs/vnextSync");
  if (startVnextSyncScheduler()) {
    console.log("[vnext-sync] scheduler armed (in-process, ~15 min, Gmail read-only)");
    process.once("SIGTERM", stopVnextSyncScheduler);
    process.once("SIGINT", stopVnextSyncScheduler);
  }
}
