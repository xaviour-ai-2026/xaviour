/* Xaviour Dock & Focus · Tidy: the real Gmail cleanup, the same contract as V4 (v4-handled.js). The plan comes from
   GET /api/data (.tidy), read only when Tidy is opened (that read may start the classic sync, as V4's does). One job you
   approve archives what the engine rates safe, re-checked just before each message moves (tidyStartJob); progress and
   outcome are tidyJobStatus; Undo is tidyUndoJob for the job and tidyUndo for an earlier batch — only where the server
   offers it. Nothing is deleted, nothing moves without the approval. Also boots the page (the last script). */
(() => {
const D = window.Dock, A = D.A, S = D.S, { esc, svg } = D;
const T = S.tidy = { plan: null, planErr: null, job: null, hist: null, confirm: false, busy: false, err: null, loading: false, unsub: null, unsubBusy: null };
let pollTimer = null;

D.tidyCount = () => T.plan ? T.plan.safeToTidy : 0;
async function loadPlan() {
  T.loading = true;
  const r = await A.API.snapshot();
  T.loading = false;
  if (r.status === 401) { location.href = '/'; return; }
  // As V4: a first read answers 409 first_sync, and until the read is `ready` the plan is only a zero placeholder.
  const phase = r.body?.summary?.syncPhase;
  if (r.status === 409 && r.body?.error === 'first_sync') T.planErr = 'Xaviour is still reading your mailbox. The cleanup plan appears when it finishes.';
  else if (!r.ok) T.planErr = r.body?.message || A.refusal(r);
  else if (phase && phase !== 'ready') T.planErr = phase === 'failed' ? 'Xaviour couldn’t read your mailbox for a cleanup plan. Try again later.' : 'Xaviour is still reading your mailbox. The cleanup plan appears when it finishes.';
  else { T.plan = r.body?.tidy || null; T.planErr = null; }
  D.renderChrome(); if (S.cat === 'tidy') D.renderStage();
}
/* Brief phase 5 (pilot owner only; the route answers 404 for everyone else, and then nothing is drawn): senders that
   offer a real one-click unsubscribe, beside the archive Tidy. One tap per sender sends one request; nothing else. */
async function loadUnsub() {
  const r = await A.call('GET', '/api/vnext/tidy/unsubscribe-offers');
  T.unsub = r.ok ? r.body : null;
  if (S.cat === 'tidy') D.renderStage();
}
async function tapUnsub(domain) {
  T.unsubBusy = domain; D.renderStage();
  const r = await A.call('POST', '/api/vnext/tidy/unsubscribe', { senderDomain: domain });
  const outcome = r.ok ? r.body?.outcome : 'network_error';
  T.unsubBusy = null;
  const said = { sent: 'Unsubscribe sent', refused_by_sender: 'The sender refused the request', no_longer_offered: 'No longer offered by the sender', unsafe_address: 'Not sent: the address looked unsafe', timeout: 'No answer from the sender', network_error: 'Could not send it' };
  D.toast(`${domain} · ${said[outcome] || 'Could not send it'}`);
  await loadUnsub();
}
const unsubCard = () => {
  const u = T.unsub; if (!u) return '';
  const rows = (u.offers || []).map(o => `<div class="fact"><span>${esc(o.senderDomain)} <small>· ${o.messages} in 12 months</small></span>
    <span>${o.outcome === 'sent' ? 'Unsubscribed' : o.outcome ? esc(o.outcome.replace(/_/g, ' ')) : `<button class="link" data-unsub="${esc(o.senderDomain)}" ${T.unsubBusy ? 'disabled' : ''}>${T.unsubBusy === o.senderDomain ? 'Sending…' : 'Unsubscribe'}</button>`}</span></div>`).join('');
  const scan = u.scan ? (u.scan.done ? `Read ${u.scan.threads} conversations from the last 12 months.` : `Reading the last 12 months · ${u.scan.threads} conversations so far.`) : '';
  return `<div class="card tidy-card"><div class="who"><span class="ava none">${svg('tidy')}</span><div><div class="name">Stop these senders</div><div class="org">One tap sends the sender's own one-click unsubscribe · ${esc(scan)}</div></div></div>
    <div class="related">${rows || '<div class="fact"><span>No sender offers a one-click unsubscribe yet.</span></div>'}</div></div>`;
};
D.tidyEnter = async () => {
  loadUnsub();
  const [j, h] = await Promise.all([A.API.data('tidyJobStatus'), A.API.data('tidyHistory'), loadPlan()]);
  if (j.ok) T.job = j.body || null;
  if (h.ok) T.hist = h.body || [];
  if (T.job && ['running', 'undoing'].includes(T.job.status)) poll();
  if (S.cat === 'tidy') D.renderStage();
};
function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    const r = await A.API.data('tidyJobStatus');
    if (r.ok) T.job = r.body || null;
    if (T.job && ['running', 'undoing'].includes(T.job.status)) poll();
    else {
      const h = await A.API.data('tidyHistory'); if (h.ok) T.hist = h.body;
      if (T.job) D.toast(T.job.status === 'undone' ? `Cleanup undone · ${T.job.restored} back in the inbox` : `Cleanup finished · ${T.job.moved} archived`);
      loadPlan();
    }
    if (S.cat === 'tidy') D.renderStage();
  }, 5000);
}

const pct = j => j.approved ? Math.round(100 * (j.moved + j.skipped + j.failed + j.restored) / j.approved) : 5;
function jobCard(j) {
  const active = ['running', 'undoing'].includes(j.status), undoable = (j.status === 'complete' || j.status === 'cancelled') && j.moved > 0 && !j.undoneAt;   // as V4
  const tr = j.trash === true;   // release 111: a cleanup started from the Brief page may have moved mail to Trash
  const line = j.status === 'running' ? `${tr ? 'Moving to Trash' : 'Archiving'}… ${j.moved} of ${j.approved}` : j.status === 'undoing' ? `Restoring… ${j.restored} of ${j.moved}`
    : j.status === 'undone' ? `Undone · ${j.restored} back in the inbox` : `${j.moved} ${tr ? 'moved to Trash' : 'archived'} · ${j.skipped} kept back${j.failed ? ` · ${j.failed} failed` : ''}`;
  return `<div class="card tidy-card"><div class="who"><span class="ava none">${svg('tidy')}</span><div><div class="name">${active ? 'Cleanup in progress' : 'Last cleanup'}</div>
      <div class="org">Changed in Gmail · ${esc(A.when(j.completedAt || j.startedAt))}</div></div></div>
    <h3>${esc(line)}</h3>${active ? `<div class="job" aria-hidden="true"><i style="width:${pct(j)}%"></i></div>` : (tr ? '<p>These messages are in Gmail’s Trash. Gmail empties Trash after 30 days; until then Undo brings them back.</p>' : '<p>Archived messages carry the label “Xaviour/Tidy-7d”. Nothing was deleted.</p>')}
    ${undoable ? `<div class="foot"><button class="pill-btn" data-tidy="undojob">Undo cleanup</button></div>` : ''}</div>`;
}
function planCard(p) {
  const cats = (p.categories || []).filter(c => c.count);
  const foot = T.confirm ? `<div class="confirm-sheet"><h4>Archive up to ${p.safeToTidy} messages in Gmail?</h4><ul class="warns">
        <li class="gap">${svg('check')}<span>They leave the inbox and get the label “Xaviour/Tidy-7d”. Nothing is deleted.</span></li>
        <li class="gap">${svg('check')}<span>Each one is checked again just before it moves; anything that changed is kept back.</span></li>
        <li class="gap">${svg('check')}<span>“Undo cleanup” moves them all back to the inbox.</span></li></ul>
        ${T.err ? `<p class="caution" role="alert">${esc(T.err)}</p>` : ''}
        <div class="secondary"><button class="primary-sm" data-tidy="start" ${T.busy ? 'disabled' : ''}>${T.busy ? 'Starting…' : 'Approve cleanup'}</button><button data-tidy="cancel">Cancel</button></div></div>`
    : `<div class="foot"><span class="chip green">Archive only · nothing deleted</span><button class="pill-btn tidy-go" data-tidy="review" ${p.safeToTidy ? '' : 'disabled'}>Review cleanup</button></div>`;
  return `<div class="card tidy-card"><div class="who"><span class="ava none">${svg('tidy')}</span><div><div class="name">Safe to clear</div><div class="org">Rated safe by Xaviour’s rules</div></div><time>${p.safeToTidy}</time></div>
    <h3>${p.safeToTidy ? `${p.safeToTidy} messages can leave your inbox` : 'Nothing is safe to clear right now'}</h3>
    ${cats.length ? `<div class="facts">${cats.map(c => `<div class="fact"><span>${esc(c.label)}</span><span>${c.count}</span></div>`).join('')}</div>` : ''}
    ${(p.examples || []).length ? `<p>For example: ${esc(p.examples.join(' · '))}</p>` : ''}${foot}</div>`;
}
function protectedCard(p) {
  const g = (p.protectedGroups || []).filter(x => x.count); if (!g.length) return '';
  return `<div class="card tidy-card"><div class="who"><span class="ava none">${svg('shield')}</span><div><div class="name">Protected</div><div class="org">Never cleaned · kept by what they mean</div></div></div>
    <h3>${g.reduce((n, x) => n + x.count, 0)} messages stay put</h3><div class="facts">${g.map(x => `<div class="fact"><span>${esc(x.label)}</span><span>${x.count}</span></div>`).join('')}</div></div>`;
}
function historyCard() {
  const h = (T.hist || []).slice(0, 6); if (!h.length) return '';
  return `<div class="card tidy-card"><div class="who"><span class="ava none">${svg('clock')}</span><div><div class="name">Receipts</div><div class="org">Every change Xaviour made in Gmail</div></div></div>
    <div class="related">${h.map(x => `<div class="fact"><span>${esc(A.words(x.action))} · ${x.itemCount} message${x.itemCount === 1 ? '' : 's'}<small> · ${esc(A.when(x.at))}</small></span>
      <span>${x.undoneAt ? 'Undone' : x.undoOfAuditId ? 'Undo' : `<button class="link" data-tidyundo="${esc(x.auditId)}">Undo</button>`}</span></div>`).join('')}</div></div>`;
}
D.tidyStage = () => {
  if (T.planErr) return `<div class="empty"><h3>${/still reading/.test(T.planErr) ? 'Reading your mailbox' : 'Xaviour couldn’t read the cleanup plan'}</h3>${esc(T.planErr)}<p><button class="pill-btn" data-tidy="replan">Check again</button></p></div>`;
  const job = T.job, active = job && ['running', 'undoing'].includes(job.status);
  if (!T.plan) return `${job ? jobCard(job) : ''}<div class="empty"><div class="orb"></div>${T.loading ? 'Reading the cleanup plan…' : 'Opening Tidy…'}</div>`;
  return `${job ? jobCard(job) : ''}${active ? '' : planCard(T.plan)}${unsubCard()}${protectedCard(T.plan)}${historyCard()}`;
};
D.tidyClick = t => {
  if (t.dataset.tidyundo) { undoBatch(t.dataset.tidyundo); return true; }
  if (t.dataset.unsub) { if (!T.unsubBusy) tapUnsub(t.dataset.unsub); return true; }
  const a = t.dataset.tidy; if (!a) return false;
  if (a === 'replan') { T.planErr = null; T.plan = null; D.renderStage(); loadPlan(); return true; }
  if (a === 'review') { T.confirm = true; T.err = null; D.renderStage(); document.querySelector('[data-tidy="start"]')?.focus(); return true; }
  if (a === 'cancel') { T.confirm = false; T.err = null; D.renderStage(); document.querySelector('[data-tidy="review"]')?.focus(); return true; }
  if (a === 'start') { start(); return true; }
  if (a === 'undojob') { undoJob(); return true; }
  return false;
};
/* Still moving → keep polling; already settled (a small job) → read the receipts now. */
async function afterJob() {
  if (T.job && ['running', 'undoing'].includes(T.job.status)) { poll(); return; }
  const h = await A.API.data('tidyHistory'); if (h.ok) T.hist = h.body;
  loadPlan();
}
async function start() {
  T.busy = true; D.renderStage();
  const r = await A.API.data('tidyStartJob');
  T.busy = false;
  if (r.ok) { T.job = r.body; T.confirm = false; T.err = null; D.toast(`Cleanup started · ${T.job.approved} messages`); await afterJob(); }
  else T.err = r.body?.message || A.refusal(r);
  D.renderStage();
}
async function undoJob() {
  if (!T.job) return;
  const r = await A.API.data('tidyUndoJob', [T.job.jobId]);
  if (r.ok) { T.job = r.body; await afterJob(); } else D.toast(r.body?.message || A.refusal(r));
  D.renderStage();
}
async function undoBatch(auditId) {
  const r = await A.API.data('tidyUndo', [auditId]);
  if (r.ok) { const h = await A.API.data('tidyHistory'); if (h.ok) T.hist = h.body; D.toast(`Undone · ${r.body.itemCount} back in the inbox`); loadPlan(); }
  else D.toast(r.body?.message || A.refusal(r));
  D.renderStage();
}

D.boot();
})();
