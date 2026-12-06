/*
  Xaviour "Brief" page: Tidy. Release 110 moved it here from brief-views.js at its own seam (that file was at its size
  limit) and split it into two sub-tabs (owner's ask, 19 Nov 2026; Move to Trash shipped in release 111, hardened):
    Clean up     everything the engine rates safe to clear from the inbox, with the count by category and by sender, and
                 the mail it deliberately leaves alone. One approval clears it, to the destination the owner picks:
                   Archive        out of the inbox under the label "Xaviour/Tidy-7d"
                   Move to Trash  into Gmail's Trash (Gmail empties Trash after 30 days)
                 Both are undone by "Undo cleanup"; for Trash only while Gmail still holds the mail.
    Unsubscribe  recurring senders that offer a one-click unsubscribe: one tap stops them, then "Archive their emails".
  Built by brief.js as window.BriefTidy(X) → { views: { tidy }, acts, enter: { tidy } }.
  Data (existing routes; what is safe is always decided by the server, and checked again as each message moves):
    GET  /api/data                                 the plan: safeToTidy, categories, batch (by sender), protectedGroups
    POST /api/data {method: tidyStartJob, args}    start the cleanup; args ["trash"] = move to Trash instead of archiving
    POST /api/data {method: tidyJobStatus | tidyUndoJob}
    GET  /api/vnext/tidy/unsubscribe-offers        POST /api/vnext/tidy/unsubscribe | archive-sender {senderDomain[, undo]}
  Every value is escaped. Nothing here sends mail.
*/
window.BriefTidy = (X) => {
  const { S, esc, call, whisper } = X;
  const API = () => window.V4API.API;
  // tab: the open sub-tab; dest: where a cleanup puts mail (remembered while the page is open, Archive by default).
  const T = { plan: null, offers: null, job: null, confirm: false, busy: null, err: null, archived: {}, tab: 'clean', dest: 'archive' };
  const say = (n) => X.cap(X.num(n));
  const msgs = (n) => `${n} message${n === 1 ? '' : 's'}`;

  async function load() {
    const [o, snap, job, kept] = await Promise.all([call('GET', '/api/vnext/tidy/unsubscribe-offers'), API().snapshot(), API().data('tidyJobStatus'), call('GET', '/api/vnext/tidy/kept-out')]);
    T.kept = kept.ok ? (kept.body?.senders || []) : [];
    T.offers = o.ok ? o.body : { offers: [], scan: null, off: true };
    T.plan = snap.ok ? (snap.body?.tidy || null) : null; T.err = snap.ok ? null : (snap.status === 409 ? 'Xaviour is still reading your mailbox.' : 'The cleanup plan could not be read.');
    T.job = job.ok ? job.body : null;
    if (S.view === 'tidy') X.render();
    if (S.view === 'tidy' && T.job && ['running', 'undoing'].includes(T.job.status)) setTimeout(load, 5000);
  }

  /* ── Clean up ── */
  /** The last or running cleanup, in one line, with its Undo. Says where the mail went (the job's own answer).
      A Trash cleanup tells three things apart after an Undo: back in the inbox, deleted by Gmail meanwhile (job.lost),
      and still in Trash because that part of the Undo failed, which gets "Undo again" while Gmail still holds it. */
  function jobLine() {
    const j = T.job; if (!j) return '';
    const trash = j.trash === true, lost = trash ? j.lost || 0 : 0;
    const left = trash && j.status === 'undone' ? Math.max(0, j.moved - j.restored - lost) : 0;
    const undoable = ((j.status === 'complete' || j.status === 'cancelled') && j.moved > 0 && !j.undoneAt) || left > 0;
    const text = j.status === 'running' ? `${trash ? 'Moving to Trash' : 'Archiving'}… ${j.moved} of ${j.approved}`
      : j.status === 'undoing' ? `Restoring… ${j.restored} of ${j.moved}`
        : j.status === 'undone' ? `Last cleanup undone · ${j.restored} back in the inbox.${lost ? ` ${lost} could not be restored: Gmail had already deleted ${lost === 1 ? 'it' : 'them'} from Trash.` : ''}${left ? ` ${left} ${left === 1 ? 'is' : 'are'} still in Trash.` : ''}`
          : `Last cleanup: ${j.moved} ${trash ? 'moved to Trash' : 'archived'}, ${j.skipped} kept back.`;
    return `<p class="say dim tidyjob">${esc(text)}${undoable ? ` <button class="pill" data-act="tidyundo">${left ? 'Undo again' : 'Undo cleanup'}</button>${trash ? '<small>Undo works while Gmail still holds them (30 days).</small>' : ''}` : ''}</p>`;
  }
  function cleanTab() {
    if (T.err) return `<p class="say dim">${esc(T.err)}</p>`;
    const p = T.plan, n = p?.safeToTidy || 0, j = T.job, active = j && ['running', 'undoing'].includes(j.status), trash = T.dest === 'trash';
    const dis = T.busy ? 'disabled' : '';
    const cats = (p?.categories || []).filter((c) => c.count > 0).map((c) => `<span class="chipwho">${esc(c.label)} · ${esc(c.count)}</span>`).join('');
    const lead = `<p class="say">${n ? `${esc(say(n))} ${n === 1 ? 'message is' : 'messages are'} safe to clear from your inbox.` : 'Nothing is safe to clear right now.'}</p>${cats ? `<div class="tidycats">${cats}</div>` : ''}`;
    // Where the mail goes: the owner's choice per cleanup, said in full before anything is approved.
    const where = `<div class="seg dial" role="group" aria-label="Where cleared mail goes"><button class="${trash ? '' : 'on'}" data-act="tidydest" data-t="archive" aria-pressed="${!trash}">Archive</button><button class="${trash ? 'on' : ''}" data-act="tidydest" data-t="trash" aria-pressed="${trash}">Move to Trash</button></div>
      <p class="calfoot">${trash ? 'They go to Gmail’s Trash. Gmail empties Trash after 30 days: until then “Undo cleanup” brings them back, after that they are gone.' : 'They leave the inbox with the label “Xaviour/Tidy-7d”. Nothing is deleted, and “Undo cleanup” brings them all back.'}</p>`;
    const act = !n || active ? '' : T.confirm
      ? `<div class="pat"><p>${trash ? `Move up to ${esc(msgs(n))} to Gmail’s Trash?` : `Archive up to ${esc(msgs(n))} under “Xaviour/Tidy-7d”?`} Each one is checked again just before it moves, and anything Xaviour is no longer sure about stays in your inbox.</p>
          <div class="go"><button class="primary sm" data-act="tidystart" ${dis}>${T.busy === 'start' ? 'Starting…' : trash ? 'Approve: move to Trash' : 'Approve: archive'}</button><button class="pill" data-act="tidycancel">Cancel</button></div></div>`
      : `${where}<div class="go"><button class="primary sm" data-act="tidyreview">${trash ? `Move ${esc(msgs(n))} to Trash` : `Archive ${esc(msgs(n))}`}</button></div>`;
    const rows = (p?.batch || []).map((b) => `<div class="line"><div>${esc(b.sender)} · ${esc(b.count)}<small>${(b.subjects || []).map((x) => `“${esc(x)}”`).join(' · ')}</small></div></div>`).join('');
    const bySender = rows ? `<h2 class="sec">By sender</h2><div class="unfold batch">${rows}</div>` : '';
    const kept = (p?.protectedGroups || []).filter((g) => g.count > 0);
    const alone = kept.length ? `<h2 class="sec">Left alone</h2><p class="calfoot">Never part of a cleanup: ${kept.map((g) => `${esc(g.label)} (${esc(g.count)})`).join(' · ')}.</p>` : '';
    return `${lead}${jobLine()}${act}${bySender}${alone}`;
  }

  // Release 114: senders the owner keeps out of the Brief (memory rules for everything from a sender). Their mail is
  // only "quietly noted" there; nothing was moved in Gmail. One tap brings a sender back.
  const keptPart = () => (T.kept?.length ? `<h2 class="sec">Kept out of your Brief</h2><div class="mcard">${T.kept.map((k) => `<div class="mrow"><div>${esc(X.domainName ? X.domainName(k.senderDomain) : k.senderDomain)}<small>${esc(k.senderDomain)} · still in your inbox, not in your Brief</small></div><span class="mact"><button class="soft" data-act="keptback" data-id="${esc(k.id)}" ${T.busy ? 'disabled' : ''}>Bring back</button></span></div>`).join('')}</div>` : '');
  async function keptBack(id) {
    T.busy = id; X.render(true);
    const r = await call('POST', `/api/vnext/memory/${encodeURIComponent(id)}/forget`, {});
    T.busy = null; whisper(r.ok || r.status === 404 ? 'Back in your Brief.' : 'That did not go through.');
    if (r.ok) X.load();
    load();
  }

  /* ── Unsubscribe ── */
  const SAID = { sent: 'Unsubscribed', refused_by_sender: 'The sender refused', no_longer_offered: 'No longer offered', unsafe_address: 'Not sent: unsafe address', timeout: 'No answer', network_error: 'Could not send' };
  function unsubTab() {
    const dis = T.busy ? 'disabled' : '';
    // After a one-click unsubscribe: say what happened (no email was sent) and offer to archive what that sender left.
    const after = (o) => { const a = T.archived[o.senderDomain], d = esc(o.senderDomain);
      return `<small class="ok">Unsubscribed through the sender’s one-click link. No email was sent.</small>${a === undefined ? `<button class="primary sm" data-act="archsender" data-d="${d}" ${dis}>${T.busy === `a:${o.senderDomain}` ? 'Archiving…' : 'Archive their emails'}</button>`
        : `<small>${a < 0 ? 'Not confirmed. Undo brings back anything that moved.' : a ? `${esc(say(a))} archived under “Xaviour/Unsubscribed”.` : 'Nothing of their newsletters is left in your inbox.'}</small>${a ? `<button class="pill" data-act="archundo" data-d="${d}" ${dis}>Undo</button>` : ''}`}`; };
    const offers = (T.offers?.offers || []).map((o) => `<div class="line tidyrow"><div>${esc(o.senderDomain)}<small>${esc(o.messages)} in 12 months</small>${o.outcome === 'sent' ? after(o) : ''}</div>${o.outcome ? (o.outcome === 'sent' ? '' : `<span class="dim">${esc(SAID[o.outcome] || o.outcome)}</span>`) : `<button class="primary sm" data-act="unsub" data-d="${esc(o.senderDomain)}" ${dis}>${T.busy === o.senderDomain ? 'Sending…' : 'Unsubscribe'}</button>`}</div>`).join('');
    const scan = T.offers?.scan ? (T.offers.scan.done ? `Read ${T.offers.scan.threads} conversations from the last 12 months.` : `Reading the last 12 months · ${T.offers.scan.threads} conversations so far.`) : '';
    return `<p class="say">Stop the senders you never read. One tap sends the sender’s own one-click unsubscribe; then you can archive what they already sent.</p><p class="calfoot">${esc(scan)}</p>
      <div class="unfold">${offers || `<div class="line"><div class="dim">${T.offers?.off ? 'One-click unsubscribe is not switched on for this account.' : 'No sender offers a one-click unsubscribe yet.'}</div></div>`}</div>`;
  }

  function tidy() {
    const from = S.tidyFrom || 'brief', back = { brief: '‹ Back to your brief', settings: '‹ Back to settings', handled: '‹ What was handled', waiting: '‹ Waiting', people: '‹ People' }[from] || '‹ Back to your brief';
    const top = `<p class="date"><a href="#" class="inline" data-act="go" data-v="${from}">${back}</a></p><h1>Tidy.</h1>`;
    if (!T.offers && !T.plan && !T.err) return `<article class="col letter rise">${top}<p class="say dim">Reading what can be cleared…</p></article>`;
    const n = T.plan?.safeToTidy || 0, open = (T.offers?.offers || []).filter((o) => !o.outcome).length;
    const tab = (k, label, count) => `<button class="${T.tab === k ? 'on' : ''}" role="tab" aria-selected="${T.tab === k}" data-act="tidytab" data-t="${k}">${label}${count ? ` <b>${esc(count)}</b>` : ''}</button>`;
    return `<article class="col letter rise tidy">${top}<div class="seg tabs" role="tablist" aria-label="Tidy">${tab('clean', 'Clean up', n)}${tab('unsub', 'Unsubscribe', open)}</div>
      <div class="tabbody" role="tabpanel">${T.tab === 'unsub' ? unsubTab() : cleanTab() + keptPart()}</div></article>`;
  }

  /* ── Acting ── */
  async function unsub(domain) {
    T.busy = domain; X.render(true);
    const r = await call('POST', '/api/vnext/tidy/unsubscribe', { senderDomain: domain });
    T.busy = null;
    whisper(r.ok ? `${domain} · ${r.body?.outcome === 'sent' ? 'unsubscribe sent' : String(r.body?.outcome || '').replace(/_/g, ' ')}` : 'That did not go through.');
    load();
  }
  async function archSender(domain, undo) {
    T.busy = `a:${domain}`; X.render(true);
    const r = await call('POST', '/api/vnext/tidy/archive-sender', { senderDomain: domain, undo });
    T.busy = null;
    if (r.ok) { if (undo) delete T.archived[domain]; else T.archived[domain] = r.body?.moved ?? 0; whisper(undo ? `${r.body?.moved ?? 0} back in your inbox.` : `${r.body?.moved ?? 0} archived from ${domain}. Nothing was deleted.`); }
    // A slow answer may still have archived some: Undo works from the label, so it stays offered.
    else { if (!undo) T.archived[domain] = -1; whisper('Xaviour could not confirm it. Undo is there if anything moved.'); }
    X.render(true);
  }
  /** Start the approved cleanup, to the destination on screen. The job answers where the mail really goes (job.trash). */
  async function start() {
    const trash = T.dest === 'trash';
    T.busy = 'start'; X.render(true);
    const r = await API().data('tidyStartJob', trash ? ['trash'] : []);
    T.busy = null; T.confirm = false;
    // Trash was asked for but this account may only archive: say what is really happening, never the wrong destination.
    // The job answers where the mail really goes: a cleanup already running keeps its own destination.
    const went = r.ok && trash !== (r.body?.trash === true) ? `A cleanup is already running (${r.body?.trash ? 'moving to Trash' : 'archiving'})` : trash ? 'Moving to Trash' : 'Archiving';
    whisper(r.ok ? `${went} · ${r.body?.approved ?? ''} messages` : (r.body?.message || 'The cleanup did not start.'));
    load();
  }
  async function undo() { const j = T.job; if (!j) return; const r = await API().data('tidyUndoJob', [j.jobId]); whisper(r.ok ? 'Undoing the cleanup.' : 'That did not go through.'); load(); }

  const acts = {
    tidytab: (d) => { T.tab = d.t === 'unsub' ? 'unsub' : 'clean'; T.confirm = false; X.render(true); },
    tidydest: (d) => { T.dest = d.t === 'trash' ? 'trash' : 'archive'; X.render(true); },
    tidyreview: () => { T.confirm = true; X.render(); }, tidycancel: () => { T.confirm = false; X.render(); }, tidystart: () => { if (!T.busy) start(); }, tidyundo: undo,
    keptback: (d) => { if (!T.busy) keptBack(d.id); },
    unsub: (d) => { if (!T.busy) unsub(d.d); }, archsender: (d) => { if (!T.busy) archSender(d.d, false); }, archundo: (d) => { if (!T.busy) archSender(d.d, true); },
  };
  return { views: { tidy }, acts, enter: { tidy: () => { T.confirm = false; load(); } } };
};
