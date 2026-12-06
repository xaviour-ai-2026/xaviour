/* Xaviour V4 · the binding to the production vNext API. Every request goes to an existing endpoint with its existing
   contract (same-origin JSON, session cookie, per-user gate): /api/vnext/session · situations · situations/:id ·
   …/decision · …/correction · …/source/:handle · history · ask · compose · compose/prepare · compose/send · sync, and
   /api/data for Tidy (Gmail cleanup). Nothing is invented on the client: labels are the backend's own vocabulary and an
   outcome is shown only from a server response that confirms it. */
(() => {
const T = 15000;
/* One request: JSON in, JSON out, a timeout, a status the UI can read. Never throws. */
async function call(method, url, body) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), T);
  try {
    const r = await fetch(url, { method, credentials: 'same-origin', signal: ctl.signal, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch {}
    return { status: r.status, ok: r.status >= 200 && r.status < 300, body: data };
  } catch { return { status: 0, ok: false, body: null }; } finally { clearTimeout(t); }
}
const enc = encodeURIComponent;
const API = {
  session: () => call('GET', document.documentElement.dataset.session || '/api/vnext/session'),
  list: () => call('GET', '/api/vnext/situations'),
  detail: id => call('GET', `/api/vnext/situations/${enc(id)}`),
  decide: (id, body) => call('POST', `/api/vnext/situations/${enc(id)}/decision`, body),
  correct: (id, body) => call('POST', `/api/vnext/situations/${enc(id)}/correction`, body),
  source: (id, handle) => call('GET', `/api/vnext/situations/${enc(id)}/source/${enc(handle)}`),
  history: () => call('GET', '/api/vnext/history'),
  ask: q => call('POST', '/api/vnext/ask', q),
  compose: r => call('POST', '/api/vnext/compose', r),
  prepare: r => call('POST', '/api/vnext/compose/prepare', r),
  send: r => call('POST', '/api/vnext/compose/send', r),
  sync: () => call('POST', '/api/vnext/sync', {}),
  snapshot: () => call('GET', '/api/data'),
  data: (method, args = []) => call('POST', '/api/data', { method, args })
};

/* ── the backend's vocabulary, as the current canvas says it (vnext/web/app.js) ── */
const words = s => String(s ?? '').replace(/_/g, ' ').toLowerCase();
const day = iso => iso ? new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) : '';
const time = iso => iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
const when = iso => { if (!iso) return ''; const d = new Date(iso); return d.toDateString() === new Date().toDateString() ? time(iso) : `${day(iso)} · ${time(iso)}`; };
const EVIDENCE = { deadline: v => `A deadline: ${day(v + 'T12:00:00Z')}`, payment_status: v => `Payment: ${words(v)}`, next_move: v => `Next move, as the message says: ${words(v)}`, action_required: v => `Action required, as the message says: ${words(v)}` };
/* CONFIRMED: two independent readers agree. Anything else is one reading and is never relied on. */
const STATUS = { CONFIRMED: ['confirmed', 'Confirmed · both readers agree'], CANDIDATE: ['inferred', 'Xaviour’s reading · not relied on'], CONFLICTED: ['unverified', 'Readers disagree · not relied on'] };
const OPEN = { ask: 'Asked of you', commitment: 'You committed', possible_ask: 'May be asking', notice: 'Notice', waiting_on: 'You are waiting on' };
const SAID = { closed: 'Closed', claimed: 'Marked as yours', owned_by_other: 'Marked as someone else’s', flagged: 'Noted: Xaviour got this wrong', endorsed: 'Noted: Xaviour got this right', authorship_confirmed: 'Confirmed: you wrote it', authorship_denied: 'Confirmed: you didn’t write it', live_resolved: 'Resolved', deferred: 'Back tomorrow', executed: 'Sent, and confirmed by the mail provider', already_executed: 'Already sent', resolved_confirmed: 'Confirmed settled', marked_read: 'Marked as read', reopened: 'Reopened', confirmed_sent: 'Recorded as sent', confirmed_not_sent: 'Recorded as not sent', dismissed: 'Closed', edited: 'Your edit is saved' };
const ACTION_PAST = { acknowledge: 'Closed', defer: 'Put off until later', confirm_settled: 'Confirmed settled', still_open: 'Reopened', mark_read: 'Marked as read', this_is_mine: 'Marked as yours', not_mine: 'Marked as not yours', someone_else_owns: 'Marked as someone else’s', already_handled: 'Marked as already handled', not_important: 'Marked as not important', xaviour_got_this_wrong: 'Told Xaviour it got this wrong', reply: 'Reply' };
const SEND_STATUS = { executed: 'Sent · confirmed by Gmail', unknown: 'Outcome unknown · check Sent', failed: 'Not sent', authorized: 'Approved · not sent yet', draft_created: 'Draft created · not sent yet', sending: 'Sending' };
/* How a send was settled: Gmail confirmed it (live, or later from Gmail's evidence) vs the user's own word. */
const sendStatus = e => e.reason === 'USER_CHECKED_SENT' ? 'Sent · on your word (you checked Sent)' : e.reason === 'GMAIL_VERIFIED_SENT' ? 'Sent · found in Gmail Sent' : SEND_STATUS[e.status] || e.status;
const REFUSED = {
  STALE_VERSION: 'This changed since you opened it. It has been refreshed.', READ_FIRST: 'Read the message first.', NOT_OFFERED: 'That isn’t available for this one any more.',
  CANNOT_DEFER_UNRESOLVED: 'This can’t wait until an earlier send is resolved.', CANNOT_DISMISS_UNRESOLVED: 'This can’t close until an earlier send is resolved.', SOURCE_NOT_FRESH: 'Gmail isn’t current yet. Try again in a moment.',
  SEND_NOT_CONNECTED: 'Your mailbox isn’t connected.', SENDS_DISABLED: 'Sending is switched off for this account. Nothing was sent.', SEND_IN_PROGRESS: 'A send is already in progress.', DAILY_LIMIT: 'You’ve reached today’s sending limit. Nothing was sent; try again tomorrow.',
  ALREADY_RESOLVED: 'Already resolved.', NOTHING_UNRESOLVED: 'Nothing to resolve.', NOTHING_TO_DO: 'Nothing to confirm.', ENGINE_RECORD_SENT: 'Gmail records this as sent.', GMAIL_SHOWS_SENT: 'Gmail shows this was sent, so it is kept as sent and never sent again.', GMAIL_UNAVAILABLE: 'Gmail couldn’t be checked, so nothing changed. Try again in a moment.', GMAIL_UNCONFIRMED: 'Gmail can’t confirm either way yet, so it stays unresolved and nothing will be sent. Check again later.',
  STALE_PROPOSAL: 'The reply changed. Review it again.', STALE_CONTEXT: 'New mail arrived. Review the reply again.', CONTENT_MISMATCH: 'The text changed. Review it again.',
  NOT_FULLY_UNDERSTOOD: 'Xaviour hasn’t fully understood this yet, so it won’t send.', PRIOR_SEND_UNRESOLVED: 'An earlier send isn’t resolved yet.', EVENTS_PENDING: 'New mail is still being read. Try again in a moment.',
  EXECUTION_OUTCOME_UNKNOWN: 'Gmail didn’t confirm. Check Sent before trying again; nothing is retried.', SEND_NOT_DURABLE: 'Sending isn’t available here.',
  RECIPIENT: 'One recipient isn’t known to Xaviour any more.', RECIPIENT_ADDRESS_UNKNOWN: 'Xaviour has no address for one recipient. Add it.', MARKUP: 'Plain text only: remove the markup.',
  CONTROL_CHARACTERS: 'The text has characters Gmail won’t accept.', SUBJECT_LINE_BREAK: 'The subject can’t contain a line break.',
  STALE_CONTENT: 'What you confirmed isn’t what is in the draft. Review again.', STALE_REVISION: 'The draft changed after you reviewed it. Review again.', REVIEW_INCOMPLETE: 'The review is incomplete. Review again.',
  CONFIRMATION_REFUSED: 'The confirmation wasn’t accepted.', SITUATION_MERGED: 'This was merged into another item.', SEND_OUTCOME_UNRESOLVED: 'An earlier send isn’t resolved yet.', UNTIL: 'That date isn’t allowed.',
  DRAFT_REFERENCE_MISSING: 'Gmail didn’t return the draft. Nothing was sent.', HANDLE: 'That message changed; reopen this item.', GONE: 'Gmail no longer has that message.', NOT_A_MESSAGE: 'That item isn’t an email.'
};
const refusal = r => {
  if (r.status === 0) return 'Xaviour couldn’t be reached. Try again.';
  if (r.status === 401) return 'Your session ended. Sign in again.';
  if (r.status === 409 && r.body?.reconnectRequired) return 'Your mailbox isn’t connected. Reconnect Gmail.';
  if (r.status === 503 && r.body?.error) return String(r.body.error);
  if (r.status === 404 && !(r.body?.reasons || []).some(c => REFUSED[c])) return 'That isn’t available here.';
  const code = (r.body?.reasons || []).find(c => REFUSED[c]) || r.body?.reasons?.[0];
  return REFUSED[code] || `Not done${code ? ` (${words(code)})` : ''}. Nothing changed.`;
};
const COMPOSE_ERR = { no_model: 'The model isn’t available right now; your words are kept.', budget: 'Today’s model budget is used up; your words are kept.', unsafe_output: 'Xaviour couldn’t shape that safely (it would have added links, numbers or names). Edit your words and try again.', failed: 'The model didn’t answer in time. Try again.', invalid_request: 'Add who it’s for and a few words.', model_unavailable: 'The model isn’t connected here; your words are kept.' };

/* ── projection → what V4 renders ── */
/* One badge, from facts only: live now, a confirmed deadline, not fully understood, or held by Guardian. */
function badge(c) {
  if (c.liveNow) return { tone: 'time', text: `Live · until ${time(c.liveNow.until || c.liveNow.expiresAt)}` };
  if (c.dueAt) { const d = Math.round((Date.parse(c.dueAt) - Date.now()) / 864e5); return { tone: d <= 1 ? 'time' : '', text: d < 0 ? `Was due ${day(c.dueAt)}` : d === 0 ? 'Due today' : `Due ${day(c.dueAt)}` }; }
  if (c.attentionLevel === 'NOT_FULLY_UNDERSTOOD') return { tone: 'unsure', text: 'Not fully understood' };
  if (c.preparedAction?.guardian?.verdict === 'BLOCK') return { tone: 'risk', text: 'Held by Guardian' };
  return null;
}
const all = c => [c.primaryAction, ...(c.secondaryActions || [])].filter(Boolean);
/* Actions that post a decision (never invented). `review` / `see_context` open the workspace instead. */
const offered = c => all(c).filter(a => a.via === 'decision');
const canApprove = c => !!c.preparedAction && all(c).some(a => a.action === 'review');
const isPerson = c => c.party && c.party.kind === 'person';
/* People the composer can address by reference: the card parties and the people you wait on (never typed names). */
function people(cards) {
  const seen = new Map();
  for (const c of cards) {
    if (c.party?.ref && c.party.kind === 'person' && !seen.has(c.party.ref)) seen.set(c.party.ref, { ref: c.party.ref, name: c.party.display, label: c.relationshipLabel || '', initials: c.party.initials || '' });
    if (c.waiting?.ref && !seen.has(c.waiting.ref)) seen.set(c.waiting.ref, { ref: c.waiting.ref, name: c.waiting.on, label: 'You are waiting on them', initials: (c.waiting.on || '?').slice(0, 2).toUpperCase() });
  }
  return [...seen.values()];
}

window.V4API = { API, call, words, day, time, when, EVIDENCE, STATUS, OPEN, SAID, ACTION_PAST, SEND_STATUS, sendStatus, REFUSED, refusal, COMPOSE_ERR, badge, all, offered, canApprove, isPerson, people };
})();
