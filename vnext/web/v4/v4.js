/* Xaviour V4 · core: state and saved preferences, loading the projection (/api/vnext/situations) with the same polling
   rules as the current canvas, the shell (sidebar, "Working for you", header status, phone tab bar), the card system,
   Today as a briefing in lanes (with close-or-confirm quick decisions), and the Decisions and Waiting views. Focus Mode and the intelligence panel: v4-focus.js. Handled and Gmail
   cleanup: v4-handled.js. Compose: v4-compose.js. The orb, Ask, events and boot: v4-orb.js. */
(() => {
const A = window.V4API, $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* Preferences persist per browser (Today summaries, agents section, appearance). Storage may be unavailable. */
const PREF_KEY = 'xv4.prefs';
const DEFAULTS = { showWorth: true, showWaiting: true, showHandled: true, agentsOpen: false, theme: 'light' };
const loadPrefs = () => { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREF_KEY) || '{}') }; } catch { return { ...DEFAULTS }; } };
const V = window.V4 = {
  A, $, esc, prefs: loadPrefs(),
  S: { view: 'today', focus: null, back: 'today', hl: null, header: null, cards: [], loaded: false, reconnect: false, error: null,
    details: {}, edits: {}, sources: {}, stOpen: null, srcOpen: null, altsOpen: false, busy: false, flash: null, note: null,
    sumOpen: {}, laneOpen: {}, quick: {}, whyOpen: {}, chooseMore: false, sent: [], hTab: 'activity', search: '', history: null, tidy: null, polls: 0, pollTimer: null }
};
V.savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(V.prefs)); } catch {} };

const I = {
  today: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.6"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1"/></svg>',
  decisions: '<svg viewBox="0 0 16 16"><path d="m2 8.5 3 3 6.5-7M8.5 11l1 .8 5-6.3"/></svg>',
  waiting: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></svg>',
  handled: '<svg viewBox="0 0 16 16"><rect x="2.5" y="3" width="11" height="3" rx="1"/><path d="M3.5 6v6a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6M6.5 8.5h3"/></svg>',
  check: '<svg viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7"/></svg>', chev: '<svg viewBox="0 0 16 16"><path d="m6 4 4 4-4 4"/></svg>',
  left: '<svg viewBox="0 0 16 16"><path d="m10 4-4 4 4 4"/></svg>', down: '<svg viewBox="0 0 16 16"><path d="m4 6 4 4 4-4"/></svg>',
  back: '<svg viewBox="0 0 16 16"><path d="M13 8H3m4-4L3 8l4 4"/></svg>', x: '<svg viewBox="0 0 16 16"><path d="m4 4 8 8m0-8-8 8"/></svg>',
  bang: '<svg viewBox="0 0 16 16"><path d="M8 4v5M8 11.5v.1"/></svg>', spark: '<svg viewBox="0 0 16 16"><path d="M8 2.5 9.2 6.8 13.5 8 9.2 9.2 8 13.5 6.8 9.2 2.5 8l4.3-1.2z"/></svg>',
  sliders: '<svg viewBox="0 0 16 16"><path d="M3 5h6M12 5h1M3 11h1M7 11h6"/><circle cx="10.5" cy="5" r="1.5"/><circle cx="5.5" cy="11" r="1.5"/></svg>',
  search: '<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>', op: '<svg viewBox="0 0 16 16"><path d="M3 8h7m-3-3 3 3-3 3M13 3v10"/></svg>'
};
V.I = I;
const CAP_COLOR = { Post: '#a9c5e5', Chrono: '#b2c8ba', Scribe: '#aabec5', Circle: '#d6b8b1', Relay: '#beb5d3', Guardian: '#c9b98f' };
V.mark = cap => `<i class="mark" style="--c:${CAP_COLOR[cap] || '#bbb'}" title="${esc(cap)}"></i>`;
V.av = (initials, cls = '') => `<span class="av ${cls}" aria-hidden="true">${esc(initials || '·')}</span>`;

/* ── sections, from the server's own placement (candidateSection) ── */
const of = (...secs) => V.S.cards.filter(c => secs.includes(c.candidateSection));
V.decisions = () => of('NOW', 'DECIDE');
V.worth = () => of('WORTH_KNOWING');
V.waiting = () => of('WAITING');
V.handled = () => of('HANDLED');
V.card = id => V.S.cards.find(c => c.situationId === id) || null;

/* ── loading: the projection, then (while a read runs) the same polling cadence as the current canvas ── */
V.load = async (quiet) => {
  const r = await A.API.list();
  if (r.status === 401) { location.href = '/'; return; }
  if (r.status === 409 && r.body?.reconnectRequired) { V.S.reconnect = true; V.S.loaded = true; V.render(); return; }
  if (!r.ok) { V.S.error = A.refusal(r); V.S.loaded = true; if (!quiet) V.render(); return; }
  const f = V.S.focus?.id, hadReply = f && V.S.details[f]?.prepared;
  Object.assign(V.S, { header: r.body.header, cards: r.body.situations || [], loaded: true, reconnect: false, error: null });
  V.render(); schedule();
  if (hadReply && V.card(f) && !V.card(f).preparedAction) V.refreshFocus?.();
};
function schedule() {
  clearTimeout(V.S.pollTimer);
  const sync = V.S.header?.sync;
  if (sync && (sync.state === 'checking' || sync.firstRead) && V.S.polls < 60) { V.S.pollTimer = setTimeout(() => { V.S.polls++; V.load(true); }, V.S.polls < 10 ? 3000 : 6000); }
  else V.S.polls = 0;
}

/* ── render pipeline: view transitions keep the selected card and the canvas in one continuous space ── */
V.update = (fn, animate = true) => { const run = () => { fn && fn(); V.render(); }; if (animate && !reduce && document.startViewTransition) document.startViewTransition(run); else run(); };
V.render = () => {
  document.body.classList.toggle('focusing', V.S.view === 'focus');
  nav(); agents(); top();
  $('#view').className = 'view' + (V.S.view === 'focus' ? ' wide' : '');
  $('#view').innerHTML = !V.S.loaded ? skeleton() : V.S.reconnect ? reconnect() : V.S.view === 'focus' ? V.focusView() : V.S.view === 'handled' ? V.handledView() : ({ today, decisions, waiting })[V.S.view]();
  V.afterRender && V.afterRender();
};
V.go = view => V.update(() => { Object.assign(V.S, { view, focus: null, altsOpen: false, srcOpen: null, note: null }); $('#scroll').scrollTop = 0; if (view === 'handled' && V.handledEnter) V.handledEnter(); });

/* ── shell ── */
const SPACES = [['today', 'Today'], ['decisions', 'Decisions'], ['waiting', 'Waiting'], ['handled', 'Handled']];
function nav() {
  const S = V.S, here = S.view === 'focus' ? ({ waiting: 'waiting', handled: 'handled' }[S.focus.list] || 'decisions') : S.view;
  const n = S.loaded && !S.reconnect ? { decisions: V.decisions().length, waiting: V.waiting().length, handled: V.handled().length } : {};
  $('#nav').innerHTML = SPACES.map(([id, l]) => `<button data-go="${id}" class="${here === id ? 'on' : ''}" ${here === id ? 'aria-current="page"' : ''}>${I[id]}${l}${n[id] != null ? `<span class="n${id === 'decisions' && n[id] ? ' hot' : ''}">${n[id] || ''}</span>` : ''}</button>`).join('');
  $('#tabbar').innerHTML = SPACES.map(([id, l]) => `<button data-go="${id}" class="${here === id ? 'on' : ''}">${I[id]}${l}${id === 'decisions' && n.decisions ? `<span class="n">${n.decisions}</span>` : ''}</button>`).join('');
}
/* "Working for you": collapsed by default; the server's presence states, never a made-up activity. */
const PRES = { bright: 'active on your mail', soft: 'a little to follow', dim: 'quiet', cannot_check: 'can’t check right now' };
const CAPS = { Post: 'Mail', Chrono: 'Time', Scribe: 'Promises & waiting', Circle: 'People' };
function agents() {
  const open = V.prefs.agentsOpen, p = V.S.header?.presences || {};
  const busy = V.S.header?.sync?.state === 'checking';
  $('#agents').className = 'agents' + (open ? ' open' : '');
  $('#agents').innerHTML = `<button class="agents-h" data-act="agents" aria-expanded="${open}">${I.chev}Working for you<span class="agents-sum">${busy ? 'reading…' : Object.keys(CAPS).filter(k => p[k] === 'cannot_check').length ? 'needs attention' : 'all quiet'}</span></button>
    ${open ? `<ul>${Object.entries(CAPS).map(([c, what]) => `<li class="${busy && c === 'Post' ? 'busy' : ''}">${V.mark(c)}<b>${c}</b><small>${esc(what)} · ${esc(PRES[p[c]] || 'quiet')}</small></li>`).join('')}</ul>` : ''}`;
}
function top() {
  const S = V.S;
  let crumb = `${{ today: 'Today', decisions: 'Decisions', waiting: 'Waiting', handled: 'Handled' }[S.view] || ''}<span class="dim">${S.view === 'today' ? esc(new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })) : ''}</span>`;
  if (S.view === 'focus') { const c = V.card(S.focus.id); crumb = `<button data-act="back">${({ waiting: 'Waiting', handled: 'Handled', worth: 'Today' }[S.focus.list]) || 'Decisions'}</button><span class="sep">/</span><span class="dim">${esc(c?.party?.display || '')}</span>`; }
  $('#crumb').innerHTML = crumb;
  const st = $('#status'), sync = S.header?.sync, gmail = (S.header?.sources || []).find(s => s.source === 'Gmail');
  let mode = 'idle', text = 'Connecting…';
  if (S.reconnect || sync?.state === 'reconnect' || gmail?.state === 'reconnect') { mode = 'news'; text = 'Gmail needs reconnecting'; }
  else if (sync?.state === 'checking') { mode = 'busy'; const p = sync.progress; text = p ? (p.stage === 'reading' || p.stage === 'evidence' ? `Reading ${p.bodiesRead} of ${p.bodiesTotal} messages` : p.stage === 'pulling' ? `Fetching new mail · ${p.pulled}` : 'Saving what it understood') : 'Checking Gmail'; }
  else if (sync?.state === 'degraded') { mode = 'news'; text = 'Gmail is slow to answer · showing what is stored'; }
  else if (S.header) { text = `Up to date${sync?.checkedAt ? ` · checked ${A.time(sync.checkedAt)}` : gmail?.asOf ? ` · checked ${A.time(gmail.asOf)}` : ''}`; }
  if (S.note) { mode = S.note.mode; text = S.note.text; }
  st.className = 'status ' + mode; st.innerHTML = `<i></i>${esc(text)}`;
}
/* A short outcome in the status line (only ever from a server response), then back to the source state. */
V.notify = (text, mode = 'news') => { clearTimeout(V.notify.t); V.S.note = { mode, text }; top(); V.notify.t = setTimeout(() => { V.S.note = null; top(); }, 5000); };
V.toast = t => { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(V.toast.t); V.toast.t = setTimeout(() => el.classList.remove('on'), 3200); };

/* ── cards ── */
V.decCard = (c, mode = 'compact') => {
  const S = V.S, click = mode === 'compact', b = A.badge(c), p = c.preparedAction;
  const ready = p ? (p.executableNow ? 'Reply ready' : 'Reply drafted · waits for Gmail to be current') : '';
  return `<article class="card${click ? ' click' : ' focused'}${S.hl === c.situationId && click ? ' hl' : ''}${c.attentionLevel === 'NOT_FULLY_UNDERSTOOD' ? ' unsure' : ''}" ${click ? `data-card="${esc(c.situationId)}" tabindex="0"` : ''} style="view-transition-name:c-${esc(c.situationId)}">
    <div class="c-top">${V.av(c.party?.initials)}<b>${esc(c.party?.display)}</b>${c.relationshipLabel ? `<span class="kind">${esc(c.relationshipLabel)}</span>` : ''}${b ? `<span class="badge ${b.tone}">${esc(b.text)}</span>` : ''}</div>
    <h3 class="c-title">${esc(c.title)}</h3><p class="c-why">${esc(c.reason)}</p>
    <div class="c-foot"><span class="c-rec"><span class="orb xs"></span><span class="rec-move">${esc(c.reasonCode === 'OPEN_ASK' && !p ? sentence1(c.recommendation?.move) + '.' : c.recommendation?.move || '')}</span>${ready ? `<span class="ready">${esc(ready)}</span>` : ''}</span>
      ${click ? `<button class="btn pri" data-open="${esc(c.situationId)}">Review</button>` : ''}</div>
  </article>`;
};
V.waitCard = (c, mode = 'compact') => {
  const S = V.S, w = c.waiting, click = mode === 'compact', due = w?.followUpAt && Date.parse(w.followUpAt) <= Date.now();
  const status = c.reasonCode === 'DEFERRED' ? 'Put off by you' : due ? 'Follow-up due' : w?.since ? `Since ${A.day(w.since)}` : 'Followed';
  const alert = c.reasonCode === 'DEFERRED' ? 'Comes back to Today when the time you chose arrives' : w?.followUpAt ? (due ? 'The follow-up date has passed' : `Back on Today ${A.day(w.followUpAt)} if nothing arrives`) : 'Xaviour watches for the reply';
  return `<article class="card${click ? ' click' : ' focused'}${S.hl === c.situationId && click ? ' hl' : ''}" ${click ? `data-card="${esc(c.situationId)}" data-list="waiting" tabindex="0"` : ''} style="view-transition-name:c-${esc(c.situationId)}">
    <div class="c-top">${V.av(c.party?.initials)}<b>${esc(w?.on || c.party?.display)}</b><span class="badge ${due ? 'late' : ''}">${esc(status)}</span></div>
    <p class="w-owed">${esc(w?.owed || c.title)}</p>
    <div class="w-meta"><span>${esc(c.title)}</span></div>
    <div class="w-alert">${V.mark('Scribe')}<span>${esc(alert)}</span>${click && w ? `<button class="btn sec" data-followup="${esc(c.situationId)}">Write a follow-up</button>` : ''}</div>
  </article>`;
};

/* ── views ── */
function skeleton() { return '<div class="stack">' + [1, 2, 3].map(() => '<div class="card skel"><div class="sk"></div><div class="sk w"></div><div class="sk s"></div></div>').join('') + '</div>'; }
function reconnect() { return `<div class="calm"><span class="orb lg"></span><div style="flex:1"><h3>Gmail needs reconnecting</h3><p>Xaviour can’t read your mailbox until you reconnect. Nothing was changed.</p></div><a class="btn pri" href="/api/auth/google/start">Reconnect Gmail</a></div>`; }
function firstRead() {
  const sync = V.S.header?.sync; if (!sync?.firstRead) return '';
  const p = sync.progress;
  return `<div class="calm" style="margin-bottom:12px"><span class="orb lg"></span><div><h3>Xaviour is reading your mailbox for the first time</h3><p>${p ? (p.bodiesTotal ? `Read ${p.bodiesRead} of ${p.bodiesTotal} messages that may need you.` : `Fetched ${p.pulled} messages.`) : 'Starting…'} Cards appear as soon as they’re understood.</p></div></div>`;
}
const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
function calm() {
  const sent = V.S.sent;
  return `<div class="calm" style="view-transition-name:calm"><span class="orb lg"></span><div style="flex:1"><h3>You’re clear for now.</h3><p>Nothing needs your judgment. Xaviour brings anything new here.</p>
    ${sent.length ? `<ul class="receipt">${sent.map(s => `<li>${I.check}<span><b>${esc(s.to)}</b> · ${esc(s.what)} · ${esc(A.time(s.at))}</span></li>`).join('')}</ul>` : ''}</div></div>`;
}
function summaries() {
  const S = V.S, P = V.prefs, out = [];
  const block = (key, icon, label, count, line, rows, go) => {
    const open = S.sumOpen[key];
    return `<div class="sum${open ? ' open' : ''}"><button class="sum-h" data-sum="${key}" aria-expanded="${!!open}">${icon}<b>${label}</b><span>${count}</span><span class="line">${esc(line)}</span>${I.down}</button>
      ${open ? `<div class="sum-b">${rows}<button class="sum-more" data-go="${go}">Open ${label} →</button></div>` : ''}</div>`;
  };
  const row = (c, extra = '') => `<button class="row" data-card="${esc(c.situationId)}" data-list="${extra}">${V.av(c.party?.initials)}<span class="grow">${esc(c.party?.display)} · ${esc(c.title)}</span>${A.badge(c) ? `<span class="badge ${A.badge(c).tone}">${esc(A.badge(c).text)}</span>` : ''}</button>`;
  const worth = V.worth(), wait = V.waiting(), done = V.handled();
  if (P.showWorth && worth.length) out.push(block('worth', I.spark, 'Worth knowing', worth.length, '· nothing to decide', worth.map(c => row(c, 'worth')).join(''), 'today'));
  if (P.showWaiting) { const due = wait.filter(c => c.waiting?.followUpAt && Date.parse(c.waiting.followUpAt) <= Date.now()); out.push(block('waiting', I.waiting, 'Waiting', wait.length, due.length ? `· ${due.length} follow-up${due.length > 1 ? 's' : ''} due` : '· nothing overdue', wait.map(c => row(c, 'waiting')).join(''), 'waiting')); }
  if (P.showHandled) out.push(block('handled', I.handled, 'Handled', done.length, '· understood, nothing changed in Gmail', done.slice(0, 8).map(c => row(c, 'handled')).join(''), 'handled'));
  return out.length ? `<div class="summaries">${out.join('')}</div>` : '';
}
/* ── Today: a briefing, not a list. Decisions are grouped by the kind of work they ask for, each lane with its own
   treatment, from the projection's own facts only (reason code and the fact its first sentence states, confirmed
   deadline, live window, prepared reply, the decisions the card offers). Due-now work is always shown in full; with
   many decisions the other lanes show their first items and say how many more there are. ── */
const nowMs = () => Date.parse(V.S.header?.now || '') || Date.now();
const sentence1 = s => String(s || '').split(/(?<=\.)\s/)[0].replace(/\.$/, '');
const dueIn = c => c.dueAt ? Math.floor((Date.parse(c.dueAt + 'T23:59:59Z') - nowMs()) / 864e5) : null;
/* Close-or-confirm decisions only: nothing is sent and the card states what they do. Replies, sends and anything
   Xaviour is unsure about always open the workspace. */
const QUICK = new Set(['acknowledge', 'confirm_settled']);
const quickOf = c => c.attentionLevel !== 'NOT_FULLY_UNDERSTOOD' && !c.preparedAction && c.primaryAction?.via === 'decision' && QUICK.has(c.primaryAction.action) ? c.primaryAction : null;
const LANES = [
  ['now', 'Due now', 'Time-bound. Always shown in full.'],
  ['you', 'Waiting on you', 'People expecting your answer or your word.'],
  ['clear', 'To act on', 'Things to handle where they live, or to confirm. Nothing is sent from Xaviour.'],
  ['look', 'Needs a closer look', 'Xaviour won’t judge these for you.'],
];
function laneOf(c) {
  if (c.liveNow || c.reasonCode === 'SEND_OUTCOME' || (dueIn(c) != null && dueIn(c) <= 2)) return 'now';
  if (c.attentionLevel === 'NOT_FULLY_UNDERSTOOD' || ['OWN_ADDRESS_UNPROVEN', 'AUTHORSHIP_DENIED', 'USER_FLAGGED'].includes(c.reasonCode)) return 'look';
  if (['OPEN_ASK', 'DEFER_DUE', 'USER_CLAIMED'].includes(c.reasonCode)) return 'you';
  return 'clear';
}
/* What kind of obligation this is, in a few words: the reason code, or the fact the server's reason states first. */
function kicker(c) {
  const r = c.reason || '';
  if (c.reasonCode === 'OPEN_ASK') return c.preparedAction ? 'Reply ready to check' : /^You said you would/.test(r) ? 'Your promise' : / may be asking /.test(r) ? 'Might need a reply' : 'Reply owed';
  return { EVIDENCE_ACTION: 'The message says you must act', DEFER_DUE: 'Back, as you asked', CONFIRM_SUGGESTED: 'Settled already?', CONFIRM_NOTICE_SETTLED: 'Settled already?', READ_AWAITING_DISMISS: 'Anything needed?', SEND_OUTCOME: 'A send wasn’t confirmed', NOT_UNDERSTOOD: 'Couldn’t be read safely', OWN_ADDRESS_UNPROVEN: 'Did you write this?' }[c.reasonCode] || sentence1(r);
}
/* Xaviour's move in one line: the recommendation's first sentence, and what is ready (never more than the card holds). */
function move(c) {
  if (c.reasonCode === 'OPEN_ASK' && !c.preparedAction && c.primaryAction?.action !== 'review' && !/^You said/.test(c.reason)) return 'Open it: Xaviour drafts a reply when facts it has verified answer the question; otherwise you write it.';
  if (c.preparedAction) return c.preparedAction.guardian?.verdict === 'BLOCK' ? 'Held by Guardian: open it to see why.' : `${sentence1(c.recommendation?.move)}. Nothing is sent until you confirm.`;
  return sentence1(c.recommendation?.move) + '.';
}
/* The one time fact a card carries: live window, confirmed deadline, or how long the other side has waited. */
function timeFact(c) {
  if (c.liveNow) return { k: 'Live until', v: A.time(c.liveNow.until || c.liveNow.expiresAt), tone: 'time' };
  const d = dueIn(c);
  // A weekday in the label and a short date in the value keep the lead column narrow ("Due Thu" · "29 Oct").
  const at = new Date(c.dueAt + 'T12:00:00Z'), wd = at.toLocaleDateString(undefined, { weekday: 'short' }), dm = at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  if (d != null) return { k: d < 0 ? 'Was due' : d <= 1 ? 'Due' : `Due ${wd}`, v: d < 0 ? dm : d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : dm, tone: d <= 2 ? 'time' : '' };
  if (c.reasonCode === 'SEND_OUTCOME') return { k: 'Check', v: 'First', tone: 'risk' };
  return null;
}
const ago = iso => { if (!iso) return ''; const h = (nowMs() - Date.parse(iso)) / 36e5; return h < 1 ? 'just now' : h < 23.5 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`; };
const vt = c => `style="view-transition-name:c-${esc(c.situationId)}"`;
const hlc = c => V.S.hl === c.situationId ? ' hl' : '';
/* A close-or-confirm button, or the server's answer once it came (an outcome only from the server). */
function quickBtn(c) {
  const q = quickOf(c), st = V.S.quick[c.situationId]; if (!q) return '';
  if (st?.done) return `<span class="q-done">${I.check}${esc(st.done)}</span>`;
  return `<button class="btn sec q" data-quick="${esc(c.situationId)}" data-qa="${esc(q.action)}" title="${esc(c.recommendation?.approve || '')}" ${st?.busy ? 'disabled' : ''}>${st?.busy ? 'Working…' : esc(q.label)}</button>`;
}
const qErr = c => V.S.quick[c.situationId]?.err ? `<p class="q-err" role="alert">${esc(V.S.quick[c.situationId].err)}</p>` : '';
const openLabel = c => c.preparedAction ? (c.primaryAction?.label || 'Check & approve') : c.reasonCode === 'OPEN_ASK' && !/^You said/.test(c.reason) ? 'Reply' : 'Open';

/* Due now: the time fact leads, in its own column. */
const leadCard = c => { const t = timeFact(c);
  return `<article class="card click lead${hlc(c)}" data-card="${esc(c.situationId)}" tabindex="0" ${vt(c)}>
    <div class="lead-when ${t?.tone || ''}"><small>${esc(t?.k || 'Now')}</small><b>${esc(t?.v || '')}</b></div>
    <div class="lead-body"><p class="kick">${esc(kicker(c))}<span class="who">· ${esc(c.party?.display)}</span></p>
      <h3 class="c-title">${esc(c.title)}</h3><p class="xline"><span class="orb xs"></span>${esc(move(c))}</p>
      <div class="acts">${quickBtn(c)}<button class="btn ${quickOf(c) ? 'ghost' : 'pri'}" data-open="${esc(c.situationId)}">${esc(openLabel(c))}</button></div>${qErr(c)}</div>
  </article>`; };
/* Waiting on you: the person and what they are owed lead; the subject is the context. */
const personCard = c => { const t = timeFact(c);
  return `<article class="card click pcard${hlc(c)}" data-card="${esc(c.situationId)}" tabindex="0" ${vt(c)}>
    ${V.av(c.party?.initials, 'lg')}<div class="p-body"><p class="kick">${esc(kicker(c))}<span class="who">· ${esc(c.party?.display)}${c.relationshipLabel && c.relationshipLabel !== 'Not known to Xaviour' ? ` · ${esc(c.relationshipLabel)}` : ''}</span>
      <span class="age">${t ? `<span class="badge ${t.tone}">${esc(t.k)} ${esc(t.v)}</span>` : esc(ago(c.activity?.latestAt))}</span></p>
      <h3 class="c-title">${esc(c.title)}</h3><p class="xline ${c.preparedAction ? 'ready' : ''}"><span class="orb xs"></span>${esc(move(c))}</p></div>
    <button class="btn pri" data-open="${esc(c.situationId)}">${esc(openLabel(c))}</button>
  </article>`; };
/* To act on / closer look: one quiet tray of compact rows; the lane line says what they share ("act where the sender
   asks", "won't judge these") and the date chip any deadline, so a row adds Xaviour's move only when it differs:
   the settle-or-read questions. */
const trayRow = c => { const t = timeFact(c), shared = !/^(CONFIRM_|READ_AWAITING)/.test(c.reasonCode);
  return `<div class="trow click${hlc(c)}" data-card="${esc(c.situationId)}" tabindex="0" ${vt(c)}>
    ${V.av(c.party?.initials)}<span class="t-main"><b>${esc(c.title)}</b><small>${esc(kicker(c))} · ${esc(c.party?.display)}${shared ? '' : ` · ${esc(move(c))}`}</small>${qErr(c)}</span>
    ${t ? `<span class="badge ${t.tone}">${esc(t.k)} ${esc(t.v)}</span>` : ''}${quickBtn(c)}<span class="t-go">${I.chev}</span></div>`; };

function lanes(p) {
  const S = V.S, many = p.length > 8, LIMIT = { now: Infinity, you: 3, clear: 3, look: 2 };
  const by = Object.fromEntries(LANES.map(([k]) => [k, []]));
  p.forEach(c => by[laneOf(c)].push(c));
  by.now.sort((a, b) => (dueIn(a) ?? -99) - (dueIn(b) ?? -99)); // live/send checks first, then the nearest deadline
  return LANES.filter(([k]) => by[k].length).map(([k, title, sub]) => {
    const all = by[k], shown = many && !S.laneOpen[k] ? all.slice(0, LIMIT[k]) : all, more = all.length - shown.length;
    const body = k === 'now' ? `<div class="stack">${shown.map(leadCard).join('')}</div>` : k === 'you' ? `<div class="stack">${shown.map(personCard).join('')}</div>`
      : `<div class="tray ${k}">${shown.map(trayRow).join('')}</div>`;
    return `<section class="lane lane-${k}"><h2>${esc(title)}<span class="n">${all.length}</span><small>${esc(sub)}</small></h2>${body}
      ${more ? `<button class="lane-more" data-lane="${k}">${more} more ${k === 'you' ? (more === 1 ? 'person' : 'people') : k === 'clear' ? 'to act on' : 'to look at'} ${I.down}</button>` : many && all.length > LIMIT[k] ? `<button class="lane-more" data-lane="${k}">Show fewer</button>` : ''}</section>`;
  }).join('') + (many ? `<button class="lane-all" data-go="decisions">All ${p.length} decisions in one list →</button>` : '');
}
/* The opening line: what the lanes hold, or the server's own freshness warning when a source isn't current. */
function briefing(p) {
  const h = V.S.header, n = k => p.filter(c => laneOf(c) === k).length;
  const parts = [[n('now'), 'due now'], [n('you'), 'waiting on you'], [n('clear'), 'to act on'], [n('look'), 'for a closer look']].filter(x => x[0]).map(([k, w]) => `${k} ${w}`);
  const warn = ['DEGRADED', 'DISCONNECTED', 'CHECKING'].includes(h?.status) ? ` <span class="warn">${esc(h.message)}</span>` : '';
  return p.length ? `<b>${p.length} need${p.length === 1 ? 's' : ''} you</b> · ${parts.join(' · ')}.${warn}` : `<b>Nothing needs you.</b>${warn}`;
}
function today() {
  const p = V.decisions();
  return `<div class="greet"><div><h1>${greeting()}</h1><p>${briefing(p)}</p></div><button class="icon" data-act="customize" aria-label="Customise Today" title="Customise Today">${I.sliders}</button></div>
    ${V.S.error ? `<p class="caution" role="alert">${esc(V.S.error)}</p>` : ''}${firstRead()}
    ${p.length ? lanes(p) : V.S.header?.sync?.firstRead ? '' : calm()}
    ${summaries()}`;
}
/* One close-or-confirm decision from Today, through the same endpoint and version check as the workspace. */
V.quick = async (id, action) => {
  const S = V.S, c = V.card(id);
  if (!c || S.quick[id]?.busy || !quickOf(c) || quickOf(c).action !== action) return;
  S.quick[id] = { busy: true }; V.render();
  const r = await A.API.decide(id, { action, version: c.version });
  S.quick[id] = r.ok ? { done: A.SAID[r.body?.result?.status] || A.ACTION_PAST[action] || 'Done' } : { err: A.refusal(r) };
  V.render();
  // The answer stays on the row for a moment, then Today is read again (the item leaves when the server says so).
  if (r.ok) setTimeout(async () => { await V.load(true); delete S.quick[id]; V.render(); }, 1400); else V.load(true);
};
function decisions() {
  const p = V.decisions();
  return `<div class="greet"><div><h1>Decisions</h1><p>Only what Xaviour could not settle within the limits you set.</p></div></div>${p.length ? `<div class="stack">${p.map(c => V.decCard(c)).join('')}</div>` : calm()}`;
}
function waiting() {
  const w = V.waiting(), on = w.filter(c => c.reasonCode !== 'DEFERRED'), later = w.filter(c => c.reasonCode === 'DEFERRED');
  return `<div class="greet"><div><h1>Waiting</h1><p>What others owe you, and what you put off. Xaviour watches each one and brings it back when it’s due.</p></div></div>
    <div class="wgroup"><h2>Waiting on others <span>${on.length}</span></h2>${on.length ? `<div class="stack">${on.map(c => V.waitCard(c)).join('')}</div>` : '<p class="fine" style="color:var(--ink-3)">Nobody owes you a reply right now.</p>'}</div>
    ${later.length ? `<div class="wgroup"><h2>Put off by you <span>${later.length}</span></h2><div class="stack">${later.map(c => V.waitCard(c)).join('')}</div></div>` : ''}`;
}
})();
