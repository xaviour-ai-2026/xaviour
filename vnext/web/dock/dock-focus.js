/* Xaviour Dock & Focus · Focus, bound to GET /api/vnext/situations/:id (opening it lets the server prepare a reply when
   the card qualifies). Left = understand: "Insights" (default) is Xaviour's briefing from the cached situation only — a
   headline, what happened, the context that matters, what is still open, the one next step; "Original email" is the
   thread, and opening it is the only thing that fetches an original from Gmail (live, never stored), shown as the
   sender's formatting inside a sandboxed frame (scripts off, remote loads blocked) or as clean text. Right = act: when Xaviour prepared a reply, the AI-first composer — the recipient the server chose, Xaviour's draft
   to edit, "Tell Xaviour what to change" (POST …/revise, a proposal you accept or keep yours), and Review & send, which
   posts exactly V4's edit → approve; otherwise the recommendation and only the decisions the card offers. Every outcome
   is the server's answer. Your edits stay in this tab's memory and are reversible until you send. The brief (what
   happened, why it matters, what Xaviour recommends, who does what) is DockBrief's, from the card and detail codes. A
   draft Guardian flags as not backed by evidence is never the lead: Xaviour says why and the reply stays one click away.
   One state per card (DockBrief.state: closed · needs you · your judgment · waiting · worth knowing) decides what the
   panel leads with, and DockBrief.controls lists the controls from what the card offers. After a decision or a
   correction Focus shows the server's new card AND its re-read detail, never the detail from before the action. */
(() => {
const D = window.Dock, A = D.A, B = D.B, S = D.S, { $, esc, svg } = D;
const VISIBLE = new Set(['next_move', 'payment_status', 'action_required', 'deadline']);
const listNow = () => D.cards(S.cat);
const focusIn = sel => { const el = $('focus').querySelector(sel); el && el.focus(); return el; };
Object.assign(S, { cmp: null, rev: null, askText: '', askErr: null, askBusy: false, showTo: false, hist: {}, altsOpen: false, whyOpen: false, forceDraft: null, ftab: 'insights', mention: null, mi: 0 });

/* ── enter / move / refresh ── */
D.enterFocus = id => {
  Object.assign(S, { open: id, forceDraft: null, ftab: 'insights', mention: null, cmp: null, rev: null, askText: '', askErr: null, showTo: false, panelErr: null, flash: null, altsOpen: false, whyOpen: false, srcOpen: null });
  D.renderFocus(); openDetail(id);
};
async function openDetail(id, keepEdit = false) {
  S.details[id] = { loading: true }; D.renderFocus();
  const r = await A.API.detail(id);
  if (r.status === 404) { delete S.details[id]; await D.load(true); return D.closeItem(); }
  S.details[id] = r.ok ? r.body : { error: A.refusal(r) };
  if (r.ok && !keepEdit) { delete S.edits[id]; delete S.hist[id]; }
  const at = r.ok && r.body.situation ? S.cards.findIndex(c => c.situationId === id) : -1;
  if (at >= 0) S.cards[at] = r.body.situation;   // the detail's projection is newer (a reply may have just been prepared)
  if (S.open === id) D.renderFocus();
}
D.refreshFocus = () => { if (S.open && !S.busy && !S.cmp) openDetail(S.open, true); };
function step(dir) {
  const l = listNow(), i = l.findIndex(c => c.situationId === S.open), next = l[i + dir];
  if (next && !S.busy) D.enterFocus(next.situationId);
}

/* ── left: the brief, then one thing at a time ── */
const messagesOf = d => (d.timeline || []).filter(t => t.source !== 'Calendar').sort((a, b) => String(a.at).localeCompare(String(b.at)));
const newestHandle = d => [...messagesOf(d)].reverse().find(t => t.source === 'Gmail' && t.handle)?.handle || null;
async function loadSource(id, handle) {
  const key = id + '|' + handle; if (S.sources[key]) return;
  S.sources[key] = { loading: true };
  const r = await A.API.source(id, handle);
  S.sources[key] = r.ok ? { body: r.body } : { error: A.refusal(r) };
  if (S.open === id) D.renderFocus();
}
/* The server sends readable plain text (structure kept, entities decoded, markup and comments gone). Here it is escaped
   like every other string; only http(s) URLs become links, shown by their host. No HTML from a message is ever inserted. */
const URL_RE = /<(https?:\/\/[^\s<>]+)>|(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]])/g;
function linkify(t) {
  let out = '', last = 0;
  for (const m of String(t ?? '').matchAll(URL_RE)) {
    const u = m[1] || m[2]; let host = null; try { host = new URL(u).hostname.replace(/^www\./, ''); } catch {}
    out += esc(t.slice(last, m.index)) + (host ? `<a class="link mail-link" href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow" title="${esc(u)}">${esc(host)} ↗</a>` : esc(m[0]));
    last = m.index + m[0].length;
  }
  return out + esc(String(t ?? '').slice(last));
}
/* The sender's HTML, made inert by the server, in a frame with scripts off: links open a new tab without a referrer;
   the page's own policy (inherited) blocks every remote load. The frame is sized to its content once it has loaded. */
const frameDoc = html => `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><base target="_blank"><style>
  html{overflow-x:auto} body{margin:0;padding:2px;font:15.5px/1.6 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;color:#1A1C1F;overflow-wrap:anywhere}
  img{max-width:100%;height:auto} a{color:#1265F2} table{max-width:100%!important}</style></head><body>${html}</body></html>`;
document.addEventListener('load', e => { const f = e.target; if (f.classList?.contains('mail-frame')) { try { f.style.height = f.contentDocument.documentElement.scrollHeight + 8 + 'px'; } catch {} } }, true);
function original(id, handle) {
  const x = S.sources[id + '|' + handle];
  if (!x || x.loading) return '<p class="thinking-line">Fetching the original from Gmail…</p>';
  if (x.error) return `<p class="caution" role="alert">Xaviour couldn’t fetch this message from Gmail: ${esc(x.error)}</p><button class="pill-btn" data-src-retry="${esc(handle)}">Try again</button>`;
  const m = x.body, gmail = /^https:\/\//.test(m.gmailUrl || '') ? `<a class="link" href="${esc(m.gmailUrl)}" target="_blank" rel="noopener noreferrer">Open in Gmail ↗</a>` : '';
  const from = m.from?.name && m.from.name !== m.from.email ? `${m.from.name} <${m.from.email}>` : m.from?.email || m.from?.name;
  const text = String(m.text || '').trim(), meta = `<p class="meta"><b>${esc(from)}</b> · ${esc(A.when(m.at))}<br>To ${esc((m.to || []).join(', ') || '—')}${m.cc?.length ? ` · Cc ${esc(m.cc.join(', '))}` : ''}</p>`;
  if (m.html && !x.plain) return `${meta}<iframe class="mail-frame" title="Original email" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc="${esc(frameDoc(m.html))}"></iframe>
    <p class="note src-note">${svg('shield')}<span>The sender’s formatting, shown with scripts off. Images from the web aren’t loaded, so tracking pixels can’t see you opened it. <button class="link" data-plain="${esc(handle)}">Show as plain text</button> ${gmail}</span></p>
    ${m.attachments?.length ? `<p class="note">Attachments in Gmail: ${esc(m.attachments.join(', '))}</p>` : ''}`;
  return `${meta}<div class="mail">${text ? linkify(text) : '<span class="note">This message has no readable text (it may be only images). Open it in Gmail to see it.</span>'}</div>
    ${m.truncated ? `<p class="caution">This message is longer than Xaviour shows here. The rest is in Gmail${gmail ? `: ${gmail}` : '.'}</p>` : ''}
    ${m.attachments?.length ? `<p class="note">Attachments in Gmail: ${esc(m.attachments.join(', '))}</p>` : ''}
    <p class="note src-note">${svg('mail')}<span>Fetched from Gmail just now · not stored · ${gmail}</span></p>`;
}
/* The Original email tab: the thread oldest first. The newest opens (and is fetched) when you open the tab; each earlier
   one is fetched only when you open it. */
function thread(id, d) {
  const msgs = messagesOf(d), newest = newestHandle(d);
  if (!msgs.length) return '<p class="note">No messages behind this item.</p>';
  return `<div class="convo">${msgs.map(t => { const can = t.source === 'Gmail' && t.handle, on = can && (S.srcOpen === t.handle || (t.handle === newest && S.srcOpen !== '-'));
    // An opened message carries its own sender line (from Gmail); the summary row stays only where it has a control.
    if (on && t.handle === newest) return `<article class="msg on"><div class="msg-b">${original(id, t.handle)}</div></article>`;
    return `<article class="msg${on ? ' on' : ''}"><div class="msg-h"><span><b>${esc(t.direction === 'from_you' ? 'You' : t.from)}</b> · ${esc(A.when(t.at))}<small>${esc(t.title)}</small></span>
      ${can && t.handle !== newest ? `<button class="link" data-st="${esc(t.handle)}" aria-expanded="${on}">${on ? 'Hide' : 'Show message'}</button>` : ''}</div>
      ${on ? `<div class="msg-b">${original(id, t.handle)}</div>` : ''}</article>`; }).join('')}</div>`;
}
/* Insights: Xaviour's briefing, adapted to the situation (DockBrief.story), from the cached detail only. */
const fact = e => VISIBLE.has(e.predicate) ? (A.EVIDENCE[e.predicate] || (v => `${A.words(e.predicate)}: ${v}`))(e.value) : null;
function insights(c, d, b) {
  const st = B.story(c, d, b, fact);
  return `<div class="insight">
      ${st.paras.map(t => `<p>${esc(t)}</p>`).join('')}
      ${st.open.length ? `<p class="open-k">${esc(st.openLabel)}</p><ul class="dots">${st.open.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${st.unsure ? `<p class="unsure">${svg('warn')}<span>${esc(st.unsure)}</span></p>` : ''}
      ${st.next ? `<p class="next-step">${svg('spark')}<span>${esc(st.next)}</span></p>` : ''}
      <p class="checked">Checked ${esc(A.when(d.verifiedState?.asOf))} · Gmail ${esc(A.words(d.verifiedState?.sourceState))}</p></div>`;
}

/* ── right: the AI-first composer for a prepared reply ── */
const draftOf = (c, d) => S.edits[c.situationId] ?? d.prepared.draft;
const approvable = (c, d) => A.canApprove(c) && d.prepared && d.prepared.draft != null;
function toCard(c, d) {
  const p = d.prepared, who = p.recipients?.[0] || c.party?.display || '';
  const quiet = [p.recipients?.length > 1 ? `and ${p.recipients.length - 1} more` : '', p.repliesTo ? `Re: ${p.repliesTo.title}` : ''].filter(Boolean).join(' · ');
  return `<div class="to-card">${D.ava(c)}<div class="to-who"><b>${esc(c.party?.display || who)}</b><small title="${esc(quiet)}">${esc(who !== c.party?.display ? who : '')}${who !== c.party?.display && quiet ? ' · ' : ''}${esc(quiet)}</small></div>
      <button class="link" data-to-toggle aria-expanded="${S.showTo}" aria-controls="toDetails">${S.showTo ? 'Done' : 'Details'}</button></div>
    <div class="fields open" id="toDetails" ${S.showTo ? '' : 'hidden'}>
      <div class="fld"><label>To</label><div class="rc-in">${(p.recipients || []).map(r => `<span class="rc-chip">${esc(r)}</span>`).join('')}</div></div>
      ${p.repliesTo ? `<div class="fld"><label>Replies to</label><div class="rc-in">${esc(p.repliesTo.from)} · ${esc(A.when(p.repliesTo.at))} · ${esc(p.repliesTo.title)}</div></div>` : ''}
      <p class="note to-note">${svg('shield')}<span>Xaviour replies in the same Gmail thread, to the person who asked. Recipients are set by Xaviour and checked again by Gmail before sending.</span></p></div>`;
}
/* @ in the instruction names someone for Xaviour's wording only. A reply goes to the recipients the server set; it
   cannot copy or add anyone, and saying so beats pretending. */
const MENTION = /(^|\s)@([\w.\-+@]*)$/;
const mentionPeople = (c, d, q) => { const s = String(q).toLowerCase(), seen = new Set(), out = [];
  for (const p of [...(d.people || []).filter(p => p.role !== 'you').map(p => ({ name: p.display, label: p.relationshipLabel || 'In this conversation' })), ...A.people(S.cards)])
    if (!seen.has(p.name) && (seen.add(p.name), (p.name + ' ' + (p.label || '')).toLowerCase().includes(s))) out.push(p);
  return out.slice(0, 5); };
function mentionMenu(c, d) {
  if (S.mention === null) return '';
  const items = mentionPeople(c, d, S.mention); if (!items.length) return '';
  return `<div class="mention" role="listbox" aria-label="Mention someone">${items.map((p, i) => `<button type="button" role="option" aria-selected="${i === S.mi}" data-mention="${i}"><span class="ava none">${esc((p.name || '?').slice(0, 2).toUpperCase())}</span><span><b>${esc(p.name)}</b><small>${esc(p.label || '')}</small></span></button>`).join('')}</div>`;
}
function mentionNote(c, d) {
  const t = S.askText || '', named = t.match(/@[\w.\-+@]+/g) || [], to = (d.prepared.recipients || []).join(', ');
  if (!named.length) return '<p class="ask-hint">For example: “Ask whether Thursday works”. Type @ to mention someone.</p>';
  const adds = /\b(cc|copy|bcc|include|add|loop in|forward)\b/i.test(t);
  return `<p class="ask-hint${adds ? ' warn' : ''}">${adds ? `Replies go only to ${esc(to)}. Xaviour can’t copy or add people to a reply yet, so no one else will receive it.` : `${esc(named.join(', '))} is mentioned for wording only. This reply goes to ${esc(to)}.`}</p>`;
}
function composer(c, d, actions) {
  const id = c.situationId, p = d.prepared, body = draftOf(c, d), edited = body !== p.draft, rv = S.rev && S.rev.id === id ? S.rev : null;
  const main = rv ? `<div class="rev" role="group" aria-label="Xaviour’s revision"><p class="rev-k">${svg('spark')}Xaviour’s revision<span>“${esc(rv.instr)}”</span></p>
        <pre class="rev-body" tabindex="0" aria-label="Revised message, changes marked">${B.diffWords(rv.before, rv.body).map(w => w.op === 'add' ? `<ins>${esc(w.t)}</ins>` : w.op === 'del' ? `<del>${esc(w.t)}</del>` : esc(w.t)).join('')}</pre>
        <div class="rev-act"><button data-rev="accept">${svg('check')} Use this</button><button data-rev="reject">Keep mine</button></div></div>`
    : `<div class="draft prep"><div class="d-top"><label for="draftBody">${edited ? 'Your draft' : svg('spark') + 'Prepared by Xaviour'}</label><span class="d-state">${edited ? 'Not sent · kept in this tab' : ''}</span></div>
        <textarea id="draftBody" data-draft="${esc(id)}" aria-label="Reply text — edit freely" spellcheck="true">${esc(body)}</textarea>
        ${edited || (S.hist[id] || []).length ? `<div class="d-tools">${(S.hist[id] || []).length ? '<button class="link" data-draft-undo>Undo last change</button>' : ''}${edited ? '<button class="link" data-draft-restore>Restore Xaviour’s draft</button>' : ''}</div>` : ''}</div>`;
  return `<div class="respond-in cmp">
      ${toCard(c, d)}${main}
      ${p.executableNow ? '' : '<p class="caution">This can’t be sent until Gmail is current again. Xaviour checks automatically.</p>'}
      ${!B.draftCheck(d).ok ? `<p class="caution">${svg('warn')} Xaviour couldn’t verify what this draft says${B.draftCheck(d).claims.length ? `: ${B.draftCheck(d).claims.map(x => `“${esc(x.replace(/[.!]$/, ''))}”`).join(', ')}` : ''}. Change or remove it before sending.</p>`
        : p.guardian?.verdict === 'BLOCK' ? `<p class="caution">Guardian holds this reply${p.guardian.codes?.length ? `: ${esc(p.guardian.codes.map(A.words).join(', '))}` : ''}.</p>`
        : p.guardian?.verdict === 'REPLAN' ? `<p class="caution">Guardian suggests checking this draft before sending${p.guardian.codes?.length ? `: ${esc(p.guardian.codes.map(A.words).join(', '))}` : ''}.</p>` : ''}
      ${rv ? '' : `<div class="ask"><form data-ask>${svg('spark')}<input id="aiAsk" autocomplete="off" placeholder="Tell Xaviour what to change…" aria-label="Tell Xaviour what to change. Type @ to mention someone" value="${esc(S.askText)}" ${S.askBusy ? 'disabled' : ''}><button type="submit" ${S.askBusy ? 'disabled' : ''}>${S.askBusy ? 'Revising…' : 'Revise'}</button></form>
        ${mentionMenu(c, d)}${mentionNote(c, d)}
        ${S.askErr ? `<p class="ask-err" role="alert">${esc(S.askErr)}</p>` : ''}</div>`}
      ${S.panelErr ? `<div class="cmp-err" role="alert" tabindex="-1">${esc(S.panelErr)}</div>` : ''}
    </div>
    <div class="act"><button class="primary" data-act="review" ${S.busy ? 'disabled' : ''}>${svg('send')} Review &amp; send <kbd>${/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'}↵</kbd></button>${actions}</div>`;
}
function confirmView(c, d) {
  const p = d.prepared, body = draftOf(c, d);
  return `<div class="respond-in"><h3>${svg('check')}Check before sending</h3>
      <p class="why">Xaviour sends this reply through Gmail, in the same thread, only when you confirm. Gmail confirms it back; sent mail can’t be unsent.</p>
      <dl class="sum"><div><dt>To</dt><dd>${esc((p.recipients || []).join(', '))}</dd></div>${p.repliesTo ? `<div><dt>Replies to</dt><dd>${esc(p.repliesTo.title)} · ${esc(A.when(p.repliesTo.at))}</dd></div>` : ''}
        <div><dt>Changes</dt><dd>${body !== p.draft ? 'Edited by you' : 'Xaviour’s draft as prepared'}</dd></div></dl>
      <pre class="body-pv" tabindex="0" aria-label="Message">${esc(body)}</pre>
      ${S.panelErr ? `<div class="cmp-err" role="alert" tabindex="-1">${esc(S.panelErr)}</div>` : ''}</div>
    <div class="act"><button class="primary" data-act="send" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Sending…' : `${svg('send')} Confirm &amp; send`}</button>
      <div class="secondary"><button data-act="edit" ${S.busy ? 'disabled' : ''}>${svg('back')}Edit</button></div></div>`;
}
/* After an outcome: the server's own words, then the next item in this category. */
function receiptView() {
  // A card that is now closed offers the way back here too: the card's own "Bring back", only when the server offers it.
  const f = S.flash, now = D.card(f.id), back = now && !f.remembered ? B.controls(now, []) : null, undo = back && back.state === 'closed' ? back.surfaced : null;
  return `<div class="respond-in"><div class="ready" role="status"><span class="ok">${svg('check')}</span><b>${esc(f.title)}</b>
      ${f.detail ? `<p>${esc(f.detail)}</p>` : ''}${f.receipt ? `<p class="demo-line">Receipt ${esc(f.receipt)}</p>` : ''}
      ${f.remembered ? `<button class="link" data-act="forget" ${S.busy ? 'disabled' : ''}>Undo</button>` : ''}</div></div>
    <div class="act"><button class="primary" data-act="next">${svg(f.next ? 'next' : 'back')} ${f.next ? 'Next: ' + esc(f.next) : 'Back to ' + D.CATS[S.cat].name}</button>
      ${undo ? `<div class="secondary"><button data-act="forget" ${S.busy ? 'disabled' : ''}>${svg('back')}${esc(pend('fix:this_is_mine', undo.label))}</button></div>` : ''}</div>`;
}
/* The controls under the lead, from DockBrief.controls (only what the card offers, never invented), in this order:
   the card's other decisions ("Remind me tomorrow" is its defer) with the one surfaced correction beside them
   ("Already handled" on an open card, "Bring back" on a closed one); then "Something's not right?" with the other
   corrections (shown outright when `expand`: an uncertain card, where telling Xaviour IS the task); and last, quieter,
   the owner-only feedback row when the card offers "got this right" ("No, wrong" opens the optional reasons, "Skip"
   sends none). The pressed control says "Saving…" until the server answers (S.pending); all are disabled meanwhile. */
const pend = (key, label) => S.busy && S.pending === key ? 'Saving…' : label;
function actionsRow(c, primaryTaken, expand) {
  const k = B.controls(c, A.offered(c)), primary = primaryTaken ? null : k.primary, rest = primaryTaken && k.primary ? [k.primary, ...k.decisions] : k.decisions;
  const btn = a => `<button data-do="${esc(a.action)}" ${S.busy ? 'disabled' : ''}>${svg(a.action === 'defer' ? 'clock' : 'check')}${esc(pend('do:' + a.action, a.action === 'defer' ? 'Remind me tomorrow' : a.label))}</button>`;
  const fixBtn = (o, label, icon = '') => `<button data-fix="${esc(o.correction)}" ${o.aspects ? `data-why="1" aria-expanded="${S.whyOpen}"` : ''} ${S.busy ? 'disabled' : ''}>${icon}${esc(pend('fix:' + o.correction, label || o.label))}</button>`;
  const fb = k.feedback, wrong = fb ? fb.wrong : k.more.find(o => o.aspects);
  const why = S.whyOpen ? `<div class="secondary alts" role="group" aria-label="What was wrong? Optional">${(wrong?.aspects || []).map(a => `<button data-fix="xaviour_got_this_wrong" data-aspect="${esc(a.aspect)}" ${S.busy ? 'disabled' : ''}>${esc(a.label)}</button>`).join('')}<button data-fix="xaviour_got_this_wrong" data-aspect="" ${S.busy ? 'disabled' : ''}>Skip</button></div>` : '';
  const more = k.more.length ? `<div class="secondary alts">${k.more.map(o => fixBtn(o)).join('')}</div>${fb ? '' : why}` : '';
  return { primary, html: `${rest.length || k.surfaced ? `<div class="secondary">${rest.slice(0, 3).map(btn).join('')}${k.surfaced ? fixBtn(k.surfaced, null, svg(k.state === 'closed' ? 'back' : 'check')) : ''}</div>` : ''}
    ${!k.more.length ? '' : expand ? `<p class="tell-k">Or tell Xaviour what this is</p>${more}`
      : `<button class="link alts-btn" data-act="alts" aria-expanded="${S.altsOpen}">Something’s not right?</button>${S.altsOpen ? more : ''}`}
    ${fb ? `<div class="fb"><span>Did Xaviour get this right?</span><div class="secondary alts">${fixBtn(fb.right, 'Yes, correct')}${fb.wrong ? fixBtn(fb.wrong, 'No, wrong') : ''}</div>${why}</div>` : ''}` };
}
function recommendation(c, d, b) {
  const p = d.prepared, flagged = c.reasonCode === 'OPEN_ASK' && approvable(c, d) && !b.check.ok;
  // An open card Xaviour is unsure about leads with reading the original, then the card's own corrections, shown outright.
  const eng = c.engagement, unsureLead = eng === 'uncertain' && b.state !== 'closed';
  // A payment notice of unknown status leads with reading it too (DockBrief.controls().lead); its own actions follow.
  const readLead = b.state !== 'closed' && B.controls(c, A.offered(c)).lead === 'open_email';
  const row = actionsRow(c, flagged || unsureLead || readLead, unsureLead), quiet = b.kind.key === 'info';
  const noDraft = flagged ? '' : p && p.draft == null ? '<p class="note">The prepared reply has expired. Open this item again later.</p>' : '';
  // The title follows the card's one state: closed says closed; an obligation only the message's wording claims is not "Your move".
  const title = eng === 'unsolicited' ? 'No reply expected' : b.state === 'closed' ? (c.reasonCode === 'CLOSED' ? 'Closed' : 'Nothing needed from you') : eng === 'replied' ? 'Their move' : quiet ? 'Nothing needed from you'
    : readLead ? 'Check whether anything is owed' : c.reasonCode === 'EVIDENCE_ACTION' && b.unsure ? 'Check whether this applies to you' : eng === 'first_contact' ? 'Your call' : eng === 'uncertain' ? 'Xaviour isn’t sure' : flagged ? 'Read it before replying' : c.attentionLevel === 'NOT_FULLY_UNDERSTOOD' ? 'Xaviour isn’t sure' : b.kind.key === 'request' ? 'Your answer is needed' : 'Your move';
  const split = b.xaviour.length || b.you ? `<div class="split">${b.you ? `<div><b>You</b><p>${esc(b.you)}</p></div>` : ''}${b.xaviour.length ? `<div><b>Xaviour</b><p>${esc(b.xaviour.map(x => x[0].toUpperCase() + x.slice(1)).join('. '))}.</p></div>` : ''}</div>` : '';
  // Reading the full email leads only where reading it IS the next step: a flagged draft, a question only you can answer
  // (no draft Xaviour could verify), or a message Xaviour could not read. Everywhere else it is a quiet secondary link,
  // never the default recommendation; the card's own decision leads when there is one.
  const mustRead = flagged || c.reasonCode === 'NOT_UNDERSTOOD' || (c.reasonCode === 'OPEN_ASK' && !['first_contact', 'uncertain', 'unsolicited', 'replied'].includes(eng));
  const canOpen = S.ftab !== 'original' && !!newestHandle(d), leadOpen = canOpen && (flagged || unsureLead || readLead || (mustRead && !row.primary));
  const primary = leadOpen ? `<button class="primary" data-act="open-mail">${svg('mail')} Open full email</button>`
    : row.primary ? `<button class="primary" data-do="${esc(row.primary.action)}" ${S.busy ? 'disabled' : ''}>${svg('check')} ${esc(row.primary.label)}</button>` : '';
  const openLink = canOpen && !leadOpen ? `<button class="link open-link" data-act="open-mail">${svg('mail')}Open full email</button>` : '';
  return `<div class="respond-in rec-in"><p class="kind">${svg('spark')}Xaviour suggests</p><h3>${title}</h3>${noDraft}${split}
      ${S.panelErr ? `<div class="cmp-err" role="alert" tabindex="-1">${esc(S.panelErr)}</div>` : ''}</div>
    <div class="act">${primary}${openLink}${flagged ? `<div class="secondary"><button data-act="use-draft">${svg('reply')}See Xaviour’s unverified draft</button></div>` : ''}${row.html}</div>`;
}

D.renderFocus = () => {
  if (S.nw && D.renderCompose) return D.renderCompose();
  const c = D.card(S.open) || (S.flash?.id === S.open ? S.flash.card : null); if (!c) { $('focus').innerHTML = ''; return; }
  const d = S.details[c.situationId], items = listNow(), pos = items.findIndex(x => x.situationId === c.situationId);
  const ready = d && !d.loading && !d.error, b = B.brief(c, ready ? d : null, A.offered(c), ready && approvable(c, d));
  const st = ready ? B.story(c, d, b, fact) : null;
  const body = !d || d.loading ? '<p class="thinking-line">Xaviour is reading this…</p>' : d.error ? `<p class="caution" role="alert">${esc(d.error)}</p><button class="pill-btn" data-act="reopen">Try again</button>`
    : S.ftab === 'original' ? thread(c.situationId, d) : insights(c, d, b);
  // The server's outcome (the receipt) shows as soon as there is one, even if re-reading the detail failed.
  const right = S.flash ? receiptView() : !ready ? '<div class="respond-in"><p class="thinking-line">Xaviour is preparing this…</p></div>'
    : approvable(c, d) && (b.leadReply || S.forceDraft === c.situationId) ? (S.cmp === 'confirm' ? confirmView(c, d) : composer(c, d, actionsRow(c, true).html)) : recommendation(c, d, b);
  $('focus').innerHTML = `
    <div class="f-bar"><button class="back" data-close>${svg('back')}${D.CATS[S.cat].name}</button>
      <button class="ask-here" data-ask-here aria-label="Ask Xaviour about this">${svg('spark')}<span>Ask Xaviour</span></button>
      <span class="pos">${pos < 0 ? '' : `${pos + 1} of ${items.length}`}</span>
      <button class="round" data-step="-1" aria-label="Previous" ${pos <= 0 ? 'disabled' : ''}>${svg('up')}</button>
      <button class="round" data-step="1" aria-label="Next" ${pos < 0 || pos >= items.length - 1 ? 'disabled' : ''}>${svg('down')}</button>
      <button class="round" data-close aria-label="Close">${svg('x')}</button></div>
    <div class="f-body">
      <div class="read"><div class="read-in">
        <div class="f-from">${D.ava(c)}<span><b>${esc(c.party?.display)}</b><small>${esc(c.title)}</small></span><time>${esc(A.when(c.activity?.latestAt || c.dueAt))}</time></div>
        <h2 id="fName" class="f-headline">${esc(st ? st.headline : B.headline(c))}</h2>
        <div class="f-meta"><span class="kind-k${b.kind.key === 'info' ? ' calm' : /not confirmed/.test(b.kind.label) ? ' warn' : ''}">${esc(b.kind.label)}</span>${D.chips(c, true, ['Worth knowing'])}</div>
        <div class="seg ftabs" role="tablist" aria-label="View">${[['insights', 'Summary'], ['original', 'Original email']].map(([k, t]) => `<button role="tab" aria-selected="${S.ftab === k}" data-ftab="${k}">${t}</button>`).join('')}</div>
        <div class="tabpane" role="tabpanel">${body}</div>
      </div></div>
      <aside class="respond" aria-label="Response">${right}</aside>
    </div>`;
  const ta = $('draftBody'); if (ta) ta.style.height = Math.max(170, ta.scrollHeight + 4) + 'px';   // the whole draft, not a clipped box
};

/* ── acting: exactly what the card offers; the outcome only from the server; then the next one ── */
/* Re-read one detail without blanking Focus. After a confirmed action the old detail must not stay on screen: if the
   re-read fails, say so (keep = false). After a refused action the previous state stays as it was (keep = true). */
async function reread(id, keep) {
  const r = await A.API.detail(id);
  if (r.ok) { S.details[id] = r.body; const at = r.body.situation ? S.cards.findIndex(c => c.situationId === id) : -1; if (at >= 0) S.cards[at] = r.body.situation; }
  else if (!keep) S.details[id] = { error: `Done, but Xaviour couldn’t re-read this afterwards. ${A.refusal(r)}` };
}
async function settle(id, r, okTitle, extra = {}) {
  S.pending = null;
  if (!r.ok) { S.panelErr = A.refusal(r); await D.load(true); await reread(id, true); S.busy = false; D.renderFocus(); focusIn('.cmp-err'); return; }
  const before = listNow().map(c => c.situationId), snap = D.card(id);
  S.undo = null; $('toast').classList.remove('on');           // a local draft Undo must never outlive the send it preceded
  delete S.edits[id]; delete S.hist[id]; S.cmp = null;
  await D.load(true);
  await reread(id, false);   // the list gave the new card; this gives its detail (D.load skips Focus while busy)
  const next = listNow().find(c => c.situationId !== id && before.indexOf(c.situationId) > before.indexOf(id)) || listNow().find(c => c.situationId !== id);
  // The settled item usually leaves the list; its snapshot keeps Focus (and the receipt) on screen until you move on.
  // "It was me", remembered for this incident (card.remembered): the receipt says so and offers the way back, because
  // the Dock does not list closed cards. Undo posts the card's own "Bring back".
  if (D.card(id)?.remembered) extra = { ...extra, remembered: true, detail: 'Later mail about this same incident will stay closed.' };
  S.busy = false; S.flash = { id, card: snap, title: okTitle, next: next ? `${next.party?.display} · ${next.title}` : null, nextId: next?.situationId || null, ...extra };
  D.renderFocus(); focusIn('[data-act="next"]');
}
async function send() {
  const c = D.card(S.open), d = c && S.details[c.situationId];
  if (!c || !d?.prepared || S.busy || !A.canApprove(c)) return;
  const p = d.prepared, id = c.situationId, edited = S.edits[id];
  let v = { proposalVersion: p.proposalVersion, contentHash: p.contentHash };
  S.busy = true; S.panelErr = null; D.renderFocus();
  if (edited != null && edited !== p.draft) {                  // your text first: a new proposal version, hash and Guardian check
    const e = await A.API.decide(id, { action: 'edit', version: c.version, proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, body: edited });
    if (!e.ok) { S.cmp = null; return settle(id, e); }
    v = { proposalVersion: e.body.result.detail.proposalVersion, contentHash: e.body.result.detail.contentHash };
  }
  const r = await A.API.decide(id, { action: 'approve', version: c.version, proposalId: p.proposalId, proposalVersion: v.proposalVersion, contextVersion: p.contextVersion, contentHash: v.contentHash });
  if (!r.ok) S.cmp = null;
  const status = r.body?.result?.status;
  return settle(id, r, status === 'already_executed' ? 'Already sent' : 'Sent · confirmed by Gmail',
    { detail: `To ${(p.recipients || []).join(', ')}. Sent mail can’t be unsent.`, receipt: r.body?.result?.detail?.receiptId || null });
}
async function decide(action) {
  const c = D.card(S.open); if (!c || S.busy) return;
  const body = { action, version: c.version };
  if (action === 'defer') body.until = new Date(Date.parse(S.header?.now || new Date().toISOString()) + 864e5).toISOString();
  S.busy = true; S.pending = 'do:' + action; S.panelErr = null; D.renderFocus();
  const r = await A.API.decide(c.situationId, body);
  const overruled = (r.body?.result?.detail?.refused || []).find(x => A.REFUSED[x]);
  return settle(c.situationId, r, overruled ? A.REFUSED[overruled] : A.SAID[r.body?.result?.status] || A.ACTION_PAST[action] || 'Done');
}
async function correct(correction, aspect, id = S.open) {
  const c = D.card(id); if (!c || S.busy) return;
  S.busy = true; S.pending = 'fix:' + correction; S.whyOpen = false; S.panelErr = null; D.renderFocus();
  const r = await A.API.correct(c.situationId, { correction, version: c.version, ...(aspect ? { aspect } : {}) });
  return settle(c.situationId, r, A.SAID[r.body?.result?.status] || 'Noted');
}
/* "Tell Xaviour what to change": the server revises the current text; nothing is applied until you accept it. */
async function ask(instr) {
  const c = D.card(S.open), d = c && S.details[c.situationId];
  if (!c || !d?.prepared || !instr || S.askBusy) return;
  S.askText = instr; S.askErr = null; S.askBusy = true; D.renderFocus();
  // V4's binding (A.call never throws): same-origin JSON, session cookie, timeout.
  const r = await A.call('POST', `/api/vnext/situations/${encodeURIComponent(c.situationId)}/revise`, { body: draftOf(c, d), instruction: instr });
  S.askBusy = false;
  if (r.ok && r.body?.body) { S.rev = { id: c.situationId, body: r.body.body, before: draftOf(c, d), instr }; D.renderFocus(); focusIn('[data-rev="accept"]'); return; }
  S.askErr = A.COMPOSE_ERR[r.body?.error] || A.refusal(r); D.renderFocus(); focusIn('#aiAsk');
}
/* The Original email tab fetches the newest message the first time it is opened, never before. */
function loadNewestOf(id) { const d = S.details[id], h = d && !d.loading && !d.error ? newestHandle(d) : null; if (h) loadSource(id, h); }
function pickMention(i) {
  const c = D.card(S.open), d = S.details[S.open], p = mentionPeople(c, d, S.mention)[i], el = $('aiAsk'); if (!p || !el) return;
  const at = el.selectionStart, head = el.value.slice(0, at).replace(MENTION, (_m, sp) => `${sp}@${p.name} `);
  S.askText = head + el.value.slice(at); S.mention = null; D.renderFocus(); const n = focusIn('#aiAsk'); if (n) n.setSelectionRange(head.length, head.length);
}
const setDraft = (id, text) => { const c = D.card(id), d = S.details[id]; (S.hist[id] ||= []).push(draftOf(c, d)); S.edits[id] = text; };

D.focusClick = t => {
  if (!S.open) return false;
  const id = S.open;
  if (t.dataset.close !== undefined) { D.closeItem(); return true; }
  if (t.dataset.step) { step(+t.dataset.step); return true; }
  if (t.dataset.ftab || t.dataset.act === 'open-mail') { S.ftab = t.dataset.ftab || 'original'; D.renderFocus(); if (S.ftab === 'original') loadNewestOf(id); focusIn(`[data-ftab="${S.ftab}"]`); return true; }
  if (t.dataset.plain) { const x = S.sources[id + '|' + t.dataset.plain]; if (x) x.plain = true; D.renderFocus(); return true; }
  if (t.dataset.act === 'use-draft') { S.forceDraft = id; D.renderFocus(); focusIn('#draftBody'); return true; }
  if (t.dataset.srcRetry) { delete S.sources[id + '|' + t.dataset.srcRetry]; loadSource(id, t.dataset.srcRetry); D.renderFocus(); return true; }
  if (t.dataset.st) { const h = t.dataset.st; S.srcOpen = S.srcOpen === h ? null : h; D.renderFocus(); if (S.srcOpen) loadSource(id, h); focusIn(`[data-st="${CSS.escape(h)}"]`); return true; }
  if (t.dataset.do) { decide(t.dataset.do); return true; }
  if (t.dataset.why) { S.whyOpen = !S.whyOpen; D.renderFocus(); focusIn('[data-aspect]'); return true; }
  if (t.dataset.fix) { correct(t.dataset.fix, t.dataset.aspect); return true; }
  if (t.dataset.toToggle !== undefined) { S.showTo = !S.showTo; D.renderFocus(); focusIn('[data-to-toggle]'); return true; }
  if (t.dataset.mention !== undefined) { pickMention(+t.dataset.mention); return true; }
  if (t.dataset.rev === 'accept' && S.rev) { setDraft(id, S.rev.body); S.rev = null; S.askText = ''; D.renderFocus(); focusIn('#draftBody'); D.toast('Revision applied — not sent', () => { const h = S.hist[id]; if (h?.length) { S.edits[id] = h.pop(); D.renderFocus(); } }); return true; }
  if (t.dataset.rev === 'reject') { S.rev = null; D.renderFocus(); focusIn('#aiAsk'); return true; }
  if (t.dataset.draftUndo !== undefined) { const h = S.hist[id]; if (h?.length) S.edits[id] = h.pop(); D.renderFocus(); focusIn('#draftBody'); return true; }
  if (t.dataset.draftRestore !== undefined) { setDraft(id, S.details[id].prepared.draft); D.renderFocus(); focusIn('#draftBody'); return true; }
  if (t.dataset.act === 'review') { if (S.rev) { S.panelErr = 'Use the revision or keep yours first.'; D.renderFocus(); return true; } S.cmp = 'confirm'; S.panelErr = null; D.renderFocus(); focusIn('[data-act="send"]'); return true; }
  if (t.dataset.act === 'edit') { S.cmp = null; D.renderFocus(); focusIn('#draftBody'); return true; }
  if (t.dataset.act === 'send') { send(); return true; }
  if (t.dataset.act === 'alts') { S.altsOpen = !S.altsOpen; D.renderFocus(); focusIn('[data-act="alts"]'); return true; }
  if (t.dataset.act === 'reopen') { openDetail(id, true); return true; }
  if (t.dataset.act === 'forget') { correct('this_is_mine', undefined, S.flash?.id); return true; }
  if (t.dataset.act === 'next') { const n = S.flash?.nextId; S.flash = null; if (n) D.enterFocus(n); else D.closeItem(); return true; }
  return false;
};
document.addEventListener('input', e => {
  if (e.target.id === 'aiAsk') { S.askText = e.target.value; const m = MENTION.exec(e.target.value.slice(0, e.target.selectionStart)), q = m ? m[2] : null;
    const host = e.target.closest('.ask'), c = D.card(S.open), d = S.details[S.open];
    if (q !== S.mention) { S.mention = q; S.mi = 0; host.querySelector('.mention')?.remove(); host.querySelector('form').insertAdjacentHTML('afterend', mentionMenu(c, d)); }
    const note = host.querySelector('.ask-hint'); if (note) note.outerHTML = mentionNote(c, d); return; }
  if (e.target.dataset?.draft && S.open) { const id = S.open; if (S.edits[id] === undefined) (S.hist[id] ||= []).push(S.details[id].prepared.draft); S.edits[id] = e.target.value;
    const st = $('focus').querySelector('.d-state'); if (st) st.textContent = 'Not sent · kept in this tab'; }
});
document.addEventListener('submit', e => { if (e.target.dataset.ask === undefined) return; e.preventDefault(); ask($('aiAsk').value.trim()); });
D.focusKey = e => {
  if (!S.open) return false;
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); const b = $('focus').querySelector('[data-act="send"],[data-act="review"]'); b && !b.disabled && b.click(); return true; }
  if (e.target.id === 'aiAsk' && S.mention !== null) {
    const n = mentionPeople(D.card(S.open), S.details[S.open], S.mention).length;
    if (n && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); S.mi = (S.mi + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; document.querySelectorAll('.ask .mention [role=option]').forEach((b, i) => b.setAttribute('aria-selected', i === S.mi)); return true; }
    if (n && (e.key === 'Enter' || e.key === 'Tab')) { e.preventDefault(); pickMention(S.mi); return true; }
    if (e.key === 'Escape') { S.mention = null; document.querySelector('.ask .mention')?.remove(); return true; }
  }
  if (e.target.matches('textarea,input')) { if (e.key === 'Escape') { e.target.blur(); return true; } return false; }
  if (e.key === 'Escape') { if (S.rev) { S.rev = null; D.renderFocus(); focusIn('#aiAsk'); } else if (S.cmp && !S.busy) { S.cmp = null; D.renderFocus(); focusIn('[data-act="review"]'); } else if (!S.busy) D.closeItem(); return true; }
  // ←/→ (or j/k) move between items; ↑/↓ and any modified arrow stay with the page (scrolling a long original, selecting).
  if (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return false;
  if ((e.key === 'ArrowRight' || e.key === 'j') && !e.target.closest('.seg')) { step(1); return true; }
  if ((e.key === 'ArrowLeft' || e.key === 'k') && !e.target.closest('.seg')) { step(-1); return true; }
  return false;
};
})();
