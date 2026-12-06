/*
  Brief page: one card at a time (Focus), one Waiting thread, and a new message, in the approved v12 shape
  (two columns: the work on the left, its story, email and day on the right; one column on a phone).
  brief.js builds it with the page's shared state and helpers:
    window.BriefFocus(X) → { views: { focus, wait }, acts, enter: { focus, wait }, newMessage(to, text, recipients) }
  Per card, once per card version: GET …/situations/:id (thread, prepared reply), POST …/insight (the model's short
  explanation, story steps and option pills), GET /api/vnext/day?date= (that day's calendar) and, for a person's email
  or an invitation with no prepared reply, POST …/suggested-reply. Model text appears ONLY as the insight and as reply
  drafts; headlines, labels and the calendar line are fixed templates over data. A rewrite (…/rewrite) sends only a tone
  name or the index of an insight option; the server holds every instruction text. Every value is escaped. Mail leaves
  only on "Approve and send" (release 102, where sends are on for the account): the draft is saved to Gmail
  first (…/reply-draft, /api/vnext/compose/prepare), then sent after five seconds the owner can undo (/api/vnext/compose/send).
  Release 108: the email reader lives in brief-reader.js (X.reader). Its Reply never opens the new-message sheet: it
  opens this page's reply composer on the card, in the email's own thread, addressed by the server to the sender
  (…/suggested-reply {asked:true}; saved through …/reply-draft, which threads it under that message in Gmail).
*/
window.BriefFocus = (X) => {
  const { S, esc, call, post, whisper, render } = X, R = X.reader;
  const enc = encodeURIComponent;
  // Module-private caches for this page view: detail, insight, suggested reply, rewrites, follow-up refusals.
  const D = {}, INS = {}, SUG = {}, RW = {}, FU = {};
  const ASKED = {}, TONE = {}, SAVED = {};
  // REPLY (release 108): cards the owner pressed Reply on in the reader. The composer opens on the card for them, even
  // when Xaviour saw no reply to write (a bill, a notice from a real address): the owner asked, so they get one.
  const REPLY = {};
  const BASE = {}; // the reply binding each card's tone was chosen on; a new binding starts again from "As written"
  // READ (release 107): the card whose email is open in the centre, as a book page (owner's ask: the rail stays clean
  // and the email is read where the composer sits). Forward opens the message in Gmail (attachments included): the
  // composer's own send path takes short plain text only, so a quoted original could not go through it.
  let NR = null, DRAFTING = false, pending = false, freshN = 0, READ = null;
  let SENDING = false; const SENT = {};   // release 102: a send counting down or on its way; replies sent, by draft key
  const cardOf = (id) => S.cards.find((x) => x.situationId === id);
  /* One action at a time (Done, Not relevant, Not now, server pills, Mark settled): a double press or a held Enter posts
     once, and the primary is drawn disabled meanwhile. Cleared when the action ends, then the page is redrawn. */
  let ACTING = null;
  const off = () => (ACTING ? ' disabled' : '');
  async function once(id, fn) {
    if (ACTING || !id) return;
    ACTING = id; redraw(id);
    try { await fn(); } finally { ACTING = null; if (['focus', 'wait'].includes(S.view)) { if (editing()) pending = true; else render(); } }
  }

  /* ── Redraws: only the card on screen, never while the owner is writing in the draft ── */
  const editing = () => document.activeElement?.id === 'draft';
  function redraw(id) {
    if (!['focus', 'wait'].includes(S.view) || S.at !== id) return;
    if (editing()) { pending = true; return; }
    render();
  }
  document.addEventListener('focusout', (e) => { if (e.target?.id === 'draft' && pending) setTimeout(() => { if (pending && !editing()) { pending = false; render(); } }, 0); });
  // What the owner types in the draft survives a redraw (kept per card + tone; a contenteditable has no .value).
  document.addEventListener('input', (e) => { const t = e.target; if (t?.id === 'draft' && t.dataset?.rkey) S.replyEdit[t.dataset.rkey] = t.innerText; });

  /* ── Loading: each resource once per card version; data arriving redraws only the current card ── */
  /** A person's email or an invitation that needs an answer, with no reply prepared by the engine. */
  const wantsSuggestion = (c, d) => (REPLY[c.situationId] && !d?.prepared?.draft) || (!d?.prepared && !c.preparedAction && (c.reasonCode === 'OPEN_ASK' || (['message_from_a_person', 'invitation'].includes(c.brief?.kind) && c.brief?.action === 'respond_or_act')));
  // The insight is model text: only its known fields, as strings; a link only when it is https.
  const cleanInsight = (b) => ({
    know: typeof b?.know === 'string' ? b.know : '',
    story: (Array.isArray(b?.story) ? b.story : []).filter((s) => s && typeof s.text === 'string').slice(0, 6),
    // Each option keeps its index in the server's list: /rewrite takes that index, never the instruction text.
    options: (Array.isArray(b?.options) ? b.options : []).map((o, i) => (o && typeof o.label === 'string' && typeof o.instruction === 'string' ? { label: o.label, i } : null)).filter(Boolean).slice(0, 3),
    // The server's label already reads "Open <site>"; the buttons add their own "Open … ↗", so only the site is kept.
    link: b?.link && typeof b.link.url === 'string' && /^https:\/\//i.test(b.link.url) ? { label: String(b.link.label || '').replace(/^open\s+/i, '') || 'the site', url: b.link.url } : null,
  });
  // Release 102: a background sync moves a card's version; what was already read (the detail, the insight) stays on
  // screen while it is read again, and a failed re-read never replaces a good answer ("Reading the story…" wiped it).
  const again = R.again;
  function ensure(id, waitView) {
    const c = cardOf(id); if (!c) return;
    const v = c.version;
    R.load(id, false, () => redraw(id));
    if (D[id]?.v !== v && !D[id]?.loading) {
      const prev = D[id]?.body ? D[id] : null;
      D[id] = { ...(prev || {}), v, loading: true };
      again(() => call('GET', `/api/vnext/situations/${enc(id)}`)).then((r) => {
        if (D[id]?.v !== v) return;
        D[id] = r.ok ? { v, body: r.body } : prev ? { ...prev, v } : { v, body: null, err: true };
        if (!waitView || REPLY[id]) suggest(id, v);
        redraw(id);
      });
    } else if ((!waitView || REPLY[id]) && D[id] && !D[id].loading) suggest(id, v);
    if (waitView) return;
    if (INS[id]?.v !== v && !INS[id]?.loading) {
      const prev = INS[id] && !INS[id].none && INS[id].know ? INS[id] : null;
      INS[id] = { ...(prev || {}), v, loading: true };
      again(() => post(id, 'insight', {})).then((r) => {
        if (INS[id]?.v !== v) return;
        INS[id] = r.ok && r.body && !r.body.none ? { v, ...cleanInsight(r.body) } : prev && !r.ok ? { ...prev, v, loading: false } : { v, none: true };
        redraw(id);
      });
    }
    X.cardDay?.load(c, () => redraw(id));   // the card's calendar day (brief-day.js)
  }
  /** Ask for a reply draft once per card version; once more with `asked` when the owner pressed Reply and the first
      answer (given before they asked) was "no reply needed". The answer names the message and the address it goes to. */
  function suggest(id, v) {
    const c = cardOf(id), cur = SUG[id], asked = !!REPLY[id];
    if (!c || !wantsSuggestion(c, D[id]?.body)) return;
    if (cur?.v === v && (cur.loading || typeof cur.body === 'string' || cur.asked || !asked)) return;
    SUG[id] = { v, loading: true, asked };
    post(id, 'suggested-reply', asked ? { asked: true } : {}).then((s) => {
      if (SUG[id]?.v !== v) return;
      const to = typeof s.body?.to === 'string' ? s.body.to : '', target = typeof s.body?.target === 'string' ? s.body.target : null;
      SUG[id] = s.ok && typeof s.body?.body === 'string' ? { v, asked, body: s.body.body, target, to } : { v, asked, none: true, note: s.body?.note || '', target, to, refused: s.ok ? null : (s.body?.reasons || [])[0] || 'FAILED' };
      if (SUG[id].none && REPLY[id] && !asked) { suggest(id, v); return; }
      // The server refused (the sender takes no replies, or the thread changed): the composer closes and says why.
      if (SUG[id].refused && REPLY[id]) { REPLY[id] = false; whisper(SUG[id].refused === 'NO_REPLY_ADDRESS' ? NO_REPLY.no_reply_address[1] : SUG[id].refused === 'NO_REPLY_TARGET' ? NO_REPLY.no_message[1] : 'A reply could not be started just now. Try again in a moment.'); delete SUG[id]; }
      redraw(id);
      if (asked && REPLY[id]) focusDraft(id);   // the owner is waiting to write: the cursor goes to the reply
    });
  }
  /** Bring the reply into view and put the cursor in it (once it can be typed in), if that card is still on screen. */
  function focusDraft(id) {
    setTimeout(() => { const el = document.getElementById('draft'); if (!el || S.at !== id || S.ask) return; if (el.isContentEditable) el.focus({ preventScroll: true }); (document.querySelector('#view .fleft .go') || el).scrollIntoView({ block: 'nearest', behavior: 'smooth' }); /* the send row clears the dock (its scroll margin) */ }, 60);
  }
  const insightOf = (id) => { const i = INS[id]; return i && i.know && !i.none ? i : null; };   // kept while it is re-read
  function loadPeople() { call('GET', '/api/vnext/people').then((p) => { S.people = p.ok ? p.body : { people: [], off: p.status === 404 }; redraw(S.at); }); }

  /* ── Small formatters ── */
  // A sender shown as a bare domain ("service.ryanairemail.com") reads as the organisation's name, like everywhere else.
  const who = (f) => (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(String(f || '')) ? X.domainName(f) : f || 'Someone');
  const stamp = R.stamp;
  // What "Not relevant" offers to stop showing, said as a kind of email (the memory rule is sender + kind).
  const KINDS = { payment_or_invoice: 'payment emails', subscription_or_renewal: 'subscription emails', booking_or_travel: 'booking emails', delivery: 'delivery updates', appointment_or_event: 'appointment emails', identity_or_verification: 'verification requests', security_alert: 'security alerts', statement_or_document: 'documents and statements', circular_or_notice: 'notices', invitation: 'invitations', message_from_a_person: 'messages like this', marketing: 'offers', other: 'emails like this' };
  // The two tone pills, as the server's fixed tone names (the server holds the instruction text, never the page).
  const TONES = { Warmer: 'warmer', Shorter: 'shorter' };

  /* ── The right rail: the story, the email inside the rail, and the card's day ── */
  // Without an insight, the story is the thread itself, as fixed sentences.
  // Release 102: repeats fold into one step ("wrote 3 times: …", newest time), and the card's sender reads by name.
  function threadSteps(d, c) {
    const name = (f) => (c && X.nameOf(c) && String(f || '').toLowerCase() === String(c.party?.display || '').toLowerCase() ? X.nameOf(c) : who(f));
    const steps = (d?.timeline || []).map((t, i) => ({ at: t.at, x: false, text: t.direction === 'from_you' ? (i === 0 ? `You wrote: “${t.title}”` : 'You replied.') : `${name(t.from)} wrote: “${t.title}”` }));
    return dedupe(steps).slice(-5);
  }
  /** Consecutive identical steps become one, with how many times and the newest time. */
  function dedupe(steps) {
    const out = [];
    for (const st of steps) {
      const prev = out.at(-1);
      if (prev && prev.base === st.text) { prev.n++; prev.at = st.at || prev.at; prev.text = prev.base.replace(/ wrote: /, ` wrote ${prev.n} times: `).replace(/^You replied\.$/, `You replied ${prev.n} times.`); continue; }
      out.push({ ...st, base: st.text, n: 1 });
    }
    return out.map(({ base: _b, n: _n, ...st }) => st);
  }
  function rail(c, d, withCal) {
    const id = c.situationId, ins = insightOf(id);
    const steps = ins?.story?.length ? dedupe(ins.story) : threadSteps(d, c);
    const story = steps.length ? `<ol class="story">${steps.map((s) => `<li class="${s.x ? 'x' : ''}">${stamp(s.at) ? `<small>${esc(stamp(s.at))}</small>` : ''}${esc(s.text)}</li>`).join('')}</ol>`
      : `<p class="calfoot">${D[id]?.loading || INS[id]?.loading ? 'Reading the story…' : 'Nothing more to tell yet.'}</p>`;
    return `<aside class="rail"><h2 class="sec first">The story</h2>${story}${R.line(c)}${withCal ? X.cardDay?.calendar(c) || '' : ''}</aside>`;
  }

  /* ── The reader (brief-reader.js draws the card): its footer here. Reply answers in the email's own thread ── */
  // A sender that cannot be answered by email is said on the button and in a line above it; Done then leads.
  const NO_REPLY = { no_reply_address: ['Can’t reply by email', 'This sender does not accept replies (a no-reply address). Use their website, or forward the email from Gmail.'], no_message: ['Nothing to reply to yet', 'Nobody has written to you in this conversation yet.'] };
  function reader(c, doneAct = 'fdone', doneLabel = 'Done') {
    const id = c.situationId, m = R.get(id), no = NO_REPLY[m?.reply] || null;
    const fwd = /^https:\/\//.test(m?.gmailUrl || '') ? `<a class="pill" href="${esc(m.gmailUrl)}" target="_blank" rel="noopener noreferrer">Forward<i> in Gmail</i> ↗</a>` : '';
    const done = `<button class="${no ? 'primary' : 'pill'}" data-act="${doneAct}"${off()}>${esc(doneLabel)}</button>`;
    const acts = no ? `${done}${fwd}<button class="pill" disabled>${esc(no[0])}</button>` : `<button class="primary" data-act="readreply">Reply <kbd>↵</kbd></button>${fwd}${done}`;
    return R.frame({ m, h: m?.handle || `latest:${id}`, back: { act: 'closeread', label: 'Back to the card' }, acts, note: no?.[1] });
  }

  /* ── The left column's act area ── */
  const envelope = (to, re) => `<div class="env"><div class="envrow"><span>To</span>${to.map((n) => `<span class="chipwho">${esc(n)}</span>`).join('')}</div><div class="envrow"><span>Re</span><b>${esc(re)}</b></div></div>`;
  // The reply's To line: the sender's name with the address it goes to (the server's, never typed on the page).
  const whoTo = (c, addr) => { const n = X.nameOf(c), a = String(addr || '').trim(); return !a ? n : n && n.toLowerCase() !== a.toLowerCase() ? `${n} · ${a}` : a; };
  // The subject a reply carries: the email's own, without its "Re:" (the envelope's label says it).
  const reOf = (c) => String(R.get(c.situationId)?.subject || c.title || '').replace(/^((re|fwd?):\s*)+/i, '') || '(no subject)';
  /** Which reply is in play and what a save is bound to: the engine's proposal, else the suggested reply's target. */
  function binding(id) {
    const p = D[id]?.body?.prepared, s = SUG[id];
    if (p?.draft) return { base: p.proposalId, original: p.draft, to: p.recipients || [], req: { proposalId: p.proposalId } };
    const c = cardOf(id), to = [c ? whoTo(c, s?.to) : 'Them'];
    if (s && typeof s.body === 'string') return { base: 'suggested', original: s.body, to, req: { suggested: true, target: s.target } };
    // The owner pressed Reply and Xaviour has no draft: an empty reply to write themself, in the same thread.
    if (s?.none && REPLY[id] && s.target) return { base: 'own', original: '', to, req: { suggested: true, target: s.target }, note: s.note || 'Xaviour did not draft this one.' };
    return null;
  }
  const busy = (t, env = '', after = '') => `<div class="draft">${env}<div id="draft" class="busy" aria-live="polite">${esc(t)}</div></div>${after}`;
  const cancelBtn = () => `<button class="pill" data-act="cancelreply"${SENDING || S.saving ? ' disabled' : ''}>Cancel</button>`;   // never mid-send
  /** The insight's option pills (not the three fixed ones), each with its index in the server's list. */
  const optionsOf = (id) => (insightOf(id)?.options || []).filter((o) => !['as written', 'warmer', 'shorter'].includes(o.label.toLowerCase()));
  function draftBox(c, b) {
    const id = c.situationId, opts = optionsOf(id);
    // Tones rewrite Xaviour's draft; a reply the owner writes from nothing has none to offer.
    const labels = b.original ? ['As written', 'Warmer', 'Shorter', ...opts.map((o) => o.label)] : ['As written'];
    // asked: the owner opened this composer from the reader; onWait: on a Waiting thread, where "Done" is not an answer.
    const asked = !!REPLY[id], onWait = S.view === 'wait', second = asked ? cancelBtn() : `<button class="pill" data-act="noreply"${off()}>No reply needed</button>`;
    const doneBtn = onWait ? '<button class="primary" data-act="cancelreply">Back to the thread</button>' : `<button class="primary" data-act="fdone"${off()}>Done <kbd>↵</kbd></button>`;
    // A new binding (another proposal, or the suggested reply replaced), or a tone no longer offered, starts from the original.
    if (BASE[id] !== b.base) { BASE[id] = b.base; TONE[id] = 'As written'; }
    if (!labels.includes(TONE[id])) TONE[id] = 'As written';
    const tone = TONE[id], key = `${id}:${b.base}:${tone}`;
    // A tone chosen with no text for this binding yet is asked for now, so the box never waits on a request never sent.
    if (tone !== 'As written' && !RW[key]) rewrite(id, b, tone);
    const rw = tone === 'As written' ? { body: b.original } : RW[key] || { loading: true };
    const ed = typeof rw.body === 'string' ? `<div id="draft" contenteditable="${SENDING ? 'false' : 'true'}" spellcheck="false" aria-label="Your reply, editable" data-ph="Write your reply…" data-rkey="${esc(key)}">${esc(S.replyEdit[key] ?? rw.body)}</div>` : '<div id="draft" class="busy" aria-live="polite">Xaviour is rewriting it…</div>';
    const saving = S.saving === 'reply', saved = SAVED[key];
    const can = sendsOn(), dis = S.saving || ACTING || SENDING || typeof rw.body !== 'string' ? 'disabled' : '';
    const go = SENT[key] ? doneBtn
      : can ? `<button class="primary" data-act="sendreply" ${dis}>${SENDING ? 'Sending…' : 'Approve and send'} <kbd>↵</kbd></button>${second}`
      : saved ? `${doneBtn}<button class="pill" data-act="savedraft" ${S.saving ? 'disabled' : ''}>${saving ? 'Saving…' : 'Save changes to Gmail'}</button>`
        : `<button class="primary" data-act="savedraft" ${dis}>${saving ? 'Saving…' : 'Save to Gmail Drafts'} <kbd>↵</kbd></button>${second}`;
    // Release 107: "Save to Gmail Drafts" is a quiet link under the send button, not a second button.
    const save = can && !SENT[key] ? `<a href="#" class="inline" data-act="savedraft">${saving ? 'Saving…' : saved ? 'Save changes to Gmail Drafts' : 'Save to Gmail Drafts instead'}</a> · ` : '';
    const foot = SENT[key] ? 'Sent from Xaviour. Gmail accepted it.' : can ? `${save}Approve and send waits five seconds so you can undo; nothing leaves before that.`
      : saved ? 'Saved in your Gmail Drafts, in its own conversation. Nothing was sent.' : 'Sending is off for this account: the draft waits in your Gmail, in its own conversation.';
    return `${b.note ? `<p class="know dim">${esc(b.note)} Write it here: it goes in the same conversation.</p>` : ''}<div class="draft">${envelope(b.to, reOf(c))}${ed}</div>
      ${labels.length > 1 ? `<div class="tones">${labels.map((l) => `<button class="pill ${l === tone ? 'on' : ''}" data-act="tone" data-t="${esc(l)}">${esc(l)}</button>`).join('')}</div>` : ''}
      <div class="go">${go}</div><p class="calfoot">${can && !SENT[key] ? foot : esc(foot)}</p>`;
  }
  /** Reply cards get the draft; null means this card is not a reply (or no reply came), so the site/Done acts apply. */
  function replyArea(c, d) {
    const id = c.situationId, b = binding(id);
    if (b) return draftBox(c, b);
    // The owner pressed Reply: the composer is already addressed (To, Re) while Xaviour writes its draft.
    if (REPLY[id]) return busy('Xaviour is drafting your reply…', envelope([whoTo(c, SUG[id]?.to || R.get(id)?.from?.email)], reOf(c)), `<div class="go">${cancelBtn()}</div>`);
    if (D[id]?.loading && (c.preparedAction || wantsSuggestion(c, null))) return busy('Reading the reply…');
    if (c.preparedAction) return `<p class="know dim">Xaviour is writing a reply. It appears here when ready.</p>${siteActs(c)}`;
    const s = SUG[id];
    if (s?.loading) return busy('Xaviour is writing a reply…');
    if (s?.none && s.note) return `<p class="know dim">${esc(s.note)}</p>${siteActs(c)}`;
    return null;
  }
  const serverPill = (a) => `<button class="pill" data-act="srvact" data-a="${esc(a.action)}"${off()}>${esc(a.label)}</button>`;
  /** Only you can act: open the site (insight link), then "Is it done?"; a "Check this" card asks "Was it anything?". */
  function siteActs(c) {
    const id = c.situationId, chk = c.brief?.tier === 'check', link = insightOf(id)?.link, acts = X.actsOf(c);
    const close = acts.find((a) => X.CLOSING.has(a.action)), extra = acts.filter((a) => !X.COVERED.has(a.action)).map(serverPill).join('');
    const again = link ? `<button class="pill" data-act="openlink">Open ${esc(link.label)} again ↗</button>` : '';
    if (chk && (ASKED[id] || !link)) return `<div class="go"><button class="primary" data-act="fdone"${off()}>Nothing I need to do <kbd>↵</kbd></button><button class="pill" data-act="needsme"${off()}>Yes, it needs me</button>${again}${extra}</div>`;
    // Release 107: a bill, renewal or booking reminder (or one with a later confirmation) can be "Already paid / Confirmed".
    const paid = X.paidLabel(c) ? `<button class="pill" data-act="fpaid"${off()}>${esc(X.paidLabel(c))}</button>` : '';
    if (ASKED[id]) return `<div class="go"><button class="primary" data-act="fdone"${off()}>Yes, it is done <kbd>↵</kbd></button>${paid}${again}<button class="pill" data-act="notnow"${off()}>Not yet</button>${extra}</div>`;
    if (link) return `<div class="go"><button class="primary" data-act="openlink">Open ${esc(link.label)} ↗ <kbd>↵</kbd></button>${paid || `<button class="pill" data-act="fdone"${off()}>Already done</button>`}${extra}</div>`;
    return `<div class="go"><button class="primary" data-act="fdone"${off()}>${close?.label === 'It was me' ? 'It was me' : 'Done'} <kbd>↵</kbd></button>${paid}${extra}</div>`;
  }
  // "Not relevant" is different from "Done": it closes this one and offers to remember, never assumes.
  function offer(c) {
    const kinds = KINDS[c.brief?.kind] || 'emails like this';
    if (!X.corrOf(c, 'not_important')) return `<div class="offer"><p>Understood, I will close this one.</p><small>This kind of card cannot become a memory rule.</small><div class="go"><button class="primary" data-act="nrone"${off()}>Close it <kbd>↵</kbd></button><button class="pill" data-act="nrback">Keep it</button></div></div>`;
    // Release 110: ignoring this one email is the default (Enter); a rule about the sender is the explicit second choice,
    // and it says how wide it is: this kind of email, or everything from them when the kind is not known.
    const wide = c.brief?.kind ? `${kinds} from ${X.nameOf(c)}` : `everything from ${X.nameOf(c)}`;
    return `<div class="offer"><p>Understood, I will close this one email. Nothing else from ${esc(X.nameOf(c))} is affected.</p><small>If you would rather not see ${esc(wide)} again, say so: it becomes a line in Memory, in Settings, and you can pause or forget it any time.</small>
      <div class="go"><button class="primary" data-act="nrone"${off()}>Ignore just this email <kbd>↵</kbd></button><button class="pill" data-act="nryes"${off()}>Also stop showing ${esc(wide)}</button></div></div>`;
  }

  /* ── Focus: one card ── */
  const gone = (back) => `<section class="wide rise"><div class="frow"><button class="soft" data-act="go" data-v="${back}">‹ ${back === 'waiting' ? 'Waiting' : 'Brief'}</button><span></span><span></span></div><h1 class="fact">This one is no longer here.</h1><p class="know">It was closed or changed. Your ${back === 'waiting' ? 'Waiting page' : 'Brief'} has the latest.</p></section>`;
  // Progress: green dots for what was done today, then the cards still to go; a long run shows "3 of 24" instead.
  function progress(id, order, i) {
    const n = S.doneList.length + order.length;
    if (n > 14) return `<span class="count">${i > -1 ? `${i + 1} of ${order.length}` : `${order.length} to go`}</span>`;
    return `<span class="dots" role="img" aria-label="${i > -1 ? `${i + 1} of ${order.length}` : 'Progress'}">${S.doneList.map(() => '<i class="done"></i>').join('')}${order.map((x) => `<i class="${x.situationId === id ? 'on' : ''}"></i>`).join('')}</span>`;
  }
  function focus() {
    if (S.at === 'new') return fresh();
    const c = cardOf(S.at); if (!c) return gone('brief');
    const id = c.situationId; ensure(id, false);
    const d = D[id]?.body, ins = insightOf(id), s = X.sentence(c), held = X.heldOf(c), chk = c.brief?.tier === 'check';
    const order = X.ORDER(), i = order.findIndex((x) => x.situationId === id);
    const seen = c.activity?.latestAt ? new Date(c.activity.latestAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) : '';
    let act, isReply = false;
    if (held) act = `<div class="go">${X.actsOf(c).map(serverPill).join('')}</div>`; // a send whose outcome is unknown: only its own answers
    else if (NR === id) act = offer(c);
    else { const r = replyArea(c, d); isReply = r !== null && !!binding(id); act = r ?? siteActs(c); }
    const asked = ASKED[id] && NR !== id && !isReply && !held;
    const know = ins?.know || (c.brief ? s.tail : [c.reason, c.recommendation?.move].filter(Boolean).join(' '));
    const subj = c.brief && c.title && !isReply ? `<p class="subj">“${esc(c.title)}”</p>` : '';
    return `<section class="wide rise card" data-card="${esc(id)}"><div class="frow ff"><button class="soft" data-act="go" data-v="brief">‹ Brief</button>
      <span class="fmid"><button class="soft flip" data-act="prev" aria-label="Previous card" ${i > 0 ? '' : 'disabled'}>‹</button>${progress(id, order, i)}<button class="soft flip" data-act="next" aria-label="Next card" ${i > -1 && i < order.length - 1 ? '' : 'disabled'}>›</button></span>
      ${held ? '<span></span>' : `<span><button class="soft" data-act="nrask">Not relevant</button><button class="soft" data-act="notnow"${off()}>Not now</button></span>`}</div>
      <div class="fgrid">${READ === id ? reader(c) : `<div class="fleft"><p class="kicker">${chk ? '<i class="chk">Check this</i> ' : ''}${esc(X.nameOf(c))}${seen ? ` · ${esc(seen)}` : ''}${c.dueAt ? ` · <b>due ${esc(X.day(c.dueAt))}</b>` : ''}</p>
        <h1 class="fact">${esc(asked ? (chk ? 'Was it anything?' : 'Is it done?') : s.lead)}</h1>${asked ? '' : subj}${know ? `<p class="know${ins?.know ? ' insight' : ''}">${esc(know)}</p>` : ''}${c.brief?.likely ? `<p class="confirm">A later email looks like the confirmation: “${esc(c.brief.likely.title)}”, ${esc(X.day(c.brief.likely.at))}.</p>` : ''}${act}
        ${D[id]?.err ? '<p class="calfoot">The detail could not be read.</p>' : ''}</div>`}${READ === id ? '' : rail(c, d, true)}</div></section>`;   // the book page takes the whole width
  }

  /* ── Acting on the card on screen ── */
  /** The next card after this one, chosen while it still holds its place (the same order Begin walks). */
  const nextOf = (id) => { const o = X.ORDER(), i = o.findIndex((x) => x.situationId === id); return o.slice(i + 1).concat(o.slice(0, Math.max(0, i))).find((x) => x.situationId !== id)?.situationId || null; };
  function flip(step) { const o = X.ORDER(), i = o.findIndex((x) => x.situationId === S.at), n = o[i + step]; if (i > -1 && n) X.go('focus', n.situationId); }
  /** Close through the page's settle (Done / Not relevant), then say how it was closed when that differs from "Done". */
  function closeAs(id, teach, how, msg) {
    return once(id, async () => {
      const c = cardOf(id); if (!c) return;
      const lead = X.sentence(c).lead; NR = null;
      await X.settle(id, teach);
      if (how && S.done[id]) X.finish(id, how, lead, msg);
    });
  }
  /** One of the card's own server actions (a held card's "I checked Sent…", or an extra the card offers).
      Only a closing action or a held card's answer closes the card; any other (e.g. "Still open") keeps it in the Brief. */
  function serverAct(action) {
    const id = S.at;
    return once(id, async () => {
      const c = cardOf(id); if (!c) return;
      const a = X.actsOf(c).find((x) => x.action === action); if (!a) return;
      const held = X.heldOf(c), closes = held || X.CLOSING.has(action);
      const next = nextOf(id), r = await post(id, 'decision', { action, version: c.version });
      if (!r.ok) { whisper(r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.'); X.load(); return; }
      if (!closes) { whisper('Kept open.'); next ? X.go('focus', next) : X.go('brief'); await X.load(); return; }
      await X.leave(id); next ? X.go('focus', next) : X.go('brief');
      X.finish(id, a.label, X.sentence(c).lead, `${a.label}.`, !held); X.load();
    });
  }
  function openLink() {
    const id = S.at, l = insightOf(id)?.link; if (!l) return;
    window.open(l.url, '_blank', 'noopener,noreferrer'); ASKED[id] = true; render(true);
  }
  /** A tone pill: "As written" is the original; any other is rewritten once from the original and cached per card + binding + label.
      The draft box starts the rewrite itself when the chosen tone has no text yet (see draftBox). */
  function setTone(label) {
    if (S.at === 'new') return freshTone(label);
    const id = S.at, b = binding(id); if (!b) return;
    TONE[id] = label; BASE[id] = b.base; render(true); // the tone belongs to the binding it was picked on
  }
  const RW_FAIL = { 429: 'Xaviour has rewritten all it can for today.', 404: 'That suggestion is no longer offered. The original is shown.', 503: 'The writer is not available right now. The original is shown.' };
  /** Ask the server for one version of the original: a tone by name, or an insight option by its index (no free text is sent). */
  async function rewrite(id, b, label) {
    const key = `${id}:${b.base}:${label}`; if (RW[key]) return;
    const opt = TONES[label] ? null : optionsOf(id).find((o) => o.label === label);
    if (!TONES[label] && !opt) { if (TONE[id] === label) TONE[id] = 'As written'; return; }
    RW[key] = { loading: true };
    const r = await post(id, 'rewrite', TONES[label] ? { body: b.original, tone: TONES[label] } : { body: b.original, option: opt.i });
    if (r.ok && typeof r.body?.body === 'string') RW[key] = { body: r.body.body };
    else { delete RW[key]; if (TONE[id] === label) TONE[id] = 'As written'; whisper(RW_FAIL[r.status] || 'That version could not be written. The original is shown.'); }
    redraw(id);
  }
  /** Save the draft on screen to Gmail Drafts, bound to the proposal (or the suggested reply's target) it was written for.
      `send` (release 102): then send exactly that draft after five seconds the owner can undo. */
  async function saveReply(send = false) {
    const id = S.at, b = binding(id), el = document.getElementById('draft'), c = cardOf(id);
    if (!b || !c || SENDING || !el?.dataset.rkey || !el.dataset.rkey.startsWith(`${id}:${b.base}:`)) return;
    const key = el.dataset.rkey, text = el.innerText.replace(/\s+$/, '');
    if (!text.trim()) { whisper('The reply is empty.'); return; }
    S.replyEdit[key] = text; S.saving = 'reply'; render(true);
    const r = await post(id, 'reply-draft', { body: text, ...b.req });
    S.saving = null;
    const changed = r.body?.reasons?.includes('REPLY_CHANGED');
    // A newer reply replaces the one on screen: its tones start again from "As written" (no stale rewrite is waited on).
    if (changed) { delete D[id]; delete SUG[id]; TONE[id] = 'As written'; ensure(id, S.view === 'wait'); }
    if (r.ok) SAVED[key] = true;
    render(true);
    if (!r.ok) { whisper(changed ? 'Xaviour prepared a newer reply. Showing it now.' : r.body?.reasons?.includes('ALREADY_REPLIED') ? 'You already replied to this from Xaviour. It shows as sent once Gmail is checked.' : r.body?.reconnectRequired ? 'Your Google account needs reconnecting.' : 'The draft could not be saved.'); return; }
    if (!send) { whisper(r.body?.already ? 'Already in your Gmail Drafts.' : 'Saved to your Gmail Drafts, in its conversation. Nothing was sent.'); return; }
    if (!r.body?.review) { whisper('Saved to your Gmail Drafts, but it could not be sent from here. Send it from Gmail.'); return; }
    const next = nextOf(id), onWait = S.view === 'wait';   // where the send was approved, not where the owner is 5 s later
    sendWithGrace(r.body.review, `your reply to ${X.nameOf(c)}`, (ok) => {
      if (!ok) return;
      SENT[key] = true; REPLY[id] = false;
      // On a Waiting thread the reply does not close anything: the thread stays, still waiting on them.
      if (onWait) { whisper('Sent. Gmail accepted it.'); render(true); X.load(); return; }
      X.finish(id, 'Sent', X.sentence(c).lead, 'Sent. Gmail accepted it.', false);
      if (S.view === 'focus' && S.at === id) next ? X.go('focus', next) : X.go('brief');   // only if still on this card
    });
  }

  /* ── Approve and send (release 102): five seconds to undo, then exactly the reviewed draft ──
     The draft is already in Gmail; the countdown is in this page, so Undo, closing the tab or leaving means nothing was
     sent and the draft stays in Gmail Drafts. At zero, POST /api/vnext/compose/send sends that draft through the action
     engine: the content hash and Gmail's revision of the draft must still match what was reviewed (composeSend.ts). */
  const sendsOn = () => S.header?.sends === true;
  function sendWithGrace(review, label, done) {
    if (SENDING) return;
    SENDING = true; render(true);
    let left = 5, stopped = false;
    const stop = () => { stopped = true; clearInterval(t); SENDING = false; render(true); whisper('Not sent. It waits in your Gmail Drafts.'); done(false); };
    const tick = () => whisper(`Sending ${label} in ${left}…`, stop);
    tick();
    const t = setInterval(async () => {
      if (stopped) return;
      if (--left > 0) { tick(); return; }
      clearInterval(t); whisper('Sending…');
      const r = await call('POST', '/api/vnext/compose/send', { draftProposalId: review.draftProposalId, draftId: review.draftId, revision: review.revision, contentHash: review.contentHash });
      SENDING = false;
      if (r.ok && r.body?.result?.ok) { call('POST', '/api/vnext/sync', {}); done(true); return; }
      render(true);
      const why = r.body?.reasons || [];
      whisper(r.status === 202 ? 'Gmail did not confirm the send. Check your Sent folder before sending again.'
        : why.includes('STALE_REVISION') || why.includes('STALE_CONTENT') ? 'The draft changed in Gmail since you approved it. Nothing was sent.'
          : why.includes('SENDS_DISABLED') ? 'Sending is off for this account. The draft waits in Gmail.' : r.body?.reconnectRequired ? 'Your Google account needs reconnecting. Nothing was sent.' : 'It could not be sent. The draft waits in your Gmail Drafts.');
      done(false);
    }, 1000);
  }

  /* ── One Waiting thread: who has the ball, since when, the usual pace, and two answers ──
     Expected pace = twice the person's usual reply time (People), else the card's own follow-up date. */
  function wait() {
    const c = cardOf(S.at); if (!c) return gone('waiting');
    const id = c.situationId; ensure(id, true);
    const d = D[id]?.body;
    const w = c.waiting || { on: X.nameOf(c), since: c.activity?.latestAt || new Date().toISOString(), owed: '', followUpAt: null };
    const person = (S.people?.people || []).find((x) => w.ref && x.ref === w.ref);
    const due = person?.usualHours ? new Date(Date.parse(w.since) + 2 * person.usualHours * 3_600_000).toISOString() : w.followUpAt;
    const pace = person?.usualHours ? `${w.on} usually answers ${X.span(person.usualHours)}, so a reply is expected by ${X.dateOf(due)} (twice that).`
      : due ? `A follow-up is suggested from ${X.dateOf(due)}.` : 'Xaviour keeps an eye on it; there is no usual reply time for this sender yet.';
    const late = due && due < new Date().toISOString(), noAddr = FU[id] === 'NO_REPLY_ADDRESS';
    const said = `${w.owed ? `${w.owed.replace(/\.$/, '')}.` : ''}${c.activity?.latestAt ? ` Last message ${X.dateOf(c.activity.latestAt)}.` : ''}`.trim();
    return `<section class="wide rise card" data-card="${esc(id)}"><div class="frow"><button class="soft" data-act="go" data-v="waiting">‹ Waiting</button><span></span><span></span></div>
      <div class="fgrid">${READ === id ? reader(c, 'settled', 'Mark settled') : `<div class="fleft"><p class="kicker">Waiting on ${esc(w.on)} · since ${esc(X.dateOf(w.since))}</p><h1 class="fact">${esc(c.title)}</h1>
        ${said ? `<p class="know">${esc(said)}</p>` : ''}<p class="know ${late ? '' : 'dim'}">${esc(pace)}${late ? ' It is past that now.' : ''}</p>
        ${REPLY[id] ? replyArea(c, d) ?? '' : `<div class="go"><button class="primary" data-act="settled"${off()}>Mark settled</button>${noAddr ? '' : `<button class="pill" data-act="followup" ${DRAFTING ? 'disabled' : ''}>${DRAFTING ? 'Writing…' : 'Draft follow-up'}</button>`}</div>
        ${noAddr ? '<p class="know dim">They cannot receive replies by email. Use their own website or portal to chase it.</p>' : ''}
        <p class="calfoot">A follow-up is saved as a draft in your Gmail, ready to check and send from there.</p>`}</div>`}${READ === id ? '' : rail(c, d, false)}</div></section>`;
  }
  async function followUp(id) {
    if (DRAFTING) return;
    DRAFTING = true; render(true);
    const r = await post(id, 'follow-up', {});
    DRAFTING = false;
    if (r.body?.reasons?.includes('NO_REPLY_ADDRESS')) FU[id] = 'NO_REPLY_ADDRESS';
    render(true);
    whisper(r.ok ? 'Follow-up saved in your Gmail Drafts. Nothing was sent.' : FU[id] ? 'They cannot receive replies by email.' : r.body?.reconnectRequired ? 'Your Google account needs reconnecting.' : 'The draft could not be saved.');
  }
  /** Mark settled: "They already replied" when offered, else "Yes, it's settled", else "Understood", else closed on the owner's word. */
  function markSettled(id) {
    return once(id, async () => {
      const c = cardOf(id); if (!c) return;
      const a = X.actsOf(c);
      const step = X.corrOf(c, 'already_handled') ? { verb: 'correction', body: { correction: 'already_handled' } }
        : a.some((x) => x.action === 'confirm_settled') ? { verb: 'decision', body: { action: 'confirm_settled' } }
        : { verb: 'decision', body: { action: 'acknowledge', close: true } };   // release 102: a real close, never the bare acknowledge
      const r = await post(id, step.verb, { ...step.body, version: c.version });
      if (!r.ok) { whisper(r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.'); X.load(); return; }
      await X.leave(id); X.go('waiting'); X.finish(id, 'Settled', c.title, 'Settled. Xaviour stops waiting on it.'); X.load();
    });
  }

  /* ── A new message (v12 fresh/compose): one sentence from the owner, written by the composer, saved as a Gmail draft ── */
  function newMessage(to, text, recipients) {
    const intent = String(text || '').trim().slice(0, 1980);
    if (!intent) { whisper('Tell Xaviour what you want to say.'); return; }
    S.fresh = { n: ++freshN, to: String(to || 'them'), intent, recipients: Array.isArray(recipients) ? recipients.slice(0, 6) : [], names: [], subject: '', tone: 'As written', tones: {} };
    X.go('focus', 'new');
    writeFresh('As written');
  }
  // Each tone is one composer call, cached on the message: Warmer = tone "warm"; Shorter = the same words asked short.
  async function writeFresh(label) {
    const f = S.fresh; if (!f || f.tones[label]?.loading || typeof f.tones[label]?.body === 'string') return;
    f.tones[label] = { loading: true };
    const r = await call('POST', '/api/vnext/compose', { to: f.to, intent: label === 'Shorter' ? `${f.intent} Keep it short.` : f.intent, recipients: f.recipients, ...(label === 'Warmer' ? { tone: 'warm' } : {}) });
    if (S.fresh !== f) return;
    const dr = r.ok ? r.body?.draft : null;
    if (dr && typeof dr.body === 'string') {
      f.tones[label] = { body: dr.body, subject: String(dr.subject || '') };
      if (!f.subject) f.subject = String(dr.subject || '');
      if (Array.isArray(r.body.recipients)) f.names = r.body.recipients.map((x) => x?.name).filter((x) => typeof x === 'string' && x);
    } else f.tones[label] = { err: r.status === 429 ? 'Xaviour has written all it can for today. Try again tomorrow.' : r.status === 503 ? 'The writer is not available right now.' : r.status === 400 ? 'Xaviour could not tell who it is for, or what to say.' : 'Xaviour could not write it just now.' };
    if (S.view === 'focus' && S.at === 'new') { if (editing()) pending = true; else render(); }
  }
  function freshTone(label) { const f = S.fresh; if (!f) return; f.tone = label; render(true); writeFresh(label); }
  function fresh() {
    const f = S.fresh; if (!f) return gone('brief');
    const t = f.tones[f.tone], key = `new:${f.n}:${f.tone}`, ready = typeof t?.body === 'string', name = f.names[0] || f.to;
    const ed = ready ? `<div id="draft" contenteditable="${SENDING ? 'false' : 'true'}" spellcheck="false" aria-label="Message, editable" data-rkey="${esc(key)}">${esc(S.replyEdit[key] ?? t.body)}</div>`
      : `<div id="draft" class="busy" aria-live="polite">${esc(t?.err || 'Xaviour is writing it…')}</div>`;
    const dis = S.saving || SENDING || !ready ? 'disabled' : '';
    const primary = t?.err ? '<button class="primary" data-act="freshretry">Try again <kbd>↵</kbd></button>'
      : sendsOn() ? `<button class="primary" data-act="sendnew" ${dis}>${SENDING ? 'Sending…' : 'Approve and send'} <kbd>↵</kbd></button>`
        : `<button class="primary" data-act="savenew" ${dis}>${S.saving === 'compose' ? 'Saving…' : 'Save to Gmail Drafts'} <kbd>↵</kbd></button>`;
    const story = [['You told me what you wanted to say.', false], ...(ready ? [['I wrote it.', true]] : [])];
    return `<section class="wide rise"><div class="frow"><button class="soft" data-act="go" data-v="brief">‹ Brief</button><span></span><span></span></div>
      <div class="fgrid"><div class="fleft"><p class="kicker">A new message to ${esc(name)}</p><h1 class="fact">To ${esc(name)}.</h1>
        <p class="know">You told me what you wanted to say. It is short and in your voice, and nothing leaves until you approve.</p>
        <div class="draft">${envelope(f.names.length ? f.names : [f.to], f.subject || '…')}${ed}</div>
        <div class="tones">${['As written', 'Warmer', 'Shorter'].map((l) => `<button class="pill ${l === f.tone ? 'on' : ''}" data-act="tone" data-t="${l}">${l}</button>`).join('')}</div>
        <div class="go">${primary}<button class="pill" data-act="discard">Discard</button></div><p class="calfoot">${sendsOn() ? `<a href="#" class="inline" data-act="savenew">${S.saving === 'compose' ? 'Saving…' : 'Save to Gmail Drafts instead'}</a> · Approve and send waits five seconds so you can undo; nothing leaves before that.` : 'Sending is off for this account: the message waits in your Gmail Drafts.'}</p></div>
      <aside class="rail"><h2 class="sec first">The story</h2><ol class="story">${story.map(([s, x]) => `<li class="${x ? 'x' : ''}"><small>Just now</small>${s}</li>`).join('')}</ol></aside></div></section>`;
  }
  async function saveNew(send = false) {
    const f = S.fresh, el = document.getElementById('draft'); if (!f || S.saving || SENDING || !el?.dataset.rkey?.startsWith(`new:${f.n}:`)) return;
    const body = el.innerText.replace(/\s+$/, '');
    if (!f.recipients.length) { whisper(`Xaviour needs an email address for ${f.to}.`); return; }
    if (!body.trim() || !f.subject) { whisper('The message is empty.'); return; }
    S.replyEdit[el.dataset.rkey] = body; S.saving = 'compose'; render(true);
    const r = await call('POST', '/api/vnext/compose/prepare', { recipients: f.recipients, subject: f.subject, body });
    S.saving = null;
    if (r.ok && send && r.body?.review) {
      const name = f.names[0] || f.to;
      sendWithGrace(r.body.review, `your message to ${name}`, (ok) => { if (ok) { S.fresh = null; whisper(`Sent to ${name}. Gmail accepted it.`); if (S.view === 'focus' && S.at === 'new') X.go('brief'); } });
      return;
    }
    if (r.ok) { S.fresh = null; whisper(send ? 'Saved to your Gmail Drafts, but it could not be sent from here. Send it from Gmail.' : 'Saved to your Gmail Drafts. Nothing was sent.'); X.go('brief'); return; }
    render(true);
    whisper(r.status === 400 ? 'Check the address: it is not a valid email.' : r.body?.reconnectRequired ? 'Your Google account needs reconnecting.' : 'The draft could not be saved.');
  }

  /* ── Keyboard (v12): ← → turn the page, ↵ presses the primary button; typing is never a shortcut ──
     Capture phase, and only the keys handled here stop there, so the page's own Escape / ⌘K still work. */
  document.addEventListener('keydown', (e) => {
    // Escape folds the book page back to the card (release 107), before the page's own Escape goes up a level.
    if (e.key === 'Escape' && READ && ['focus', 'wait'].includes(S.view) && !S.ask && !(e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]'))) { e.preventDefault(); e.stopPropagation(); READ = null; render(true); return; }
    if (S.view !== 'focus' || S.ask || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t?.closest('input, textarea, select, [contenteditable]')) return;
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && S.at !== 'new') { e.preventDefault(); e.stopPropagation(); flip(e.key === 'ArrowLeft' ? -1 : 1); return; }
    if (e.key === 'Enter' && !t?.closest('button, a, [role=button], summary')) {
      // While an action is posting, Enter does nothing (a held or double Enter must not post twice).
      if (ACTING) { e.preventDefault(); e.stopPropagation(); return; }
      // In the reader Enter means Reply only (its button shows ↵); it never presses Done on an email that takes no reply.
      const p = document.querySelector('#view .fleft:not(.bookpage) .primary:not([disabled]), #view .bookpage [data-act="readreply"]');
      if (p) { e.preventDefault(); e.stopPropagation(); p.click(); }
    }
  }, true);

  const acts = {
    prev: () => flip(-1), next: () => flip(1),
    nrask: () => { NR = S.at; render(true); }, nrback: () => { NR = null; render(true); },
    nryes: () => closeAs(S.at, true), nrone: () => closeAs(S.at, false, 'Not relevant', 'Closed as not relevant, just this one.'),
    notnow: () => once(S.at, () => X.later(S.at)), needsme: () => once(S.at, () => X.later(S.at)),
    fdone: () => closeAs(S.at, false),
    fpaid: () => { const id = S.at; return once(id, () => X.settle(id, false, true)); },
    noreply: () => closeAs(S.at, false, 'No reply needed', 'Closed without a reply.'),
    openlink: openLink, srvact: (d) => serverAct(d.a),
    tone: (d) => setTone(d.t), savedraft: () => { if (!S.saving) saveReply(); },
    // The book page (release 107): open it in the centre, fold it back, reply.
    readmail: () => { READ = S.at; R.load(S.at, false, () => redraw(S.at)); render(true); },
    closeread: () => { READ = null; render(true); },
    // Reply (release 108): never the new-message sheet. The card's own reply when it has one; otherwise the composer
    // opens on the card, addressed to the email's sender, in its thread, and Xaviour drafts a first version.
    readreply: () => {
      const id = S.at, c = cardOf(id), m = R.get(id); if (!c || (m?.reply && m.reply !== 'ok')) return;
      READ = null;
      // A Waiting thread shows the composer only while REPLY is set, even when the engine already prepared a reply.
      const has = !!binding(id); if (!has || S.view === 'wait') REPLY[id] = true; if (!has) suggest(id, c.version);
      render(true); focusDraft(id);
    },
    // Cancel puts the card back as it was: a draft asked for only by Reply is dropped (an answer still on its way is
    // discarded by suggest's own guard), so the card's own actions (Open the site, Already paid, Done) return.
    cancelreply: () => { if (SENDING || S.saving) return; const id = S.at, c = cardOf(id); REPLY[id] = false; if (c && !wantsSuggestion(c, D[id]?.body)) delete SUG[id]; render(true); },
    retrymail: () => { R.load(S.at, true, () => redraw(S.at)); render(true); },
    settled: () => markSettled(S.at), followup: () => followUp(S.at),
    savenew: () => saveNew(false), sendnew: () => saveNew(true), sendreply: () => { if (!S.saving) saveReply(true); }, discard: () => { S.fresh = null; X.go('brief'); },
    freshretry: () => { const f = S.fresh; if (!f) return; delete f.tones[f.tone]; render(true); writeFresh(f.tone); },
  };
  // Entering a page resets what belongs to the last visit (the open email, the Not relevant offer) and starts its loads.
  const enter = {
    focus: () => { NR = null; READ = null; if (S.at && S.at !== 'new') ensure(S.at, false); },
    wait: () => { READ = null; if (S.at) ensure(S.at, true); if (!S.people) loadPeople(); },
  };
  // sendWithGrace and sending are shared with People (brief-views.js): a conversation's reply sends the same way.
  return { views: { focus, wait }, acts, enter, newMessage, sendWithGrace, sending: () => SENDING };
};
