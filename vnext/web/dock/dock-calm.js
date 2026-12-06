/* Xaviour Dock · the Calm Dock stage (design approved 9 Nov 2026, prototypes/xaviour-calm-dock), on real data.
   What it draws: Today (a greeting, the cards that need you, the ones that need your judgment, and what Xaviour is
   looking after), Catch up (what is only worth knowing, grouped), Waiting, People (a searchable directory with what is
   open with each person) and the two-pane pop-up that opens a group. Nothing is invented: every card, count, name and
   sentence comes from the loaded projection (Dock.S.cards) through the Dock's own wording (DockBrief); every button
   is an action the card itself offers, or opens Focus, Ask Xaviour or New email. Loaded before dock.js, which calls
   DockCalm.stage(cat) for the stage and DockCalm.click(t) for these controls. Prototype features with no real data
   behind them (moments, bulk "acknowledge all", storyline) are deliberately absent, not faked. */
(() => {
const D = () => window.Dock;
const P = { q: '', person: null, group: null, sel: null, busy: false };   // people search and selection; the open pop-up
const CHEV = '<svg class="cd-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const greeting = () => { const h = new Date().getHours(); return h >= 5 && h < 12 ? 'Good morning' : h >= 12 && h < 18 ? 'Good afternoon' : 'Good evening'; };
const sec = (cards, s) => cards.filter(c => c.candidateSection === s);
const whenOf = c => D().A.when(c.activity?.latestAt || c.dueAt);

/* One situation as a calm row: who, the situation in a sentence, the subject as a reference, what happens next. */
function row(c) {
  const d = D(), { esc, svg } = d, o = d.B.outcome(c), line = d.B.headline(c), subj = c.title && c.title !== '(no subject)' && c.title !== line ? c.title : '';
  return `<button class="card cd-row" data-id="${esc(c.situationId)}" aria-label="${esc(line)}, ${esc(c.party?.display)}">
    <span class="cd-av">${esc(c.party?.initials || '·')}</span><span class="cd-body">
      <span class="cd-who"><b>${esc(c.party?.display)}</b><span>${esc(d.relLabel(c))}</span><time>${esc(whenOf(c))}</time></span>
      <h3>${esc(line)}</h3>${subj ? `<p class="cd-subj">${esc(subj)}</p>` : ''}
      <span class="cd-foot"><span class="cd-ready ${esc(o.owner)}">${svg('spark')}<span>${esc(o.text)}</span></span>${d.chips(c, true)}</span></span>${CHEV}</button>`;
}
const rows = list => `<div class="cd-cards">${list.map(row).join('')}</div>`;
const clear = (b, s) => `<div class="cd-clear"><span class="orb" aria-hidden="true"></span><b>${b}</b><span>${s}</span></div>`;

/* Groups, from what the cards themselves say. A card whose reason names what happened ("A booking changed") groups
   under that sentence. The rest (the engine's catch-alls: judged from the subject, routine mail) have no family to
   group by, so they group by sender; senders with a single such card share one last group. */
const GENERIC = /^(Xaviour judged this|Routine mail|A consequential notice|Handled|Nothing is owed)/;
function groups(list) {
  const first = c => String(c.reason || '').split(/(?<=[.?!])\s+/)[0].replace(/[.]$/, ''), m = new Map(), bySender = new Map();
  const put = (key, label, c) => { if (!m.has(key)) m.set(key, { key, label, cards: [] }); m.get(key).cards.push(c); };
  for (const c of list) if (GENERIC.test(first(c)) || !first(c)) bySender.set(c.party?.display, (bySender.get(c.party?.display) || 0) + 1);
  for (const c of list) { const f = first(c), who = c.party?.display || 'Unknown sender';
    if (f && !GENERIC.test(f)) put(`r:${f}`, f, c); else if (bySender.get(c.party?.display) > 1) put(`s:${who}`, who, c); else put('one', 'Single updates', c); }
  const all = [...m.values()], one = all.filter(g => g.key === 'one');
  return [...all.filter(g => g.key !== 'one'), ...one];
}
const names = cards => [...new Set(cards.map(c => c.party?.display).filter(Boolean))];
const groupRow = (prefix, g) => { const { esc } = D(), n = g.key.startsWith('s:') ? g.cards.map(c => c.title).filter(Boolean) : names(g.cards);
  return `<button class="cd-catrow" data-group="${prefix}:${esc(g.key)}"><span class="cd-num">${g.cards.length}</span><span class="cd-t"><b>${esc(g.label)}</b>
    <span>${esc(n.slice(0, 3).join(' · '))}${n.length > 3 ? ` and ${n.length - 3} more` : ''}</span></span>${CHEV}</button>`; };
// `top`: only the largest few groups (Today's "Looked after" stays short); the rest are counted in a sentence, not listed.
const groupList = (prefix, list, top) => { let gs = groups(list); if (top) gs = gs.filter(g => g.key !== 'one').sort((x, y) => y.cards.length - x.cards.length).slice(0, top);
  const shown = gs.reduce((n, g) => n + g.cards.length, 0), rest = list.length - shown;
  return `<div class="cd-list">${gs.map(g => groupRow(prefix, g)).join('')}</div>${top && rest > 0 ? `<p class="cd-note">And ${plural(rest, 'more conversation', 'more conversations')}, each kept out of your way. Ask Xaviour to find any of them.</p>` : ''}`; };

function today(cards) {
  const now = sec(cards, 'NOW'), judge = sec(cards, 'DECIDE'), handled = sec(D().S.cards, 'HANDLED');
  const lede = `${now.length ? `<b>${plural(now.length, 'thing needs', 'things need')} you.</b>` : '<b>Nothing needs you right now.</b>'}${judge.length ? ` ${plural(judge.length, 'more needs', 'more need')} your judgment.` : ''}${handled.length ? ` Xaviour is looking after ${plural(handled.length, 'other conversation', 'other conversations')}.` : ''}`;
  const name = D().CFG.view.name;   // typed once in Settings; never guessed from the address
  return { title: `${greeting()}${name ? `, ${name}` : ''}.`, lede, html:
    (now.length ? `<section><p class="cd-label">Needs you</p>${rows(now)}</section>` : clear('You’re clear.', 'Xaviour will bring you the next thing that matters.'))
    + (judge.length ? `<section><p class="cd-label">Needs your judgment</p>${rows(judge)}</section>` : '')
    + (handled.length ? `<section><p class="cd-label">Looked after for you</p>${groupList('h', handled, 5)}<p class="cd-note">Nothing here was deleted. Open a group to see each one or bring it back.</p></section>` : '') };
}
function catchup(cards) {
  return { title: 'Catch up', lede: cards.length ? `<b>${plural(cards.length, 'update', 'updates')}</b> read for you. None needs a decision. Open a group if one catches your eye.` : '<b>Nothing new to know.</b>',
    html: cards.length ? groupList('w', cards) : clear('You’re caught up.', 'New updates are grouped here as they arrive.') };
}
function waiting(cards) {
  return { title: 'Waiting', lede: cards.length ? `<b>${plural(cards.length, 'conversation is', 'conversations are')} waiting on someone else.</b> Xaviour keeps watch and brings each back when it is time.` : '<b>You’re not waiting on anyone.</b>',
    html: cards.length ? rows(cards) : clear('Nothing to chase.', 'When you ask someone for something, Xaviour tracks it here.') };
}
/* People: everyone a card is open with (the server's own party), and what is open with each. No invented history. */
function people(cards) {
  const d = D(), { esc, svg } = d, by = new Map();
  for (const c of cards) { const k = c.party.ref || c.party.display; if (!by.has(k)) by.set(k, { key: k, name: c.party.display, initials: c.party.initials, rel: d.relLabel(c), cards: [] }); by.get(k).cards.push(c); }
  const q = P.q.trim().toLowerCase(), list = [...by.values()].filter(p => !q || p.name.toLowerCase().includes(q)), p = list.find(x => x.key === P.person) || list[0];
  const first = p ? p.name.split(/[\s@]/)[0] : '';
  return { title: 'People', lede: by.size ? `${plural(by.size, 'person has', 'people have')} something open with you.` : '<b>Nothing open with people.</b>',
    html: !by.size ? clear('Nothing open with people.', 'People appear here when a conversation with them is open.') :
    `<label class="cd-search">${svg('find')}<input id="peopleQ" placeholder="Search people" value="${esc(P.q)}" autocomplete="off" aria-label="Search people"></label>
    <div class="cd-people"><div class="cd-plist">${list.map(x => `<button class="cd-pbtn" data-person="${esc(x.key)}" aria-current="${!!p && x.key === p.key}"><span class="cd-av">${esc(x.initials || '·')}</span><span><b>${esc(x.name)}</b><small>${plural(x.cards.length, 'open conversation', 'open conversations')}</small></span></button>`).join('') || '<p class="cd-note">No one matches.</p>'}</div>
    ${p ? `<article class="cd-person"><header><span class="cd-av">${esc(p.initials || '·')}</span><div><h2>${esc(p.name)}</h2><small>${esc(p.rel)}</small></div></header>
      <div><p class="cd-label">Open now</p>${rows(p.cards)}</div>
      <div class="cd-acts"><button class="cd-quiet" data-ask-person="${esc(p.name)}">Ask Xaviour about ${esc(first)}</button><button class="cd-quiet" data-calm="new">New email</button></div></article>` : ''}</div>` };
}
const stage = cat => { const cards = D().cards(cat); return cat === 'catchup' ? catchup(cards) : cat === 'waiting' ? waiting(cards) : cat === 'people' ? people(cards) : today(cards); };

/* The pop-up for one group (Catch up, or what Xaviour is looking after): its cards on the left, the selected one read on
   the right with the action the card itself offers. Acknowledging is the card's own decision; Focus has the rest. */
function openGroup() {
  if (!P.group) return null;
  const [prefix, key] = P.group.split(/:(.*)/), pool = prefix === 'h' ? sec(D().S.cards, 'HANDLED') : D().cards('catchup');
  return groups(pool).find(g => g.key === key) || null;
}
function renderPop() {
  const el = document.getElementById('calmPop'); if (!el) return;
  const grp = openGroup(), list = grp ? grp.cards : [];
  if (!list.length) { P.group = null; el.hidden = true; el.innerHTML = ''; document.body.classList.remove('cd-popped'); return; }
  const d = D(), { esc, svg } = d, c = list.find(x => x.situationId === P.sel) || list[0], o = d.B.outcome(c), handled = P.group.startsWith('h:');
  const act = c.primaryAction && c.primaryAction.via === 'decision' && !handled ? c.primaryAction : null;
  P.sel = c.situationId; el.hidden = false; document.body.classList.add('cd-popped');
  el.innerHTML = `<button class="cd-scrim" data-calm="close" aria-label="Close"></button><section class="cd-panel" role="dialog" aria-modal="true" aria-label="${esc(grp.label)}">
    <div class="cd-phead"><div><small>${handled ? 'Looked after for you' : 'Catch up'} · ${list.length}</small><h2>${esc(grp.label)}</h2></div><button class="round" data-calm="close" aria-label="Close">${svg('x')}</button></div>
    <div class="cd-pbody"><div class="cd-tlines">${list.map(x => `<button class="cd-tline" data-gsel="${esc(x.situationId)}" aria-current="${x.situationId === c.situationId}"><span class="cd-av">${esc(x.party?.initials || '·')}</span><div><b>${esc(x.party?.display)} · ${esc(whenOf(x))}</b><span>${esc(x.title && x.title !== '(no subject)' ? x.title : d.B.headline(x))}</span></div></button>`).join('')}</div>
      <article class="cd-tdetail"><div class="cd-who"><b>${esc(c.party?.display)}</b><span>${esc(d.relLabel(c))}</span><time>${esc(whenOf(c))}</time></div>
        <h3>${esc(c.title && c.title !== '(no subject)' ? c.title : d.B.headline(c))}</h3>
        <div class="cd-insight"><div><h4>What Xaviour read</h4><p>${esc(c.reason)}</p></div><div><h4>What happens next</h4><p>${esc(o.text)}</p></div></div>
        <div class="cd-tacts">${act ? `<button class="cd-primary" data-gdo="${esc(act.action)}" ${P.busy ? 'disabled' : ''}>${svg('check')}${esc(act.label)}</button>` : ''}<button class="cd-quiet" data-gopen="${esc(c.situationId)}">Open in Focus</button></div>
      </article></div>
    <div class="cd-pfoot"><span class="cd-note">Nothing is deleted. Open a card in Focus to read the email, correct Xaviour or bring it back.</span></div></section>`;
}
async function decide(action) {
  const d = D(), c = d.card(P.sel); if (!c || P.busy) return;
  P.busy = true; renderPop();
  const r = await d.A.API.decide(c.situationId, { action, version: c.version });
  P.busy = false;
  d.toast(r.ok ? (d.A.SAID[r.body?.result?.status] || d.A.ACTION_PAST[action] || 'Done') : d.A.refusal(r));
  P.sel = null; await d.load(true); renderPop();
}
/* Clicks on Calm controls. Returns true when it handled the click. */
function click(t) {
  const d = D(), ds = t.dataset;
  if (ds.group) { P.group = ds.group; P.sel = null; renderPop(); return true; }
  if (ds.gsel) { P.sel = ds.gsel; renderPop(); return true; }
  if (ds.gdo) { decide(ds.gdo); return true; }
  if (ds.gopen) { const id = ds.gopen; P.group = null; renderPop(); d.openItem(id); return true; }
  if (ds.calm === 'close') { P.group = null; renderPop(); return true; }
  if (ds.calm === 'new') { d.openCompose(); return true; }
  if (ds.calm === 'ask') { d.openAsk(); return true; }
  if (ds.person) { P.person = ds.person; d.renderStage(); return true; }
  if (ds.askPerson) { d.openAsk(`What is open with ${ds.askPerson}?`); return true; }
  return false;
}
document.addEventListener('input', e => { if (e.target.id !== 'peopleQ') return; P.q = e.target.value; D().renderStage(); const el = document.getElementById('peopleQ'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
const escape = () => { if (!P.group) return false; P.group = null; renderPop(); return true; };

window.DockCalm = { stage, click, renderPop, escape, greeting, groups };
})();
