/**
 * The app timezone helper: user-facing "today" follows XAVIOUR_TIMEZONE, never
 * the container clock. Run: pnpm test:timezone
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { dateKey, dayLabel, dayWindow, timeLabel, zonedToUtc } from "./appTimezone";

const TZ = "Europe/Dublin";

test("00:20 Dublin on 2 September is still 23:20 UTC on 1 September — and the app calls it 2 September", () => {
  const now = Date.UTC(2026, 8, 1, 23, 20); // 1 Sep 23:20Z = 2 Sep 00:20 IST
  assert.equal(new Date(now).toISOString().slice(0, 10), "2026-09-01", "the container's date is yesterday");
  assert.equal(dateKey(now, TZ), "2026-09-02");
  assert.equal(dayLabel(now, TZ), "Wednesday, 2 September");
});

test("the calendar day window is the whole Dublin day, expressed in UTC (DST-safe)", () => {
  const now = Date.UTC(2026, 8, 1, 23, 20);
  const w = dayWindow(0, now, TZ);
  assert.equal(new Date(w.startMs).toISOString(), "2026-09-01T23:00:00.000Z"); // 2 Sep 00:00 IST
  assert.equal(new Date(w.endMs).toISOString(), "2026-09-02T23:00:00.000Z"); // 3 Sep 00:00 IST
  const tomorrow = dayWindow(1, now, TZ);
  assert.equal(tomorrow.startMs, w.endMs);
  // Winter: no offset.
  const dec = dayWindow(0, Date.UTC(2026, 11, 2, 12, 0), TZ);
  assert.equal(new Date(dec.startMs).toISOString(), "2026-12-02T00:00:00.000Z");
});

test("time labels render in the app timezone", () => {
  assert.equal(timeLabel("2026-09-02T09:00:00.000Z", TZ), "10:00");
  assert.equal(timeLabel("2026-12-02T09:00:00.000Z", TZ), "09:00");
  assert.equal(new Date(zonedToUtc(2026, 9, 2, 10, 0, TZ)).toISOString(), "2026-09-02T09:00:00.000Z");
});

test("the day rolls over at Dublin midnight, not UTC midnight", () => {
  const before = Date.UTC(2026, 8, 1, 22, 59); // 23:59 IST on 1 Sep
  const after = Date.UTC(2026, 8, 1, 23, 0); // 00:00 IST on 2 Sep
  assert.equal(dateKey(before, TZ), "2026-09-01");
  assert.equal(dateKey(after, TZ), "2026-09-02");
});
