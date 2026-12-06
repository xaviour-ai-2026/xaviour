/*
  Xaviour "Brief" page: the island (Close at hand) and the day drawer (Your day). Release 103 split it out of brief.js at
  its own seam (brief.js had passed 650 lines); the code is the same, with its one-tap actions (v12): Copy code, and
  Directions / Join from the owner's own calendar.
  Built by brief.js as window.BriefIsland(X) → { drawIsland, dropIsland, drawDay, loadDay, liveItems, acts }.
  Data (existing routes, through V4API.call): header.liveNow (the list read), POST …/code (a code on tap, never stored),
  POST …/decision {resolve_live} (✕), GET /api/vnext/day (today and tomorrow) and ?date=… (one day, for a place).
*/
window.BriefIsland = (X) => {
const { S, esc, call, post, whisper, hm } = X;
const $ = (s) => document.querySelector(s);
const actsOf = (c) => X.actsOf(c), load = () => X.load(), render = (f) => X.render(f);

/* ── The island: header.liveNow; a sign-in code can be shown on tap; ✕ lets an item go ── */
const ICON = { code: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M14 9l2 2"/>', parcel: '<path d="M3 8l9-5 9 5v8l-9 5-9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>', reservation: '<path d="M7 3v18M4.5 3v4a2.5 2.5 0 005 0V3M17 21V3c-2.5 2-2.5 7 0 9"/>', travel: '<path d="M21 4L3 11l6 3 3 6z"/><path d="M9 14l5-4"/>', appointment: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>', deadline_soon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', send_in_flight: '<path d="M4 12l16-8-6 16-3-7z"/>' };
const TILE = { reservation: 'table', travel: 'flight' }; // the engine's kinds, in the colours brief.css gives v12's tiles
const tile = (k) => `<span class="tile ${esc(TILE[k] || k)}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k] || ICON.deadline_soon}</svg></span>`;
const HIDDEN = new Set(); // dismissed this page view without a server answer (the card offers no resolve_live)
const liveItems = () => (S.header?.liveNow || []).filter((x) => !HIDDEN.has(x.situationId));
// Three steps on one line, as v12: compact → every item side by side → one item opened with its action and ✕.
function drawIsland() {
  const items = liveItems(), el = $('#island');
  el.hidden = !items.length; if (!items.length) { el.innerHTML = ''; S.isl = false; S.sel = null; document.body.classList.remove('isl-tall'); return; }
  const sel = S.isl && items.find((x) => x.situationId === S.sel);
  const chip = (x, mini) => `<button class="seg-i ${mini ? 'mini' : ''}" data-act="pickn" data-id="${esc(x.situationId)}" aria-label="${esc(x.label)}">${tile(x.kind)}${mini ? '' : `<span>${esc(x.label)}</span><b>${esc(x.party || '')}</b>`}</button>`;
  let inner;
  if (!S.isl) inner = `<button class="seg-i" data-act="island" aria-expanded="false">${tile(items[0].kind)}<span>${esc(items[0].label)}</span><b>${esc(items[0].party || '')}</b>${items.length > 1 ? `<em>+${items.length - 1}</em>` : ''}</button>`;
  else if (!sel) inner = items.map((x) => chip(x)).join('');
  else {
    const shown = S.code[sel.situationId];
    const btn = sel.kind === 'code' ? (shown?.code ? `<b class="codev">${esc(shown.code)}</b><button class="pill" data-act="copycode">${COPIED === sel.situationId ? 'Copied' : 'Copy code'}</button>` : shown?.gmailUrl ? `<a class="pill" href="${esc(shown.gmailUrl)}" target="_blank" rel="noopener">Open in Gmail</a>` : '<button class="pill" data-act="showcode">Show code</button>') : placeBtn(sel) || `<button class="pill" data-act="open" data-id="${esc(sel.situationId)}">Open</button>`;
    inner = `${items.filter((x) => x.situationId !== sel.situationId).map((x) => chip(x, true)).join('')}<span class="div"></span><div class="isl-open">${tile(sel.kind)}<div class="l1" data-act="island" role="button" title="Close"><b>${esc(sel.label)}</b><small>${esc(sel.party || '')} · until ${esc(hm(sel.until))}</small></div>${btn}<button class="q" data-act="isldismiss" data-id="${esc(sel.situationId)}" aria-label="Dismiss">✕</button><span class="sub">${esc(sel.title || '')}</span></div>`;
  }
  document.body.classList.toggle('isl-tall', !!sel);
  el.innerHTML = `<div class="isl ${sel ? 'tall' : ''}" role="group" aria-label="Close at hand">${inner}</div>`;
}
/* ── Release 103 (v12): the open island item's own one-tap action ──
   Copy code: the code shown on tap goes to the clipboard ("Copied"), then leaves the island for this page view, as in
   v12 (it is never stored). Directions / Join: a booking, appointment or trip whose calendar event at that moment has a
   place: a street address opens Google Maps directions, an https meeting link opens the meeting. From the owner's own
   calendar (GET /api/vnext/day?date=…), read when the item is opened; nothing is guessed from the email. */
let COPIED = null;
const PLACE = {};
const PLACE_KINDS = new Set(['reservation', 'appointment', 'travel']);
function placeBtn(sel) {
  if (!PLACE_KINDS.has(sel.kind)) return '';
  const p = PLACE[sel.situationId];
  if (p === undefined) { findPlace(sel.situationId); return ''; }
  if (!p) return '';
  return p.join ? `<a class="pill" href="${esc(p.join)}" target="_blank" rel="noopener noreferrer">Join</a>`
    : `<a class="pill" href="https://www.google.com/maps/dir/?api=1&amp;destination=${encodeURIComponent(p.place)}" target="_blank" rel="noopener noreferrer" title="${esc(p.place)}">Directions</a>`;
}
async function findPlace(id) {
  PLACE[id] = null;   // asked once per page view; null until (and unless) a place is found
  const c = S.cards.find((x) => x.situationId === id), m = String(c?.brief?.timelyMoment || '');
  if (!/^\d{4}-\d{2}-\d{2}/.test(m)) return;
  const r = await call('GET', `/api/vnext/day?date=${encodeURIComponent(m.slice(0, 10))}`);
  const evs = (r.ok && Array.isArray(r.body?.events) ? r.body.events : []).filter((e) => e && typeof e.start === 'string');
  // With a time: the event starting within two hours of it. With a day only: the day's one event that has a place.
  const at = /T\d{2}:\d{2}/.test(m) ? Date.parse(m.length === 16 ? `${m}:00` : m) : NaN;
  const placed = evs.filter((e) => e.location || e.link);
  const near = Number.isFinite(at) ? placed.filter((e) => Math.abs(Date.parse(e.start) - at) <= 2 * 3_600_000).sort((a, b) => Math.abs(Date.parse(a.start) - at) - Math.abs(Date.parse(b.start) - at)) : placed;
  const e = Number.isFinite(at) ? near[0] : near.length === 1 ? near[0] : null;   // the closest event with a place
  if (!e) return;
  const loc = String(e.location || '').trim(), link = /^https:\/\//i.test(String(e.link || '')) ? e.link : /^https:\/\/\S+$/i.test(loc) ? loc : '';
  PLACE[id] = loc && !/^https?:/i.test(loc) ? { place: loc.slice(0, 200) } : link ? { join: link } : null;
  if (PLACE[id]) drawIsland();
}
/** The clipboard API, else the older copy command on a hidden field (some browsers refuse the API without focus). */
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* fall back */ }
  const f = document.createElement('textarea'); f.value = t; f.setAttribute('readonly', ''); f.style.position = 'fixed'; f.style.opacity = '0';
  document.body.appendChild(f); f.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; }
  f.remove(); return ok;
}
async function copyCode() {
  const id = S.sel, code = S.code[id]?.code; if (!id || !code) return;
  if (!(await copyText(String(code)))) { whisper('Copy did not work here. The code is on screen.'); return; }
  COPIED = id; drawIsland(); whisper('Code copied. It leaves the island now that you have it.');
  setTimeout(() => { if (COPIED !== id) return; COPIED = null; HIDDEN.add(id); S.sel = null; if (liveItems().length < 2) S.isl = false; drawIsland(); }, 1800);
}
/** The island forgets a closed card at once (the server resolved it too); the next read confirms it. */
function dropIsland(id) { if (S.header?.liveNow) S.header.liveNow = S.header.liveNow.filter((x) => x.situationId !== id); if (S.sel === id) S.sel = null; drawIsland(); }
/** ✕ on the open item: the card's own resolve_live when offered (the item is over), else hidden for this page view. */
async function islDismiss(id) {
  const c = S.cards.find((x) => x.situationId === id);
  if (c && actsOf(c).some((a) => a.action === 'resolve_live')) {
    const r = await post(id, 'decision', { action: 'resolve_live', version: c.version });
    if (!r.ok) { whisper(r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.'); load(); return; }
    whisper('Gone from the island. The card itself stays.');
  } else whisper('Hidden for now. It comes back if you reload.');
  HIDDEN.add(id); S.sel = null; if (liveItems().length < 2) S.isl = false; dropIsland(id); if (c) load();
}
async function showCode() {
  const it = liveItems().find((x) => x.situationId === S.sel); if (!it) return;
  const c = S.cards.find((x) => x.situationId === it.situationId);
  const r = await call('POST', `/api/vnext/situations/${encodeURIComponent(it.situationId)}/code`, { version: c?.version ?? 0 });
  if (r.ok) S.code[it.situationId] = r.body; else whisper(r.status === 429 ? 'The code was already shown three times.' : 'The code is no longer available.');
  drawIsland();
}

/* ── The day drawer: today with its free windows (before, between and after the meetings), and one line on tomorrow ── */
const GAP = 30 * 60_000;
function drawDay() {
  const el = $('#day'); document.body.classList.toggle('day-open', S.dayOpen); el.classList.toggle('on', S.dayOpen); el.setAttribute('aria-hidden', String(!S.dayOpen));
  if (!S.dayOpen) return;
  if (!S.day) { el.innerHTML = '<div class="dayhead"><div><b>Your day</b><small>Reading your calendar…</small></div></div>'; return; }
  if (S.day.error) { el.innerHTML = `<div class="dayhead"><div><b>Your day</b><small>${esc(S.day.error)}</small></div><button class="soft" data-act="day">‹</button></div>`; return; }
  const timed = (S.day.today || []).filter((e) => !e.allDay).sort((a, b) => a.start.localeCompare(b.start));
  const rows = []; let cursor = null;
  if (timed.length && Date.parse(timed[0].start) - Date.now() >= GAP) rows.push(`<li class="free">Free until ${esc(hm(timed[0].start))}</li>`);
  for (const e of timed) { if (cursor && Date.parse(e.start) - Date.parse(cursor) >= GAP) rows.push(`<li class="free">Free from ${esc(hm(cursor))} to ${esc(hm(e.start))}</li>`);
    rows.push(`<li><time>${esc(hm(e.start))}</time><div><b>${esc(e.title)}</b><small>until ${esc(hm(e.end))}${e.location ? ` · ${esc(e.location)}` : ''}</small></div>${e.link ? `<a class="pill" href="${esc(e.link)}" target="_blank" rel="noopener">Join</a>` : ''}</li>`);
    if (!cursor || Date.parse(e.end) > Date.parse(cursor)) cursor = e.end; }
  const night = new Date(); night.setHours(22, 0, 0, 0);
  if (cursor && night - Date.parse(cursor) >= GAP) rows.push(`<li class="free">Free after ${esc(hm(cursor))}</li>`);
  const allDay = (S.day.today || []).filter((e) => e.allDay).map((e) => `<li class="free">All day: ${esc(e.title)}</li>`);
  const tom = (S.day.tomorrow || []).filter((e) => !e.allDay);
  el.innerHTML = `<div class="dayhead"><div><b>Your day</b><small>${esc(new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }))}</small></div><button class="soft" data-act="day" aria-label="Close your day">‹</button></div>
    <ol class="dayl">${[...allDay, ...rows].join('') || '<li class="free">Nothing in your calendar today.</li>'}</ol>
    <h2 class="sec">Tomorrow</h2><p class="calfoot">${tom.length ? esc(tom.slice(0, 3).map((e) => `${e.title} at ${hm(e.start)}`).join(', ')) + (tom.length > 3 ? ` and ${tom.length - 3} more` : '') + '.' : 'Nothing yet.'}</p>`;
}
let dayP = null;
/** Today and tomorrow, read once at start; the letter's day sentence and the drawer both draw from it. */
const loadDay = () => (dayP ||= call('GET', '/api/vnext/day').then((r) => {
  S.day = r.ok ? (r.body.calendar === 'not_connected' ? { error: 'Calendar is not connected.' } : r.body) : { error: r.status === 409 && r.body?.reconnectRequired === true ? 'Google needs you to reconnect before Xaviour can read your calendar. Reconnect it in Settings.' : 'Your calendar could not be read.' };
  drawDay(); if (S.view === 'brief') render();
}));
function toggleDay() { S.dayOpen = !S.dayOpen; drawDay(); if (S.dayOpen) loadDay(); }


return {
  drawIsland, dropIsland, drawDay, loadDay, liveItems,
  acts: {
    day: toggleDay, showcode: showCode, copycode: copyCode, isldismiss: (d) => islDismiss(d.id),
    // One tap opens the island; with a single item it opens that item at once. One tap on the open item closes it.
    island: () => { const items = liveItems(); S.isl = !S.isl; S.sel = S.isl && items.length === 1 ? items[0].situationId : null; drawIsland(); },
    pickn: (d) => { S.sel = S.sel === d.id ? null : d.id; drawIsland(); },
  },
};
};
