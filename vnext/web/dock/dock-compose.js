/* Xaviour Dock & Focus · New email, in the same two-panel Focus. Left: who it is for and what you want to say, kept
   apart — "@Laura thank her and suggest Friday afternoon" turns "@Laura" into a recipient chip (people Xaviour knows
   from your situations, by opaque reference, or an address you type) and leaves "thank her and suggest Friday
   afternoon" as the instruction. Right: Xaviour's draft, shaped by the existing composer (POST /api/vnext/compose: the
   model sees your words, never your mailbox, and nothing is stored or sent), editable, with "Tell Xaviour what to
   change" as a proposal built from the CURRENT draft, which you use or keep yours, and Undo. Review shows the final
   recipients and text first; only then does "Save to Gmail drafts" write (…/compose/prepare) and show what Gmail holds;
   Send (…/compose/send) exists only when the server says sends are on. Recipients are To only — that is all the
   new-email backend sends — so "copy @Fernando" is never turned into a recipient silently. */
(() => {
const D = window.Dock, A = D.A, B = D.B, S = D.S, { $, esc, svg } = D;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, MENTION = /(^|\s)@([\w.\-+@]*)$/;
const fresh = () => ({ copyAsk: null, step: 'write', to: [], intent: '', tone: 'warm', subject: '', body: '', base: null, hist: [], rev: null, ask: '', review: null, sendsEnabled: null, err: null, editRc: false, q: '', menu: null, mi: 0, busy: false });
const focusIn = sel => { const el = $('focus').querySelector(sel); el && el.focus(); return el; };

D.openCompose = () => {
  S.nw = fresh(); D.renderFocus(); document.body.classList.add('focused');
  setTimeout(() => focusIn('#nwIntent'), 40);
};
D.closeCompose = () => { S.nw = null; $('focus').innerHTML = ''; document.body.classList.remove('focused'); $('dockPlus')?.focus(); };

/* People Xaviour knows (card parties and the people you wait on), by reference; a typed address only when it is one. */
function people(q) {
  const s = String(q || '').toLowerCase(), have = new Set(S.nw.to.map(t => t.ref || t.address));
  const out = A.people(S.cards).filter(p => !have.has(p.ref) && (p.name + ' ' + p.label).toLowerCase().includes(s)).slice(0, 5);
  if (EMAIL.test(s) && !have.has(s) && !out.some(p => p.name.toLowerCase() === s)) out.push({ address: s, name: s, initials: '@', label: 'Not known to Xaviour yet' });
  return out;
}
const chip = t => `<span class="rc-chip">${esc(t.name)}<button type="button" data-nw-del="${esc(t.ref || t.address)}" aria-label="Remove ${esc(t.name)}">${svg('x')}</button></span>`;
const menu = (items, field) => items.length ? `<div class="mention" role="listbox" aria-label="Who it is for">${items.map((p, i) =>
  `<button type="button" role="option" aria-selected="${i === S.nw.mi}" data-nw-pick="${i}"${field ? ' data-nw-field="1"' : ''}><span class="ava none">${esc(p.initials || '·')}</span><span><b>${esc(p.name)}</b><small>${esc(p.label || 'From your situations')}</small></span></button>`).join('')}</div>` : '';

function left(n) {
  const busy = n.step === 'shaping' || n.busy, items = n.menu === null ? [] : people(n.menu), typed = n.editRc ? people(n.q) : [];
  return `<div class="read"><div class="read-in">
    <div class="f-head"><span class="ava none">${svg('spark')}</span><div><h2 id="fName">New email</h2><div class="sub">Say who it’s for with @, then what you want to say.</div></div></div>
    <div class="nw-to"><span class="k">To</span>${n.editRc ? '' : n.to.map(chip).join('') || '<span class="none">No one yet</span>'}
      <button class="link" data-nw="rc" aria-expanded="${n.editRc}" aria-controls="nwRc">${n.editRc ? 'Done' : 'Edit recipients'}</button></div>
    ${n.editRc ? `<div class="fields open" id="nwRc"><div class="fld"><label for="nwQ">To</label><div class="rc-in">${n.to.map(chip).join('')}<input id="nwQ" value="${esc(n.q)}" placeholder="Name or email address" autocomplete="off"></div></div>
      <p class="note to-note">${svg('shield')}<span>Cc and blind copies aren’t supported yet: new emails go only to the people listed here. Gmail checks every address again before sending.</span></p></div>${menu(typed, true)}` : ''}
    <div class="nw-say"><textarea id="nwIntent" rows="5" maxlength="2000" placeholder="@Laura thank her and suggest Friday afternoon" aria-label="What should the email say? Type @ to add who it is for" ${busy ? 'disabled' : ''}>${esc(n.intent)}</textarea>${menu(items)}</div>
    <div class="nw-row"><span class="grow"></span><button class="link" data-nw="self">Write it myself</button><button class="primary-sm" data-nw="shape" ${busy ? 'disabled' : ''}>${busy ? 'Drafting…' : 'Draft with Xaviour'}</button></div>
    ${n.copyAsk ? `<p class="caution" role="status">${svg('warn')} Copying someone isn’t supported yet: new emails go to To recipients only. ${esc(n.copyAsk.name)} was not added. <button class="link" data-nw="copy-to">Add to To instead</button></p>` : ''}
    ${n.err && n.step === 'write' ? `<p class="caution" role="alert">${esc(n.err)}</p>` : ''}
    <p class="note">Xaviour sees only these words and the names you chose, never your mailbox. Nothing is saved or sent until you review it.</p>
  </div></div>`;
}
function right(n) {
  const err = n.err && n.step !== 'write' ? `<div class="cmp-err" role="alert" tabindex="-1">${esc(n.err)}</div>` : '';
  if (n.step === 'write') return `<div class="respond-in rec-in"><p class="kind">${svg('spark')}New email</p><h3>Xaviour’s draft appears here</h3><p class="why">Pick who it’s for, say what you want in your own words, and Xaviour shapes it. You edit everything before it goes anywhere.</p></div>`;
  if (n.step === 'check') return `<div class="respond-in"><p class="kind">${svg('check')}Review</p><h3>Check who gets it</h3>
      <dl class="sum"><div><dt>To</dt><dd>${n.to.map(t => `${esc(t.name)}${t.ref ? '' : ' <small>(typed address)</small>'}`).join('<br>')}</dd></div><div><dt>Copies</dt><dd>None — not supported for new emails yet</dd></div><div><dt>Subject</dt><dd>${esc(n.subject)}</dd></div></dl>
      <pre class="body-pv" tabindex="0" aria-label="Message">${esc(n.body)}</pre>
      <p class="note">Saving puts exactly this in your Gmail Drafts. Gmail then shows the addresses it will use, before anything can be sent.</p>${err}</div>
    <div class="act"><button class="primary" data-nw="prepare">${svg('check')} Save to Gmail drafts</button><div class="secondary"><button data-nw="edit">${svg('back')}Edit</button></div></div>`;
  if (n.step === 'shaping') return '<div class="respond-in"><p class="thinking-line">Xaviour is drafting from your words…</p></div>';
  if (n.step === 'preparing') return '<div class="respond-in"><p class="thinking-line">Saving the draft in Gmail…</p></div>';
  if (n.step === 'sending') return '<div class="respond-in"><p class="thinking-line">Sending from your Gmail…</p></div>';
  const v = n.review;
  if (n.step === 'review') return `<div class="respond-in"><h3>${svg('check')}Saved as a draft in your Gmail</h3><p class="why">This is exactly what Gmail holds.</p>
      <dl class="sum"><div><dt>To</dt><dd>${esc(v.to.map(t => t.address ? `${t.name} <${t.address}>` : t.name).join(', '))}</dd></div><div><dt>Subject</dt><dd>${esc(v.subject)}</dd></div></dl>
      <pre class="body-pv" tabindex="0" aria-label="Message">${esc(v.body)}</pre>
      ${n.sendsEnabled ? '' : '<p class="caution">Sending is switched off for this account. The draft stays in your Gmail Drafts.</p>'}${err}</div>
    <div class="act">${n.sendsEnabled ? `<button class="primary" data-nw="send">${svg('send')} Send</button>` : `<button class="primary" data-nw="close">${svg('check')} Done</button>`}</div>`;
  if (n.step === 'sent' || n.step === 'unknown') return `<div class="respond-in"><div class="ready" role="status"><span class="ok">${svg('check')}</span>
      <b>${n.step === 'sent' ? `Sent to ${esc(v.to.map(t => t.name || t.address).join(', '))}` : 'Gmail didn’t confirm the send'}</b>
      <p>${n.step === 'sent' ? 'Confirmed by Gmail.' : 'Check your Sent folder before trying again; nothing is retried automatically.'}</p></div></div>
    <div class="act"><button class="primary" data-nw="close">Done</button></div>`;
  const edited = n.base !== null && (n.subject !== n.base.subject || n.body !== n.base.body);
  const main = n.rev ? `<div class="rev" role="group" aria-label="Xaviour’s new version"><p class="rev-k">${svg('spark')}Xaviour’s new version<span>“${esc(n.rev.instr)}”</span></p>
      <pre class="rev-body" tabindex="0" aria-label="New version, changes marked">${D.B.diffWords(n.rev.before, `${n.rev.subject}\n\n${n.rev.body}`).map(w => w.op === 'add' ? `<ins>${esc(w.t)}</ins>` : w.op === 'del' ? `<del>${esc(w.t)}</del>` : esc(w.t)).join('')}</pre>
      <div class="rev-act"><button data-nw-rev="accept">${svg('check')} Use this</button><button data-nw-rev="reject">Keep mine</button></div></div>`
    : `<div class="draft prep"><div class="d-top"><label for="nwBody">${edited || n.base === null ? 'Your draft' : svg('spark') + 'Drafted by Xaviour'}</label><span class="d-state">Not saved or sent</span></div>
      <input id="nwSubject" class="nw-subj" value="${esc(n.subject)}" maxlength="120" placeholder="Subject" aria-label="Subject">
      <textarea id="nwBody" maxlength="2000" aria-label="Message — edit freely">${esc(n.body)}</textarea>
      ${n.hist.length ? '<div class="d-tools"><button class="link" data-nw="undo">Undo last change</button></div>' : ''}</div>`;
  return `<div class="respond-in cmp"><p class="mode-k">${svg('send')}To ${esc(n.to.map(t => t.name).join(', ') || '—')}</p>${main}
      ${n.rev || n.base === null ? '' : `<div class="ask"><form data-nw-ask>${svg('spark')}<input id="nwAsk" autocomplete="off" placeholder="Tell Xaviour what to change…" aria-label="Tell Xaviour what to change" value="${esc(n.ask)}" ${n.busy ? 'disabled' : ''}><button type="submit" ${n.busy ? 'disabled' : ''}>${n.busy ? 'Redrafting…' : 'Revise'}</button></form>
        <p class="ask-hint">For example: “Mention the delivery deadline”. Xaviour changes your current draft; you choose whether to keep it.</p></div>`}${err}</div>
    <div class="act"><button class="primary" data-nw="check" ${n.rev ? 'disabled' : ''}>${svg('check')} Review</button><div class="secondary phone-only"><button data-nw="ask-again">${svg('back')}Change what you asked</button></div></div>`;
}
D.renderCompose = () => {
  const n = S.nw;
  $('focus').innerHTML = `<div class="f-bar"><button class="back" data-nw="close">${svg('back')}${D.CATS[S.cat].name}</button><span class="pos"></span><button class="round" data-nw="close" aria-label="Close">${svg('x')}</button></div>
    <div class="f-body nw${['write', 'shaping'].includes(n.step) ? '' : ' drafted'}">${left(n)}<aside class="respond" aria-label="Draft">${right(n)}</aside></div>`;
};
const draw = (sel, caret) => { D.renderCompose(); const el = sel && focusIn(sel); if (el && caret != null) el.setSelectionRange(caret, caret); };

/* Picking a person: the "@token" leaves the instruction and becomes a chip, so the words stay only what to say. */
function pick(i, fromField) {
  const n = S.nw, p = (fromField ? people(n.q) : people(n.menu))[i]; if (!p) return;
  n.mi = 0;
  if (fromField) { n.to.push(p); n.q = ''; return draw('#nwQ'); }
  const ta = $('nwIntent'), at = ta.selectionStart, before = ta.value.slice(0, at).replace(MENTION, '$1');
  if (/\b(cc|copy|bcc|copying)\s*$/i.test(before)) n.copyAsk = p; else { n.to.push(p); n.copyAsk = null; }
  const head = before, tail = ta.value.slice(at).replace(/^\s+/, head && !/\s$/.test(head) ? ' ' : '');
  n.intent = head + tail; n.menu = null; draw('#nwIntent', head.length);
}
async function shape(change) {
  const n = S.nw, intent = n.intent.trim();
  if (!n.to.length) { n.err = 'Say who it’s for: type @ and a name, or add an address under Edit recipients.'; return draw('#nwIntent'); }
  if (!intent) { n.err = 'Say in a few words what the email should say.'; return draw('#nwIntent'); }
  if (change || n.step === 'edit') n.busy = true; else n.step = 'shaping'; n.err = null; D.renderCompose();
  // A change rewrites the CURRENT draft (your edits included): the draft is your own text, sent with the change.
  const asked = change ? `Rewrite this email with one change: ${change}\nKeep everything else as it is.\n\nSubject: ${n.subject}\n\n${n.body}` : intent;
  if (asked.length > 2000) { n.busy = false; n.err = 'This draft is too long for Xaviour to revise here. Edit it directly.'; return draw('#nwAsk'); }
  const r = await A.API.compose({ to: n.to.map(t => t.name).join(', ').slice(0, 200), intent: asked, tone: n.tone,
    recipients: n.to.map(t => t.ref ? { ref: t.ref } : { address: t.address }) });
  n.busy = false;
  if (!r.ok) { n.err = A.COMPOSE_ERR[r.body?.error] || A.refusal(r); if (!change && n.base === null && !n.body) n.step = 'write'; return draw(change ? '#nwAsk' : '#nwIntent'); }
  const dr = r.body.draft; n.sendsEnabled = r.body.sendsEnabled;
  if (change) { n.rev = { instr: change, subject: dr.subject, body: dr.body, before: `${n.subject}\n\n${n.body}` }; n.ask = ''; return draw('[data-nw-rev="accept"]'); }
  // Drafting again from the left keeps the previous text one Undo away.
  if (n.step === 'edit' || n.subject || n.body) n.hist.push({ subject: n.subject, body: n.body });
  Object.assign(n, { step: 'edit', subject: dr.subject, body: dr.body, base: { subject: dr.subject, body: dr.body } }); draw('#nwBody');
}
async function prepare() {
  const n = S.nw; if (!n.subject.trim() || !n.body.trim()) { n.err = 'Add a subject and a message.'; return draw('#nwSubject'); }
  n.step = 'preparing'; n.err = null; D.renderCompose();
  const r = await A.API.prepare({ recipients: n.to.map(t => t.ref ? { ref: t.ref } : { address: t.address }), subject: n.subject, body: n.body });
  if (r.ok && r.body?.review) { Object.assign(n, { review: r.body.review, sendsEnabled: r.body.sendsEnabled, step: 'review' }); return draw('[data-nw="send"],[data-nw="close"]'); }
  n.step = 'edit'; n.err = r.status === 202 ? 'Gmail didn’t confirm the draft yet. Check your Drafts before trying again.' : A.refusal(r); draw('.cmp-err');
}
async function send() {
  const n = S.nw, v = n.review; n.step = 'sending'; n.err = null; D.renderCompose();
  const r = await A.API.send({ draftProposalId: v.draftProposalId, draftId: v.draftId, revision: v.revision, contentHash: v.contentHash });
  n.step = r.status === 200 && r.body?.result?.ok ? 'sent' : r.status === 202 ? 'unknown' : 'review';
  if (n.step === 'review') n.err = A.refusal(r);
  draw('[data-nw]');
}

D.composeClick = t => {
  if (t.id === 'newBtn') { D.openCompose(); return true; }
  if (t.id === 'askBtn') { D.openAsk(); return true; }
  if (askClick(t)) return true;
  const n = S.nw; if (!n) return false;
  const d = t.dataset;
  if (d.nwPick !== undefined) { pick(+d.nwPick, d.nwField === '1'); return true; }
  if (d.nwDel) { n.to = n.to.filter(x => (x.ref || x.address) !== d.nwDel); draw(n.editRc ? '#nwQ' : '#nwIntent'); return true; }
  if (d.nwTone) { n.tone = d.nwTone; draw(`[data-nw-tone="${n.tone}"]`); return true; }
  if (d.nwRev === 'accept') { n.hist.push({ subject: n.subject, body: n.body }); Object.assign(n, { subject: n.rev.subject, body: n.rev.body, rev: null }); draw('#nwBody');
    D.toast('New version applied — not saved or sent', () => { const h = S.nw?.hist.pop(); if (h) { Object.assign(S.nw, h); D.renderCompose(); } }); return true; }
  if (d.nwRev === 'reject') { n.rev = null; draw('#nwAsk'); return true; }
  const k = d.nw; if (!k) return false;
  if (k === 'close') D.closeCompose();
  else if (k === 'rc') { n.editRc = !n.editRc; n.q = ''; draw(n.editRc ? '#nwQ' : '[data-nw="rc"]'); }
  else if (k === 'shape') shape();
  else if (k === 'self') { Object.assign(n, { step: 'edit', base: null, err: null }); draw('#nwSubject'); }
  else if (k === 'undo') { const h = n.hist.pop(); if (h) Object.assign(n, h); draw('#nwBody'); }
  else if (k === 'prepare') prepare();
  else if (k === 'check') { if (!n.subject.trim() || !n.body.trim()) { n.err = 'Add a subject and a message.'; return draw('#nwSubject'), true; } if (!n.to.length) { n.err = 'Add who it’s for first.'; return draw('#nwIntent'), true; } n.step = 'check'; n.err = null; draw('[data-nw="prepare"]'); }
  else if (k === 'edit') { n.step = 'edit'; draw('#nwBody'); }
  else if (k === 'ask-again') { n.step = 'write'; draw('#nwIntent'); }   // phones: the writing area again; drafting again keeps this draft one Undo away
  else if (k === 'copy-to') { if (n.copyAsk) n.to.push(n.copyAsk); n.copyAsk = null; draw('#nwIntent'); }
  else if (k === 'send') send();
  return true;
};
document.addEventListener('input', e => {
  if (e.target.id === 'askQ' && S.askv) { S.askv.q = e.target.value; return; }
  const n = S.nw; if (!n) return;
  const t = e.target;
  if (t.id === 'nwIntent') { n.intent = t.value; const m = MENTION.exec(t.value.slice(0, t.selectionStart)); const q = m ? m[2] : null;
    if (q !== n.menu) { n.menu = q; n.mi = 0; const host = t.parentElement; host.querySelector('.mention')?.remove(); host.insertAdjacentHTML('beforeend', menu(q === null ? [] : people(q))); } }
  if (t.id === 'nwQ') { n.q = t.value; n.mi = 0; const host = $('nwRc'); host.nextElementSibling?.classList.contains('mention') && host.nextElementSibling.remove(); host.insertAdjacentHTML('afterend', menu(people(n.q), true)); }
  if (t.id === 'nwSubject' || t.id === 'nwBody') { if (!n.typing) { n.hist.push({ subject: n.subject, body: n.body }); n.typing = true; } n[t.id === 'nwSubject' ? 'subject' : 'body'] = t.value; }
  if (t.id === 'nwAsk') n.ask = t.value;
});
document.addEventListener('focusout', e => { if (S.nw && (e.target.id === 'nwSubject' || e.target.id === 'nwBody')) S.nw.typing = false; });
document.addEventListener('submit', e => { if (S.askv?.open && e.target.dataset.askForm !== undefined) { e.preventDefault(); ask($('askQ').value); return; } if (!S.nw || e.target.dataset.nwAsk === undefined) return; e.preventDefault(); const v = $('nwAsk').value.trim(); if (v) shape(v); });
/* The suggestion list follows the keyboard: ↑/↓ choose, Enter or Tab picks, Escape closes it (then the composer). */
D.composeKey = e => {
  // While Ask is open every key stays with Ask (native typing/Tab still work): none may reach the page behind, wherever
  // focus is — with Ask's field disabled while it answers, ⌘/Ctrl+Enter used to reach Focus and confirm a send.
  if (S.askv?.open) { if (e.key === 'Escape') { e.preventDefault(); D.closeAsk(); return true; } return true; }
  const n = S.nw; if (!n) return false;
  const inField = e.target.id === 'nwQ', items = inField ? people(n.q) : e.target.id === 'nwIntent' && n.menu !== null ? people(n.menu) : [];
  if (items.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); n.mi = (n.mi + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
    document.querySelectorAll('.mention [role=option]').forEach((b, i) => b.setAttribute('aria-selected', i === n.mi)); return true; }
  if (items.length && (e.key === 'Enter' || e.key === 'Tab')) { e.preventDefault(); pick(n.mi, inField); return true; }
  if (e.key === 'Escape') { e.preventDefault(); if (n.menu !== null) { n.menu = null; document.querySelector('.nw-say .mention')?.remove(); } else if (!['shaping', 'preparing', 'sending'].includes(n.step)) D.closeCompose(); return true; }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && n.step === 'write') { e.preventDefault(); shape(); return true; }
  return true;   // the stage behind stays still while you write
};

/* Ask Xaviour (recovery 2026-11-06, after Nova's floating work surface): one conversation that floats over the page you
   are on and knows what you are looking at — a situation, its person, or the day. Answer first, then where it comes
   from, the situations it names (Open), and two or three follow-ups this state can actually answer. The thread survives
   opening a situation and comes back with the next question. Everything comes from the existing /api/vnext/ask (the
   verified projection; a free-form question is phrased by the small model over titles and reasons only). Nothing is
   drafted, stored or sent from here: a draft opens in Focus, where Review & send and Guardian apply. */
const firstName = d => (String(d || '').includes('@') ? d : String(d || '').split(' ')[0]);
function askContext() {
  const c = S.open ? D.card(S.open) : null;
  if (c) return { situationId: c.situationId, partyRef: c.party?.kind === 'person' ? c.party.ref : undefined, label: c.party?.kind === 'person' ? `${c.party.display} · ${c.title}` : c.title, card: c };
  return { label: `${D.CATS[S.cat]?.name || 'Today'} · your day` };
}
// Suggested questions mirror the server's followUpsFor: only what this state can answer.
function suggestions(ctx) {
  const c = ctx.card;
  if (c) return [['Who owns the next move?', true], ['Why does this need my attention?', c.candidateSection !== 'HANDLED'],
    [`What do I owe ${firstName(c.party?.display)}?`, c.party?.kind === 'person'], ['Can you prepare a response?', c.draft?.state === 'ready' || c.draft?.state === 'possible']].filter(x => x[1]).map(x => x[0]).slice(0, 3);
  const has = sec => S.cards.some(x => x.candidateSection === sec);
  return [['What needs me today?', has('NOW')], ['Who is waiting on whom?', has('WAITING') || has('NOW')], ['What needs my judgment?', has('DECIDE')]].filter(x => x[1]).map(x => x[0]);
}
// The opening line: the situation as the Dock already tells it, or the day's own sentence. Never a generic welcome.
function intro(ctx) {
  const c = ctx.card;
  if (c) { const o = B.outcome(c); return `${B.headline(c)}. ${o.text.charAt(0).toUpperCase() + o.text.slice(1)}.`; }
  return S.header?.message ? `${S.header.message.replace(/\.$/, '')}.` : 'Ask about what Xaviour has read.';
}
D.openAsk = question => {   // an optional first question (People: "What is open with …?")
  const ctx = askContext(), v = S.askv || (S.askv = { turns: [], q: '', busy: false, ctxKey: null });
  const key = ctx.situationId || 'day';
  if (v.ctxKey !== key) { v.turns.push({ ctx: ctx.label, intro: intro(ctx), sugg: suggestions(ctx) }); v.ctxKey = key; }
  const was = v.open; v.ctx = ctx; v.open = true; D.renderAsk(); document.body.classList.add('asking');
  // Only Ask is interactive while open: everything behind it is inert (keyboard and pointer), and stays exactly as it was.
  for (const el of document.body.children) if (!['askSurface', 'askScrim'].includes(el.id) && el.tagName !== 'SCRIPT') { if (!el.inert) el.dataset.askInert = '1'; el.inert = true; }
  if (!was) { try { history.pushState({ xavAsk: 1 }, ''); } catch {} }
  setTimeout(() => { const el = $('askQ'); el && el.focus(); $('askThread')?.scrollTo({ top: 1e6 }); }, 40);
  if (typeof question === 'string' && question) ask(question);
};
D.closeAsk = (fromBack = false) => {
  if (!S.askv?.open) return; S.askv.open = false;
  for (const el of document.querySelectorAll('[data-ask-inert]')) { el.inert = false; delete el.dataset.askInert; }
  $('askSurface')?.remove(); $('askScrim')?.remove(); document.body.classList.remove('asking');
  if (!fromBack && history.state?.xavAsk) { try { history.back(); } catch {} }
  (S.open ? document.querySelector('[data-ask-here]') : $('xavBtn'))?.focus();
};
// The phone's (and browser's) back closes Ask and returns to where you were, never leaves the Dock.
window.addEventListener('popstate', () => { if (S.askv?.open) D.closeAsk(true); });
// Phones: keep the composer above the on-screen keyboard (the visual viewport shrinks; the layout one does not on iOS).
if (window.visualViewport) { const vv = window.visualViewport, kb = () => { const el = $('askSurface'); if (el) el.style.setProperty('--kb', `${Math.max(0, window.innerHeight - vv.height - vv.offsetTop)}px`); };
  vv.addEventListener('resize', kb); vv.addEventListener('scroll', kb); }
const OWNER = { you: 'Your move', them: 'Their move', third_party: 'Someone else’s', resolved: 'Resolved', unknown: 'Not established' };
// The situations an answer names, as rows with Open. The one you are already looking at is not repeated as a row: when the
// answer leads somewhere (a draft ready to review, the card to open), only that one action is offered.
function rowsHtml(a, here) {
  const draftReady = a.intent === 'draft' && a.open && /ready for you/.test(a.text);
  const rows = (a.cards || []).filter(k => k.situationId !== here).slice(0, 5);
  const act = a.open && (a.open.situationId !== here || draftReady) ? `<div class="ask-act"><button class="pill-btn" data-ask-open="${esc(a.open.situationId)}">${draftReady ? 'Review the draft' : 'Open it'}</button></div>` : '';
  return `${rows.length ? `<ul class="ask-rows">${rows.filter(k => !(a.open && k.situationId === a.open.situationId)).map(k => `<li><span><b>${esc(k.title)}</b><small>${esc(k.line || '')}</small></span><button data-ask-open="${esc(k.situationId)}">Open</button></li>`).join('')}</ul>` : ''}${act}`;
}
function answerHtml(t, last, first, relShown) {
  // The header chip already names the context; a divider appears only when the conversation moves to another one.
  if (t.intro !== undefined) return `${first ? '' : `<div class="ask-ctx"><span>${esc(t.ctx)}</span></div>`}<p class="ask-a">${esc(t.intro)}</p>
    ${last && t.sugg.length ? `<div class="ask-sugg">${t.sugg.map(q => `<button class="chip-q" data-ask-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}`;
  const a = t.a;
  const ans = !a ? '<p class="thinking-line">Xaviour is looking…</p>' : `
    ${a.owner ? `<p class="ask-own ${esc(a.owner.who)}">${esc(OWNER[a.owner.who] || '')}</p>` : ''}<p class="ask-a">${esc(a.text)}</p>
    ${a.relationship && !relShown ? `<p class="ask-rel">${esc(a.relationship)}</p>` : ''}
    ${rowsHtml(a, t.ctxId)}
    ${a.limitation ? `<p class="ask-lim">${esc(a.limitation)}</p>` : ''}
    ${last ? '<p class="ask-src">From what Xaviour has read · nothing was changed</p>' : ''}
    ${last && (a.followUps || []).length ? `<div class="ask-sugg">${a.followUps.map(q => `<button class="chip-q" data-ask-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}`;
  return `<p class="ask-q">${esc(t.q)}</p>${ans}`;
}
D.renderAsk = () => {
  const v = S.askv; if (!v?.open) return;
  let el = $('askSurface');
  if (!$('askScrim')) { const sc = document.createElement('div'); sc.id = 'askScrim'; sc.className = 'ask-scrim'; sc.addEventListener('click', () => D.closeAsk()); document.body.appendChild(sc); }
  if (!el) { el = document.createElement('section'); el.id = 'askSurface'; el.className = 'ask-fws'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Ask Xaviour'); document.body.appendChild(el); }
  el.innerHTML = `<header class="ask-h"><span class="orb"></span><div><b>Xaviour</b><small>Here, with you</small></div>
      <span class="ask-chip" title="What Xaviour is looking at with you">${svg('spark')}${esc(v.ctx?.label || '')}</span><button class="round" data-ask="close" aria-label="Close">${svg('x')}</button></header>
    <div class="ask-thread" id="askThread" aria-live="polite">${(() => { const seen = new Set(); return v.turns.map((t, i) => { if (t.intro !== undefined) seen.clear(); const rel = t.a?.relationship, dup = rel && seen.has(rel); if (rel) seen.add(rel); return `<div class="ask-turn">${answerHtml(t, i === v.turns.length - 1, i === 0, dup)}</div>`; }).join(''); })()}</div>
    <form class="ask-in" data-ask-form>${svg('spark')}<input id="askQ" autocomplete="off" maxlength="500" placeholder="Ask Xaviour, or tell it what to do" aria-label="Ask Xaviour" value="${esc(v.q)}" ${v.busy ? 'disabled' : ''}><button type="submit" aria-label="Ask" ${v.busy ? 'disabled' : ''}>${svg('next')}</button></form>`;
  const th = $('askThread'); th && (th.scrollTop = th.scrollHeight);
};
async function ask(q) {
  const v = S.askv; q = String(q || '').trim(); if (!v || !q || v.busy) return;
  const turn = { q, a: null, ctxId: v.ctx?.situationId }; v.turns.push(turn); v.q = ''; v.busy = true; D.renderAsk();
  const ctx = v.ctx || {};
  const r = await A.API.ask({ question: q.slice(0, 500), ...(ctx.situationId ? { situationId: ctx.situationId } : {}), ...(ctx.partyRef ? { partyRef: ctx.partyRef } : {}) });
  turn.a = r.ok ? r.body : { text: A.refusal(r), cards: [] }; v.busy = false;
  if (S.askv?.open) { D.renderAsk(); $('askQ')?.focus(); }
}
function askClick(t) {
  if (t.dataset.ask === 'close') { D.closeAsk(); return true; }
  if (t.dataset.askHere !== undefined) { D.openAsk(); return true; }
  if (t.dataset.askQ) { ask(t.dataset.askQ); return true; }
  // Open a situation without losing the conversation: the panel steps aside, Focus opens, the thread waits for the next question.
  if (t.dataset.askOpen) { const id = t.dataset.askOpen; D.closeAsk(); if (S.open !== id) D.openItem(id); return true; }
  return false;
}
})();
