/*
  Xaviour "Brief" page, release 100: the places beside the Brief letter, in the approved v12 shape (brief-views.js, C2).
    Waiting   who has the ball: "You are waiting on" (cards with c.waiting / section Waiting) and "Waiting on you"
              (cards with c.promise, a commitment the owner made). Pace comes from People (twice the usual reply time).
    People    not an address book: each person's pace, open conversations, and "Silent for N days" when overdue.
    Person    one person: what Xaviour knows of their pace, their cards (an open one opens as a card) and, release 102,
              their last 12 months of conversations read from Gmail on demand (headers only).
    Handled   a second letter: what was done, grouped by verb; each phrase unfolds; closed lines offer Undo.
    Hist      one handled item, with Reopen (the card's own "This is mine").
    Tidy      one-click unsubscribe, archive what a sender left (with Undo), the review-first cleanup plan, as a letter.
    Settings  Memory (the live "Not relevant" rules, each forgettable), Accounts, Appearance (v12 order).
  Built by brief.js as window.BriefViews(X) → { views, acts, enter }. Every request goes through X.call (V4API binding)
  or V4API.API for the Tidy snapshot/data calls the classic Dock already uses; every value is esc()'d; nothing here sends
  mail or shows a model's wording. Data a place needs is loaded lazily in enter[view](id).
*/
(() => {
window.BriefViews = (X) => {
  const { S, esc, call, whisper } = X;
  const API = () => window.V4API.API;
  const DAY_MS = 86_400_000;
  // Module-private state (contract: only shared fields live in S).
  const H = { hist: null, open: null, detail: {} };            // Handled letter, its unfolded group, one-item details
  const M = { rules: null, off: false, part: 'memory', busy: null }; // Settings: memory rules and the open section

  const daysSince = (iso) => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / DAY_MS));
  const daysWord = (n) => (n === 0 ? 'less than a day' : `${n} day${n === 1 ? '' : 's'}`);
  // promise.due is a bare day (YYYY-MM-DD): read at midday UTC (X.day) so no time zone shows the day before.
  const dueText = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? X.day(d) : d && !Number.isNaN(Date.parse(d)) ? X.dateOf(d) : d || '');
  const rowOfRef = (ref) => (ref ? (S.people?.people || []).find((p) => p.ref === ref) : null);
  const firstName = (p) => String(p.name || p.address || '').split(/[\s@]/)[0];
  const back = (v, label) => `<div class="frow"><button class="soft" data-act="go" data-v="${v}">‹ ${label}</button><span></span><span></span></div>`;
  const sign = '<p class="sign"><canvas class="orbc" data-still aria-hidden="true"></canvas>Xaviour</p>';

  // People is shared with Focus (S.people); People always refreshes, the other places only fill it when missing.
  async function loadPeople(force) {
    if (S.people && !force) return;
    const r = await call('GET', '/api/vnext/people');
    S.people = r.ok ? r.body : { people: [], off: r.status === 404 };
    if (['people', 'person', 'waiting'].includes(S.view)) X.render();
  }

  /* ── Waiting: who has the ball. Late = X.isLate (brief.js), the one rule the dock dot and the letter use too:
     past twice the person's usual reply time, else past the card's follow-up date. ── */
  function pace(c) {
    const w = c.waiting || { on: X.nameOf(c), since: c.activity?.latestAt || new Date().toISOString(), owed: '', followUpAt: null };
    const p = rowOfRef(w.ref), days = daysSince(w.since);
    const late = X.isLate(c);
    const verdict = p?.usualHours ? `Usually answers ${X.span(p.usualHours)}; it has been ${daysWord(days)}.${late ? ' It is time to follow up.' : ''}`
      : late ? 'A follow-up is due.' : 'Moving at its normal pace.';
    return { w, days, late, verdict };
  }
  const defers = (c) => X.actsOf(c).some((a) => a.action === 'defer');
  function waiting() {
    const on = X.parts().waiting, owed = S.cards.filter((c) => c.promise && !S.done[c.situationId]);
    const rows = on.map((c) => ({ c, ...pace(c) })), lateN = rows.filter((r) => r.late).length;
    const lead = !on.length && !owed.length ? 'Nothing is waiting on anyone.'
      : lateN ? `${lateN === 1 ? 'One follow-up is' : `${X.cap(X.num(lateN))} follow-ups are`} due.${lateN < rows.length ? ' The rest is moving at its normal pace, so there is nothing for you to chase.' : ''}`
      : 'Nothing to chase. Everything is moving at its normal pace.';
    const wrow = (r) => { const id = esc(r.c.situationId);
      return `<div class="wrow tap ${r.late ? 'late' : ''}" data-act="waitopen" data-id="${id}" role="button" tabindex="0"><div class="age"><b>${esc(r.days)}</b>day${r.days === 1 ? '' : 's'}</div>
        <div class="wtxt"><b>${esc(r.w.on || X.nameOf(r.c))}</b>${esc(r.w.owed || r.c.title)}<small>${esc(r.verdict)}</small></div>
        <div class="wact"><button class="primary sm" data-act="waitopen" data-id="${id}">Open</button><button class="pill" data-act="waitdone" data-id="${id}"${WB[id] ? ' disabled' : ''}>Done</button><button class="pill" data-act="waitignore" data-id="${id}"${WB[id] ? ' disabled' : ''}>Ignore</button>${r.late && defers(r.c) ? `<button class="pill" data-act="waitgive" data-id="${id}">Give it more time</button>` : ''}</div></div>`; };
    // A promise the owner made: something to do, so it opens as a card (Focus), not as a Waiting thread.
    const orow = (c) => { const id = esc(c.situationId), due = c.promise.due, late = Boolean(due && !Number.isNaN(Date.parse(due)) && due.slice(0, 10) < new Date().toISOString().slice(0, 10));
      return `<div class="wrow tap ${late ? 'late' : ''}" data-act="open" data-id="${id}" role="button" tabindex="0"><div class="age">${due ? `<em>${esc(dueText(due))}</em>` : ''}</div>
        <div class="wtxt"><b>${esc(X.nameOf(c))}</b>${esc(c.promise.what)}<small>${late ? 'The day you gave has passed.' : 'You said you would.'}</small></div>
        <div class="wact"><button class="primary sm" data-act="open" data-id="${id}">Open</button></div></div>`; };
    return `<div class="col rise"><h1>Waiting.</h1><p class="lead">${esc(lead)}</p>
      ${rows.length ? `<h2 class="sec">You are waiting on</h2>${rows.map(wrow).join('')}` : ''}
      ${owed.length ? `<h2 class="sec">Waiting on you</h2>${owed.map(orow).join('')}` : ''}
      <p class="never">I add to this page by myself when you ask someone for something or promise something in an email.</p></div>`;
  }
  // "Give it more time" = the card's own "Later" (it comes back on its own); offered only when the card has it.
  async function giveTime(id) {
    const c = S.cards.find((x) => x.situationId === id); if (!c || !defers(c)) return;
    const r = await X.post(id, 'decision', { action: 'defer', version: c.version, until: X.tomorrow() });
    X.whisper(r.ok ? 'Left alone. It comes back on its own.' : r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.');
    X.load();
  }

  /* Release 110: a Waiting row is cleared where it is, without opening it. Both act on that one thread only and
     neither teaches Memory anything about the sender:
       Done    the matter is settled: the card's own "They already replied" when it has it, else the Brief's close.
       Ignore  stop following this thread (the Brief's close on the owner's word); new mail in it brings it back.
     Each leaves the page with an Undo, like Done on a card. One press per row at a time. */
  const WB = {};
  async function clearRow(id, ignore) {
    const c = S.cards.find((x) => x.situationId === id); if (!c || WB[id]) return;
    WB[id] = true; X.render(true);
    const step = !ignore && X.corrOf(c, 'already_handled') ? { verb: 'correction', body: { correction: 'already_handled' } } : { verb: 'decision', body: { action: 'acknowledge', close: true } };
    const r = await X.post(id, step.verb, { ...step.body, version: c.version });
    delete WB[id];
    if (!r.ok) { X.whisper(r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.'); X.load(); return; }
    X.finish(id, ignore ? 'Ignored' : 'Settled', c.title, ignore ? 'Ignored: just this thread. Nothing is remembered about the sender.' : 'Settled. Xaviour stops waiting on it.');
    X.load();
  }

  /* ── People: what is between you, from the last 12 months of headers (no bodies read) ── */
  // "Silent for N days": an open Waiting card with them that is older than twice their usual reply time.
  function silentDays(p) {
    if (!p.ref || !p.usualHours) return null;
    const ages = X.parts().waiting.filter((c) => c.waiting?.ref === p.ref && c.waiting.since && Date.now() - Date.parse(c.waiting.since) > 2 * p.usualHours * 3_600_000).map((c) => daysSince(c.waiting.since));
    return ages.length ? Math.max(...ages) : null;
  }
  const openOf = (p) => (p.threads || []).filter((t) => t.open).length;
  const paceLine = (p) => (p.usualHours === null || p.usualHours === undefined ? `${p.replies} ${p.replies === 1 ? 'reply' : 'replies'} so far: too few to know their usual pace.` : `Usually answers ${X.span(p.usualHours)} · ${p.replies} replies.`);
  function people() {
    if (!S.people) return '<div class="col rise"><h1>People.</h1><p class="lead">Reading who answers you, and how fast…</p></div>';
    const ps = S.people.people || [];
    const row = (p) => { const s = silentDays(p), n = openOf(p), who = p.name || p.address;
      const tag = s !== null ? `<span class="ptag late">Silent for ${esc(daysWord(s))}</span>` : n ? `<span class="ptag">${esc(X.cap(X.num(n)))} open</span>` : '';
      return `<button class="prow" data-act="person" data-a="${esc(p.address)}"><span class="face">${esc(String(who)[0].toUpperCase())}</span><span class="ptxt"><b>${esc(who)}</b>${esc(paceLine(p))}</span>${tag}</button>`; };
    return `<div class="col rise"><h1>People.</h1><p class="lead">Not an address book. The people in your mail, and what is between you right now.</p>
      <div class="plist">${ps.map(row).join('') || `<p class="never">${S.people.off ? 'People is not switched on for this account.' : 'Nobody yet. Xaviour is still reading the last 12 months of headers.'}</p>`}</div>
      <p class="never">From the last 12 months of headers. No message bodies were read for this page.</p></div>`;
  }
  function person() {
    const p = (S.people?.people || []).find((x) => x.address === S.at);
    if (!p) return people();
    const s = silentDays(p), first = firstName(p), card = (id) => S.cards.some((c) => c.situationId === id);
    const kicker = s !== null ? `Silent for ${daysWord(s)}` : p.usualHours ? `Usually answers ${X.span(p.usualHours)}` : 'Pace not known yet';
    const steps = (p.threads || []).map((t) => (t.open && card(t.situationId)
      ? `<li><div class="tap" data-act="open" data-id="${esc(t.situationId)}" role="button" tabindex="0"><small>Open · ${esc(X.dateOf(t.latestAt))}</small>${esc(t.title)}</div></li>`
      : `<li><small>${t.open ? 'Open' : 'Closed'} · ${esc(X.dateOf(t.latestAt))}</small>${esc(t.title)}</li>`)).join('');
    // "writeto" is the page shell's act (brief.js): it opens the write sheet with this person picked.
    const write = `<div class="go"><button class="primary" data-act="writeto" data-a="${esc(p.address)}">Write to ${esc(first)}</button></div>`;
    // Release 102: their conversations of the last 12 months, read from Gmail when the page opens (headers only).
    const g = GT[p.address];
    const gmail = !g || g.loading ? '<li>Reading your conversations with them from Gmail…</li>'
      : g.err ? (g.reconnect ? '<li>Google needs you to reconnect before Xaviour can read these conversations. <a class="inline strong" href="/api/auth/google/start">Reconnect Google</a></li>' : '<li>Gmail could not be read just now. <a href="#" class="inline" data-act="retrythreads">Try again</a></li>')
        : g.threads.length ? g.threads.map((t) => `<li>${THREAD_ID.test(t.threadId || '') ? `<div class="tap" data-act="pthread" data-t="${esc(t.threadId)}" role="button" tabindex="0">` : '<div>'}<small>${esc(X.dateOf(t.latestAt))}${t.messages > 1 ? ` · ${t.messages} messages` : ''}</small>${esc(t.subject)}</div></li>`).join('')
          : '<li>No conversation with them in the last 12 months.</li>';
    if (PT?.address === p.address) return threadReader(p, first);
    return `<section class="col rise">${back('people', 'People')}
      <p class="kicker">${esc(kicker)}</p><h1 class="fact">${esc(p.name || p.address)}</h1><p class="know">${esc(p.name ? `${p.address}. ` : '')}${esc(paceLine(p))}</p>
      ${steps ? `<h2 class="sec">In your Brief</h2><ol class="story pstory">${steps}</ol>` : ''}
      <h2 class="sec">Last 12 months in Gmail</h2><ol class="story pstory">${gmail}</ol>${write}</section>`;
  }
  /* A thread from "Last 12 months in Gmail" opens in the same reader as a card's email (X.reader, brief-reader.js),
     clean text only, with Write to <first> in its footer. Its newest message is read when it is opened. */
  const THREAD_ID = /^[0-9a-f]{8,32}$/i;   // Gmail's thread id, as the server checks it
  let PT = null;                           // the open thread: { address, id }
  const TM = {};                           // a thread's newest message, read once per page view
  function threadReader(p, first) {
    const m = TM[PT.id], r = PR[PT.id];
    if (r?.open) return threadReply(p, first, m, r);
    // Release 109: Reply answers in this conversation (the same composer a card has); a new message stays one tap away.
    const no = m?.reply === 'no_reply_address' ? 'This sender does not accept replies (a no-reply address).' : m?.reply === 'no_message' ? 'Nobody has written to you in this conversation yet.' : '';
    const write = `<button class="${no ? 'primary' : 'pill'}" data-act="writeto" data-a="${esc(p.address)}">New message<i> to ${esc(first)}</i></button>`;
    const acts = no ? write : `<button class="primary" data-act="preply">Reply</button>${write}`;
    return `<section class="col rise">${X.reader.frame({ m, h: `gt:${PT.id}`, back: { act: 'pthreadclose', label: `Back to ${p.name || p.address}` }, acts, note: no, toggles: false, retry: 'pthreadretry', reading: 'the conversation', fallbackFrom: p.name || p.address })}</section>`;
  }
  /* ── Reply to a People conversation (release 109): the card composer's shape, bound to the thread ──
     POST /api/vnext/people/thread/suggested-reply {threadId} drafts it and names the message and address it answers;
     …/rewrite {body, tone} is a tone pill; …/reply-draft {threadId, target, body} saves it under that message in Gmail,
     then X.sendWithGrace (brief-focus.js) sends exactly that draft after five seconds the owner can undo. */
  const PR = {};   // per thread: { open, loading, body, note, target, to, tone, tones: {label: {body|loading}}, saving, saved, err }
  const P_TONES = { Warmer: 'warmer', Shorter: 'shorter' };
  const reOf = (m) => String(m?.subject || '').replace(/^((re|fwd?):\s*)+/i, '') || '(no subject)';
  const replyWho = (p, r) => { const a = String(r.to || '').toLowerCase(), same = !a || a === String(p.address || '').toLowerCase(), n = p.name || p.address;
    return same ? { name: n, first: firstName(p), chip: a && a !== n.toLowerCase() ? `${n} · ${r.to}` : r.to || n } : { name: r.to, first: r.to, chip: r.to }; };
  function threadReply(p, first, m, r) {
    // The reply goes to whoever wrote last in the conversation (the server's answer). When that is not the person this
    // page is about (a third party in the thread), every label names that address, never the person.
    const w = replyWho(p, r), name = w.name, to = w.chip; first = w.first;
    const env = `<div class="env"><div class="envrow"><span>To</span><span class="chipwho">${esc(to)}</span></div><div class="envrow"><span>Re</span><b>${esc(reOf(m))}</b></div></div>`;
    const head = `<div class="frow"><button class="soft" data-act="preplyclose"${X.sending() || r.saving ? ' disabled' : ''}>‹ Back to the email</button><span></span><span></span></div><p class="kicker">Reply to ${esc(name)}, in this conversation</p><h1 class="fact">To ${esc(first)}.</h1>`;
    if (r.loading) return `<section class="col rise">${head}<div class="draft">${env}<div id="draft" class="busy" aria-live="polite">Xaviour is drafting your reply…</div></div><div class="go"><button class="pill" data-act="preplyclose">Cancel</button></div></section>`;
    if (r.err) return `<section class="col rise">${head}<p class="know dim">${esc(r.err)}</p><div class="go"><button class="primary" data-act="preply">Try again</button><button class="pill" data-act="preplyclose">Back</button></div></section>`;
    const own = typeof r.body !== 'string', tone = own ? 'As written' : r.tone, t = tone === 'As written' ? { body: own ? '' : r.body } : r.tones[tone] || { loading: true };
    const key = `gt:${PT.id}:${r.target}:${tone}`, busy = X.sending() || r.saving, ready = typeof t.body === 'string';
    const ed = ready ? `<div id="draft" contenteditable="${busy ? 'false' : 'true'}" spellcheck="false" aria-label="Your reply, editable" data-ph="Write your reply…" data-rkey="${esc(key)}">${esc(S.replyEdit[key] ?? t.body)}</div>` : '<div id="draft" class="busy" aria-live="polite">Xaviour is rewriting it…</div>';
    const sends = S.header?.sends === true, dis = busy || !ready ? ' disabled' : '';
    const go = `<button class="primary" data-act="${sends ? 'psend' : 'psave'}"${dis}>${X.sending() ? 'Sending…' : r.saving ? 'Saving…' : sends ? 'Approve and send' : 'Save to Gmail Drafts'}</button><button class="pill" data-act="preplyclose"${busy ? ' disabled' : ''}>Cancel</button>`;
    const foot = sends ? `<a href="#" class="inline" data-act="psave">${r.saved ? 'Save changes to Gmail Drafts' : 'Save to Gmail Drafts instead'}</a> · Approve and send waits five seconds so you can undo; nothing leaves before that.` : r.saved ? 'Saved in your Gmail Drafts, in this conversation. Nothing was sent.' : 'Sending is off for this account: the draft waits in your Gmail, in this conversation.';
    return `<section class="col rise">${head}${own ? `<p class="know dim">${esc(r.note || 'Xaviour did not draft this one.')} Write it here: it goes in the same conversation.</p>` : ''}
      <div class="draft">${env}${ed}</div>${own ? '' : `<div class="tones">${['As written', 'Warmer', 'Shorter'].map((l) => `<button class="pill ${l === tone ? 'on' : ''}" data-act="ptone" data-t="${l}">${l}</button>`).join('')}</div>`}
      <div class="go">${go}</div><p class="calfoot">${foot}</p></section>`;
  }
  // A reply that was sent (or overtaken by a newer message) is forgotten with what was typed in it, so the next reply
  // to that conversation starts from its own draft.
  const forgetReply = (id) => { delete PR[id]; for (const k of Object.keys(S.replyEdit)) if (k.startsWith(`gt:${id}:`)) delete S.replyEdit[k]; };
  const onThread = (id) => S.view === 'person' && PT?.id === id;
  const focusReply = (id) => setTimeout(() => { const el = document.getElementById('draft'); if (!el || !onThread(id) || S.ask) return; if (el.isContentEditable) el.focus({ preventScroll: true }); (document.querySelector('#view .go') || el).scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, 60);
  /** Open the reply for the conversation on screen; the draft is asked for once and kept while the page is open. */
  async function openReply() {
    const id = PT?.id; if (!id) return;
    const cur = PR[id];
    if (cur && !cur.err && !cur.loading && cur.target) { cur.open = true; X.render(true); focusReply(id); return; }
    if (cur?.loading) { cur.open = true; X.render(true); return; }
    const r = PR[id] = { open: true, loading: true, tone: 'As written', tones: {} };
    X.render(true);
    const a = await call('POST', '/api/vnext/people/thread/suggested-reply', { threadId: id });
    if (PR[id] !== r) return;
    r.loading = false;
    const why = (a.body?.reasons || [])[0];
    if (!a.ok || typeof a.body?.target !== 'string') r.err = why === 'NO_REPLY_ADDRESS' ? 'This sender does not accept replies by email.' : why === 'NO_REPLY_TARGET' ? 'Nobody has written to you in this conversation yet.' : why === 'ALREADY_REPLIED' ? 'You already replied to this from Xaviour.' : a.body?.reconnectRequired ? 'Your Google account needs reconnecting.' : 'A reply could not be started just now. Try again in a moment.';
    else { r.target = a.body.target; r.to = typeof a.body.to === 'string' ? a.body.to : ''; if (typeof a.body.body === 'string') r.body = a.body.body; else r.note = a.body.note || ''; }
    if (onThread(id) && r.open) { X.render(true); focusReply(id); }
  }
  async function replyTone(label) {
    const id = PT?.id, r = PR[id]; if (!r || typeof r.body !== 'string' || X.sending() || r.saving) return;
    r.tone = label; X.render(true);
    if (!P_TONES[label] || r.tones[label]) return;
    r.tones[label] = { loading: true };
    const a = await call('POST', '/api/vnext/people/thread/rewrite', { body: r.body, tone: P_TONES[label] });
    if (a.ok && typeof a.body?.body === 'string') r.tones[label] = { body: a.body.body };
    else { delete r.tones[label]; if (r.tone === label) r.tone = 'As written'; whisper(a.status === 429 ? 'Xaviour has rewritten all it can for today.' : 'That version could not be written. The original is shown.'); }
    if (onThread(id) && r.open) X.render(true);
  }
  /** Save the reply on screen under the message it answers; with `send`, then send exactly that draft after 5 s. */
  async function saveThreadReply(send) {
    const id = PT?.id, r = PR[id], el = document.getElementById('draft'), p = (S.people?.people || []).find((x) => x.address === S.at);
    if (!r || !r.target || r.saving || X.sending() || !el?.dataset.rkey?.startsWith(`gt:${id}:`)) return;
    const text = el.innerText.replace(/\s+$/, ''), addr = PT.address;   // kept: the owner may have moved on when the send ends
    if (!text.trim()) { whisper('The reply is empty.'); return; }
    S.replyEdit[el.dataset.rkey] = text; r.saving = true; X.render(true);
    const a = await call('POST', '/api/vnext/people/thread/reply-draft', { threadId: id, target: r.target, body: text });
    r.saving = false;
    const why = a.body?.reasons || [];
    if (!a.ok) {
      // Someone wrote again since the draft was made: start over on the newest message rather than answer the old one.
      if (why.includes('REPLY_CHANGED')) { forgetReply(id); delete TM[id]; whisper('A newer message arrived in this conversation. Showing it now.'); if (onThread(id)) openThread(PT.address, id); return; }
      X.render(true);
      whisper(why.includes('ALREADY_REPLIED') ? 'You already replied to this from Xaviour.' : a.body?.reconnectRequired ? 'Your Google account needs reconnecting.' : 'The draft could not be saved.'); return;
    }
    r.saved = true; X.render(true);
    if (!send) { whisper(a.body?.already ? 'Already in your Gmail Drafts.' : 'Saved to your Gmail Drafts, in this conversation. Nothing was sent.'); return; }
    if (!a.body?.review || typeof X.sendWithGrace !== 'function') { whisper('Saved to your Gmail Drafts, but it could not be sent from here. Send it from Gmail.'); return; }
    const name = p ? replyWho(p, r).first : 'them';
    X.sendWithGrace(a.body.review, `your reply to ${name}`, (ok) => {
      if (!ok) { X.render(true); return; }
      forgetReply(id); delete TM[id]; delete GT[addr]; loadThreads(addr);   // sent: the conversation and that person's list are read again
      whisper(`Sent to ${name}. Gmail accepted it.`);
      if (onThread(id)) openThread(addr, id); else X.render(true);
    });
  }
  function openThread(address, id) {
    if (!THREAD_ID.test(id || '')) return;
    PT = { address, id }; window.scrollTo?.({ top: 0 });
    if (!TM[id] || TM[id].err) {
      TM[id] = { loading: true };
      call('POST', '/api/vnext/people/thread', { threadId: id }).then((r) => {   // in the body, like people/threads
        TM[id] = r.ok && r.body && typeof r.body === 'object' && !r.body.error ? r.body : { err: true };
        if (S.view === 'person' && PT?.id === id) X.render(true);
      });
    }
    X.render(true);
  }
  const closeThread = () => { PT = null; X.render(true); };
  // Escape folds the thread back to the person before the page's own Escape goes up to People (capture phase).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !PT || S.view !== 'person' || S.ask) return;
    // With the reply open: Escape while typing only leaves the text (the page's own rule); otherwise it closes the reply.
    const r = PR[PT.id];
    if (r?.open) { if (e.target instanceof Element && e.target.closest('[contenteditable]')) return; e.preventDefault(); e.stopPropagation(); if (!X.sending() && !r.saving) { r.open = false; X.render(true); } return; }
    e.preventDefault(); e.stopPropagation(); closeThread();
  }, true);
  const GT = {};   // a person's Gmail conversations, read once per page view
  function loadThreads(address) {
    if (!address || GT[address]) return;
    GT[address] = { loading: true };
    call('POST', '/api/vnext/people/threads', { address }).then((r) => {   // in the body: an address never sits in a URL
      GT[address] = r.ok && Array.isArray(r.body?.threads) ? { threads: r.body.threads.filter((t) => t && typeof t.subject === 'string') } : { err: true, reconnect: r.status === 409 && r.body?.reconnectRequired === true };
      if (S.view === 'person' && S.at === address) X.render();
    });
  }

  /* ── Handled: the receipt as a letter. Fixed phrases over GET /api/vnext/history, grouped by what was done. ── */
  const GROUPS = [
    { k: 'closed', say: (n) => `You closed ${X.num(n)}.`, tail: 'They left your Brief.', undo: true },
    { k: 'notrel', say: (n) => `You marked ${X.num(n)} not relevant.`, tail: 'Where a sender could be learned, it is in Memory.', undo: true },
    { k: 'notmine', say: (n) => `You said ${X.num(n)} ${n === 1 ? 'was' : 'were'} not yours.`, tail: '', undo: true },
    { k: 'later', say: (n) => `${X.cap(X.num(n))} ${n === 1 ? 'was' : 'were'} set aside for later.`, tail: 'They come back on their own.', undo: true },
    { k: 'kept', say: (n) => `You kept ${X.num(n)} open.`, tail: 'They stay in your Brief.', undo: false },
    { k: 'back', say: (n) => `You brought ${X.num(n)} back.`, tail: '', undo: false },
    { k: 'sent', say: (n) => `${X.cap(X.num(n))} ${n === 1 ? 'email was' : 'emails were'} sent.`, tail: 'Each one was approved by you, with five seconds to undo.', undo: false },
    { k: 'unsent', say: (n) => `${X.cap(X.num(n))} ${n === 1 ? 'send' : 'sends'} did not complete.`, tail: '', undo: false },
    { k: 'other', say: (n) => `${X.cap(X.num(n))} other ${n === 1 ? 'step was' : 'steps were'} recorded.`, tail: '', undo: false },
  ];
  const groupOf = (r) => {
    if (r.kind === 'send' || r.kind === 'compose') return r.status === 'executed' ? 'sent' : 'unsent';
    if (r.kind === 'correction') return { not_important: 'notrel', already_handled: 'closed', not_mine: 'notmine', someone_else_owns: 'notmine', this_is_mine: 'back' }[r.action] || 'other';
    return { acknowledge: 'closed', confirm_settled: 'closed', resolve_live: 'closed', mark_read: 'closed', defer: 'later', still_open: 'kept' }[r.action] || 'other';
  };
  const VERB = { acknowledge: 'Done', confirm_settled: 'Settled', resolve_live: 'Over', mark_read: 'Read', defer: 'Later', still_open: 'Kept open', not_important: 'Not relevant', already_handled: 'Already handled', not_mine: 'Not yours', someone_else_owns: 'Someone else’s', this_is_mine: 'Brought back', reply: 'Reply', new_email: 'New email' };
  async function loadHist() {
    const r = await call('GET', '/api/vnext/history');
    H.hist = r.ok ? r.body : { history: [], failed: true };
    if (S.view === 'handled') X.render();
  }
  function handled() {
    const top = '<p class="date"><a href="#" class="inline" data-act="go" data-v="brief">‹ Back to your brief</a></p><h1>What was handled.</h1>';
    if (!H.hist) return `<article class="col letter rise">${top}<p class="say dim">Reading what was done…</p></article>`;
    const all = H.hist.history || [], cutoff = new Date(Date.now() - 14 * DAY_MS).toISOString();
    const recent = all.filter((r) => r.at >= cutoff), rows = (recent.length ? recent : all).slice(0, 120);
    // Undo only on a situation's newest entry, so a card closed and then brought back is not offered twice.
    const newest = new Map(); for (const r of all) if (r.situationId && !newest.has(r.situationId)) newest.set(r.situationId, r);
    const by = new Map(); for (const r of rows) { const k = groupOf(r); (by.get(k) ?? by.set(k, []).get(k)).push(r); }
    const groups = GROUPS.filter((g) => by.has(g.k));
    const tidy = '<p class="say">One more thing, when you like: <a href="#" class="inline" data-act="go" data-v="tidy">stop the streams you never read, and clear what is safe</a>. Nothing is deleted.</p>';
    if (!groups.length) return `<article class="col letter rise">${top}<p class="say">${H.hist.failed ? 'What was done could not be read just now.' : H.hist.durable === false ? 'Nothing is recorded yet: history is kept once Xaviour stores your state.' : 'Nothing has been handled yet.'}</p>${tidy}${sign}</article>`;
    const since = rows[rows.length - 1]?.at;
    const phrases = groups.map((g) => { const n = by.get(g.k).length;
      return `<a href="#" class="thing ${H.open === g.k ? 'open' : ''}" data-act="hopen" data-g="${g.k}">${esc(g.say(n))}</a>${g.tail ? ` <span class="dim">${esc(g.tail)}</span>` : ''}`; }).join(' ');
    const g = groups.find((x) => x.k === H.open);
    const unfold = g ? `<div class="unfold">${by.get(g.k).slice(0, 30).map((r) => {
      const id = r.situationId, can = g.undo && id && newest.get(id) === r;
      const when = `${VERB[r.action] || String(r.action || '').replace(/_/g, ' ')} · ${X.dateOf(r.at)} ${X.hm(r.at)}`;
      return `<div class="line${id ? ' tap" data-act="hist" data-id="' + esc(id) + '" role="button" tabindex="0' : ''}"><div>${esc(r.title || VERB[r.action] || r.action)}<small>${esc(r.who ? `${r.who} · ${when}` : when)}</small></div>${can ? `<button class="soft" data-act="hundo" data-id="${esc(id)}">Undo</button>` : id ? '<span class="dim">›</span>' : ''}</div>`; }).join('')}</div>` : '';
    return `<article class="col letter rise">${top}
      <p class="say">${since ? `Since ${esc(X.dateOf(since))}: ` : ''}${phrases} Nothing was deleted.</p>${unfold}${tidy}${sign}</article>`;
  }
  // Undo from Handled: the card's own "This is mine" (X.undoDone); the letter re-reads once the Brief has it back.
  async function handledUndo(id) { await X.undoDone(id); delete H.detail[id]; H.hist = null; if (S.view === 'handled') X.render(); loadHist(); }

  /* ── One handled item: what it was, what happened, and Reopen when the card offers "This is mine" on a closed card ── */
  async function loadOne(id, force) {
    if (!id || (H.detail[id] && !force)) return;
    const r = await call('GET', `/api/vnext/situations/${encodeURIComponent(id)}`);
    H.detail[id] = r.ok ? r.body : { err: true };
    if (S.view === 'hist' && S.at === id) X.render();
  }
  function histOne() {
    const h = H.detail[S.at], top = back('handled', 'Handled');
    if (!h) return `<div class="col rise">${top}<p class="lead">Reading it…</p></div>`;
    if (h.err) return `<div class="col rise">${top}<p class="lead">This one could not be read; it may have left your mailbox.</p></div>`;
    // Reopen only on a closed card: elsewhere "This is mine" means something else (e.g. "I wrote this").
    const c = h.situation, reopen = h.verifiedState?.reasonCode === 'CLOSED' && (c.correctionOptions || []).some((o) => o.correction === 'this_is_mine');
    return `<section class="col rise">${top}<p class="kicker">${esc(c.currentState || '')}</p><h1 class="fact">${esc(c.title)}</h1><p class="know">${esc(c.reason || '')}</p>
      <ol class="tl">${(h.timeline || []).slice(-5).reverse().map((t) => `<li><b>${esc(t.from)}</b> · ${esc(X.dateOf(t.at))}<span>${esc(t.title)}</span></li>`).join('')}</ol>
      <div class="go">${reopen ? '<button class="primary" data-act="reopen">Reopen</button>' : '<p class="dim">This one cannot be reopened from here.</p>'}</div>
      <p class="calfoot">Reopen puts it back where Xaviour would show it, and forgets any memory rule it taught.</p></section>`;
  }
  async function reopen(id) {
    if (!H.detail[id]?.situation) return;
    await X.undoDone(id);
    H.hist = null; delete H.detail[id];
    if (S.cards.some((c) => c.situationId === id)) X.go('handled'); else loadOne(id, true);
  }

  /* ── Settings: Memory (live rules, each forgettable), Accounts, Appearance. No "How far I go" in this release. ── */
  const KINDS = { payment_or_invoice: 'Payments and invoices', subscription_or_renewal: 'Subscriptions and renewals', booking_or_travel: 'Bookings and travel', delivery: 'Deliveries', appointment_or_event: 'Appointments and events', identity_or_verification: 'Identity checks', security_alert: 'Security alerts', statement_or_document: 'Statements and documents', circular_or_notice: 'Notices', invitation: 'Invitations', message_from_a_person: 'Messages', marketing: 'Offers and marketing', other: 'Other mail', any: 'Anything' };
  async function loadMemory() {
    const r = await call('GET', '/api/vnext/memory');
    M.rules = r.ok ? (r.body?.rules || []) : []; M.off = !r.ok && r.status === 404; M.failed = !r.ok && r.status !== 404;
    if (S.view === 'settings') X.render();
  }
  async function forget(id) {
    if (M.busy) return;
    M.busy = id; X.render(true);
    const r = await call('POST', `/api/vnext/memory/${encodeURIComponent(id)}/forget`, {});
    M.busy = null;
    X.whisper(r.ok ? 'Forgotten. Cards like these come back to your Brief.' : r.status === 404 ? 'That rule was already forgotten.' : 'That did not go through.');
    // The Brief is re-read too, so the cards the rule held under "quietly noted" are back where the whisper says.
    if (r.ok) X.load();
    await loadMemory();
  }
  // Gmail follow-through (21 Nov 2026): the user's own switch. Shown only where the feature exists (the header says so).
  const followPart = () => { if (!S.header || !('gmailFollow' in S.header)) return ''; const on = S.header.gmailFollow === true;
    return `<h2 class="sec">In Gmail</h2><div class="mcard"><div class="mrow"><div>Archive finished cards in Gmail<small>${on ? 'On: when you finish a card, its mail is archived under “Xaviour/Done” and marked read. Undo puts it back. Starred mail is left alone.' : 'Off: finishing a card changes nothing in Gmail.'}</small></div><span class="mact"><button class="switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" aria-label="Archive finished cards in Gmail" data-act="followtoggle"><i></i></button></span></div></div>`; };
  let followBusy = false;   // one save at a time: two quick clicks must not land in the wrong order
  async function followToggle() { if (followBusy) return; followBusy = true; const next = S.header.gmailFollow !== true, asked = S.header.gmailAsk; S.header.gmailFollow = next; delete S.header.gmailAsk;   // the switch answers the one-time notice too
    X.render(true); const r = await call('POST', '/api/vnext/calibration', { follow: next }); followBusy = false; if (!r.ok) { S.header.gmailFollow = !next; if (asked) S.header.gmailAsk = true; X.whisper('That was not saved. Try again in a moment.'); X.render(true); } }
  const memoryPart = () => {
    const rows = M.rules === null ? '<div class="mrow"><div class="dim">Reading what Xaviour remembers…</div></div>'
      : M.off ? '<div class="mrow"><div class="dim">Memory is not switched on for this account.</div></div>'
      : M.failed ? '<div class="mrow"><div class="dim">Memory could not be read just now.</div></div>'
      // Release 110: each rule says how wide it is (one kind of email, or everything from the sender) and has a switch:
      // paused, it stays here but stops applying, so that sender's mail shows in the Brief again until it is switched on.
      : M.rules.map((r) => `<div class="mrow${r.paused ? ' paused' : ''}"><div>${esc(r.kind === 'any' ? `Everything from ${r.senderDomain}` : `${KINDS[r.kind] || X.cap(String(r.kind || 'mail').replace(/_/g, ' '))} from ${r.senderDomain}`)}<small>${r.paused ? 'Paused: showing in your Brief again' : 'On: kept out of your Brief'}</small></div>
        <span class="mact"><button class="switch${r.paused ? '' : ' on'}" role="switch" aria-checked="${!r.paused}" aria-label="${esc(`Rule for ${r.senderDomain}`)}" data-act="pauserule" data-id="${esc(r.id)}" data-p="${r.paused ? '0' : '1'}" ${M.busy ? 'disabled' : ''}><i></i></button><button class="soft" data-act="forget" data-id="${esc(r.id)}" ${M.busy ? 'disabled' : ''}>${M.busy === r.id ? 'Forgetting…' : 'Forget'}</button></span></div>`).join('')
        || '<div class="mrow"><div class="dim">Nothing yet. A rule is only made when you ask for one: “Not relevant” on a card, then “Also stop showing…”. Ignoring one email never makes a rule.</div></div>';
    return `<h1>Memory.</h1><p class="lead">What I have learned to leave out of your Brief, in plain words. Pause a line to see that mail again, or forget it for good.</p><h2 class="sec">Never bothers you</h2><div class="mcard">${rows}</div><p class="calfoot">Who should never wait, which senders to keep out, and what the bar at the top shows: <a href="#" class="inline" data-act="tuneagain">review your three choices</a>.</p>${followPart()}${X.askSettings?.() ? `${S.header && 'gmailFollow' in S.header ? '' : '<h2 class="sec">In Gmail</h2>'}${X.askSettings()}` : ''}`;
  };
  const lookPart = () => { const t = S.theme || 'auto';
    return `<h1>Appearance.</h1><p class="lead">Light for the morning, dark for the evening, or follow your computer.</p>
      <div class="seg dial">${[['light', 'Light'], ['dark', 'Dark'], ['auto', 'Automatic']].map((x) => `<button class="${x[0] === t ? 'on' : ''}" data-act="settheme" data-t="${x[0]}">${x[1]}</button>`).join('')}</div>`; };
  const accountsPart = () => { const src = S.header?.sources || [];
    return `<h1>Accounts.</h1><p class="lead">Where Xaviour reads, and how to change it.</p>
      <div class="mcard">${src.map((s) => `<div class="mrow"><div>${esc(s.source)}<small>checked ${esc(X.hm(s.asOf))}</small></div><span class="fixed">${esc(s.state === 'current' ? 'Connected' : String(s.state).replace(/_/g, ' '))}</span></div>`).join('') || '<div class="mrow"><div class="dim">No source yet.</div></div>'}</div>
      <div class="go"><button class="pill" data-act="checknow">Check Gmail now</button><a class="pill" href="/api/auth/google/start">Reconnect Google</a><button class="pill" data-act="signout">Sign out</button></div>
      <div class="go"><button class="pill" data-act="disconnect" ${M.dc === 'busy' ? 'disabled' : ''}>${M.dc === 'busy' ? 'Disconnecting…' : M.dc ? 'Disconnect and stop reading' : 'Disconnect Google'}</button></div>
      ${M.dc ? `<p class="calfoot">${esc(M.dcNote || 'Xaviour revokes its access at Google for every connected account and stops reading your mail. You can reconnect at any time. Press again to confirm.')}</p>` : ''}
      ${S.header?.consent === true ? `<p class="calfoot">The Brief reads your mail with Claude on Amazon Bedrock in Europe, as you agreed.${S.header.consentFixed ? '' : ' <a href="#" class="inline" data-act="consentno">Withdraw that agreement</a>'}</p>` : S.header?.consent === false ? '<p class="calfoot">The Brief’s reading is off: you have not agreed to it yet. <a href="#" class="inline" data-act="go" data-v="brief">Read what it involves</a></p>' : ''}
      <p class="calfoot">${S.header?.sends ? 'Sending is on: “Approve and send” waits five seconds so you can undo, then Gmail sends exactly the draft you approved.' : 'Sending is off for this account: replies and new emails are saved to your Gmail Drafts.'}</p>`; };
  /* Release 110: the Google connection is managed here (the classic Dock is no longer a destination from the Brief).
     Sign out ends this browser's session. Disconnect takes two presses: the first explains, the second revokes
     Xaviour's access at Google for every connected account (POST /api/auth/google/disconnect) and returns to sign-in. */
  async function signOut() { try { await call('POST', '/api/auth/logout', {}); } finally { location.href = '/'; } }
  async function disconnectGoogle() {
    if (M.dc === 'busy') return;
    if (!M.dc) { M.dc = 'armed'; M.dcNote = ''; X.render(true); return; }
    M.dc = 'busy'; X.render(true);
    const st = await call('GET', '/api/auth/google/status');
    if (st.status === 401) { location.href = '/'; return; }
    const ids = st.ok ? (st.body?.accounts || []).map((a) => a?.accountId).filter(Boolean) : null;
    let ok = !!ids;
    for (const accountId of ids || []) { const r = await call('POST', '/api/auth/google/disconnect', { accountId }); if (!r.ok) { ok = false; break; } }
    if (ok && ids.length) { X.whisper('Disconnected. Xaviour’s access was revoked at Google.'); setTimeout(() => { location.href = '/'; }, 900); return; }
    M.dc = 'armed'; M.dcNote = ok ? 'No Google account is connected to Xaviour.' : 'Google didn’t confirm the revocation, so Xaviour is still connected. Please try again.'; X.render(true);
  }
  /** The rule's switch: POST /api/vnext/memory/:id/pause {paused}. The Brief is read again, since the rule changes it. */
  async function pauseRule(id, paused) {
    if (M.busy) return;
    M.busy = id; X.render(true);
    const r = await call('POST', `/api/vnext/memory/${encodeURIComponent(id)}/pause`, { paused });
    M.busy = null;
    if (!r.ok) { X.whisper(r.status === 409 ? 'Pausing is not available yet. You can still forget the rule.' : 'That did not go through.'); X.render(true); return; }
    const rule = (M.rules || []).find((x) => x.id === id); if (rule) rule.paused = paused;
    X.whisper(paused ? 'Paused. That mail shows in your Brief again.' : 'On again. That mail stays out of your Brief.');
    X.render(true); X.load();
  }
  // XAV-101: Lumen (connected-app tokens) is its own module, brief-lumen.js; the part is absent if it did not load.
  // It is looked up when Settings is drawn, not here: brief.js builds that module after this one.
  const BASE = { memory: memoryPart, look: lookPart, accounts: accountsPart };
  function settings() {
    const PARTS = X.lumen?.part ? { ...BASE, lumen: () => X.lumen.part() } : BASE;
    const part = PARTS[M.part] ? M.part : 'memory';
    return `<section class="wide rise"><div class="setgrid"><nav class="setnav" aria-label="Settings"><a href="#" class="inline" data-act="go" data-v="brief">‹ Back to your brief</a>
      ${[['memory', 'Memory'], ['accounts', 'Accounts'], ...(PARTS.lumen ? [['lumen', 'Lumen']] : []), ['look', 'Appearance']].map((x) => `<button class="${x[0] === part ? 'on' : ''}" data-act="setpart" data-t="${x[0]}">${x[1]}</button>`).join('')}
      <button data-act="go" data-v="tidy">Tidy your inbox</button></nav>
      <div class="setbody">${PARTS[part]()}</div></div></section>`;
  }
  async function checkNow() { X.whisper('Checking Gmail…'); await call('POST', '/api/vnext/sync', {}); setTimeout(X.load, 4000); }

  /* ── Release 103 (v12 "Not sure"): one short question per card the reading only guessed about ──
     Yes = "Xaviour got this right" (the card stays, its reading is confirmed); No = "Not relevant" (it leaves, and the
     sender's stream of that kind is remembered: Settings › Memory). Both are the card's own corrections, journaled. */
  const KIND_WORD = { payment_or_invoice: 'a payment', subscription_or_renewal: 'a subscription', booking_or_travel: 'a booking', delivery: 'a delivery', appointment_or_event: 'an appointment', identity_or_verification: 'an identity check', security_alert: 'a security alert', statement_or_document: 'a document', circular_or_notice: 'a notice', invitation: 'an invitation', message_from_a_person: 'a message', other: 'something' };
  let Q = null;   // the card being asked about
  function unsure() {
    const list = X.parts().unsure;
    if (!list.length) return `<article class="col letter rise"><p class="date"><a href="#" class="inline" data-act="go" data-v="brief">‹ Back to your brief</a></p><h1>That is all I was unsure about.</h1><p class="say dim">Thank you. What you said is in Settings › Memory.</p></article>`;
    const c = list.find((x) => x.situationId === Q) || list[0]; Q = c.situationId;
    const i = list.indexOf(c), dots = list.map((x, n) => `<i class="${n === i ? 'on' : ''}"></i>`).join('');
    const think = c.brief.tier === 'check' ? 'I think it is worth one look, but I was guessing.' : 'I think it needs you, but I was guessing.';
    return `<section class="col rise"><div class="frow"><button class="soft" data-act="go" data-v="brief">‹ Brief</button><span class="dots">${dots}</span><button class="soft" data-act="unsureskip">Skip</button></div>
      <p class="kicker">Not sure · ${esc(X.nameOf(c))}</p><h1 class="fact">${esc(X.sentence(c).lead)}</h1>
      <p class="know">It looks like ${esc(KIND_WORD[c.brief.kind] || 'something')}: “${esc(c.title)}”. ${esc(think)}</p>
      <div class="go"><button class="primary" data-act="unsureyes">Yes, keep showing me these</button><button class="pill big" data-act="unsureno">No, never show me these</button></div>
      <p class="calfoot"><a href="#" class="inline" data-act="open" data-id="${esc(c.situationId)}">Open it first</a></p></section>`;
  }
  async function answerUnsure(yes) {
    // The card answered is fixed now (review of 103): a redraw while the answer is on its way moves Q to the next card.
    const id = Q, c = S.cards.find((x) => x.situationId === id); if (!c || S.asked[id] === 'busy') return;
    S.asked[id] = 'busy';
    const step = yes ? { verb: 'correction', body: { correction: 'xaviour_got_this_right' } } : X.closer(c, true);
    const r = await X.post(id, step.verb, { ...step.body, version: c.version });
    if (!r.ok) { delete S.asked[id]; X.whisper(r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.'); X.load(); return; }
    S.asked[id] = yes ? 'yes' : 'no';
    if (yes) X.whisper('Thanks. It stays in your Brief.');
    else X.finish(id, 'Not relevant', X.sentence(c).lead, step.taught ? 'Learned. I will not show these again.' : 'Out of your Brief.');
    if (Q === id) Q = null;
    X.render(true); X.load();
  }

  return {
    views: { waiting, people, person, handled, hist: histOne, settings, unsure },
    acts: {
      waitopen: (d) => X.go('wait', d.id), waitgive: (d) => giveTime(d.id), waitdone: (d) => clearRow(d.id, false), waitignore: (d) => clearRow(d.id, true),
      unsureyes: () => answerUnsure(true), unsureno: () => answerUnsure(false), unsureskip: () => { const l = X.parts().unsure, i = l.findIndex((x) => x.situationId === Q); Q = l.length ? l[(i + 1) % l.length].situationId : null; X.render(true); },
      person: (d) => X.go('person', d.a), retrythreads: () => { delete GT[S.at]; loadThreads(S.at); X.render(); },
      pthread: (d) => openThread(S.at, d.t), pthreadclose: closeThread, pthreadretry: () => PT && openThread(PT.address, PT.id),
      preply: openReply, preplyclose: () => { const r = PR[PT?.id]; if (!r || X.sending() || r.saving) return; r.open = false; if (r.err) delete PR[PT.id]; X.render(true); },
      ptone: (d) => replyTone(d.t), psend: () => saveThreadReply(true), psave: () => saveThreadReply(false),
      hopen: (d) => { H.open = H.open === d.g ? null : d.g; X.render(); }, hundo: (d) => handledUndo(d.id),
      hist: (d) => X.go('hist', d.id), reopen: () => reopen(S.at),
      setpart: (d) => { M.part = d.t; X.render(); if (d.t === 'lumen') X.lumen?.load?.(); }, settheme: (d) => { X.setTheme(d.t); X.render(); }, forget: (d) => forget(d.id), followtoggle: followToggle, pauserule: (d) => pauseRule(d.id, d.p === '1'), checknow: checkNow, signout: signOut, disconnect: disconnectGoogle,
    },
    enter: {
      waiting: () => loadPeople(false), people: () => loadPeople(true), person: (address) => { PT = null; loadPeople(false); loadThreads(address); },
      // Handled re-reads on every visit (a Done or Undo elsewhere changes it); the last reading shows meanwhile.
      handled: () => loadHist(), hist: (id) => loadOne(id || S.at), settings: () => loadMemory(),
    },
  };
};
})();
