/* Xaviour V4 · the floating Xaviour (the original Orbit engine, orb-engine.js), Ask in context (POST /api/vnext/ask with
   the page and the focused item), the pencil (Compose, v4-compose.js), event and keyboard wiring, menus and boot. The orb
   draws one still frame at rest and animates only while hovered, open or working. Answers are the server's text, its
   cards and its limitation, as returned. */
(() => {
const V = window.V4, A = V.A, { $, esc, I } = V;
const S = () => V.S;
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ── the orb ── */
let orb = null, raf = null, live = 0;
try { orb = makeOrb($('#orbit-canvas'), { particles: 12 }); orb.size(48, 48, .27); orb.frame(); $('#orbit-btn').classList.add('drawn'); } catch { orb = null; }
const loop = () => { if (!orb) return; orb.frame(); raf = live > 0 && !reduce && document.visibilityState === 'visible' ? requestAnimationFrame(loop) : null; };
const wake = on => { live = Math.max(0, live + (on ? 1 : -1)); if (live && raf === null) loop(); };
V.orbMood = m => { if (!orb) return; orb.setMood(m); if (m === 'think') { wake(true); setTimeout(() => wake(false), 1500); } if (reduce) orb.frame(); };
$('#orbit-btn').addEventListener('mouseenter', () => { wake(true); V.orbMood('listen'); });
$('#orbit-btn').addEventListener('mouseleave', () => { wake(false); if (!O.open) V.orbMood('idle'); });

/* ── the popover: Ask (and Compose) anchored to the orb ── */
const O = { open: false, answer: null };
const SPACE = { today: 'Now', decisions: 'Decide', waiting: 'Waiting', handled: 'Handled' };
function ctx() {
  const s = S();
  if (s.view === 'focus') { const c = V.card(s.focus.id); return { id: s.focus.id, c, label: c ? `${c.party?.display} · ${c.title}` : 'This item', space: ({ waiting: 'Waiting', handled: 'Handled' }[s.focus.list]) || 'Decide' }; }
  return { label: { today: 'Today', decisions: 'Decisions', waiting: 'Waiting', handled: 'Handled' }[s.view], space: SPACE[s.view] };
}
/* The suggestions the current canvas offers for each space (vnext/web/orbit.js), plus writing from context. */
function suggestions(c) {
  if (c.c) return ['Why is this here?', 'Anything important I missed?', ...(c.c.party?.ref && c.c.party.kind === 'person' ? [`Write a separate email to ${c.c.party.display}`] : [])];
  return ({ Now: ['What needs me now?', 'Anything important I missed?', 'Who haven’t I replied to?'], Decide: ['What do I need to decide?', 'Anything important I missed?'], Waiting: ['What am I waiting on?', 'Who owes me a reply?', 'Draft a follow-up'], Handled: ['What did you handle and why?', 'Anything important I missed?'] }[c.space] || []).concat(['Write a new email']);
}
function drawPop() {
  const c = ctx();
  $('#orbit-pop').innerHTML = `<div class="op-h"><span class="orb sm"></span><b>Xaviour</b><span class="op-ctx" title="What Xaviour is looking at">${esc(c.label)}</span><button class="icon" data-act="orb-close" aria-label="Close">${I.x}</button></div>
    <div class="op-b" id="op-b">${O.answer || `<p class="op-g">${c.c ? 'About this' : 'Ask about your mail'}</p>${suggestions(c).map(q => `<button class="op-item" data-oq="${esc(q)}">${I.spark}<span>${esc(q)}</span></button>`).join('')}`}</div>
    <form class="op-in" id="op-form"><input id="op-q" placeholder="${c.c ? 'Ask about this…' : 'Ask Xaviour…'}" autocomplete="off" maxlength="500" aria-label="Ask Xaviour"><kbd>↵</kbd></form>`;
}
V.showPop = wide => { O.open = true; $('#orbit').classList.add('open'); $('#orbit-btn').setAttribute('aria-expanded', 'true'); const p = $('#orbit-pop'); p.classList.remove('closing'); p.classList.toggle('wide', !!wide); p.hidden = false; wake(true); V.orbMood('listen'); orb?.hit(1); };
V.openOrb = () => { V.compose.close(); O.answer = null; V.showPop(false); drawPop(); $('#op-q').focus(); };
V.closeOrb = () => {
  if (!O.open) return; O.open = false; const p = $('#orbit-pop'); p.classList.add('closing');
  setTimeout(() => { p.hidden = true; p.classList.remove('closing'); V.compose.close(); }, reduce ? 0 : 140);
  $('#orbit').classList.remove('open'); $('#orbit-btn').setAttribute('aria-expanded', 'false'); wake(false); V.orbMood('idle');
};
V.openCompose = (prefill = {}) => {
  const c = ctx().c, p = c && c.party?.ref && c.party.kind === 'person' ? { ref: c.party.ref, name: c.party.display, initials: c.party.initials, label: c.relationshipLabel || '' } : null;
  V.compose.open({ to: prefill.to || p, about: prefill.about || (c ? c.title : null), intent: prefill.intent || '' });
};
async function ask(q) {
  if (/^write (a )?(new|separate) email|^draft a follow-up/i.test(q)) { if (/follow-up/i.test(q)) { const w = V.waiting().find(x => x.waiting?.ref); return w ? followUp(w.situationId) : V.openCompose(); } return V.openCompose(); }
  const c = ctx();
  $('#op-b').innerHTML = `<div class="thinking"><span class="orb sm"></span>Looking…</div>`; V.orbMood('think');
  const r = await A.API.ask({ question: q.slice(0, 500), space: c.space, ...(c.id ? { situationId: c.id } : {}) });
  const a = r.ok ? r.body : { text: A.refusal(r), cards: [], open: null, limitation: null };
  O.answer = `<div class="ans"><p class="q">${I.spark}${esc(q)}</p><p style="color:var(--ink);margin-top:6px;white-space:pre-line">${esc(a.text)}</p>
    ${(a.cards || []).length ? `<ul>${a.cards.map(k => `<li><button class="row" data-oa="open:${esc(k.situationId)}" style="padding:4px 0"><span class="grow"><b style="font-weight:600">${esc(k.title)}</b> · ${esc(k.line)}</span>${I.chev}</button></li>`).join('')}</ul>` : ''}
    ${a.open ? `<div class="acts"><button class="btn pri" data-oa="open:${esc(a.open.situationId)}">Open and review the reply</button></div>` : ''}
    ${a.limitation ? `<p class="fine" style="font-size:12px;color:var(--ink-3);margin-top:8px">${esc(a.limitation)}</p>` : ''}
    <div class="acts"><button class="link" data-act="orb-reset">Ask something else</button></div></div>`;
  if (O.open && !V.compose.active()) drawPop();
  V.orbMood('speak'); setTimeout(() => O.open && V.orbMood('listen'), 1400);
}
/* A follow-up to someone you wait on: the composer, addressed by reference and about that thread. */
function followUp(id) {
  const c = V.card(id), w = c?.waiting; if (!w) return;
  V.openCompose({ to: w.ref ? { ref: w.ref, name: w.on, initials: (w.on || '?').slice(0, 2).toUpperCase(), label: 'You are waiting on them' } : null, about: c.title, intent: `A short, kind follow-up about ${String(w.owed).toLowerCase()}, asked on ${A.day(w.since)}.` });
}

/* ── menus ── */
function menu(html, anchor) {
  const m = $('#menu'); m.innerHTML = html; m.hidden = false;
  const r = anchor.getBoundingClientRect(); m.style.top = Math.min(r.bottom + 6, innerHeight - m.offsetHeight - 8) + 'px'; m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + 'px';
}
const sw = on => `<span class="switch${on ? ' on' : ''}"></span>`;
const customizeHtml = () => `<p>Show on Today</p>${[['showWorth', 'Worth knowing'], ['showWaiting', 'Waiting summary'], ['showHandled', 'Handled summary']].map(([k, l]) => `<button data-pref="${k}" role="switch" aria-checked="${V.prefs[k]}">${l}${sw(V.prefs[k])}</button>`).join('')}<p style="font-weight:400">Saved on this device.</p>`;
const moreHtml = () => `<p>Appearance</p>${[['light', 'Light'], ['dark', 'Dark'], ['system', 'Match system']].map(([k, l]) => `<button data-appear="${k}" role="menuitemradio" aria-checked="${V.prefs.theme === k}">${l}${sw(V.prefs.theme === k)}</button>`).join('')}
  <p>Mailbox</p><button data-act="sync">Check Gmail now</button><button data-act="classic">Open the current canvas</button>`;
function applyTheme() { const t = V.prefs.theme || 'light', dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches); document.documentElement.dataset.theme = dark ? 'dark' : 'light'; }

/* ── events ── */
document.addEventListener('click', e => {
  const s = S(), b = e.target.closest('button,[data-card]');
  if (!e.target.closest('#menu') && !e.target.closest('[data-act="customize"],[data-act="more"]')) $('#menu').hidden = true;
  if (O.open && !e.target.closest('#orbit')) V.closeOrb();
  if (!b) return;
  const d = b.dataset;
  if (V.compose.active() && (d.cmp || d.cmpAdd || d.cmpDel || d.cmpTone) && V.compose.click(d)) return;
  if (d.oq) return ask(d.oq);
  if (d.oa) { V.closeOrb(); const id = d.oa.slice(5), c = V.card(id); return c ? V.enterFocus(id, c.candidateSection === 'WAITING' ? 'waiting' : c.candidateSection === 'HANDLED' ? 'handled' : 'decisions') : V.toast('That item changed. It has been refreshed.'); }
  if (d.followup) { e.stopPropagation(); return followUp(d.followup); }
  if (d.reply) { const c = V.card(d.reply); return c && V.openCompose({ to: { ref: c.party.ref, name: c.party.display, initials: c.party.initials, label: c.relationshipLabel || '' }, about: c.title, intent: '' }); }
  if (d.quick) return V.quick(d.quick, d.qa);
  if (d.lane) { s.laneOpen[d.lane] = !s.laneOpen[d.lane]; return V.update(); }
  if (d.go) return V.go(d.go);
  if (d.open) return V.enterFocus(d.open, 'decisions');
  if (d.card) return V.enterFocus(d.card, d.list || 'decisions');
  if (d.switch) return V.enterFocus(d.switch, s.focus.list);
  if (d.do) return V.doAction(d.do);
  if (d.fix) return V.correct(d.fix);
  if (d.src) return V.toggleSource(d.src, 'ev');
  if (d.st) return V.toggleSource(d.st, 'st');
  if (d.ftab) return V.focusTab(d.ftab);
  if (d.sum) { s.sumOpen[d.sum] = !s.sumOpen[d.sum]; return V.update(); }
  if (d.htab) return s.view === 'handled' ? V.handledTab(d.htab) : (V.go('handled'), V.handledTab(d.htab));
  if (d.hopen) { s.hOpen = s.hOpen === d.hopen ? null : d.hopen; return V.render(); }
  if (d.tidy) return V.tidyAct(d.tidy);
  if (d.tidyundo) return V.tidyUndo(d.tidyundo);
  if (d.pref) { V.prefs[d.pref] = !V.prefs[d.pref]; V.savePrefs(); V.render(); return menu(customizeHtml(), document.querySelector('[data-act="customize"]')); }
  if (d.appear) { V.prefs.theme = d.appear; V.savePrefs(); applyTheme(); return menu(moreHtml(), document.querySelector('[data-act="more"]')); }
  switch (d.act) {
    case 'back': return V.exitFocus();
    case 'prev': return V.step(-1);
    case 'next': return V.step(1);
    case 'approve': return V.approve();
    case 'reopen': return V.reopen();
    case 'alts': s.altsOpen = !s.altsOpen; s.chooseMore = false; s.tabSwitch = true; return V.render();
    case 'choose-more': s.chooseMore = true; s.tabSwitch = true; return V.render();
    case 'why': return V.toggleWhy();
    case 'agents': V.prefs.agentsOpen = !V.prefs.agentsOpen; V.savePrefs(); return V.render();
    case 'customize': return menu(customizeHtml(), b);
    case 'more': return menu(moreHtml(), b);
    case 'sync': $('#menu').hidden = true; V.notify('Checking Gmail…', 'busy'); return A.API.sync().then(r => { if (!r.ok) V.notify(A.refusal(r)); return V.load(); });
    case 'classic': location.href = '/'; return;
    case 'orb': return O.open && !V.compose.active() ? V.closeOrb() : V.openOrb();
    case 'compose': return O.open && V.compose.active() ? V.closeOrb() : V.openCompose();
    case 'orb-close': return V.closeOrb();
    case 'orb-reset': O.answer = null; drawPop(); return $('#op-q').focus();
  }
});
document.addEventListener('submit', e => { if (e.target.id === 'op-form') { e.preventDefault(); const v = $('#op-q').value.trim(); if (v) ask(v); } });
document.addEventListener('input', e => {
  const t = e.target, s = S();
  V.compose.input(t);
  if (t.dataset.draft) { s.edits[t.dataset.draft] = t.value; t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; const h = t.closest('.draft')?.querySelector('.dh'); if (h && !h.querySelector('.ed')) h.insertAdjacentHTML('beforeend', '<span class="ed">Edited</span>'); }
  if (t.id === 'find') { s.search = t.value; const p = t.selectionStart; V.render(); const f = $('#find'); f.focus(); f.setSelectionRange(p, p); }
});
document.addEventListener('keydown', e => {
  if (V.compose.key(e)) return;
  const s = S(), typing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName), k = e.key;
  if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === 'k') { e.preventDefault(); return O.open ? V.closeOrb() : V.openOrb(); }
  if (k === 'Escape') { if (O.open) return V.closeOrb(); if (!$('#menu').hidden) return ($('#menu').hidden = true); if (typing) return document.activeElement.blur(); if (s.view === 'focus') return V.exitFocus(); return; }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (k === '/') { e.preventDefault(); return V.openOrb(); }
  if (k === 'c' || k === 'C') { e.preventDefault(); return V.openCompose(); }
  if (s.view === 'focus') {
    if (k === 'j' || k === 'J') return V.step(1);
    if (k === 'k' || k === 'K') return V.step(-1);
    // No Enter shortcut in Focus: sending (or starting a new email) needs a deliberate click or Enter on the focused button itself.
    // E edits the prepared reply, which lives on Summary: go there first.
    if (k === 'e' || k === 'E') { if (s.ftab !== 'summary' && document.querySelector('[data-ftab]')) V.focusTab('summary'); const t = $('.draft textarea'); if (t) { e.preventDefault(); t.focus(); t.setSelectionRange(t.value.length, t.value.length); } }
    // Subtabs: 1–4 pick one; ← → move between them while a tab has focus (the tablist pattern).
    const tabs = [...document.querySelectorAll('[data-ftab]')];
    if (/^[1-4]$/.test(k) && tabs[+k - 1]) { e.preventDefault(); return V.focusTab(tabs[+k - 1].dataset.ftab); }
    if ((k === 'ArrowRight' || k === 'ArrowLeft') && document.activeElement?.dataset.ftab) { e.preventDefault(); const i = tabs.indexOf(document.activeElement); return V.focusTab(tabs[(i + (k === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length].dataset.ftab); }
    return;
  }
  const cards = [...document.querySelectorAll('#view [data-card]:is(.card,.trow)')];
  if ((k === 'ArrowDown' || k === 'j' || k === 'ArrowUp' || k === 'k') && cards.length) {
    e.preventDefault(); const ids = cards.map(x => x.dataset.card), i = ids.indexOf(s.hl), n = ids[(i + (k === 'ArrowDown' || k === 'j' ? 1 : -1) + ids.length) % ids.length] ?? ids[0];
    s.hl = n; V.render(); document.querySelector(`[data-card="${CSS.escape(n)}"]`)?.focus(); return;
  }
  if (k === 'Enter' && s.hl && document.activeElement?.tagName !== 'BUTTON') { const el = document.querySelector(`[data-card="${CSS.escape(s.hl)}"]`); return V.enterFocus(s.hl, el?.dataset.list || 'decisions'); }
});
/* Back to a tab after a while: re-read (the server decides whether Gmail needs a check). */
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') hiddenAt = Date.now(); else if (hiddenAt && Date.now() - hiddenAt > 60000) V.load(true); });

/* ── boot ── */
applyTheme(); matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
V.render(); V.load();
A.API.session().then(r => { if (r.ok) { $('#acct').textContent = r.body.name; $('#me').textContent = '·'; } });
})();
