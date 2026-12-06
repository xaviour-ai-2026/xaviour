/*
  Xaviour "Brief" page: a card's own calendar day (v12's hour grid in the Focus rail). Release 107 moved it here from
  brief-focus.js, unchanged, at its own seam (brief-focus.js had reached 650 lines).
  Built by brief.js as window.BriefDay(X) → { load(card, onReady), calendar(card) }.
  Data: GET /api/vnext/day?date=YYYY-MM-DD (the owner's own calendar for that day: times, all-day, location, link).
*/
window.BriefDay = (X) => {
const { esc, call } = X;
const enc = encodeURIComponent;
const CAL = {};   // one read per day per page view
const clock = (d) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
function localDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  // The card's own day (its moment, deadline or due date); without one, today, so the rail always shows a day (v12).
  const ownDay = (c) => { const d = String(c.brief?.timelyMoment || c.brief?.deadline || c.dueAt || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null; };
  // The calendar can read yesterday to 60 days ahead (the server's day range); an overdue or far-off card shows today.
  const inRange = (d) => { const off = Math.round((Date.parse(`${d}T12:00:00Z`) - Date.parse(`${localDate(new Date())}T12:00:00Z`)) / 86_400_000); return off >= -1 && off <= 60; };
  const dayOf = (c) => { const d = ownDay(c); return d && inRange(d) ? d : localDate(new Date()); };
  const timeOf = (c) => { const m = String(c.brief?.timelyMoment || ''); return /T\d{2}:\d{2}/.test(m) ? Date.parse(`${m.slice(0, 16)}:00`) : null; };

/** Read the card's day once; `onReady` redraws the card when it arrives. */
function load(c, onReady) {
  const date = dayOf(c);
  if (date && !CAL[date]) { CAL[date] = { loading: true }; call('GET', `/api/vnext/day?date=${enc(date)}`).then((d) => { CAL[date] = d.ok ? d.body : { err: true, reconnect: d.status === 409 && d.body?.reconnectRequired === true }; onReady(); }); }
}
  /** The card's own day, as v12's hour grid: the calendar's events plus the card's own moment as the 'new' block. */
  function calendar(c) {
    const date = dayOf(c), cal = date && CAL[date];
    if (!cal || cal.loading) return `<h2 class="sec">${esc(new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }))}</h2><p class="calfoot">Reading your calendar…</p>`;
    if (cal.reconnect) return '<p class="calfoot">Google needs you to reconnect before Xaviour can read your calendar. <a class="inline strong" href="/api/auth/google/start">Reconnect Google</a></p>';
    if (cal.err || cal.calendar === 'not_connected') return `<p class="calfoot">${cal.calendar === 'not_connected' ? 'Calendar is not connected.' : 'Your calendar could not be read.'}</p>`;
    const at = timeOf(c), all = Array.isArray(cal.events) ? cal.events : [];
    const timed = all.filter((e) => !e.allDay && e.start && e.end), allDay = all.filter((e) => e.allDay);
    // Hours as decimals on that day; an event that starts the day before or ends the day after is clipped to it.
    const h = (iso) => { const d = new Date(iso); return localDate(d) < date ? 0 : localDate(d) > date ? 24 : d.getHours() + d.getMinutes() / 60; };
    const own = at ? timed.find((e) => Math.abs(Date.parse(e.start) - at) < 60_000) : null;
    const blocks = timed.map((e) => [h(e.start), h(e.end), e.title, e === own ? 'new' : '', X.hm(e.start)]);
    if (at && !own) blocks.push([h(new Date(at).toISOString()), Math.min(24, h(new Date(at).toISOString()) + 1), c.title, 'new', clock(new Date(at))]);
    const head = new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    let grid = '';
    // Always the v12 hour grid (8:00–18:00 at least), even on an empty day; a date-only due day is a bar across the top.
    const dueBar = !at && ownDay(c) === date && (c.dueAt || c.brief?.deadline) ? `<div class="new allday" style="top:0;height:9%" title="${esc(c.title)}"><i><b>Due</b></i><em>${esc(c.title)}</em></div>` : '';
    {
      const a = blocks.length ? Math.max(0, Math.min(8, Math.floor(Math.min(...blocks.map((b) => b[0]))))) : 8, z = blocks.length ? Math.min(24, Math.max(18, Math.ceil(Math.max(...blocks.map((b) => b[1]))))) : 18, pos = (x) => ((x - a) / (z - a)) * 100;
      grid = `<div class="cal">${dueBar}${[...Array(z - a + 1)].map((_, i) => (i % 2 ? '' : `<span style="top:${pos(a + i)}%">${a + i}:00</span>`)).join('')}${blocks.map((b, i) => {
        // Two blocks at the same time sit side by side (left and right half), so a clash shows both, never one hiding the other.
        const side = blocks.some((o, j) => j !== i && o[0] < b[1] && o[1] > b[0]) ? (b[3].includes('new') ? ' half r' : ' half l') : '';
        return `<div class="${b[3]}${side}" style="top:${pos(b[0])}%;height:${Math.max(pos(b[1]) - pos(b[0]), 9)}%" title="${esc(`${b[2]} · ${b[4]}`)}"><b>${esc(b[2])}</b><i>${esc(b[4])}</i></div>`;
      }).join('')}</div>`;
    }
    const lines = [availability(at, timed.filter((e) => e !== own), date)];
    if (allDay.length) lines.push(`All day: ${allDay.slice(0, 2).map((e) => e.title).join(', ')}.`);
    return `<h2 class="sec">${esc(head)}</h2>${grid}<p class="calfoot">${esc(lines.filter(Boolean).join(' '))}</p>`;
  }
  /** The calendar line, computed (never model text): free or booked at the card's time, else the free windows. */
  function availability(at, timed, date) {
    if (at) {
      const busy = timed.some((e) => Date.parse(e.start) < at + 3_600_000 && Date.parse(e.end) > at);
      return `${busy ? 'Something else is booked' : 'You are free'} at ${clock(new Date(at))}.`;
    }
    if (!timed.length) return 'Nothing else in your calendar that day.';
    // Free windows of 30 minutes or more between 08:00 and 18:00 that day.
    const from = new Date(`${date}T08:00:00`).getTime(), to = new Date(`${date}T18:00:00`).getTime();
    const ev = timed.map((e) => [Math.max(from, Date.parse(e.start)), Math.min(to, Date.parse(e.end))]).filter((x) => x[1] > x[0]).sort((p, q) => p[0] - q[0]);
    const free = []; let cur = from;
    for (const [s, e] of ev) { if (s - cur >= 1_800_000) free.push([cur, s]); cur = Math.max(cur, e); }
    if (to - cur >= 1_800_000) free.push([cur, to]);
    if (!free.length) return 'The day is fully booked between 08:00 and 18:00.';
    return `Free ${free.slice(0, 3).map(([s, e]) => `from ${clock(new Date(s))} to ${clock(new Date(e))}`).join(', ')}.`;
  }


return { load, calendar };
};
