/* Xaviour V4 · Handled, bound to real sources and honest about scope:
     "Xaviour only · Gmail unchanged"  the Handled cards (its understanding); correctable with the card's own corrections.
     "Changed in Gmail"                Tidy jobs and batches (/api/data tidyJobStatus · tidyHistory); undo only where the
                                       server allows it (tidyUndoJob · tidyUndo). Archive to the label Xaviour/Tidy-7d.
     "Sent after your approval"        reply sends from the journal (/api/vnext/history) and this session's confirmed sends.
   Gmail cleanup reads the real Tidy plan (GET /api/data → tidy) and runs ONE job you approve (tidyStartJob, all safe
   messages: the API takes no selection), polled every 5 s. Decisions history is /api/vnext/history. */
(() => {
const V = window.V4, A = V.A, { esc, I } = V;
const S = () => V.S;
/* Every Handled reason the engine can give (vnext/src/attention.ts AttentionReason), in plain words. */
const REASON = { MACHINE_NO_CONSEQUENCE: 'Routine, no consequence for you', NOTICE_SUPERSEDED: 'Settled by what followed', NOTICE_AGED: 'A notice older than 30 days, nothing dated ahead', OWN_MAIL: 'Your own mail, nothing asked back', CLOSED: 'Closed by you',
  EVENT_PASSED: 'Events that have passed', EVENT_UPCOMING: 'Upcoming events, nothing to do', NOTICE_ACKNOWLEDGED: 'Notices you acknowledged', PERSON_NOTHING_OWED: 'People who are owed nothing',
  PAYMENT_VERIFIED_RECEIVED: 'Payments confirmed received', NOTICE_SETTLEMENT_HINTED: 'Notices that look settled', WAITING_ON_VENDOR: 'Waiting on a company', USER_CLAIMED: 'You said these are yours',
  USER_FLAGGED: 'You said Xaviour got these wrong', AUTHORSHIP_DENIED: 'You said you didn’t write these', OWNED_BY_OTHER: 'Someone else owns these', IN_FLIGHT: 'Being sent', READ_AWAITING_DISMISS: 'Read, waiting to be closed' };
const T = () => (S().tidy ||= { plan: null, planErr: null, job: null, hist: null, confirm: false, busy: false, err: null });

/* Entering Handled: the journal and the Gmail-change record load in the background; the plan loads with its tab. */
V.handledEnter = async () => {
  const s = S(), t = T();
  const [h, j, b] = await Promise.all([A.API.history(), A.API.data('tidyJobStatus'), A.API.data('tidyHistory')]);
  s.history = h.ok ? h.body : { error: A.refusal(h) };
  if (h.ok && h.body?.durable) s.sent = []; // the journal now holds this session's sends: never list them twice
  t.job = j.ok ? j.body : t.job; t.hist = b.ok ? b.body : (t.hist || []); t.histNote = !b.ok && b.body?.error === 'first_sync' ? 'Xaviour is still reading your mailbox; earlier cleanups appear when it finishes.' : null;
  if (s.view === 'handled') V.render();
  if (t.job && ['running', 'undoing'].includes(t.job.status)) poll();
};
async function loadPlan() {
  const t = T(); t.planErr = null;
  const r = await A.API.snapshot();
  if (r.status === 409 && r.body?.error === 'first_sync') t.planErr = 'Xaviour is still reading your mailbox. The cleanup plan appears when it finishes.';
  else if (!r.ok) t.planErr = A.refusal(r);
  /* The snapshot answers at once; its plan is a zero placeholder until the read finishes, so only `ready` is trusted. */
  else if (r.body?.summary?.syncPhase && r.body.summary.syncPhase !== 'ready') t.planErr = r.body.summary.syncPhase === 'failed' ? 'Xaviour couldn’t read your mailbox for a cleanup plan. Try again later.' : 'Xaviour is still reading your mailbox. The cleanup plan appears when it finishes.';
  else t.plan = r.body?.tidy || null;
  if (S().view === 'handled') V.render();
}
function poll() {
  clearTimeout(poll.t);
  poll.t = setTimeout(async () => {
    const t = T(), r = await A.API.data('tidyJobStatus');
    if (r.ok) t.job = r.body;
    if (t.job && ['running', 'undoing'].includes(t.job.status)) poll(); else { const b = await A.API.data('tidyHistory'); if (b.ok) t.hist = b.body; if (t.job) V.notify(t.job.status === 'undone' ? `Cleanup undone · ${t.job.restored} back in the inbox` : `Cleanup finished · ${t.job.moved} archived`); V.load(true); loadPlan(); }
    if (S().view === 'handled') V.render();
  }, 5000);
}

V.handledView = () => {
  const s = S(), tab = s.hTab || 'activity', q = (s.search || '').trim().toLowerCase();
  const plan = T().plan;
  const tabs = [['activity', 'Activity', V.handled().length], ['cleanup', 'Gmail cleanup', plan ? plan.safeToTidy : ''], ['history', 'Decisions', s.history?.history?.length || '']];
  return `<div class="greet"><div><h1>Handled</h1><p>What Xaviour understood, what changed in Gmail, and every decision you made. Original messages stay in Gmail.</p></div></div>
    <label class="search">${I.search}<input id="find" value="${esc(s.search || '')}" placeholder="Search what Xaviour handled and what you decided" aria-label="Search handled and decided"></label>
    ${q ? results(q) : `<div class="tabsx" role="tablist">${tabs.map(([id, l, n]) => `<button role="tab" aria-selected="${tab === id}" class="${tab === id ? 'on' : ''}" data-htab="${id}">${l}${n !== '' ? `<small>${n}</small>` : ''}</button>`).join('')}</div>
    ${({ activity, cleanup, history })[tab]()}`}`;
};
V.handledTab = tab => { S().hTab = tab; S().search = ''; if (tab === 'cleanup' && !T().plan) loadPlan(); V.render(); };

function activity() {
  const s = S(), t = T(), sends = (s.history?.history || []).filter(h => h.kind === 'send' || h.kind === 'compose');
  const groups = {}; for (const c of V.handled()) (groups[c.reasonCode] ||= []).push(c);
  const job = t.job;
  return `<section class="hsec"><h2>Sent after your approval <span class="scope s">Sent</span><span class="fine">${sends.length || s.sent.length ? '' : 'Nothing recorded yet'}</span></h2>
      ${sends.length || s.sent.length ? `<div class="card" style="padding:6px 8px">${s.sent.map(x => `<div class="row"><span class="tick" style="width:18px;height:18px">${I.check}</span><span class="grow">${esc(x.what)} · to ${esc(x.to)}</span><span class="meta">${esc(A.when(x.at))}</span></div>`).join('')}
        ${sends.map(h => `<div class="row"><span class="grow">${h.kind === 'compose' ? 'New email · ' : 'Reply · '}${esc(h.title)}${h.who ? ` · ${esc(h.who)}` : ''}</span><span class="meta">${esc(A.sendStatus(h) || A.words(h.status))} · ${esc(A.when(h.at))}</span></div>`).join('')}</div>` : ''}
      <p class="fine" style="font-size:12px;color:var(--ink-4);margin-top:6px">Only what Gmail confirmed is marked sent; anything unconfirmed says so.</p></section>
    <section class="hsec"><h2>Understood, nothing changed <span class="scope x">Xaviour only · Gmail unchanged</span></h2>
      ${Object.keys(groups).length ? `<div class="stack">${Object.entries(groups).map(([code, list]) => { const open = s.hOpen === code;
        return `<div class="card hcard${open ? ' open' : ''}"><button class="h-row" data-hopen="${esc(code)}" aria-expanded="${open}"><span class="h-n">${list.length}</span><span class="h-t"><b>${esc(REASON[code] || A.words(code))}</b><small>${V.mark('Post')} ${esc(list.slice(0, 3).map(c => c.party?.display).join(', '))}${list.length > 3 ? '…' : ''}</small></span>${I.chev}</button>
          ${open ? `<div style="margin-top:10px">${list.map(c => `<div class="row"><span class="grow">${esc(c.party?.display)} · ${esc(c.title)}</span><span class="meta">${esc(c.currentState || '')}</span><button class="link" data-card="${esc(c.situationId)}" data-list="handled">${(c.correctionOptions || []).length ? 'Review or correct' : 'Open'}</button></div>`).join('')}</div>` : ''}</div>`; }).join('')}</div>` : '<p class="fine" style="color:var(--ink-3)">Nothing yet.</p>'}</section>
    <section class="hsec"><h2>Changed in Gmail <span class="scope g">Only from cleanups you approved</span></h2>
      ${job ? jobCard(job) : ''}
      ${(t.hist || []).length ? `<div class="card" style="padding:6px 8px">${t.hist.map(h => `<div class="row"><span class="grow">${esc(h.action)} · ${h.itemCount} message${h.itemCount === 1 ? '' : 's'}</span><span class="meta">${esc(A.when(h.at))}</span>${h.undoneAt ? '<span class="scope s">Undone</span>' : h.undoOfAuditId ? '' : `<button class="link" data-tidyundo="${esc(h.auditId)}">Undo</button>`}</div>`).join('')}</div>`
        : t.histNote ? `<p class="fine" style="color:var(--ink-3)">${esc(t.histNote)}</p>` : !job ? '<p class="fine" style="color:var(--ink-3)">Nothing changed in Gmail.</p>' : ''}</section>`;
}

/* The latest cleanup and its Undo: in Activity ("Changed in Gmail") and on the cleanup tab, where it was approved. */
function jobCard(job) {
  const t = T(), undoJob = (job.status === 'complete' || job.status === 'cancelled') && job.moved > 0, kept = job.skipped + job.failed;
  const held = t.held && t.held.jobId === job.jobId ? t.held : null;
  return `<div class="card" style="margin-bottom:8px"><div class="hrow"><span class="grow"><b>Cleanup ${esc(A.words(job.status))}</b><small>${job.moved} archived · ${job.skipped} kept back · ${job.failed} failed${job.restored ? ` · ${job.restored} restored` : ''} · ${esc(A.when(job.startedAt))}</small></span>
        ${kept && !['running', 'undoing'].includes(job.status) ? `<button class="btn ghost" data-tidy="held" aria-expanded="${!!held}">${held ? 'Hide' : 'What was kept back'}</button>` : ''}
        ${undoJob ? `<button class="btn sec" data-tidy="undojob">Undo cleanup</button>` : ''}</div>
      ${held ? held.err ? `<p class="caution">${esc(held.err)}</p>` : !held.items ? `<div class="thinking"><span class="orb sm"></span>Reading…</div>`
        : `<div style="margin-top:8px">${held.items.map(h => `<div class="row"><span class="grow">${esc(h.sender || 'Unknown sender')} · ${esc(h.subject || '(no subject)')}</span><span class="meta">${esc(h.reason)}</span></div>`).join('') || '<p class="fine" style="color:var(--ink-3)">Nothing recorded for this cleanup.</p>'}${held.items.length >= 200 ? '<p class="fine" style="color:var(--ink-3)">Showing the first 200.</p>' : ''}</div>` : ''}</div>`;
}
function cleanup() {
  const t = T(), p = t.plan, job = t.job, active = job && ['running', 'undoing'].includes(job.status);
  // The last cleanup and its Undo stay reachable whatever the plan's state (loading, still reading, refreshed).
  const last = job && !active ? `<section class="hsec"><h2>Last cleanup <span class="scope g">Changed in Gmail</span></h2>${jobCard(job)}</section>` : '';
  if (t.planErr) return `${last}<p class="caution">${esc(t.planErr)}</p><button class="btn sec" data-tidy="replan">Check again</button>`;
  if (!p) return `${last}<div class="thinking"><span class="orb sm"></span>Reading the cleanup plan…</div>`;
  const protTotal = (p.protectedGroups || []).reduce((n, g) => n + g.count, 0);
  let foot;
  if (active) foot = `<div class="job"><i style="width:${job.approved ? Math.round(100 * (job.moved + job.skipped + job.failed + job.restored) / job.approved) : 5}%"></i></div><p class="fine" style="font-size:12px;color:var(--ink-3)">${job.status === 'undoing' ? `Restoring… ${job.restored} of ${job.moved}` : `Archiving… ${job.moved} of ${job.approved}`}</p>`;
  else if (t.confirm) foot = `<div class="confirm-sheet"><h3>Archive up to ${p.safeToTidy} messages in Gmail?</h3><ul>
      <li>${I.check} They leave the inbox and get the label “Xaviour/Tidy-7d”</li><li>${I.check} Nothing is deleted; search still finds them</li>
      <li>${I.check} Each one is checked again just before it moves; anything that changed is kept back</li><li>${I.check} “Undo cleanup” moves them all back to the inbox</li></ul>
      ${t.err ? `<p class="caution">${esc(t.err)}</p>` : ''}<div style="display:flex;gap:8px"><button class="btn pri lg" data-tidy="start" ${t.busy ? 'disabled' : ''}>${t.busy ? 'Starting…' : 'Approve cleanup'}</button><button class="btn sec lg" data-tidy="cancel">Cancel</button></div></div>`;
  else foot = `<div style="display:flex;align-items:center;gap:10px;margin-top:12px"><span class="fine" style="color:var(--ink-3);font-size:12.5px">${p.safeToTidy} messages · archive only · nothing deleted</span><button class="btn pri" style="margin-left:auto" data-tidy="review" ${p.safeToTidy ? '' : 'disabled'}>Review cleanup</button></div>`;
  return `${last}<section class="hsec"><h2>Ready to clean <span class="scope g">Changes Gmail only when you approve</span></h2>
      <div class="card">${(p.categories || []).map(c => `<div class="clean-cat"><span class="grow"><b>${esc(c.label)}</b></span><span class="n">${c.count}</span></div>`).join('') || '<p class="fine" style="color:var(--ink-3)">Nothing is safe to clean right now.</p>'}
        ${(p.examples || []).length ? `<p class="fine" style="font-size:12px;color:var(--ink-3);margin-top:8px">For example: ${esc(p.examples.join(' · '))}</p>` : ''}${foot}</div></section>
    ${(p.recurring || []).length ? `<section class="hsec"><h2>Frequent senders <span class="fine">How each is treated</span></h2><div class="card" style="padding:6px 8px">${p.recurring.map(r => `<div class="row"><span class="grow">${esc(r.sender)}</span><span class="meta">${r.count} · ${esc({ quietly_filed: 'filed quietly by your rule', ready: 'in this cleanup', left_alone: 'left alone' }[r.treatment] || A.words(r.treatment))}</span></div>`).join('')}</div></section>` : ''}
    <section class="hsec"><h2>Protected <span class="scope x">Never cleaned</span><span class="fine">${protTotal} kept out by what they mean, not by sender</span></h2>
      <div class="prot">${(p.protectedGroups || []).map(g => `<div><b>${g.count} ${esc(g.label.toLowerCase())}</b></div>`).join('')}</div></section>`;
}
V.tidyAct = async a => {
  const t = T();
  if (a === 'replan') { t.planErr = null; t.plan = null; V.render(); return loadPlan(); }
  if (a === 'review') t.confirm = true;
  if (a === 'cancel') { t.confirm = false; t.err = null; }
  if (a === 'start') {
    t.busy = true; V.render();
    const r = await A.API.data('tidyStartJob');
    t.busy = false;
    if (r.ok) { t.job = r.body; t.confirm = false; t.err = null; V.notify(`Cleanup started · ${t.job.approved} messages`, 'busy'); poll(); }
    else t.err = r.body?.message || A.refusal(r);
  }
  if (a === 'held' && t.job) {
    if (t.held && t.held.jobId === t.job.jobId) t.held = null;
    else { t.held = { jobId: t.job.jobId, items: null, err: null }; V.render(); const r = await A.API.data('tidyJobItems', [t.job.jobId]); if (t.held && t.held.jobId === t.job.jobId) { if (r.ok) t.held.items = r.body; else t.held.err = r.body?.message || A.refusal(r); } }
  }
  if (a === 'undojob' && t.job) {
    const r = await A.API.data('tidyUndoJob', [t.job.jobId]);
    if (r.ok) { t.job = r.body; poll(); } else V.toast(r.body?.message || A.refusal(r));
  }
  V.render();
};
V.tidyUndo = async auditId => {
  const r = await A.API.data('tidyUndo', [auditId]);
  if (r.ok) { const b = await A.API.data('tidyHistory'); if (b.ok) T().hist = b.body; V.notify(`Undone · ${r.body.itemCount} back in the inbox`); V.load(true); loadPlan(); }
  else V.toast(r.body?.message || A.refusal(r));
  V.render();
};

function history() {
  const s = S(), h = s.history;
  if (!h) return `<div class="thinking"><span class="orb sm"></span>Reading your decisions…</div>`;
  if (h.error) return `<p class="caution">${esc(h.error)}</p>`;
  if (!h.durable) return '<p class="fine" style="color:var(--ink-3)">Decision history needs Xaviour’s stored state, which isn’t active for this account yet.</p>';
  if (!h.history.length) return '<p class="fine" style="color:var(--ink-3)">No decisions recorded yet.</p>';
  return `<div class="stack">${h.history.map(e => `<div class="card"><div class="hrow"><span class="grow"><b>${esc(e.kind === 'send' || e.kind === 'compose' ? `${e.kind === 'compose' ? 'New email' : 'Reply'} · ${A.sendStatus(e) || A.words(e.status)}` : A.ACTION_PAST[e.action] || A.words(e.action))}</b> · ${esc(e.title)}<small>${esc(A.when(e.at))}${e.who ? ` · ${esc(e.who)}` : ''}${e.kind === 'correction' ? ' · correction' : ''}</small></span>${e.situationId && V.card(e.situationId) ? `<button class="link" data-card="${esc(e.situationId)}" data-list="handled">Open</button>` : ''}</div></div>`).join('')}</div>`;
}
/* One search over every card and the decision journal (client-side over what is already loaded). */
function results(q) {
  const s = S(), hit = x => String(x || '').toLowerCase().includes(q);
  const cards = s.cards.filter(c => hit(c.title) || hit(c.party?.display) || hit(c.reason) || hit(c.waiting?.owed));
  const hist = (s.history?.history || []).filter(e => hit(e.title) || hit(e.who));
  const where = c => ({ NOW: 'Needs you', DECIDE: 'Needs you', WORTH_KNOWING: 'Worth knowing', WAITING: 'Waiting', HANDLED: 'Handled · Xaviour only' }[c.candidateSection] || '');
  if (!cards.length && !hist.length) return `<p style="padding:8px;color:var(--ink-3)">Nothing matches “${esc(q)}”.</p>`;
  return `<div class="card" style="padding:6px">${cards.map(c => `<button class="row" data-card="${esc(c.situationId)}" data-list="${c.candidateSection === 'HANDLED' ? 'handled' : c.candidateSection === 'WAITING' ? 'waiting' : c.candidateSection === 'WORTH_KNOWING' ? 'worth' : 'decisions'}"><span class="grow">${esc(c.party?.display)} · ${esc(c.title)}</span><span class="meta">${esc(where(c))}</span></button>`).join('')}
    ${hist.map(e => `<div class="row"><span class="grow">${esc(e.title)}</span><span class="meta">${esc(e.kind === 'send' || e.kind === 'compose' ? A.sendStatus(e) || e.status : A.ACTION_PAST[e.action] || e.action)} · ${esc(A.when(e.at))}</span></div>`).join('')}</div>`;
}
})();
