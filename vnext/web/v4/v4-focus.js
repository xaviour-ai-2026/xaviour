/* Xaviour V4 · Focus Mode and the intelligence panel, bound to GET /api/vnext/situations/:id (the detail projection;
   opening it lets the server prepare a reply when the card qualifies). Overview → select → focus → review → act → next.
   The panel shows only what the detail holds, in subtabs offered only when the detail has data for them: Summary (the
   reason, the server's recommendation, evidence with its real status, what is open, the prepared reply, what approving
   does), Conversation (the message storyline, originals on demand), Calendar (calendar events and dated claims) and
   People (participants and whose turn it is). The action bar is the same on every tab. Acting posts exactly what the
   card offers: approve (after an edit if you changed the text), a decision action, or a correction. An outcome is shown
   only from the server's answer. */
(() => {
const V = window.V4, A = V.A, { $, esc, I } = V;
const S = () => V.S;
const VISIBLE = new Set(['next_move', 'payment_status', 'action_required', 'deadline']);
const listOf = list => ({ worth: V.worth, waiting: V.waiting, handled: V.handled }[list] || V.decisions)();

/* ── enter / leave / move ── */
V.enterFocus = (id, list = 'decisions') => {
  V.update(() => { const s = S(); if (s.view !== 'focus') s.back = s.view; Object.assign(s, { view: 'focus', focus: { id, list }, ftab: 'summary', altsOpen: false, chooseMore: false, srcOpen: null, stOpen: null, hl: id, flash: null, panelErr: null }); });
  $('#scroll').scrollTop = 0;
  openDetail(id);
};
async function openDetail(id, keepEdit = false) {
  const s = S(); s.details[id] = { loading: true }; V.render();
  const r = await A.API.detail(id);
  if (r.status === 404) { delete s.details[id]; await V.load(true); return V.exitFocus(); }
  s.details[id] = r.ok ? r.body : { error: A.refusal(r) };
  if (r.ok && !keepEdit) delete s.edits[id];
  /* Opening can prepare a reply server-side, so the detail's projection is newer than the list's (its actions and
     version): use it, or Approve stays hidden and a decision would carry a stale version. */
  const at = r.ok && r.body.situation ? s.cards.findIndex(c => c.situationId === id) : -1;
  if (at >= 0) s.cards[at] = r.body.situation;
  if (s.focus?.id === id) V.render();
}
V.exitFocus = () => {
  const id = S().focus?.id;
  V.update(() => { const s = S(); s.view = s.back || 'today'; s.focus = null; s.flash = null; });
  requestAnimationFrame(() => { const el = document.querySelector(`[data-card="${CSS.escape(id || '')}"]`); if (el) { el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true }); } });
};
V.step = dir => {
  const f = S().focus; if (!f || S().busy) return;
  const l = listOf(f.list); if (!l.length) return;
  const i = l.findIndex(c => c.situationId === f.id), next = l[(i + dir + l.length) % l.length];
  if (next && next.situationId !== f.id) V.enterFocus(next.situationId, f.list);
};

/* ── the view: anchor card + "Up next" on the left, the panel as the workspace ── */
V.focusView = () => {
  const s = S(), c = V.card(s.focus.id);
  if (!c) return `<div class="calm"><div><h3>This item changed</h3><p>It was updated or settled since you opened it.</p></div><button class="btn sec" data-act="back">Back</button></div>`;
  const l = listOf(s.focus.list), pos = l.findIndex(x => x.situationId === c.situationId) + 1, others = l.filter(x => x.situationId !== c.situationId).slice(0, 6);
  return `<div class="fgrid">
    <aside class="anchor">
      <div style="display:flex;align-items:center;gap:6px"><button class="btn ghost" data-act="back">${I.back} ${{ today: 'Today', decisions: 'Decisions', waiting: 'Waiting', handled: 'Handled' }[s.back] || 'Today'}</button>
        <span style="margin-left:auto;font-size:12px;color:var(--ink-3)">${pos ? `${pos} of ${l.length}` : ''}</span>
        <button class="icon" data-act="prev" aria-label="Previous (K)">${I.left}</button><button class="icon" data-act="next" aria-label="Next (J)">${I.chev}</button></div>
      ${c.waiting && s.focus.list === 'waiting' ? V.waitCard(c, 'focused') : V.decCard(c, 'focused')}
      ${others.length ? `<div class="queue"><h4>${s.focus.list === 'decisions' ? 'Up next' : 'Also here'}</h4>${others.map(x => `<button class="row" data-switch="${esc(x.situationId)}">${V.av(x.party?.initials)}<span class="grow">${esc(x.party?.display)} · ${esc(x.title)}</span></button>`).join('')}</div>` : ''}
      <p class="fkeys keys"><kbd>E</kbd> edit <kbd>1</kbd>–<kbd>4</kbd> tabs <kbd>J</kbd><kbd>K</kbd> next / previous <kbd>Esc</kbd> back</p>
    </aside>
    ${panel(c, s.details[c.situationId])}
  </div>`;
};

function panel(c, d) {
  const s = S(), id = c.situationId;
  if (!d || d.loading) return `<section class="intel${s.tabSwitch ? ' settled' : ''}" style="view-transition-name:intel"><div class="intel-body"><div class="thinking"><span class="orb sm"></span>Opening ${esc(c.party?.display || '')}…</div></div></section>`;
  if (d.error) return `<section class="intel"><div class="intel-body"><p class="caution" role="alert">${esc(d.error)}</p><button class="btn sec" data-act="reopen">Try again</button></div></section>`;
  const p = d.prepared, approvable = A.canApprove(c) && p && p.draft != null, unsure = c.attentionLevel === 'NOT_FULLY_UNDERSTOOD';
  const decisionsOffered = A.offered(c), primary = approvable ? null : decisionsOffered.find(a => a.action !== 'defer') || null;
  const deferable = decisionsOffered.some(a => a.action === 'defer');
  const kind = kindOf(c, d);
  /* A reply Xaviour did not draft (preparation runs when the card opens and drafts only from verified facts): the
     user writes it through Compose, which shapes their own words (Warm / Direct / Formal) for review before sending. */
  const canWrite = kind === 'reply' && !approvable && A.isPerson(c) && !!c.party?.ref;
  /* When "Write to …" takes the primary slot, the card's own primary decision stays reachable, first in "Choose differently". */
  const alts = decisionsOffered.filter(a => (a !== primary || canWrite) && a.action !== 'defer');
  const x = partsOf(d), tabs = tabsOf(x), tab = tabs.some(t => t.k === s.ftab) ? s.ftab : 'summary';
  const flash = s.flash && s.flash.id === id ? s.flash : null;
  /* A tab switch re-renders the panel: it stays put (no entrance animation); only the tab's content fades in. */
  const settled = s.tabSwitch; s.tabSwitch = false;
  const body = tab === 'conversation' ? storyline(id, x.messages) : tab === 'calendar' ? calendarTab(id, x) : tab === 'people' ? peopleTab(c, d, x)
    : summary(c, d, x, { approvable, unsure, kind });
  return `<section class="intel${unsure ? ' unsure' : ''}${settled ? ' settled' : ''}" style="view-transition-name:intel" aria-label="Decision workspace">
    ${tabs.length > 1 ? `<div class="ftabs" role="tablist" aria-label="Decision details">${tabs.map(t => `<button role="tab" data-ftab="${t.k}" class="${t.k === tab ? 'on' : ''}" aria-selected="${t.k === tab}" tabindex="${t.k === tab ? 0 : -1}">${t.l}${t.n ? `<small>${t.n}</small>` : ''}</button>`).join('')}</div>` : ''}
    <div class="intel-body"${flash ? ' style="opacity:.45;pointer-events:none"' : ''}><div class="ftab-pane" role="tabpanel">${body}</div></div>
    <div class="actbar">${flash ? `<div class="confirm" style="flex:1;margin:0"><span class="tick">${I.check}</span><div><b>${esc(flash.title)}</b><small>${esc(flash.next ? 'Next: ' + flash.next : 'That was the last one here')}</small></div></div>`
      : s.busy ? `<button class="btn pri lg" disabled><span class="orb xs"></span>${approvable ? 'Sending…' : 'Working…'}</button>`
      : `${s.panelErr ? `<p class="caution" role="alert" style="flex-basis:100%;margin:0 0 8px">${esc(s.panelErr)}</p>` : ''}
        ${s.altsOpen ? choose(c, d, alts, kind) : ''}
        ${approvable ? `<button class="btn pri lg" data-act="approve">Approve &amp; send</button>` : canWrite ? `<button class="btn pri lg" data-reply="${esc(id)}" title="Compose a new email to them (not a reply in the same Gmail thread)">New email to ${esc(String(c.party.display).split(/[\s@]/)[0])}</button>` : primary ? `<button class="btn pri lg" data-do="${esc(primary.action)}">${esc(primary.label)}</button>` : ''}
        ${!approvable && !canWrite && !primary && c.primaryAction?.action === 'review' && A.isPerson(c) && c.party?.ref ? `<button class="btn pri lg" data-reply="${esc(id)}" title="Compose a new email to them (not a reply in the same Gmail thread)">New email to ${esc(String(c.party.display).split(/[\s@]/)[0])}</button>` : ''}
        ${deferable ? '<button class="btn sec lg" data-do="defer">Not now</button>' : ''}${c.waiting ? `<button class="btn sec lg" data-followup="${esc(id)}">Write a follow-up</button>` : ''}
        ${alts.length || (c.correctionOptions || []).length ? `<button class="btn ghost lg choose-btn" data-act="alts" aria-expanded="${!!s.altsOpen}">Choose differently ${I.down}</button>` : ''}
        <span class="hint keys">${approvable ? '<kbd>E</kbd> edit' : ''}</span>`}</div>
  </section>`;
}

/* What each subtab holds, from the detail only. Dated claims belong to Calendar, so Summary does not repeat them. */
function partsOf(d) {
  const ev = (d.evidence || []).filter(e => VISIBLE.has(e.predicate) && e.status !== 'SUPERSEDED');
  const seen = new Set(), events = ((d.calendar?.events) || []).filter(e => !seen.has(e.title + e.at) && seen.add(e.title + e.at)).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    ev: ev.filter(e => e.predicate !== 'deadline'), dates: ev.filter(e => e.predicate === 'deadline'), events,
    messages: (d.timeline || []).filter(t => t.source !== 'Calendar'),
    people: (d.people || []).filter(p => p.role !== 'you'),
  };
}
/* Summary is always offered; the others only when the decision has data for them (never an empty or invented tab). */
function tabsOf(x) {
  return [{ k: 'summary', l: 'Summary' },
    x.messages.length && { k: 'conversation', l: 'Conversation', n: x.messages.length },
    (x.events.length || x.dates.length) && { k: 'calendar', l: 'Calendar', n: x.events.length + x.dates.length },
    x.people.length && { k: 'people', l: 'People', n: x.people.length }].filter(Boolean);
}
V.focusTab = k => { const s = S(); if (s.ftab === k) return; s.ftab = k; s.tabSwitch = true; V.render(); document.querySelector(`[data-ftab="${k}"]`)?.focus({ preventScroll: true }); };

/* One evidence claim with its real status; the "Message" link opens the original once per message (first claim). */
function evItem(id, e, withSrc) {
  const s = S(), st = A.STATUS[e.status] || ['inferred', A.words(e.status)];
  return `<li class="st-${st[0]}"><div class="ev-row"><span class="ev-ic">${st[0] === 'confirmed' ? I.check : st[0] === 'unverified' ? I.bang : I.spark}</span><span class="ev-t">${esc((A.EVIDENCE[e.predicate] || (v => `${A.words(e.predicate)}: ${v}`))(e.value))}<small>${esc(st[1])}</small></span>
    <span class="ev-src">${withSrc ? `<button class="link" data-src="${esc(e.handle)}" aria-expanded="${s.srcOpen === e.handle}">Message ${s.srcOpen === e.handle ? '' : '↗'}</button>` : ''}</span></div>${withSrc && s.srcOpen === e.handle ? source(id, e.handle) : ''}</li>`;
}
function evList(id, list) {
  const firstOf = new Map(); list.forEach((e, i) => { if (e.handle && !firstOf.has(e.handle)) firstOf.set(e.handle, i); });
  return list.map((e, i) => evItem(id, e, e.handle && firstOf.get(e.handle) === i)).join('');
}

/* What kind of response the decision asks for, from the card and its detail: a reply (drafted or not yet), your own
   promise, an action outside email (no reply is needed), or something else (read, confirm). */
const sentence1 = t => String(t || '').split(/(?<=\.)\s/)[0].replace(/\.$/, '');
function kindOf(c, d) {
  if (d.prepared || c.preparedAction) return 'reply';
  if (c.reasonCode === 'OPEN_ASK') return /^You said you would/.test(c.reason || '') ? 'promise' : 'reply';
  // Only automated notices are known to need no reply; a person's message that says you must act is not assumed so.
  if ((c.reasonCode === 'NOTICE_ACTION' || c.reasonCode === 'EVIDENCE_ACTION') && c.party?.kind !== 'person') return 'outside';
  return 'other';
}
const listWords = a => { const w = [...new Set(a)].map(A.words); return w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}` : w[0] || ''; };
/* The suggested response in plain words, from what was actually asked, what the draft answers, the confirmed deadline and
   where the action lives; never an interface instruction. Falls back to the server's own recommendation. */
function suggestion(c, d, kind) {
  const who = c.party?.display || 'them', p = d.prepared;
  if (kind === 'reply') {
    const asked = (d.open || []).filter(o => o.kind === 'ask' || o.kind === 'possible_ask').flatMap(o => o.topics || []);
    const answers = p?.acceptsAsAnswered || [], topics = answers.length ? answers : asked; // "answers" only from the server's own list
    return { label: 'Xaviour suggests a reply', head: topics.length ? `Answer ${who}’s question about ${listWords(topics)}.` : `Reply to ${who}.`,
      sub: p?.draft != null ? (answers.length ? `The draft below answers ${listWords(answers)}, from what Xaviour verified.` : 'The draft below is built from what Xaviour verified.') : null };
  }
  if (kind === 'outside') {
    const due = c.dueAt ? ` before ${A.day(c.dueAt + 'T12:00:00Z')}` : '';
    return { label: 'Action outside email', head: `Handle it in ${who}${due}.`, sub: `${sentence1(c.reason)}. No reply is needed, and Xaviour sends nothing.` };
  }
  if (kind === 'promise') return { label: 'Your promise', head: `${sentence1(c.recommendation?.move)}.`, sub: 'No reply is drafted for your own promise.' };
  return { label: c.attentionLevel === 'NOT_FULLY_UNDERSTOOD' ? 'Xaviour isn’t sure' : 'Xaviour recommends', head: c.recommendation?.move || '', sub: null };
}
/* "Choose differently": the other decisions this card offers, then up to three corrections that fit; the rest on demand.
   Everything here posts an existing decision or correction; nothing is added. */
const FIRST_FIX = ['already_handled', 'not_mine', 'this_is_mine', 'not_important'];
function choose(c, d, alts, kind) {
  const s = S(), corr = c.correctionOptions || [], top = corr.filter(o => FIRST_FIX.includes(o.correction)).slice(0, 3), rest = corr.filter(o => !top.includes(o));
  const btn = (k, v, l) => `<button data-${k}="${esc(v)}">${esc(l)}</button>`;
  return `<div class="choose" role="group" aria-label="Choose differently">
    ${alts.length || (kind === 'reply' && d.prepared?.draft != null && A.isPerson(c) && c.party?.ref) ? `<div class="choose-row"><span class="choose-k">Instead</span>${alts.map(a => btn('do', a.action, a.label)).join('')}${kind === 'reply' && d.prepared?.draft != null && A.isPerson(c) && c.party?.ref ? btn('reply', c.situationId, 'Write a new email myself') : ''}</div>` : ''}
    ${corr.length ? `<div class="choose-row"><span class="choose-k">Or tell Xaviour</span>${top.map(o => btn('fix', o.correction, o.label)).join('')}${rest.length ? (s.chooseMore ? rest.map(o => btn('fix', o.correction, o.label)).join('') : '<button class="more" data-act="choose-more">Something else…</button>') : ''}</div>` : ''}
  </div>`;
}

/* Summary: the suggested response first, then (for a reply) the draft itself, editable in place, with the safeguard
   next to it. Why Xaviour suggests it (evidence and what is open) is one tap away, not competing with the draft. */
function summary(c, d, x, { approvable, unsure, kind }) {
  const s = S(), id = c.situationId, p = d.prepared, g = suggestion(c, d, kind);
  const nWhy = x.ev.length + (d.open || []).length, whyOpen = !!s.whyOpen[id];
  const draft = kind !== 'reply' ? '' : p && p.draft != null ? `<div class="draft" id="draft"><div class="draft-h"><div class="dh"><span>To</span><b>${esc((p.recipients || []).join(', '))}</b>${s.edits[id] != null && s.edits[id] !== p.draft ? '<span class="ed">Edited</span>' : ''}</div>${p.repliesTo ? `<div class="dh"><span>Re</span><b>${esc(p.repliesTo.title)} · ${esc(A.when(p.repliesTo.at))}</b></div>` : ''}</div>
        <textarea data-draft="${esc(id)}" aria-label="Reply text — edit freely" spellcheck="true">${esc(s.edits[id] ?? p.draft)}</textarea></div>
      ${p.executableNow ? '' : '<p class="caution">This can’t be sent until Gmail is current again. Xaviour checks automatically.</p>'}
      ${p.guardian?.verdict === 'BLOCK' ? `<p class="caution">${V.mark('Guardian')} Guardian holds this reply${p.guardian.codes?.length ? `: ${esc(p.guardian.codes.map(A.words).join(', '))}` : ''}.</p>` : c.recommendation?.approve ? `<p class="safe">${V.mark('Guardian')} ${esc(c.recommendation.approve)}</p>` : ''}`
    : `<div class="draft-empty"><span class="orb sm"></span><div><b>${p ? 'The prepared text has expired.' : 'Xaviour didn’t draft this one.'}</b>
        <small>${p ? 'Xaviour keeps a prepared reply only briefly. Open this item again later, or write the reply yourself.' : 'It drafts a reply only when facts it has verified answer the question.'} ${A.isPerson(c) && c.party?.ref ? 'Write what you want to say and Xaviour shapes it (warm, direct or formal); you review it before it’s sent as a new email.' : ''}</small></div></div>`;
  return `<div class="sec"><div class="recbox kind-${kind}"><p class="k"><span class="orb xs"></span>${esc(g.label)}<span class="r">${esc(c.currentState || '')}</span></p>
        <p class="v"><b>${esc(g.head)}</b></p>${g.sub ? `<p class="rsub">${esc(g.sub)}</p>` : ''}</div></div>
      ${draft ? `<div class="sec reply">${draft}</div>` : ''}
      ${kind !== 'reply' && c.recommendation?.approve ? `<p class="safe">${esc(c.recommendation.approve)}</p>` : ''}
      ${nWhy ? `<div class="sec why"><button class="why-h" data-act="why" aria-expanded="${whyOpen}">${I.chev}Why Xaviour suggests this<small>${nWhy} ${nWhy > 1 ? 'facts' : 'fact'}</small></button>
        ${whyOpen ? `<ul class="ev">${evList(id, x.ev)}${(d.open || []).map(o => `<li class="st-inferred"><div class="ev-row"><span class="ev-ic">${I.op}</span><span class="ev-t">${esc(A.OPEN[o.kind] || A.words(o.kind))}: ${esc(o.topics?.length ? o.topics.map(A.words).join(', ') : 'no topic')}<small>${esc(o.party)} · ${esc(A.words(o.status))}</small></span><span></span></div></li>`).join('')}</ul>` : ''}</div>` : ''}`;
}
V.toggleWhy = () => { const s = S(), id = s.focus?.id; s.whyOpen[id] = !s.whyOpen[id]; s.tabSwitch = true; V.render(); };

/* Conversation: the message storyline in order, ending at "now". A Gmail item opens its original message on demand
   (the server fetches it for this Situation only and stores nothing). Calendar entries live in the Calendar tab. */
function storyline(id, messages) {
  const s = S();
  const moments = messages.map(t => ({ ...t, kind: t.source !== 'Gmail' ? 'doc' : t.direction === 'from_you' ? 'mine' : 'message' })).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const TYPE = { mine: 'You wrote', message: 'Message' }; // a shared file or chat is named by its source
  return `<div class="sec"><p class="sec-k">How we got here<span class="r">${moments.length} message${moments.length > 1 ? 's' : ''} · originals on demand</span></p>
    <ol class="story">${moments.map(m => { const can = m.source === 'Gmail' && m.handle, on = s.stOpen === m.handle;
      return `<li class="t-${m.kind}"><span class="st-dot"></span><button class="st-btn" ${can ? `data-st="${esc(m.handle)}" aria-expanded="${on}"` : 'disabled'}><span class="st-t">${esc(m.title)}</span><span class="st-at">${esc(A.when(m.at))}</span>
        <span class="st-m"><b>${esc(TYPE[m.kind] || m.source)}</b> · ${esc(m.from)}${m.read === 'not_understood' ? ' · <span class="st-note">not understood</span>' : ''}${can ? ` · <span style="color:var(--accent)">${on ? 'Hide original' : 'Show original'}</span>` : ''}</span></button>
        ${on ? source(id, m.handle) : ''}</li>`; }).join('')}
      <li class="t-now"><span class="st-dot"></span><div class="st-btn" style="cursor:default"><span class="st-t">${esc(V.card(id)?.recommendation?.move || 'Your decision')}</span><span class="st-at">Now</span><span class="st-m"><b>Decision</b> · You</span></div></li></ol></div>`;
}

/* Calendar: events from the connected calendar (upcoming or passed, against the server's "now") and the dated claims
   read from the messages, each with its status and source. */
function calendarTab(id, x) {
  const now = S().details[id]?.verifiedState?.now || new Date().toISOString();
  return `${x.dates.length ? `<div class="sec"><p class="sec-k">Dates in the messages</p><ul class="ev">${evList(id, x.dates)}</ul></div>` : ''}
    ${x.events.length ? `<div class="sec"><p class="sec-k">From your calendar</p><ul class="cal">${x.events.map(e => { const past = String(e.at) < now;
      return `<li class="${past ? 'past' : ''}"><span class="cal-d"><b>${esc(A.when(e.at))}</b></span><span class="grow">${esc(e.title)}</span><span class="badge ${past ? '' : 'time'}">${past ? 'Passed' : 'Upcoming'}</span></li>`; }).join('')}</ul></div>` : ''}`;
}

/* People: who is involved, their relationship, and whose turn it is (the server's next-move owner and what is open). */
const TURN = { USER: 'Yours', OTHER: 'Theirs', XAVIOUR: 'Xaviour’s', NONE: 'Nobody’s', UNKNOWN: 'Not clear yet' };
function peopleTab(c, d, x) {
  const open = d.open || [], who = c.waiting?.on || c.party?.display || 'them';
  const line = { USER: `${c.party?.display || 'The other side'} ${open.some(o => o.kind === 'commitment') ? 'is waiting on what you promised' : 'is waiting on you'}.`, OTHER: `You are waiting on ${who}.`,
    XAVIOUR: 'Xaviour is working on the next step.', NONE: 'Nothing is open here.', UNKNOWN: 'Xaviour couldn’t tell who moves next. Check the conversation.' }[c.nextMoveOwner] || '';
  const stateOf = p => open.some(o => (o.kind === 'ask' || o.kind === 'possible_ask') && o.party === p.display) ? ['Waiting on you', 'time']
    : open.some(o => o.kind === 'waiting_on' && o.party === p.display) ? ['You’re waiting', ''] : null;
  const initials = n => String(n).replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
  return `<div class="sec"><p class="sec-k">Whose turn</p><p class="turn"><b>${esc(TURN[c.nextMoveOwner] || TURN.UNKNOWN)}.</b> ${esc(line)}</p></div>
    <div class="sec"><p class="sec-k">In this conversation<span class="r">${x.people.length} ${x.people.length > 1 ? 'people' : 'person'}</span></p><ul class="ppl">${x.people.map(p => { const st = stateOf(p);
      return `<li>${V.av(initials(p.display))}<span class="grow"><b>${esc(p.display)}</b><small>${esc([p.role === 'sender' ? 'Wrote' : 'Included', p.relationshipLabel].filter(Boolean).join(' · '))}</small></span>${st ? `<span class="badge ${st[1]}">${esc(st[0])}</span>` : ''}</li>`; }).join('')}</ul></div>`;
}
function source(id, handle) {
  const x = S().sources[id + '|' + handle];
  if (!x || x.loading) return `<div class="st-src"><p class="thinking" style="padding:10px 12px"><span class="orb sm"></span>Fetching the original from Gmail…</p></div>`;
  if (x.error) return `<div class="st-src"><p>${esc(x.error)}</p></div>`;
  const m = x.body;
  return `<div class="st-src"><div class="st-src-h"><span>From</span><b>${esc(m.from?.name ? `${m.from.name} <${m.from.email}>` : m.from?.email)}</b><span>To</span><b>${esc((m.to || []).join(', '))}</b><span>Date</span><b>${esc(A.when(m.at))}</b><span>Subject</span><b>${esc(m.subject)}</b></div>
    <p style="white-space:pre-wrap">${esc(m.text)}${m.truncated ? '\n…' : ''}</p>${m.attachments?.length ? `<p class="fine" style="font-size:12px;color:var(--ink-3)">Attachments: ${esc(m.attachments.join(', '))}</p>` : ''}
    <div class="st-src-f">${V.mark('Post')} Fetched from Gmail just now · not stored<a class="link" href="${esc(m.gmailUrl)}" target="_blank" rel="noopener noreferrer">Open in Gmail ↗</a></div></div>`;
}
/* Toggle one original: fetched once per open panel, kept in memory only. */
V.toggleSource = async (handle, where) => {
  const s = S(), id = s.focus.id, key = id + '|' + handle;
  if (where === 'ev') s.srcOpen = s.srcOpen === handle ? null : handle; else s.stOpen = s.stOpen === handle ? null : handle;
  V.render();
  if ((where === 'ev' ? s.srcOpen : s.stOpen) !== handle || s.sources[key]) return;
  s.sources[key] = { loading: true }; V.render();
  const r = await A.API.source(id, handle);
  s.sources[key] = r.ok ? { body: r.body } : { error: A.refusal(r) };
  V.render();
};
V.afterRender = () => document.querySelectorAll('.draft textarea').forEach(t => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; });

/* ── act: exactly what the card offers; the outcome only from the server; then the next one ── */
async function settle(id, r, okText) {
  const s = S(), list = s.focus.list;
  if (!r.ok) { s.busy = false; s.panelErr = A.refusal(r); await V.load(true); await openDetail(id); return false; }
  const before = listOf(list).map(c => c.situationId);
  await V.load(true);
  const next = listOf(list).find(c => c.situationId !== id && before.indexOf(c.situationId) > before.indexOf(id)) || listOf(list).find(c => c.situationId !== id);
  s.busy = false; s.flash = { id, title: okText, next: next ? `${next.party?.display} · ${next.title}` : null };
  V.render(); V.notify(okText);
  setTimeout(() => { if (S().flash?.id !== id) return; if (next) V.enterFocus(next.situationId, list); else V.update(() => { s.view = s.back === 'decisions' ? 'decisions' : s.back || 'today'; s.focus = null; s.flash = null; }); }, 1500);
  return true;
}
V.approve = async () => {
  const s = S(), c = V.card(s.focus?.id), d = c && s.details[c.situationId];
  if (!c || !d?.prepared || s.busy || s.flash || !A.canApprove(c)) return;
  const p = d.prepared, id = c.situationId; let v = { proposalVersion: p.proposalVersion, contentHash: p.contentHash };
  s.busy = true; s.panelErr = null; V.render(); V.orbMood?.('think');
  const edited = s.edits[id];
  if (edited != null && edited !== p.draft) {
    const e = await A.API.decide(id, { action: 'edit', version: c.version, proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, body: edited });
    if (!e.ok) { V.orbMood?.('idle'); return settle(id, e); }
    v = { proposalVersion: e.body.result.detail.proposalVersion, contentHash: e.body.result.detail.contentHash };
  }
  const r = await A.API.decide(id, { action: 'approve', version: c.version, proposalId: p.proposalId, proposalVersion: v.proposalVersion, contextVersion: p.contextVersion, contentHash: v.contentHash });
  V.orbMood?.('idle');
  const status = r.body?.result?.status;
  if (r.ok) s.sent.push({ to: (p.recipients || []).join(', ') || c.party?.display, what: status === 'already_executed' ? 'Already sent' : 'Reply sent · confirmed by Gmail', at: new Date().toISOString() });
  return settle(id, r, r.ok ? `${c.party?.display} · ${A.SAID[status] || 'Sent'}` : '');
};
V.doAction = async action => {
  const s = S(), c = V.card(s.focus?.id); if (!c || s.busy || s.flash) return;
  const body = { action, version: c.version };
  if (action === 'defer') body.until = new Date(Date.parse(s.header?.now || new Date().toISOString()) + 864e5).toISOString();
  s.busy = true; s.panelErr = null; V.render();
  const r = await A.API.decide(c.situationId, body);
  const overruled = (r.body?.result?.detail?.refused || []).find(x => A.REFUSED[x]); // e.g. "not sent" answered, Gmail shows it sent
  return settle(c.situationId, r, `${c.party?.display} · ${overruled ? A.REFUSED[overruled] : A.SAID[r.body?.result?.status] || 'Done'}`);
};
V.correct = async correction => {
  const s = S(), c = V.card(s.focus?.id); if (!c || s.busy || s.flash) return;
  s.busy = true; s.panelErr = null; V.render();
  const r = await A.API.correct(c.situationId, { correction, version: c.version });
  return settle(c.situationId, r, `${c.party?.display} · ${A.SAID[r.body?.result?.status] || 'Noted'}`);
};
V.reopen = () => openDetail(S().focus.id);
/* New mail rebuilds the server's state and drops a prepared reply from the list; the open item is read again (the
   server reuses the same draft) and the user's unsent edit is kept. */
V.refreshFocus = () => { const id = S().focus?.id; if (id) openDetail(id, true); };
})();
