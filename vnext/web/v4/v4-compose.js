/* Xaviour V4 · Compose from the orb's pencil, on the existing composer protocol (vnext/web/orbit.js does the same):
     1. who + your words + tone → POST /api/vnext/compose: Xaviour shapes a draft (it never stores or sends anything);
        "Write it myself" skips the model.
     2. you edit → POST /api/vnext/compose/prepare: a real Gmail draft of exactly that text; the review shows what the
        server saved (recipients, subject, body), not what the page thinks it sent.
     3. Send → POST /api/vnext/compose/send with the draft's ids and content hash: the server sends only that reviewed
        draft, and only if sending is switched on for the account (the server says so in `sendsEnabled`).
   "Sent" is shown only on a 200 with result.ok; a 202 is "Gmail did not confirm" and nothing is retried. */
(() => {
const V = window.V4, A = V.A, { $, esc, I } = V;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
let C = null;
const fresh = (p = {}) => ({ step: 'write', to: p.to ? [p.to] : [], q: '', intent: p.intent || '', tone: 'warm', about: p.about || null, subject: '', body: '', review: null, sendsEnabled: null, err: null, receipt: null });

V.compose = {
  open(prefill) { C = fresh(prefill); V.showPop(true); draw(); setTimeout(() => (C.to.length ? $('#cmp-intent') : $('#cmp-q'))?.focus(), 30); },
  active: () => !!C,
  close() { C = null; },
  click(d) {
    if (!C) return false;
    if (d.cmpAdd) { const p = known().find(x => x.ref === d.cmpAdd); if (p) C.to.push(p); C.q = ''; draw(); $('#cmp-q')?.focus(); return true; }
    if (d.cmpDel) { C.to = C.to.filter(t => (t.ref || t.address) !== d.cmpDel); draw(); return true; }
    if (d.cmpTone) { C.tone = d.cmpTone; draw(); return true; }
    if (d.cmp === 'shape') { shape(); return true; }
    if (d.cmp === 'self') { C.step = 'edit'; C.err = null; draw(); $('#cmp-subject')?.focus(); return true; }
    if (d.cmp === 'back') { C.step = 'write'; C.err = null; draw(); return true; }
    if (d.cmp === 'prepare') { prepare(); return true; }
    if (d.cmp === 'send') { send(); return true; }
    if (d.cmp === 'new') { C = fresh(); draw(); return true; }
    return false;
  },
  input(t) {
    if (!C) return;
    if (t.id === 'cmp-q') { C.q = t.value; const p = $('#cmp-people'); if (p) p.outerHTML = peopleHtml(); }
    if (t.id === 'cmp-intent') C.intent = t.value;
    if (t.id === 'cmp-subject') C.subject = t.value;
    if (t.id === 'cmp-body') C.body = t.value;
  },
  key(e) {
    if (!C || e.target.id !== 'cmp-q' || e.key !== 'Enter') return false;
    e.preventDefault(); const v = C.q.trim(), hit = match()[0];
    if (hit) C.to.push(hit); else if (EMAIL.test(v)) C.to.push({ address: v.toLowerCase(), name: v.toLowerCase(), initials: '@', label: 'Not known to Xaviour yet' });
    C.q = ''; draw(); $('#cmp-q')?.focus(); return true;
  }
};
/* Recipients come from what Xaviour knows (card parties, people you wait on) by opaque reference, or a typed address. */
const known = () => A.people(V.S.cards);
const match = () => { const q = C.q.trim().toLowerCase(); return q ? known().filter(p => !C.to.some(t => t.ref === p.ref) && (p.name + ' ' + p.label).toLowerCase().includes(q)).slice(0, 5) : []; };
const peopleHtml = () => { const m = match(); return `<div id="cmp-people">${m.length ? `<div class="people" role="listbox">${m.map((p, i) => `<button type="button" class="${i === 0 ? 'on' : ''}" data-cmp-add="${esc(p.ref)}">${V.av(p.initials)}${esc(p.name)}<small>${esc(p.label)}</small></button>`).join('')}</div>` : ''}</div>`; };
const chips = (del = true) => C.to.map(t => `<span class="chipx">${V.av(t.initials)}${esc(t.name)}${del ? `<button type="button" data-cmp-del="${esc(t.ref || t.address)}" aria-label="Remove ${esc(t.name)}">×</button>` : ''}</span>`).join('');
const recipients = () => C.to.map(t => t.ref ? { ref: t.ref } : { address: t.address });

async function shape() {
  if (!C.to.length || !C.intent.trim()) { C.err = 'Add who it’s for and a few words.'; return draw(); }
  C.step = 'shaping'; C.err = null; draw(); V.orbMood?.('think');
  const r = await A.API.compose({ to: C.to.map(t => t.name).join(', ').slice(0, 200), intent: C.intent.replace(/@/g, '').trim().slice(0, 2000), tone: C.tone, about: C.about ? C.about.slice(0, 160) : undefined, recipients: recipients() });
  V.orbMood?.('listen');
  if (!r.ok) { C.step = 'write'; C.err = A.COMPOSE_ERR[r.body?.error] || A.refusal(r); return draw(); }
  Object.assign(C, { step: 'edit', subject: r.body.draft.subject, body: r.body.draft.body, sendsEnabled: r.body.sendsEnabled });
  draw(); $('#cmp-body')?.focus();
}
async function prepare() {
  if (!C.subject.trim() || !C.body.trim()) { C.err = 'Add a subject and a message.'; return draw(); }
  C.step = 'preparing'; C.err = null; draw();
  const r = await A.API.prepare({ recipients: recipients(), subject: C.subject, body: C.body });
  if (r.ok && r.body?.review) { C.review = r.body.review; C.sendsEnabled = r.body.sendsEnabled; C.step = 'review'; return draw(); }
  C.step = 'edit'; C.err = r.status === 202 ? 'Gmail didn’t confirm the draft yet. Check your Drafts before trying again.' : A.refusal(r); draw();
}
async function send() {
  const v = C.review; C.step = 'sending'; C.err = null; draw(); V.orbMood?.('think');
  const r = await A.API.send({ draftProposalId: v.draftProposalId, draftId: v.draftId, revision: v.revision, contentHash: v.contentHash });
  V.orbMood?.('listen');
  if (r.status === 200 && r.body?.result?.ok) { C.receipt = r.body.receipt; C.step = 'sent'; V.S.sent.push({ to: v.to.map(t => t.name || t.address).join(', '), what: `“${v.subject}” · sent, confirmed by Gmail`, at: r.body.receipt?.sentAt || new Date().toISOString() }); V.notify(`Sent to ${v.to[0]?.name || v.to[0]?.address} · confirmed by Gmail`); }
  else if (r.status === 202) C.step = 'unknown';
  else { C.step = 'review'; C.err = A.refusal(r); }
  draw();
}
function draw() {
  const err = C.err ? `<p class="caution" role="alert" style="margin:0 12px 8px">${esc(C.err)}</p>` : '';
  const v = C.review;
  const body = {
    write: () => `<div class="cmp"><label>To<div class="to">${chips()}<input id="cmp-q" value="${esc(C.q)}" placeholder="${C.to.length ? 'Add someone' : 'Name or email address'}" autocomplete="off" aria-label="Add a recipient"></div></label>${peopleHtml()}
        <label for="cmp-intent">What should it say?<textarea id="cmp-intent" rows="3" placeholder="In your own words">${esc(C.intent)}</textarea></label>
        <div style="display:flex;align-items:center;gap:10px"><span style="font-size:11.5px;font-weight:600;color:var(--ink-3)">Tone</span><div class="seg">${['warm', 'direct', 'formal'].map(t => `<button type="button" class="${C.tone === t ? 'on' : ''}" data-cmp-tone="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div></div></div>${err}
      <div class="cmp-acts"><button class="btn ghost" data-cmp="self">Write it myself</button><span class="fine"></span><button class="btn pri" data-cmp="shape">Draft with Xaviour</button></div>`,
    shaping: () => `<div class="thinking"><span class="orb sm"></span>Shaping your words into a draft…</div>`,
    edit: () => `<div class="cmp"><label>To<div class="to">${chips()}</div></label><label for="cmp-subject">Subject<input id="cmp-subject" value="${esc(C.subject)}" maxlength="120"></label><label for="cmp-body">Message<textarea id="cmp-body" rows="8" maxlength="2000">${esc(C.body)}</textarea></label></div>${err}
      <div class="cmp-acts"><button class="btn ghost" data-cmp="back">Back</button><span class="fine">Nothing is saved or sent yet</span><button class="btn pri" data-cmp="prepare">Save to Gmail drafts</button></div>`,
    preparing: () => `<div class="thinking"><span class="orb sm"></span>Saving the draft in Gmail…</div>`,
    review: () => `<div class="cmp"><div class="confirm"><span class="tick">${I.check}</span><div><b>Saved as a draft in your Gmail</b><small>This is exactly what Gmail holds</small></div></div>
        <div class="review"><div class="st-src-h"><span>To</span><b>${esc(v.to.map(t => t.address ? `${t.name} <${t.address}>` : t.name).join(', '))}</b><span>Subject</span><b>${esc(v.subject)}</b></div><p>${esc(v.body)}</p></div>
        ${C.sendsEnabled ? '<p class="fine" style="font-size:12px;color:var(--ink-3)">Send sends exactly this draft, once. Nothing else is sent.</p>' : '<p class="caution">Sending is switched off for this account. The draft stays in your Gmail Drafts.</p>'}</div>${err}
      <div class="cmp-acts"><span class="fine"></span>${C.sendsEnabled ? '<button class="btn pri" data-cmp="send">Send</button>' : '<button class="btn pri" data-act="orb-close">Done</button>'}</div>`,
    sending: () => `<div class="thinking"><span class="orb sm"></span>Sending from your Gmail…</div>`,
    sent: () => `<div class="cmp"><div class="confirm"><span class="tick">${I.check}</span><div><b>Sent to ${esc(v.to.map(t => t.name || t.address).join(', '))}</b><small>Confirmed by Gmail · ${esc(A.when(C.receipt?.sentAt))}</small></div></div></div><div class="cmp-acts"><span class="fine"></span><button class="btn sec" data-cmp="new">New email</button><button class="btn pri" data-act="orb-close">Done</button></div>`,
    unknown: () => `<div class="cmp"><p class="caution">Gmail didn’t confirm whether it was sent. Check your Sent folder before trying again; nothing is retried automatically.</p></div><div class="cmp-acts"><span class="fine"></span><button class="btn pri" data-act="orb-close">Done</button></div>`
  }[C.step]();
  $('#orbit-pop').innerHTML = `<div class="op-h"><span class="orb sm"></span><b>New email</b><span class="op-ctx">${esc(C.about || 'With Xaviour')}</span><button class="icon" data-act="orb-close" aria-label="Close">${I.x}</button></div><div class="op-b">${body}</div>`;
}
})();
