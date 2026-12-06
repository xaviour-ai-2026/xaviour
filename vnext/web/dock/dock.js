/* Xaviour Dock & Focus · core: state, loading the projection (/api/vnext/situations, the same polling rules as V4), the
   top bar, the dock, the category stage with its situation cards, the settings page, view options, keyboard and the
   card ⇄ Focus morph. Focus (conversation, recommendation, draft, actions): dock-focus.js. New email: dock-compose.js. Tidy (Gmail cleanup):
   dock-tidy.js. How a situation is worded: dock-brief.js. Nothing here is invented: counts are the loaded cards, words
   are the backend's own (V4API) or built from its codes (DockBrief). The stage itself (the Calm Dock approved 9 Nov 2026:
   greeting, calm rows, groups, People) is drawn by dock-calm.js from the same cards. */
(() => {
const A = window.V4API, L = window.DockLogic, B = window.DockBrief, C = window.DockCalm;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = (() => { try { return window.localStorage; } catch { return null; } })();
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

const ICON = {
  today: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  catchup: '<path d="M5 7h14M5 12h14M5 17h9"/>', find: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4-4"/>',
  people: '<circle cx="9" cy="8" r="3.2"/><path d="M3 19c.6-3.3 3-5 6-5s5.4 1.7 6 5"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14c2.3.2 4 1.6 4.5 4.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', ask: '<path d="M4 5h16v11H9l-5 4z"/>',
  waiting: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  tidy: '<path d="M3 7h18M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>', send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
  check: '<path d="M5 12l5 5L20 7"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', back: '<path d="M15 18l-6-6 6-6"/>',
  next: '<path d="M9 18l6-6-6-6"/>', up: '<path d="M18 15l-6-6-6 6"/>', down: '<path d="M6 9l6 6 6-6"/>', x: '<path d="M6 6l12 12M18 6 6 18"/>',
  reply: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v4"/>', warn: '<path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17v.01"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/>', mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'
};
const svg = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k] || ''}</svg>`;
const CATS = {   // names only: each stage's heading and sentence come from dock-calm.js, from the loaded cards
  today: { name: 'Today' }, catchup: { name: 'Catch up' }, waiting: { name: 'Waiting' }, people: { name: 'People' },
  tidy: { name: 'Tidy', lede: () => 'Gmail cleanup. Nothing moves until you approve it.' }
};
// Muted, ink-friendly avatar tones, picked from the party's name (the server sends initials, no colour).
const TONES = ['#6E64B4', '#A9657A', '#4B7E95', '#A8814A', '#4E7E66', '#566A9C', '#A2654A', '#857F96', '#55759F', '#558A70'];
const tone = name => { let h = 0; for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return TONES[h % TONES.length]; };

const D = window.Dock = {
  A, L, B, $, esc, svg, ICON, tone, CATS, store,
  CFG: L.load(store),
  S: { cat: 'today', header: null, cards: [], loaded: false, reconnect: false, error: null, open: null, tab: 'conversation',
       details: {}, edits: {}, sources: {}, railAt: {}, srcOpen: null, busy: false, panelErr: null, flash: null, undo: null, polls: 0, pollTimer: null, order: L.CAT_IDS.slice() }
};
const S = D.S;
D.motionOff = () => reduced.matches || D.CFG.display.reduceMotion;
D.cards = cat => { const l = L.cardsFor(S.cards, cat); return cat === 'today' ? B.prioritise(l) : l; };   // Today: most actionable first
D.card = id => S.cards.find(c => c.situationId === id) || null;
const shown = () => S.cat;

/* ── loading: the projection, then (while a read runs) the same polling cadence as V4 ── */
D.load = async quiet => {
  const r = await A.API.list();
  if (r.status === 401) { location.href = '/'; return; }
  if (r.status === 409 && r.body?.reconnectRequired) { Object.assign(S, { reconnect: true, loaded: true }); D.render(); return; }
  if (!r.ok) { Object.assign(S, { error: A.refusal(r), loaded: true }); if (!quiet) D.render(); return; }
  Object.assign(S, { header: r.body.header, cards: r.body.situations || [], loaded: true, reconnect: false, error: null });
  D.render(); schedule();
  if (S.open && D.refreshFocus) D.refreshFocus();
};
function schedule() {
  clearTimeout(S.pollTimer);
  const sync = S.header?.sync;
  if (sync && (sync.state === 'checking' || sync.firstRead) && S.polls < 60) S.pollTimer = setTimeout(() => { S.polls++; D.load(true); }, S.polls < 10 ? 3000 : 6000);
  else S.polls = 0;
}

/* ── chrome: the one-line status, and the dock with real counts ── */
function renderChrome() {
  const now = L.countOf(S.cards, 'NOW');
  const sync = S.header?.sync, checking = sync && (sync.state === 'checking' || (sync.firstRead && sync.state !== 'degraded' && !sync.lastError)); // td78: an unreadable status or a failed first read is not "checking"
  // td78: say honestly how fresh this is — when Gmail was last read, or that the last read failed (the background sync retries).
  const fresh = !sync ? '' : checking ? 'checking Gmail…' : sync.state === 'degraded' ? `couldn’t check Gmail${sync.checkedAt ? ` since ${A.when(sync.checkedAt)}` : ''}`
    : sync.checkedAt ? `Gmail checked ${A.when(sync.checkedAt)}` : '';
  const date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  $('day').innerHTML = !S.loaded ? 'Reading your mailbox…' : S.reconnect ? '<b>Gmail isn’t connected</b>' : `${esc(date)}${fresh ? ` · ${esc(fresh)}` : ''}`;
  // Phones hide the top bar; the same words sit under the heading there (#fresh, shown by CSS at ≤900px only).
  $('fresh').textContent = S.loaded && !S.reconnect && fresh ? fresh.charAt(0).toUpperCase() + fresh.slice(1) : '';
  // Five labelled places and one count: what needs you (Today's NOW cards). Then New email, apart; Ask is the orb.
  $('dock').innerHTML = S.order.map((id, i) => { const n = id === 'today' ? now : 0;
    return `<button class="tab" data-cat="${id}" draggable="true" aria-current="${id === S.cat}" aria-label="${CATS[id].name}${n ? `, ${n}` : ''}" aria-keyshortcuts="${i + 1}">
      ${svg(id)}${CATS[id].name}${n ? `<span class="badge">${n}</span>` : ''}</button>`;
  }).join('') + `<span class="sep" aria-hidden="true"></span><button class="tab add" id="dockPlus" aria-haspopup="menu" aria-expanded="${!!S.plusOpen}" aria-label="New email or ask Xaviour">${svg('plus')}New</button>
    ${S.plusOpen ? `<div class="plus-menu glass" role="menu"><button role="menuitem" id="newBtn">${svg('send')}New email</button><button role="menuitem" id="askBtn">${svg('spark')}Ask Xaviour</button></div>` : ''}`;
}
const chipOf = c => {
  const b = A.badge(c), out = [];
  // Red is for what needs you: a passed date on something only worth knowing stays quiet.
  if (b) out.push([b.tone === 'time' ? (c.candidateSection === 'NOW' ? 'red' : 'blue') : b.tone === 'unsure' ? 'amber' : b.tone === 'risk' ? 'amber' : 'blue', b.text]);
  if (c.candidateSection === 'WORTH_KNOWING' && c.engagement !== 'obligation') out.push(['blue', 'Worth knowing']);
  if (c.waiting?.on) out.push(['blue', `Waiting on ${c.waiting.on}`]);
  if (c.preparedAction) out.push(['violet', 'Reply ready']);
  return out.slice(0, 3);
};
D.chips = (c, onCard, drop = []) => chipOf(c).filter(([, t]) => !(onCard && t === 'Reply ready') && !drop.includes(t)).map(([k, t]) => `<span class="chip ${k}">${esc(t)}</span>`).join('');
// Who they are to you: the server's relationship basis outranks a class the graph never learned (td80).
D.relLabel = c => ({ history: 'You’ve written before', same_org: 'Your organisation', unknown: 'History not checked' })[c.relationship?.basis] && /not known/i.test(c.relationshipLabel || 'not known')
  ? ({ history: 'You’ve written before', same_org: 'Your organisation', unknown: 'History not checked' })[c.relationship.basis] : (c.relationshipLabel || A.words(c.party?.kind));
D.ava = (c, cls = '') => `<span class="ava ${cls}" style="background:${tone(c.party?.display)}">${esc(c.party?.initials || '·')}</span>`;
/* ── The first read, truthfully (td77 beta; wording and stages from vnext/web/app.js firstReadView): until the mailbox
   has been read once, an empty category means "not read yet", never "all clear". ── */
const READ_ERR = { no_connection: 'Your mailbox is not connected to Xaviour.', transient_failure: 'Gmail did not answer in time.', ingest_failed: 'Something failed on Xaviour’s side while reading.', status_unavailable: 'Xaviour could not check the state of your mailbox.', not_enrolled: 'This account is not enrolled yet.', ingest_off: 'Reading is paused for maintenance.', never_checked: 'The first read has not started yet.' };
// Only the FIRST read takes over the stage. A later refresh (a background sync, a return to the tab) keeps the cards on
// screen and shows "checking Gmail…" in the status line; before td78 every refresh blanked the Dock to "Reading your mail…".
const firstReadPending = () => { const sy = S.header?.sync; return !!sy && (sy.firstRead || sy.checkedAt === null); };
function readStage(sy) { const p = sy.progress; if (!p) return 'Reading your mail'; if (p.stage === 'pulling') return 'Listing what arrived in the last 14 days';
  if (p.stage === 'reading') return p.bodiesTotal ? `Reading messages · ${p.bodiesRead} of ${p.bodiesTotal}` : 'Reading messages';
  if (p.stage === 'evidence') return p.bodiesTotal ? `Checking details · ${p.bodiesRead} of ${p.bodiesTotal}` : 'Checking details'; return 'Saving what Xaviour understood'; }
function firstReadHtml() { const sy = S.header.sync;
  if (sy.state !== 'checking' && !sy.firstRead && sy.lastError) return `<div class="empty"><div class="orb"></div><h3>The first read did not finish.</h3>${esc(READ_ERR[sy.lastError] || 'The first read did not finish.')}<p>Nothing is shown as clear until your mailbox has been read once.</p><p>${sy.lastError === 'no_connection' ? '<a class="pill-btn" href="/api/auth/google/start">Connect Gmail</a>' : '<button class="pill-btn" data-retry>Try again</button>'}</p></div>`;
  return `<div class="empty" aria-live="polite"><div class="orb"></div><h3>Reading your mail…</h3><b>${esc(readStage(sy))}</b><p>${sy.backfillComplete === false ? 'The last 14 days are read in steps; the first results appear after the first step.' : 'First read of your mailbox. Nothing is shown until it is real.'}</p></div>`; }

/* ── the stage: one category across the whole space ── */
function renderStage(animate) {
  const cat = shown(), g = $('grid'), say = (title, lede, html) => { $('title').textContent = title; $('lede').innerHTML = lede; g.innerHTML = html; };
  if (cat === 'tidy') say(CATS.tidy.name, esc(CATS.tidy.lede()), D.tidyStage ? D.tidyStage() : '');
  else if (!S.loaded) say(CATS[cat].name, 'Reading your mailbox…', '<div class="empty"><div class="orb"></div>Opening what Xaviour has read…</div>');
  else if (S.reconnect || S.error) say(CATS[cat].name, '', S.reconnect
      ? `<div class="empty"><h3>Reconnect your Gmail.</h3>Xaviour’s access to your mailbox has expired or was withdrawn. Nothing has been read since.<p><a class="pill-btn" href="/api/auth/google/start">Reconnect Gmail</a></p></div>`
      : `<div class="empty"><h3>Xaviour couldn’t load this</h3>${esc(S.error)}<p><button class="pill-btn" data-retry>Try again</button></p></div>`);
  else if (firstReadPending() && !D.cards(cat).length) say(CATS[cat].name, '', firstReadHtml());
  else { const v = C.stage(cat); say(v.title, v.lede, v.html); }   // dock-calm.js: every word and count from the loaded cards
  C.renderPop();
  if (animate) { g.classList.remove('swap'); void g.offsetWidth; g.classList.add('swap'); }
}
D.revealCard = id => { const el = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`); el?.scrollIntoView({ block: 'nearest' }); return el; };

D.render = () => { renderChrome(); renderStage(); if (S.open && D.renderFocus) D.renderFocus(); };
D.renderStage = renderStage;
D.renderChrome = renderChrome;

/* ── card ⇄ Focus morph (View Transitions), graceful without ── */
function morph(update, from, to) {
  if (!document.startViewTransition || D.motionOff()) { update(); return; }
  if (from) from.style.viewTransitionName = 'focus';
  const t = document.startViewTransition(() => { if (from) from.style.viewTransitionName = ''; update(); const el = to && to(); if (el) el.style.viewTransitionName = 'focus'; });
  t.ready.catch(() => {});
  t.finished.catch(() => {}).finally(() => { const el = to && to(); if (el) el.style.viewTransitionName = ''; });
}
D.openItem = id => {
  const card = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  closePop();
  morph(() => { D.enterFocus(id); document.body.classList.add('focused'); }, card, () => $('focus'));
  setTimeout(() => $('focus').querySelector('[data-close]')?.focus(), 60);
};
D.closeItem = () => {
  const id = S.open; if (!id) return;
  morph(() => { S.open = null; S.flash = null; document.body.classList.remove('focused'); renderChrome(); renderStage(); D.revealCard(id); }, $('focus'), () => document.querySelector(`.card[data-id="${CSS.escape(id)}"]`));
  setTimeout(() => document.querySelector(`.card[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }), 600);
};

let tt;
D.toast = (text, undo) => {
  $('toastText').textContent = text; S.undo = undo || null; $('undo').hidden = !undo;
  $('toast').classList.add('on'); clearTimeout(tt); tt = setTimeout(() => $('toast').classList.remove('on'), 4500);
};

/* ── preferences: dock order and visibility, display, view (saved on this device; never mail content) ── */
function persist() { $('saveState').textContent = L.save(store, D.CFG) ? 'Saved on this device' : 'Not saved — storage unavailable'; }
function update(path, value) { D.CFG = L.set(D.CFG, path, value); persist(); applySettings(); }
function renderSettings() {
  if (document.activeElement !== $('nameIn')) $('nameIn').value = D.CFG.view.name;
  $('dockPrefs').innerHTML = D.CFG.dock.order.map((id, i, o) => { const off = D.CFG.dock.hidden.includes(id), name = CATS[id].name;
    return `<div class="row dockrow${off ? ' off' : ''}" role="listitem"><span class="ic">${svg(id)}</span><span class="nm">${name}</span>
      <button class="mv" data-mv="${id}" data-d="-1" aria-label="Move ${name} up" ${i === 0 ? 'disabled' : ''}>${svg('up')}</button>
      <button class="mv" data-mv="${id}" data-d="1" aria-label="Move ${name} down" ${i === o.length - 1 ? 'disabled' : ''}>${svg('down')}</button>
      <button class="sw-mini" role="switch" data-hide="${id}" aria-checked="${!off}" aria-label="Show ${name} in the dock"><span class="switch"></span></button></div>`; }).join('');
  document.querySelectorAll('#settings [role=switch][data-set]').forEach(b => { const [a, k] = b.dataset.set.split('.'); b.setAttribute('aria-checked', D.CFG[a][k]); });
  document.querySelectorAll('#settings .seg[data-set]').forEach(g => { const [a, k] = g.dataset.set.split('.');
    g.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.val === D.CFG[a][k])); });
}
function applySettings() {
  document.body.classList.remove(...L.ALL_BODY_CLASSES);
  document.body.classList.add(...L.bodyClasses(D.CFG));
  if (D.motionOff()) $('dock').querySelectorAll('button').forEach(b => b.style.setProperty('--s', 1));
  const was = S.cat;
  S.order = L.visibleOrder(D.CFG.dock); S.cat = L.currentCat(D.CFG.dock, S.cat);
  document.querySelectorAll('#pop [data-density]').forEach(b => b.setAttribute('aria-pressed', b.dataset.density === D.CFG.view.density));
  document.querySelectorAll('#pop [data-deftab]').forEach(b => b.setAttribute('aria-pressed', b.dataset.deftab === D.CFG.view.deftab));
  document.querySelector('#pop [data-toggle=ai]').setAttribute('aria-checked', D.CFG.view.ai);
  renderSettings(); renderChrome(); renderStage(was !== S.cat);
}
const settingsOn = () => !$('settings').hidden;
D.settingsOn = settingsOn;
function openSettings() {
  closePop(); $('svBack').textContent = CATS[S.cat].name;
  $('settings').hidden = false; document.body.classList.add('in-settings'); $('meBtn').setAttribute('aria-expanded', 'true');
  scrollTo(0, 0); $('setTitle').focus({ preventScroll: true });
}
function closeSettings() {
  if (!settingsOn()) return;
  const inside = $('settings').contains(document.activeElement) || document.activeElement === document.body;
  $('settings').hidden = true; document.body.classList.remove('in-settings'); $('meBtn').setAttribute('aria-expanded', 'false');
  scrollTo(0, 0); renderStage(true);
  if (inside) $('meBtn').focus();
}
function jumpTo(id) {
  const sec = $(id), h = sec.querySelector('h2');
  $('settings').querySelectorAll('[data-sv-jump]').forEach(b => b.setAttribute('aria-current', b.dataset.svJump === id));
  sec.scrollIntoView({ behavior: D.motionOff() ? 'auto' : 'smooth', block: 'start' });
  h.tabIndex = -1; h.focus({ preventScroll: true });
}
function settingsClick(t) {
  if (t.id === 'meBtn') { settingsOn() ? closeSettings() : openSettings(); return true; }
  if (t.dataset.closeSettings !== undefined) { closeSettings(); return true; }
  if (t.dataset.svJump) { jumpTo(t.dataset.svJump); return true; }
  if (t.dataset.resetSettings !== undefined) { D.CFG = L.normalize(null); persist(); applySettings(); D.toast('Preferences reset to defaults'); return true; }
  if (t.dataset.mv) { const id = t.dataset.mv, d = +t.dataset.d; D.CFG = { ...D.CFG, dock: L.moveCat(D.CFG.dock, id, d) }; persist(); applySettings();
    const again = $('dockPrefs').querySelector(`[data-mv="${id}"][data-d="${d}"]`);
    (again && !again.disabled ? again : $('dockPrefs').querySelector(`[data-mv="${id}"]:not(:disabled)`))?.focus(); return true; }
  if (t.dataset.hide) { const id = t.dataset.hide, r = L.toggleHidden(D.CFG.dock, id);
    if (r.refused) { D.toast('The dock keeps at least one category'); return true; }
    D.CFG = { ...D.CFG, dock: { order: r.order, hidden: r.hidden, badges: r.badges } }; persist(); applySettings();
    $('dockPrefs').querySelector(`[data-hide="${id}"]`)?.focus(); return true; }
  if (t.dataset.set && t.getAttribute('role') === 'switch') { update(t.dataset.set, t.getAttribute('aria-checked') !== 'true'); return true; }
  const g = t.parentElement && t.parentElement.closest('#settings .seg[data-set]');
  if (g && t.dataset.val) { update(g.dataset.set, t.dataset.val); return true; }
  return false;
}
function closePop() { $('pop').classList.remove('on'); $('setBtn').setAttribute('aria-expanded', 'false'); }

/* ── input ── */
let dragId = null;
$('dock').addEventListener('dragstart', e => { const b = e.target.closest('[data-cat]'); if (!b) return; dragId = b.dataset.cat; b.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
$('dock').addEventListener('dragover', e => {
  const b = e.target.closest('[data-cat]'); if (!b || !dragId) return; e.preventDefault();
  $('dock').querySelectorAll('.drop-before').forEach(x => x.classList.remove('drop-before')); if (b.dataset.cat !== dragId) b.classList.add('drop-before');
});
$('dock').addEventListener('drop', e => { const b = e.target.closest('[data-cat]'); if (!b || !dragId) return; e.preventDefault(); D.CFG = { ...D.CFG, dock: L.dropBefore(D.CFG.dock, dragId, b.dataset.cat) }; persist(); });
$('dock').addEventListener('dragend', () => { dragId = null; applySettings(); });

D.go = cat => { S.cat = cat; renderChrome(); renderStage(true); if (cat === 'tidy' && D.tidyEnter) D.tidyEnter(); };
document.addEventListener('click', e => {
  if (!e.target.closest('#pop,#setBtn')) closePop();
  const t = e.target.closest('button,a'); if (!t) { if (S.plusOpen) { S.plusOpen = false; renderChrome(); } if (e.target.id === 'scrim') S.askv?.open ? D.closeAsk() : S.nw ? D.closeCompose() : D.closeItem(); return; }
  if (t.tagName === 'A') return;
  // The dock's +: New email or Ask Xaviour (one entry point for writing; the top bar no longer has its own).
  if (t.id === 'dockPlus') { S.plusOpen = !S.plusOpen; renderChrome(); return; }
  if (S.plusOpen) { S.plusOpen = false; renderChrome(); if (t.id !== 'newBtn' && t.id !== 'askBtn') return; }
  if (D.composeClick && D.composeClick(t)) return;
  if (settingsClick(t)) return;
  if (t.id === 'setBtn') { const on = !$('pop').classList.contains('on'); $('pop').classList.toggle('on', on); t.setAttribute('aria-expanded', on); return; }
  if (t.dataset.density) { update('view.density', t.dataset.density); return; }
  if (t.dataset.deftab) { update('view.deftab', t.dataset.deftab); return; }
  if (t.dataset.toggle === 'ai') { update('view.ai', t.getAttribute('aria-checked') !== 'true'); return; }
  if (t.dataset.retry !== undefined) {
    // A failed first read asks the server to read again (as the canvas's Try again does); any other error just reloads.
    const sy = S.header?.sync, readFailed = sy && sy.lastError && sy.checkedAt === null;
    S.loaded = false; renderStage();
    (readFailed ? fetch('/api/vnext/sync', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {}) : Promise.resolve()).then(() => { S.polls = 0; D.load(); });
    return; }
  if (t.dataset.cat) { D.go(t.dataset.cat); return; }
  if (t.classList.contains('card') && t.dataset.id) { D.openItem(t.dataset.id); return; }
  if (C.click(t)) return;
  if (t.id === 'xavBtn') { D.openAsk(); return; }
  if (t.id === 'undo') { const u = S.undo; S.undo = null; $('toast').classList.remove('on'); if (u) u(); return; }
  if (D.tidyClick && D.tidyClick(t)) return;
  if (D.focusClick) D.focusClick(t);
});
document.addEventListener('keydown', e => {
  if (D.composeKey && D.composeKey(e)) return;
  if (D.focusKey && D.focusKey(e)) return;
  if (e.target.matches('textarea,input')) { if (e.key === 'Escape') e.target.blur(); return; }
  if (e.key === 'Escape' && C.escape()) return;
  if (e.key === 'Escape' && S.plusOpen) { S.plusOpen = false; renderChrome(); return; }
  if (e.key === 'Escape') { if (settingsOn()) closeSettings(); else if ($('pop').classList.contains('on')) closePop(); else if (S.open) D.closeItem(); return; }
  if (!S.open && !settingsOn() && !e.metaKey && !e.ctrlKey && !e.altKey && L.catForKey(D.CFG.dock, e.key)) D.go(L.catForKey(D.CFG.dock, e.key));
});
// The name for the greeting: saved as typed (cleaned by DockLogic), on this device only.
$('nameIn').addEventListener('change', e => update('view.name', e.target.value));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.loaded && !S.busy) D.load(true); });

/* ── boot: the session (who and which mailbox), then the projection ── */
D.boot = async () => {
  applySettings();
  const s = await A.API.session();
  if (s.status === 401) { location.href = '/'; return; }
  if (s.ok) { $('acctName').textContent = s.body?.name || 'Your mailbox'; $('acctNote').textContent = s.body?.note || $('acctNote').textContent; }
  await D.load();
  setInterval(() => { if (document.visibilityState === 'visible' && !S.busy && !S.open && !S.nw) D.load(true); }, 60000);   // as V4: a minute while visible
};
})();
