/*
  Xaviour "Brief" page core (release 100, v12 parity). Pilot owner only. This file holds the shared state S, the helpers,
  the letter, the island, the day drawer, the Ask sheet (ask and write modes), the theme, page transitions, render/go and
  the click/key handlers. It builds the two page modules with the helpers X and merges what they return:
    brief-focus.js  window.BriefFocus(X) → { views: {focus, wait}, acts, enter }        one card at a time, compose
    brief-reader.js window.BriefReader(X) → { frame, line, load, get, acts }           the email reader (X.reader), shared by Focus, Waiting and People
    brief-views.js  window.BriefViews(X) → { views: {waiting, people, person, handled, hist, settings}, acts, enter }
    brief-tidy.js   window.BriefTidy(X)  → { views: {tidy}, acts, enter }                 Tidy: Clean up and Unsubscribe
  Data used here (existing routes, same-origin, session cookie, through V4API.call):
    GET  /api/vnext/situations                 cards + header (island items in header.liveNow)
    POST /api/vnext/situations/:id/decision    {action, version}       the card's own offered actions (resolve_live = island ✕)
    POST /api/vnext/situations/:id/correction  {correction, version}   "Not relevant" = not_important (teaches memory)
    POST /api/vnext/situations/:id/code        {version}               code on tap (island sign-in codes)
    GET  /api/vnext/day                        today and tomorrow (the letter's day sentence and the drawer), read once
    GET  /api/vnext/people                     who the owner writes to (the write sheet's people)
    POST /api/vnext/names {situationIds}       human sender names (From headers read on demand, memory only)
    POST /api/vnext/ask                        Ask Xaviour (the orb)          POST /api/vnext/sync   check Gmail now
  Sentences: templates over the Brief reading's closed codes (card.brief); a card with no reading uses the engine's own
  title and recommendation. Nothing here is a model's wording, and nothing on this page can send mail.
*/
(() => {
const $ = (s) => document.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = { asked: {}, view: 'brief', at: null, cards: [], header: null, err: null, loading: true, noted: false, isl: false, sel: null, code: {}, day: null, dayOpen: false, done: {}, ask: null, names: {}, people: null, replyEdit: {}, saving: null, doneList: [], unreadOpen: false, fresh: null, theme: 'auto' };

// Every request goes through V4's binding (v4-api.js): same-origin JSON, a timeout, a status; never throws.
const call = (method, url, body) => window.V4API.call(method, url, body);
// Release 102: the owner's own word on a card (Done, Not relevant, Already handled, Not now) is sent again once when
// a background sync moved the card's version meanwhile, or the network dropped: closing twice is harmless, and losing
// the tap brought cards back after a refresh. Never when the card got new mail since it was shown (review of 102):
// then the refusal stands and the page shows the card again, so nothing unread is closed unseen.
const userWord = (verb, b) => (verb === 'decision' && ((b?.action === 'acknowledge' && b?.close) || b?.action === 'defer')) || (verb === 'correction' && ['not_important', 'already_handled'].includes(b?.correction));
const post = async (id, verb, body) => {
  const url = `/api/vnext/situations/${encodeURIComponent(id)}/${verb}`;
  const seen = S.cards.find((c) => c.situationId === id)?.activity;
  let r = await call('POST', url, body);
  if (!userWord(verb, body)) return r;
  if (r.status === 409 && (r.body?.reasons || []).includes('STALE_VERSION') && Number.isFinite(r.body?.currentVersion)) {
    const now = (await call('GET', `/api/vnext/situations/${encodeURIComponent(id)}`)).body?.situation?.activity;
    if (seen && now && now.messages === seen.messages && now.latestAt === seen.latestAt) r = await call('POST', url, { ...body, version: r.body.currentVersion });
  } else if (r.status === 0) r = await call('POST', url, body);
  return r;
};

/* ── Which part of the Brief a card belongs to (owner-approved plan, item C) ──
   "Needs you" counts only cards the Brief reading judged needs_owner; "check this" stays apart; a card the reading has
   not reached yet sits in its own group ("not read yet"), never in the headline, whatever the old engine said of it.
   "Likely settled" = the engine's own settle codes, or a later confirmation from the same organisation in another
   thread (card.brief.likely, src/brief/likelySettled.ts) that the owner has not answered "Still open" to. */
const SETTLE = new Set(['CONFIRM_NOTICE_SETTLED', 'CONFIRM_SUGGESTED']);
const FROM_LEVEL = { NEEDS_YOU: 'needs_owner', NOT_FULLY_UNDERSTOOD: 'check', MUST_KNOW: 'worth_knowing', WATCHING: 'waiting', QUIET: 'noise' };
const tierOf = (c) => (c.brief ? c.brief.tier : FROM_LEVEL[c.attentionLevel] || 'noise');
// Lapse: once its date has passed, a chance (an invitation, an event, a booking, a delivery) is over and moves to
// "quietly noted". A bill or a legal notice never lapses (a passed date makes it overdue), and a card without a Brief
// reading never lapses here (its kind is unknown); the backfill gives the old backlog a reading first.
const LAPSES = new Set(['invitation', 'appointment_or_event', 'booking_or_travel', 'delivery']);
const today = () => new Date().toISOString().slice(0, 10);
const lapsed = (c) => { const b = c.brief; if (!b || b.memory === 'held_by_floor') return false; const d = String(b.deadline || c.dueAt || '').slice(0, 10); return Boolean(d) && d < today() && (LAPSES.has(b.kind) || b.consequence === 'missed_opportunity_only'); };
// "Still open" on a cross-card suggestion is remembered in this browser (a per-viewer convenience; the card is unchanged).
const STILL = 'xv.stillOpen';
const stillOpen = () => { try { return new Set(JSON.parse(localStorage.getItem(STILL) || '[]')); } catch { return new Set(); } };
const keepOpen = (key, on = true) => { try { const s = stillOpen(); if (on) s.add(key); else s.delete(key); localStorage.setItem(STILL, JSON.stringify([...s].slice(-200))); } catch { /* private mode: it asks again */ } };
const likelyKey = (c) => `${c.situationId}|${c.brief?.likely?.eventId}`;
// "Yes" needs the card's own "Xaviour got this right" (offered on 25 of 25 shown cards, 17 Nov); "No" is "Not relevant"
// where offered, else Done's close (closer), so both answers are durable.
const isUnsure = (c) => c.brief?.confidence === 'guess' && ['needs_owner', 'check'].includes(c.brief.tier) && !lapsed(c) && !S.asked?.[c.situationId]
  && (c.correctionOptions || []).some((o) => o.correction === 'xaviour_got_this_right');
const parts = () => {
  // A card the server has closed (Done, Not relevant, Already handled: candidateSection HANDLED) is never in the letter,
  // whatever its reading said. It was: Ryanair and both "API key" cards came back under "Needs you" after Done (18 Nov).
  const cards = S.cards.filter((c) => !S.done[c.situationId] && c.candidateSection !== 'HANDLED'), still = stillOpen();
  const isLikely = (c) => SETTLE.has(c.reasonCode) || (c.brief?.likely && !still.has(likelyKey(c)));
  // Release 110: when the owner sent the newest email in a thread (c.ownerRepliedLast, from Gmail's Sent label), the
  // ball is with the other side: the card is Waiting, whatever the reading of their earlier message said. It was not:
  // an answered AWS thread stayed under "Needs you" (19 Nov). A new message from them brings it back.
  // Only a card that would otherwise ask for the owner moves: a quiet thread that ended on the owner's "Thanks!" was in
  // no list before and stays in none (review of 110: Waiting must not fill with finished conversations).
  const asks = (c) => ['needs_owner', 'check'].includes(c.brief ? c.brief.tier : FROM_LEVEL[c.attentionLevel]);
  const replied = (c) => c.ownerRepliedLast === true && !c.promise && asks(c);
  const open = cards.filter((c) => !replied(c));
  const likely = open.filter(isLikely), rest = open.filter((c) => !isLikely(c));
  const inWaiting = (c) => c.section === 'Waiting' || c.waiting || replied(c);
  // Release 114: a "never wait" person's card (card.vip) comes first, then the due date as before.
  const vipFirst = (a, b) => (b.vip ? 1 : 0) - (a.vip ? 1 : 0), byDue = (a, b) => vipFirst(a, b) || (a.dueAt || '9999').localeCompare(b.dueAt || '9999');
  // Release 103 (v12 "I was not sure about N"): a card the reading only GUESSED needs the owner is asked about, not
  // counted as "needs you"; both answers are the card's own corrections, so the answer is durable (journal + memory).
  const unsure = rest.filter(isUnsure);
  const sure = rest.filter((c) => !unsure.includes(c));
  return {
    needs: sure.filter((c) => c.brief?.tier === 'needs_owner' && !lapsed(c)).sort(byDue),
    check: sure.filter((c) => c.brief?.tier === 'check' && !lapsed(c)).sort(vipFirst),
    unsure,
    unread: rest.filter((c) => !c.brief && !inWaiting(c) && ['needs_owner', 'check'].includes(FROM_LEVEL[c.attentionLevel])).sort(byDue),
    noted: rest.filter((c) => tierOf(c) === 'worth_knowing' || (c.brief && ['needs_owner', 'check'].includes(c.brief.tier) && lapsed(c))),
    waiting: cards.filter(inWaiting),
    likely, read: cards.filter((c) => c.brief).length, all: cards.length,
  };
};

/* ── Template sentences over closed codes, in the v12 voice ── */
const KIND = { payment_or_invoice: 'a payment', subscription_or_renewal: 'a subscription', booking_or_travel: 'a booking', delivery: 'a delivery', appointment_or_event: 'an appointment', identity_or_verification: 'an identity check', security_alert: 'a security alert', statement_or_document: 'a document', circular_or_notice: 'a notice', invitation: 'an invitation', message_from_a_person: 'a message', marketing: 'an offer', other: 'something' };
const TAIL = { service_or_access_loss: 'Otherwise access stops.', financial_or_legal: 'Otherwise there is a cost.', a_person_is_waiting: 'Someone is waiting on you.', missed_opportunity_only: 'Otherwise the chance passes.', none: '' };
const day = (iso) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const hm = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const dateOf = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const span = (h) => h < 1 ? 'within the hour' : h < 36 ? `in about ${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'}` : `in about ${Math.round(h / 24)} days`;
/* Human names: the From header's display name (POST /api/vnext/names, on demand), else the person's own name, else a
   cleaned domain ("service.ryanairemail.com" → "Ryanair"), the same rule as the server's fallback. */
const SLD = new Set(['co', 'com', 'org', 'net', 'gov', 'ac', 'edu']);
function domainName(d) {
  const l = String(d || '').toLowerCase().split('@').pop().split('.').filter(Boolean); if (l.length < 2) return d || 'Someone';
  let core = l[l.length - 1 - (l.length >= 3 && SLD.has(l[l.length - 2]) ? 2 : 1)] || l[0];
  if (core.length > 6) core = core.replace(/(e?mail|news|notify|notifications|info|marketing|comms)$/i, '');
  return core.replace(/[-_]+/g, ' ').replace(/\b\w/g, (x) => x.toUpperCase());
}
const nameOf = (c) => S.names[c.situationId] || (c.party?.kind === 'person' || !/\./.test(c.party?.display || '') ? c.party?.display : domainName(c.party?.display)) || 'Someone';
// One clause per card, written to sit in a sentence ("Ryanair is waiting on a payment, due Mon 16 Nov"); the headline is
// the same clause. Fixed templates over the reading's codes, never a model's wording.
function clause(c) {
  const who = nameOf(c), b = c.brief;
  if (!b) return `${who} wrote about “${c.title}”`;
  const k = KIND[b.kind] || 'something', due = b.deadline ? `, due ${day(b.deadline)}` : c.dueAt ? `, due ${day(c.dueAt)}` : '';
  if (b.tier === 'check') return `${who} sent ${k} you can only read after signing in`;
  if (b.action === 'pay') return b.kind === 'subscription_or_renewal' ? `your ${who} subscription needs paying${due}` : `${who} is waiting on a payment${due}`;
  if (b.action === 'respond_or_act') {
    if (b.kind === 'invitation') return `${who} invited you and needs your answer${b.timelyMoment ? `, for ${day(b.timelyMoment)}` : due}`;
    if (b.kind === 'message_from_a_person') return `${who} is waiting on your reply${due}`;
    if (b.kind === 'identity_or_verification') return `${who} needs you to confirm your details${due}`;
    if (b.kind === 'security_alert') return `${who} sent a security alert to check${due}`;
    return `${who} needs a step from you on ${k}${due}`;
  }
  if (b.action === 'verify_or_decide') return `${who} sent ${k} worth a look${due}`;
  return `${who} sent ${k}`;
}
function sentence(c) {
  const b = c.brief;
  if (!b) return { lead: `${nameOf(c)}: ${c.title.replace(/\.$/, '')}.`, tail: c.recommendation?.move || '' };
  return { lead: `${cap(clause(c))}.`, tail: b.tier === 'check' ? 'Worth one look.' : TAIL[b.consequence] || '' };
}
const num = (n) => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][n] ?? String(n);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
// The owner's name, when the header carries it (a greeting and the settings initial); never guessed.
const owner = () => S.header?.owner || { name: S.header?.ownerName, email: S.header?.ownerEmail };
const firstName = () => String(owner().name || '').trim().split(/\s+/)[0] || '';

/* ── Brief: a letter for what is left, in the shape of the approved v12 (app.js brief()) ──
   Greeting; the honest count; each top thing as its own sentence (it opens its card) with its template tail; then, each
   only when there is something to say: what to check, likely settled (Settled / Still open, then the answer with Undo),
   not read yet, quietly noted, waiting and the day; Begin; the signature; what was done today (with Undo). */
const TOP = 5;
function linkList(cards) {
  const lines = [], byLead = new Map();
  for (const c of cards) { const k = clause(c); const e = byLead.get(k); if (e) e.n++; else { const n = { c, k, n: 1 }; byLead.set(k, n); lines.push(n); } }
  return lines;
}
const link = (e, first = false) => `<a href="#" class="thing" data-act="open" data-id="${esc(e.c.situationId)}">${esc(first ? cap(e.k) : e.k)}${e.n > 1 ? ` (${num(e.n)} of these)` : ''}</a>`;
// One sentence per thing, as v12: the lead opens its card, the tail says what happens if it waits.
const things = (ls) => ls.map((e) => { const s = sentence(e.c), lead = e.n > 1 ? s.lead.replace(/\.$/, ` (${num(e.n)} of these).`) : s.lead;
  return `<a href="#" class="thing" data-act="open" data-id="${esc(e.c.situationId)}">${esc(lead)}</a>${s.tail ? ` <span class="dim">${esc(s.tail)}</span>` : ''}`; }).join(' ');
const unfold = (cards, why) => `<div class="unfold">${cards.slice(0, 30).map((c) => `<div class="line tap" data-act="open" data-id="${esc(c.situationId)}" role="button" tabindex="0"><div>${esc(c.title)}<small>${esc(nameOf(c))}${why(c)}</small></div><span class="dim">›</span></div>`).join('')}</div>`;
// Likely-settled answers given this page view: who, and whether it was kept open; each line offers Undo (v12's resolved note).
const ANS = new Map();
const answered = () => [...ANS].map(([id, a]) => `<p class="calfoot">${esc(a.who)}: ${a.kept ? 'kept open, it stays in your Brief' : 'settled, confirmed by you'}.${a.undo ? ` <a href="#" class="inline" data-act="likelyundo" data-id="${esc(id)}">Undo</a>` : ''}</p>`).join('');
/** The day in one sentence, from GET /api/vnext/day (read once at start): the meetings, and whether any two clash. */
function daySay() {
  const d = S.day, open = (t) => `<a href="#" class="inline" data-act="day">${t}</a>`;
  if (!d || d.error) return `${open('Your day')} is in the drawer on the left.`;
  const ev = (d.today || []).filter((e) => !e.allDay).sort((a, b) => a.start.localeCompare(b.start)), n = ev.length;
  if (!n) return `${open('Nothing in your calendar today')}.`;
  const named = ev.slice(0, 3).map((e) => `${esc(e.title)} at ${esc(hm(e.start))}`), list = named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}` : named[0];
  let clash = null, end = Date.parse(ev[0].end), by = ev[0];
  for (const e of ev.slice(1)) { if (!clash && Date.parse(e.start) < end) clash = [by, e]; if (Date.parse(e.end) > end) { end = Date.parse(e.end); by = e; } }
  const tail = n === 1 ? '' : clash ? ` ${esc(clash[0].title)} and ${esc(clash[1].title)} overlap.` : ' Nothing clashes.';
  return `${open(`${cap(num(n))} meeting${n === 1 ? '' : 's'} today`)}: ${list}${n > 3 ? `, and ${num(n - 3)} more` : ''}.${tail}`;
}
/* ── Release 112: the user's agreement before the Brief reads their mail with a model (since 6 Dec 2026: Claude on
   Amazon Bedrock in AWS Europe; before that Anthropic's API. Same agreement, same version: the owner's decision) ──
   The server says whether it is still needed (header.consent, GET /api/vnext/consent). Until the user agrees, no email
   of theirs is sent there and the letter is not written; Waiting, People, Tidy and Settings work as usual. The wording
   is the Privacy Notice's own, in short; nothing here is model text. POST /api/vnext/consent {accept} records it. */
const NOTICE_URL = 'https://xaviour.ai/privacy';
function consentView() {
  const busy = S.consenting ? ' disabled' : '';
  return `<article class="col letter consent rise"><p class="date">Welcome to Xaviour</p><h1>Before we write your first Brief</h1><p class="say">Xaviour reads your incoming emails with Anthropic’s Claude, run on Amazon Bedrock in Europe, to spot what needs a decision and clear the noise.</p>
    <ul class="agree"><li><b>Names and addresses masked.</b> Before an email’s subject, text and date go to the model (Amazon Bedrock, AWS servers in the EU), Xaviour replaces the names and addresses it recognises. It is not complete anonymisation: a name written in the text can still get through.</li>
    <li><b>Nothing stored or trained on.</b> Xaviour keeps only the result, what kind of email it is and whether it needs you, never the text. Amazon Bedrock does not store it, train on it, or share it with Anthropic.</li>
    <li><b>You stay in control.</b> Nothing is sent or moved without your tap, and you can withdraw this agreement in Settings at any time.</li></ul>
    <div class="go"><button class="primary" data-act="consentyes"${busy}>${S.consenting ? 'One moment…' : 'I agree, write my Brief'}</button><button class="pill" data-act="consentlater"${busy}>Not now</button></div>
    <p class="calfoot">Read the full <a class="inline" href="${NOTICE_URL}" target="_blank" rel="noopener noreferrer">Privacy Notice ↗</a></p></article>`;
}
async function consent(accept) {
  if (S.consenting) return;
  S.consenting = true; render(true);
  const r = await call('POST', '/api/vnext/consent', { accept });
  S.consenting = false;
  if (!r.ok) { whisper(r.body?.reasons?.includes('PILOT_ACCOUNT') ? 'This is the founder’s own account: its reading is part of the pilot.' : 'That did not go through. Try again in a moment.'); render(true); return; }
  if (S.header) S.header.consent = accept;
  whisper(accept ? 'Thank you. Xaviour is reading your mail for your first Brief.' : 'Withdrawn. The Brief’s reading stops within a few minutes.');
  if (accept) call('POST', '/api/vnext/sync', {});   // start reading now rather than at the next background run
  render(true); load();
}
/* Release 113: a new user's first Brief. The server says where it stands (header.onboarding: first | rest | done);
   the page says it calmly, re-reads by itself while the reading goes on, and says once when it is finished. */
let obTimer = null, obPolls = 0;
function follow() {
  clearTimeout(obTimer);
  const o = S.header?.onboarding;
  if (!o || o.phase === 'done' || document.hidden || obPolls >= 90) return;
  obTimer = setTimeout(() => { obPolls++; load(); }, o.phase === 'first' || S.header.sync?.state === 'checking' ? 4000 : 60000);
}
function onboardLine() {
  const o = S.header?.onboarding;
  if (!o) return '';
  if (o.phase === 'done') return '<p class="say note" role="status">Xaviour has finished organizing your inbox. <button class="pill" data-act="obseen">Got it</button></p>';
  if (o.phase === 'first') return '<p class="say dim" role="status">Xaviour is reading your newest mail now. Your first cards appear here in about a minute.</p>';
  return `<p class="say dim" role="status">Organizing the rest of your inbox in the background — start with these${o.read >= 25 ? ' 25' : ''} and check back later.</p>`;
}
function brief() {
  if (S.loading) return '<div class="col letter"><p class="say dim">Reading your mail…</p></div>';
  if (S.err) return `<div class="col letter"><h1>Xaviour couldn’t read your brief.</h1><p class="say dim">${esc(S.err)} <a href="#" class="inline" data-act="reload">Try again</a></p></div>`;
  if (S.header?.consent === false) return consentView();
  const p = parts(), h = new Date().getHours(), date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const hello = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening', who = firstName();
  const lines = linkList(p.needs), first = lines.slice(0, TOP), covered = first.reduce((t, e) => t + e.n, 0), rest = p.needs.length - covered;
  const n = p.needs.length, togo = ORDER().length, started = S.doneList.length > 0;
  const intro = !n ? (p.check.length || p.unread.length ? 'Nothing the Brief has read needs you right now.' : 'Nothing needs you right now.') : `${cap(num(n))} thing${n === 1 ? ' needs' : 's need'} you today${rest > 0 ? ', starting with the most urgent' : ''}.`;
  const check = p.check.length ? `<p class="say">${p.check.length === 1 ? 'One more is' : `${cap(num(p.check.length))} more are`} worth one look: ${linkList(p.check).slice(0, 3).map((e) => link(e)).join(', and ')}.</p>` : '';
  const likely = p.likely.filter((c) => !ANS.has(c.situationId)).map((c) => {
    const l = c.brief?.likely;
    if (!l) return `<p class="say dim note">Likely settled: ${esc(c.reason || c.title)} <button class="pill" data-act="decide" data-id="${esc(c.situationId)}" data-a="confirm_settled">Settled</button><button class="pill" data-act="decide" data-id="${esc(c.situationId)}" data-a="still_open">Still open</button></p>`;
    return `<p class="say note">Likely settled: ${esc(nameOf(c))} asked about “${esc(c.title)}”; on ${esc(day(l.at))} they sent “${esc(l.title)}”. No reference ties the two, so it is your call. <button class="pill" data-act="xsettled" data-id="${esc(c.situationId)}">Settled</button><button class="pill" data-act="xopen" data-id="${esc(c.situationId)}">Still open</button></p>`;
  }).join('') + answered();
  const unread = p.unread.length ? `<p class="say dim"><a href="#" class="inline" data-act="unread">${cap(num(p.unread.length))} older ${p.unread.length === 1 ? 'card has' : 'cards have'} not been read by the Brief yet</a>; Xaviour is reading them in the background.</p>${S.unreadOpen ? unfold(p.unread, () => ' · the old engine’s judgement, not read yet') : ''}` : '';
  // Release 101: the phrase opens Tidy in one tap; the list still unfolds here on its own link.
  const noted = p.noted.length ? `<p class="say dim"><a href="#" class="inline" data-act="go" data-v="tidy">${cap(num(p.noted.length))} more ${p.noted.length === 1 ? 'is' : 'are'} quietly noted</a>: nothing to do. <a href="#" class="inline" data-act="noted">${S.noted ? 'Hide the list' : 'Show them here'}</a>.</p>${S.noted ? unfold(p.noted, (c) => `${c.brief?.routine ? ' · a routine notice, nothing due in two weeks' : ''}${c.brief?.memory === 'moved' ? ' · moved here by your memory' : ''}${lapsed(c) ? ' · its date has passed' : ''}`) : ''}` : '';
  const late = p.waiting.filter(isLate);
  const waiting = p.waiting.length ? `<a href="#" class="inline" data-act="go" data-v="waiting">${cap(num(p.waiting.length))} ${p.waiting.length === 1 ? 'thing waits' : 'things wait'} on other people</a>${late.length ? `; ${num(late.length)} ${late.length === 1 ? 'is' : 'are'} due a follow-up, and Xaviour can write it` : ''}. ` : '';
  const part = h < 12 ? 'this morning' : h < 18 ? 'this afternoon' : 'this evening';
  const done = S.doneList.length ? `<section class="donebox"><h2 class="sec">Done ${part}</h2>${TU.followLine?.() || ''}${S.doneList.slice(0, 12).map((d) => `<div class="doneline"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><div>${esc(d.lead)}<small>${esc(d.how)}</small></div>${d.undo ? `<button class="soft" data-act="undo" data-id="${esc(d.id)}">Undo</button>` : ''}</div>`).join('')}</section>` : '';
  const coverage = `<p class="calfoot">${p.read} of ${p.all} cards are read by the new Brief reading.</p>`;
  if (!togo) {
    const w = p.waiting.length, watch = w ? `Xaviour is watching ${num(w)} thing${w === 1 ? '' : 's'} that wait${w === 1 ? 's' : ''} on other people, and will put anything that changes in your Brief.` : 'Nothing is waiting on anyone either.';
    return `<article class="col letter end rise"><svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10.5"/><path d="M7.5 12.5l3 3 6-6.5"/></svg>
    <h1>That’s everything.</h1><p class="say dim">${watch} <a href="#" class="inline" data-act="go" data-v="handled">Handled</a> has what was done.</p>${onboardLine()}${TU.line?.() || ''}${likely}${noted}
    <p class="say dim">${daySay()}</p>${TIDY_LINE}<p class="sign"><canvas class="orbc" data-still aria-hidden="true"></canvas>Xaviour · ${esc(date)}</p>${done}${coverage}</article>`;
  }
  return `<article class="col letter rise"><p class="date">${esc(date)}</p><h1>${hello}${who ? `, ${esc(who)}` : ''}.</h1>
    <p class="say">${intro} <a href="#" class="inline" data-act="go" data-v="handled">See what was handled</a>.</p>${TU.line?.() || ''}${n ?`<p class="say">${things(first)}</p>` : ''}${rest > 0 ? `<p class="more dim">Plus ${num(rest)} more when you press Begin.</p>` : ''}
    ${onboardLine()}${check}${unsureLine(p)}${likely}${unread}${noted}
    <p class="say dim">${waiting}${daySay()}</p>${TIDY_LINE}
    <button class="begin" data-act="begin">${started ? `Continue <span>${num(togo)} left</span>` : 'Begin'}</button>
    <p class="sign"><canvas class="orbc" data-still aria-hidden="true"></canvas>Xaviour</p>${done}${coverage}</article>`;
}

// Release 103 (v12): the owner's twenty seconds that teach Xaviour, one question at a time (brief-views.js "unsure").
const unsureLine = (p) => p.unsure.length ? `<p class="say dim">I was not sure about ${num(p.unsure.length)}. <a href="#" class="inline strong" data-act="go" data-v="unsure">${p.unsure.length === 1 ? 'One answer' : 'Twenty seconds'} from you teaches me.</a></p>` : '';
// Release 102: Tidy is one tap from the letter as well as the top bar (it is no longer only behind Handled).
const TIDY_LINE = '<p class="say dim"><a href="#" class="inline" data-act="go" data-v="tidy">Tidy your inbox</a>: newsletters to unsubscribe from and old mail to archive, one tap each.</p>';

/* ── One thing at a time: every card offers Done, Not relevant and Not now ──
   The page never invents an action: each button resolves to one the server offers for this card's state (the decision
   endpoint checks it again). Done = the card's own closing action or the "already handled" correction; a card with
   neither is closed on the user's word (acknowledge + close). Not relevant = the "not important" correction, which teaches
   a memory rule, else it closes like Done. Not now = the card's "Later" when offered, else just the next card.
   A card on hold for a send whose outcome is unknown keeps only its own answers ("I checked Sent ..."). */
// resolve_live is NOT a closer: it only clears the island item and leaves the card open (handler.ts resolveLive), so Done
// on a live card uses acknowledge/confirm_settled, else already_handled, else acknowledge+close (which clears the item too).
// It stays in COVERED so it never shows as an extra pill on the card (the island ✕ is where it lives).
const CLOSING = new Set(['acknowledge', 'confirm_settled']);
const COVERED = new Set([...CLOSING, 'resolve_live', 'mark_read', 'defer']);
const actsOf = (c) => [c.primaryAction, ...(c.secondaryActions || [])].filter((a) => a && a.via === 'decision');
const corrOf = (c, k) => (c.correctionOptions || []).some((o) => o.correction === k);
const heldOf = (c) => actsOf(c).some((a) => a.action === 'checked_sent' || a.action === 'checked_not_sent');
/** The request that closes this card, or null. `teach`: prefer the correction that teaches a memory rule. */
// Release 102: Done is always the Brief's own close (acknowledge + close). The engine's plain "acknowledge" only
// dismissed, and its replay after a rebuild could be refused, so Done sometimes came undone after a refresh.
// "Already paid / Confirmed" (release 107) closes exactly as Done does: the engine's "Already handled" correction is a
// plain dismiss, the weaker close that let Done come undone in release 101. No memory rule is made either: one would
// also hide a later failed-payment or overdue notice, which is new mail and brings the matter back.
function closer(c, teach) {
  // remember: true is the owner's explicit "remember this sender" (release 110): without it the server makes no rule.
  if (teach && corrOf(c, 'not_important')) return { verb: 'correction', body: { correction: 'not_important', remember: true }, taught: true };
  return { verb: 'decision', body: { action: 'acknowledge', close: true } };
}
/** Release 107: a bill, a renewal or a booking that asks to be paid, or has a later confirmation, can be "Already paid". */
const PAYABLE = new Set(['payment_or_invoice', 'subscription_or_renewal', 'booking_or_travel']);
const paidLabel = (c) => (PAYABLE.has(c.brief?.kind) && (c.brief?.likely || c.brief?.action === 'pay') ? (c.brief.kind === 'booking_or_travel' ? 'Confirmed' : 'Already paid') : null);
// Begin walks everything that may need the owner: needs, check, not read yet, then likely settled (still reachable, never lost).
const ORDER = () => { const p = parts(); return [...p.needs, ...p.check, ...p.unsure, ...p.unread, ...p.likely]; };

/* ── The island and the day drawer live in brief-island.js (release 103: split out at its own seam, brief.js had passed
   650 lines). These forward to it; until it is built they do nothing. ── */
let I = {};
const drawIsland = () => I.drawIsland?.(), dropIsland = (id) => I.dropIsland?.(id), drawDay = () => I.drawDay?.();
const liveItems = () => I.liveItems?.() || [], loadDay = () => I.loadDay?.();

/* ── The orb: the product's own engine, as in v12; one mood shared by the dock orb and the Ask orb ── */
const ORBS = {};
function mountOrbs() {
  if (typeof makeOrb !== 'function') return;
  const mk = (id, px, sparks) => { const c = $(id); if (!c) return null; const o = makeOrb(c, { particles: sparks }); c.style.width = c.style.height = px + 'px'; o.size(px, px, .24); return o; };
  ORBS.top = mk('#orbTop', 48, 0); ORBS.dock = mk('#orbDock', 60, 4);
  Object.values(ORBS).forEach((o) => o && o.frame());
  const lively = (sel, o) => { const el = $(sel); if (!el || !o) return; el.addEventListener('pointerenter', () => { o.setMood('listen'); o.hit(.6); }); el.addEventListener('pointerleave', () => o.setMood(S.ask && o === ORBS.dock ? 'listen' : 'idle')); };
  lively('.brand', ORBS.top); lively('.askbtn', ORBS.dock);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return; // reduced motion: one still frame each, no loop
  let n = 0; const loop = () => { n++; if (!document.hidden) for (const [k, o] of Object.entries(ORBS)) if (o && (k !== 'ask' || S.ask) && (k !== 'top' || n % 2 === 0)) o.frame(); requestAnimationFrame(loop); }; requestAnimationFrame(loop);
}
function mountAskOrb() { if (typeof makeOrb !== 'function') { ORBS.ask = null; return; } const c = $('#orbAsk'); const o = makeOrb(c, { particles: 10 }); c.style.width = c.style.height = '88px'; o.size(88, 88, .24); o.frame(); ORBS.ask = o; }
// Listening while the sheet is open, thinking while it works, speaking when it answers.
function orbMood(m, hit) { for (const k of ['ask', 'dock']) { const o = ORBS[k]; if (o) { o.setMood(m); if (hit) o.hit(hit); } } }
const stills = () => { if (typeof makeOrb !== 'function') return; document.querySelectorAll('#view canvas[data-still]').forEach((c) => { const o = makeOrb(c, { particles: 0 }); c.style.width = c.style.height = '36px'; o.size(36, 36, .3); o.frame(); }); };

/* ── Ask Xaviour and New message: one sheet over the page (v12 drawAsk/openAsk) ──
   Ask answers questions (POST /api/vnext/ask) and changes nothing. Write mode asks "Who is it for?" with the people the
   owner writes to most, then hands the words to Compose (F.newMessage), where the draft is shown before anything is saved. */
const peopleRows = () => (Array.isArray(S.people) ? S.people : S.people?.people || []);
const firstOf = (p) => String(p.name || '').trim().split(/\s+/)[0] || cap(String(p.address || '').split('@')[0].split(/[._+-]/)[0]) || 'Someone';
/** A person by address, full name or first name (case-insensitive), from GET /api/vnext/people. */
function findPerson(key) {
  const k = String(key || '').trim().toLowerCase().replace(/[,:.]$/, ''); if (!k) return null;
  const rows = peopleRows();
  return rows.find((p) => String(p.address || '').toLowerCase() === k) || rows.find((p) => String(p.name || '').toLowerCase() === k)
    || [...rows].sort((a, b) => (b.replies || 0) - (a.replies || 0)).find((p) => firstOf(p).toLowerCase() === k) || null;
}
/** One lateness rule for the dock dot, the letter's "due a follow-up" and the Waiting rows (v12 has one late flag):
    past twice the person's usual reply time when People knows them, else past the card's own follow-up date. */
function isLate(c) {
  const w = c?.waiting; if (!w) return false;
  const p = w.ref ? peopleRows().find((x) => x.ref === w.ref) : null;
  const due = p?.usualHours && w.since ? new Date(Date.parse(w.since) + 2 * p.usualHours * 3_600_000).toISOString() : w.followUpAt;
  return Boolean(due && due < new Date().toISOString());
}
let peopleP = null;
// People arriving redraws the page too: the dot and the letter's follow-up count depend on it (isLate).
const needPeople = () => { if (S.people || peopleP) return; peopleP = call('GET', '/api/vnext/people').then((r) => { S.people = r.ok ? r.body : { people: [], off: r.status === 404 }; peopleP = null; if (S.ask?.mode === 'write') drawAsk(); render(); }); };
const ctxCard = () => (S.view === 'focus' ? S.cards.find((c) => c.situationId === S.at) : null);
// Suggestions that fit where the owner is: questions only (Ask that takes actions is for later).
function hints(c) {
  if (c) return ['Why does this matter?', `Who is ${nameOf(c)}?`, 'What happened so far?'];
  if (['waiting', 'wait'].includes(S.view)) return ['Who is late answering me?', 'What do I owe people?'];
  if (['people', 'person'].includes(S.view)) return ['Who is waiting on me?', 'Who answers me fastest?'];
  return ['What needs me today?', 'Who is waiting on whom?', 'What did you handle for me?'];
}
function drawAsk() {
  const a = S.ask, box = $('#ask'); box.hidden = !a; if (!a) return;
  const c = ctxCard(), write = a.mode === 'write', to = write && a.to ? pickedOf(a) : null;
  $('#askAbout').textContent = write ? 'New message' : c ? String(c.title || sentence(c).lead).replace(/\.$/, '') : 'Your morning';
  let body;
  if (write) {
    const list = [...peopleRows()].sort((x, y) => (y.replies || 0) - (x.replies || 0)).slice(0, 6); if (to && !list.includes(to)) list.unshift(to);
    body = `<p class="aa">Who is it for?</p>${a.hint ? `<p class="dim">${esc(a.hint)}</p>` : ''}${!S.people ? '<p class="dim">Reading who you write to…</p>' : list.length ? `<div class="who">${list.map((p) => `<button class="pwho ${p === to ? 'on' : ''}" data-act="to" data-a="${esc(p.address)}"><span class="face sm">${esc(firstOf(p)[0].toUpperCase())}</span>${esc(firstOf(p))}</button>`).join('')}</div>` : '<p class="dim">Start with a name: “tell Laura …”.</p>'}`;
  } else if (!a.q) { const n = parts().needs.length; body = `<p class="aa">${esc(n ? `${cap(num(n))} thing${n === 1 ? ' needs' : 's need'} you.` : 'Nothing needs you right now.')} <span class="dim">Ask anything about your mail.</span></p>`; }
  else body = AG.body?.(a) ?? `<div class="aq">${esc(a.q)}</div>${a.wait ? '<div class="adots"><i></i><i></i><i></i></div>' : `<p class="aa">${esc(a.answer?.text || 'Xaviour could not answer that.')}</p>${(a.answer?.cards || []).map((x) => `<div class="arow"><div><b>${esc(x.title)}</b>${esc(x.line)}</div><button class="pill" data-act="askopen" data-id="${esc(x.situationId)}">Open</button></div>`).join('')}<small class="asrc">${esc(a.answer?.limitation || 'Nothing was changed.')}</small>`}`;
  $('#askBody').innerHTML = body;
  $('#askSug').innerHTML = write || a.g ? '' : hints(c).map((q) => `<button class="pill" data-act="askq" data-q="${esc(q)}">${esc(q)}</button>`).join('');
  $('#askInput').placeholder = write ? (a.hint || (to ? `What do you want to say to ${firstOf(to)}?` : 'Or just type: tell Laura I will be late on Saturday')) : c ? 'Ask about this' : 'Ask anything about your mail';
}
function openAsk(mode = 'ask', to = null) {
  S.ask = { mode, to }; if (ORBS.ask === undefined) mountAskOrb(); if (mode === 'write') needPeople();
  orbMood('listen', 1); drawAsk(); $('#askInput').value = ''; $('#askInput').focus();
}
function closeAsk() { S.ask = null; orbMood('idle'); drawAsk(); }
async function askQ(q) {
  q = String(q || '').trim(); if (!q || !S.ask) return;
  S.ask = { mode: 'ask', q, wait: true }; orbMood('think'); drawAsk(); $('#askInput').value = '';
  const r = await call('POST', '/api/vnext/ask', { question: q, space: 'brief', ...(S.view === 'focus' && S.at ? { situationId: S.at } : {}) });
  if (!S.ask || S.ask.q !== q) return;
  if (r.ok && r.body?.gmail && AG.take?.(q, r.body)) return;   // the answer is in Gmail: brief-ask.js shows the search and the reading
  S.ask = { mode: 'ask', q, answer: r.ok ? r.body : { text: 'That did not go through. Try again in a moment.', cards: [] } };
  orbMood('speak', .8); setTimeout(() => orbMood(S.ask ? 'listen' : 'idle'), 1600); drawAsk();
}
/** Write mode: a picked person (ref, else address), or "tell <Name> …" matched against People; then Compose drafts it. */
/** The person a sheet was opened for: from People, else (release 107: Reply to a sender People does not know) their
    address as typed, kept on the sheet so it shows as picked. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function pickedOf(a) {
  if (!a.to) return null;
  const p = findPerson(a.to); if (p) return p;
  if (!EMAIL.test(String(a.to))) return null;
  const address = String(a.to).toLowerCase();
  if (a.toP?.address !== address) a.toP = { address, name: cap(address.split('@')[0].split(/[._+-]/)[0]) };
  return a.toP;
}
function writeFrom(q) {
  const a = S.ask, m = q.match(/^(?:tell|write to|email|message)\s+(\S+)\s*(.*)$/i);
  let p = a.to ? pickedOf(a) : null, text = q;
  if (m) {
    const who = m[1].replace(/[,:.]$/, '');
    // A typed address is taken as is; a name is looked for in People, then among the people on the cards (by reference).
    const hit = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(who) ? { address: who.toLowerCase(), name: cap(who.split('@')[0].split(/[._+-]/)[0].toLowerCase()) } : findPerson(who) || cardPerson(who);
    if (hit) { p = hit; text = m[2] || q; } else if (!p) { a.hint = `No one called ${who} in People yet. Pick someone above, or type their email address: “tell ${who.toLowerCase()}@… ${m[2] || ''}”.`; drawAsk(); return; }
  }
  if (!p) { a.hint = 'Pick a person above, or start with a name'; drawAsk(); return; }
  const recipients = p.ref ? [{ ref: p.ref }] : [{ address: p.address }];
  closeAsk();
  if (typeof F.newMessage === 'function') F.newMessage(firstOf(p), text, recipients); else whisper('Writing a new message is not available right now.');
}
/** A person named on one of the cards (first name match), addressed by the card's opaque reference. */
function cardPerson(name) {
  const n = String(name).toLowerCase(), c = S.cards.find((x) => x.party?.kind === 'person' && x.party?.ref && String(x.party.display || '').toLowerCase().split(/\s+/)[0] === n);
  return c ? { ref: c.party.ref, name: c.party.display, address: '' } : null;
}
const submitAsk = (v) => { const q = String(v || '').trim(); if (!q || !S.ask) return; if (S.ask.mode === 'write') writeFrom(q); else askQ(q); };

/* ── Theme (v12 applyTheme): automatic follows the computer; light or dark is remembered in this browser ── */
const THEME = 'xv.theme', darkQ = matchMedia('(prefers-color-scheme: dark)');
try { const t = localStorage.getItem(THEME); if (['light', 'dark', 'auto'].includes(t)) S.theme = t; } catch { /* private mode: automatic */ }
function applyTheme() { document.documentElement.dataset.theme = S.theme === 'auto' ? (darkQ.matches ? 'dark' : 'light') : S.theme; }
function setTheme(t) { S.theme = ['light', 'dark'].includes(t) ? t : 'auto'; try { localStorage.setItem(THEME, S.theme); } catch { /* not remembered */ } applyTheme(); render(); }
darkQ.addEventListener?.('change', () => { if (S.theme === 'auto') applyTheme(); });

/* ── Drawing, moving, loading ── */
let TD = {}, TU = {}, AG = {}; let F = {}, V = {}, VIEWS = { brief }, ACT = {};
const UP = { person: 'people', wait: 'waiting', hist: 'handled', tidy: 'handled', unsure: 'brief' }; // a page's level above, for ‹ and Escape
const TAB = { focus: 'brief', compose: 'brief', wait: 'waiting', hist: 'handled', tidy: 'handled', person: 'people', unsure: 'brief' };
// While the owner types in the view, data arriving (names, People, the day, a tab refocus) does not redraw it, so the
// cursor and the phone keyboard stay; the redraw happens when the field is left. Actions they take force it.
const typing = () => { const a = document.activeElement; return !!a && (/^(TEXTAREA|INPUT)$/.test(a.tagName) || a.isContentEditable) && $('#view').contains(a); };
// Release 101: a background redraw between press and release replaced the button under the pointer, so the click was
// lost (Settled / Still open "needed two taps"). While a press is held, data arriving waits like typing does, and a
// redraw that would produce the same page leaves the page alone.
let pending = false, lastView = '', lastHtml = '', pressing = false;
function render(force) {
  if (!force && (typing() || pressing)) { pending = true; drawIsland(); return; }
  pending = false;
  const html = (VIEWS[S.view] || brief)();
  if (html !== lastHtml || !$('#view').firstChild) { $('#view').innerHTML = html; lastHtml = html; }
  // The page rises in only when the view or the card changes; data arriving for the same page redraws it in place.
  const key = `${S.view}|${S.at}`;
  if (key === lastView) $('#view').querySelectorAll('.rise').forEach((el) => el.classList.remove('rise'));
  lastView = key;
  stills(); drawIsland();
  const tab = TAB[S.view] ?? S.view;
  document.querySelectorAll('.dock [data-v]').forEach((b) => b.classList.toggle('on', b.dataset.v === tab));
  $('#wdot').hidden = !parts().waiting.some(isLate);
  const src = S.header?.sources?.[0];
  $('#status').textContent = src ? `Gmail checked ${hm(src.asOf)}` : '';
  const me = String(owner().name || owner().email || '').trim(); if (me) $('#me').textContent = me[0].toUpperCase();
  // The sky clears whenever nothing is left, on load as much as after the last card.
  document.body.classList.toggle('clear', !S.loading && !S.err && !ORDER().length);
  const gate = S.view === 'brief' && S.header?.consent === false;   // the agreement screen stands alone: no dock, no island, from the top
  if (gate !== document.body.classList.contains('gate')) { document.body.classList.toggle('gate', gate); if (gate) $('#view').scrollTop = 0; }
}
// Pages move like sheets (v12 go()): forward slides in from the right, back (to the Brief or a level up) from the left.
// The change itself always happens exactly once, even when the browser skips or lacks the animation.
function go(v, id) {
  if (!VIEWS[v]) v = 'brief';
  // Tidy opens from the Brief, Settings or Handled (release 101); its ‹ and Escape go back where it was opened from.
  if (v === 'tidy' && S.view !== 'tidy') S.tidyFrom = UP.tidy = ['brief', 'settings', 'handled', 'waiting', 'people'].includes(S.view) ? S.view : 'brief';
  document.documentElement.dataset.dir = (v === 'brief' && S.view !== 'brief') || UP[S.view] === v ? 'back' : 'on';
  if (S.dayOpen) { S.dayOpen = false; drawDay(); }
  // The modules' enter runs before the draw, so what it resets (an open email, the Not relevant offer) is not drawn stale;
  // their loads are asynchronous and redraw when the data arrives.
  const change = () => { S.view = v; S.at = id || null; S.isl = false; S.sel = null; F.enter?.[v]?.(id); V.enter?.[v]?.(id); TD.enter?.[v]?.(id); window.scrollTo(0, 0); render(true); $('#view').scrollTop = 0; };
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return change();
  let done = false; const once = () => { if (!done) { done = true; change(); } };
  const t = document.startViewTransition(once); t.ready?.catch(() => {}); t.finished?.catch(() => {}); setTimeout(once, 400);
}
let whisperTimer, whisperUndo = null;
function whisper(msg, undo = null) {
  $('#whisperText').textContent = msg; whisperUndo = undo; $('#whisperUndo').hidden = !undo;
  $('#whisper').classList.add('on'); clearTimeout(whisperTimer); whisperTimer = setTimeout(() => { $('#whisper').classList.remove('on'); whisperUndo = null; }, undo ? 4500 : 4000);
}
async function load() {
  let r = await call('GET', '/api/vnext/situations');
  // Release 103 (XAV-71): a read cut off at the page's 15 s limit (the server was busy rebuilding) is asked once more
  // before "couldn't read your brief": the server finished the work meanwhile, so the second read is quick.
  if (r.status === 0) r = await call('GET', '/api/vnext/situations');
  S.loading = false;
  if (r.status === 401) { location.href = '/'; return; }
  if (!r.ok) { S.err = r.status === 409 ? 'Your Google account needs reconnecting.' : 'Try again in a moment.'; render(); return; }
  S.err = null; S.header = r.body.header; S.cards = r.body.situations || r.body.cards || [];
  render(); loadNames(); follow();
  if (parts().waiting.length) needPeople(); // the usual reply times isLate needs; read once, then shared with the views
}
/** Human sender names for what the page shows (needs, check, noted, waiting), asked once per card; the page re-draws. */
let naming = false;
async function loadNames() {
  if (naming) return;
  const p = parts(), ids = [...p.needs, ...p.check, ...p.unsure, ...p.noted, ...p.waiting].map((c) => c.situationId).filter((id) => !(id in S.names)).slice(0, 80);
  if (!ids.length) return;
  naming = true;
  const r = await call('POST', '/api/vnext/names', { situationIds: ids });
  naming = false;
  if (r.ok && r.body?.names) { Object.assign(S.names, r.body.names); for (const id of ids) S.names[id] ??= ''; render(); }
}
/** Turn the page without deciding anything (‹ ›, arrow keys, swipe). */
function flipTo(step) { const order = ORDER(), i = order.findIndex((x) => x.situationId === S.at), n = order[i + step]; if (i > -1 && n) go('focus', n.situationId); }
// The card after `id` in Begin's order (wrapping round), or null. Work it out while `id` is still in ORDER(): once the card
// is closed or deferred it has left the order and the search would restart at the first card.
function nextId(id) { const order = ORDER(); const i = order.findIndex((x) => x.situationId === id); const n = order.slice(i + 1).concat(order.slice(0, Math.max(0, i))).find((x) => x.situationId !== id); return n ? n.situationId : null; }
const goNext = (n) => (n ? go('focus', n) : go('brief'));
function nextAfter(id) { goNext(nextId(id)); }
const changed = (r) => whisper(r.status === 409 ? 'This changed since you opened it. Showing the latest.' : 'That did not go through.');
/** The engine's own "likely settled" (Settled = confirm_settled, Still open = still_open); the answer stays as a note with Undo. */
// One answer per card at a time (release 101): a second tap while the first is on its way does nothing.
const ANSWERING = new Set();
async function decide(id, action) {
  const c = S.cards.find((x) => x.situationId === id); if (!c || ANSWERING.has(id)) return;
  const kept = action === 'still_open';
  // The answer shows at once (the pills give way to the note); a refusal takes it back.
  ANSWERING.add(id); ANS.set(id, { who: nameOf(c), kept, undo: false }); render(true);
  const r = await post(id, 'decision', { action, version: c.version });
  ANSWERING.delete(id);
  if (!r.ok) { ANS.delete(id); changed(r); load(); return; }
  ANS.set(id, { who: nameOf(c), kept, undo: !kept });
  if (kept) { whisper('Kept open.'); await load(); return; }
  await leave(id); if (S.view === 'focus') nextAfter(id); finish(id, 'Settled', sentence(c).lead, 'Settled.'); await load();
}
/* ── Completion (owner-approved plan, item K, as v12): the card slides out, its dot turns green, a toast offers Undo for
   4.5 s, and the letter lists it under "Done this morning" with Undo. Undo = the card's own "This is mine" (Bring back). */
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function leave(id) {
  return new Promise((r) => { const el = document.querySelector(`#view .card[data-card="${CSS.escape(id)}"]`); if (!el || still()) return r(); el.classList.add('leaving'); setTimeout(r, 320); });
}
function finish(id, how, lead, msg, undoable = true) {
  S.done[id] = true; dropIsland(id);
  S.doneList = [{ id, how, lead: String(lead || '').replace(/\.$/, ''), undo: undoable }, ...S.doneList.filter((d) => d.id !== id)];
  whisper(msg, undoable ? () => undoDone(id) : null);
  render();
}
async function undoDone(id) {
  const r = await call('GET', `/api/vnext/situations/${encodeURIComponent(id)}`);
  const c = r.ok ? r.body?.situation : null;
  if (!c || !(c.correctionOptions || []).some((o) => o.correction === 'this_is_mine')) { whisper('This one can’t be undone from here. Handled has it.'); return; }
  const u = await post(id, 'correction', { correction: 'this_is_mine', version: c.version });
  if (!u.ok) { whisper('That did not go through.'); return; }
  delete S.done[id]; ANS.delete(id); S.doneList = S.doneList.filter((d) => d.id !== id);
  whisper('Back in your Brief.'); await load();
}
/** Cross-card "likely settled": Settled closes the card on the owner's word; Still open is remembered (in this browser). */
async function xSettled(id) {
  const c = S.cards.find((x) => x.situationId === id); if (!c || ANSWERING.has(id)) return;
  ANSWERING.add(id); ANS.set(id, { who: nameOf(c), kept: false, undo: false }); render(true);   // shown at once
  const r = await post(id, 'decision', { action: 'acknowledge', close: true, version: c.version });
  ANSWERING.delete(id);
  if (!r.ok) { ANS.delete(id); changed(r); load(); return; }
  ANS.set(id, { who: nameOf(c), kept: false, undo: true });
  finish(id, 'Settled', sentence(c).lead, `Settled. ${nameOf(c)}’s later email covered it.`); load();
}
function xOpen(id) { const c = S.cards.find((x) => x.situationId === id); if (!c) return; keepOpen(likelyKey(c)); ANS.set(id, { who: nameOf(c), kept: true, key: likelyKey(c), undo: true }); whisper('Kept open. Xaviour will not suggest it again.'); render(); }
/** Undo a likely-settled answer: "Still open" is forgotten in this browser; "Settled" brings the card back. */
function likelyUndo(id) { const a = ANS.get(id); if (!a) return; if (a.kept) { if (a.key) keepOpen(a.key, false); ANS.delete(id); render(); } else undoDone(id); }
const REFUSED = { SEND_IN_FLIGHT: 'This one is still being sent. It closes once the send is checked.', CANNOT_DISMISS_UNRESOLVED: 'First say whether the reply went out (the buttons on the card).' };
/** Done (teach=false) or Not relevant (teach=true): close the card with what the server offers for it, else on the user's word. */
async function settle(id, teach, paid = false) {
  const c = S.cards.find((x) => x.situationId === id); if (!c || heldOf(c)) return;
  const step = closer(c, teach);
  const r = await post(id, step.verb, { ...step.body, version: c.version });
  if (!r.ok) { const why = (r.body?.reasons || []).find((x) => REFUSED[x]); if (why) whisper(REFUSED[why]); else changed(r); load(); return; }
  // The card slides out; the next page is chosen while it still holds its place; then it leaves the Brief and the island.
  await leave(id);
  if (S.view === 'focus') nextAfter(id);
  finish(id, teach ? 'Not relevant' : paid ? paidLabel(c) || 'Paid' : 'Done', sentence(c).lead, paid ? 'Marked as done. If a failed-payment or overdue notice arrives later, it comes back to you.' : !teach ? 'Done.' : step.taught ? 'Closed. Xaviour will remember this sender for this kind of thing.' : 'Closed. This kind of card can’t teach a memory rule.');
  load();
}
/** Not now: the card's own "Later" when it has one (it comes back on its own), else simply the next card.
    The next card is chosen before the defer is posted (as settle does), so the owner moves on to the card after this one,
    not back to the first; a refused defer keeps them on the card; a double press posts once (deferring guard). */
const tomorrow = () => new Date((Date.parse(S.header?.now || '') || Date.now()) + 864e5).toISOString();   // a day from the server's clock
let deferring = null;
async function later(id) {
  const c = S.cards.find((x) => x.situationId === id); if (!c) return;
  if (heldOf(c) || !actsOf(c).some((a) => a.action === 'defer')) { nextAfter(id); return; }
  if (deferring) return;
  deferring = id;
  try {
    const next = nextId(id);
    // Release 110: "Later" needs its day (the server refuses a defer without one, so Not now never went through):
    // tomorrow, by the server's own clock. It is about this one card only; nothing is remembered about the sender.
    const r = await post(id, 'decision', { action: 'defer', version: c.version, until: tomorrow() });
    if (!r.ok) { changed(r); load(); return; } // "That did not go through." (or the 409 "changed" line); it stays here
    await leave(id); goNext(next);
    // Listed under "Done this morning" as v12's skip(); no Undo (a deferred card comes back on its own).
    finish(id, 'Later', sentence(c).lead, 'Later. It comes back on its own.', false);
    load();
  } finally { deferring = null; }
}
const begin = () => { const f = ORDER()[0]; if (f) go('focus', f.situationId); };
// Page-wide actions; the modules' own acts are merged over these. The dock, Ask and island ones (SHELL) are applied last,
// so the ＋ always opens the write sheet whatever a module names its acts.
const CORE = {
  obseen: () => { call('POST', '/api/vnext/onboarding/seen', {}); if (S.header) delete S.header.onboarding; render(true); },
  consentyes: () => consent(true), consentno: () => consent(false), consentlater: () => { whisper('Your Brief waits until you agree. Waiting, People and Tidy work as usual.'); go('waiting'); },
  go: (d) => go(d.v), open: (d) => go('focus', d.id), begin, next: () => flipTo(1), prev: () => flipTo(-1),
  undo: (d) => undoDone(d.id), xsettled: (d) => xSettled(d.id), xopen: (d) => xOpen(d.id), likelyundo: (d) => likelyUndo(d.id), decide: (d) => decide(d.id, d.a),
  unread: () => { S.unreadOpen = !S.unreadOpen; render(); }, noted: () => { S.noted = !S.noted; render(); }, reload: () => { S.loading = true; render(); load(); },
};
const SHELL = {
  ask: () => openAsk('ask'), compose: () => openAsk('write'), write: () => openAsk('write'), writeto: (d) => openAsk('write', d.a || d.n || null),
  to: (d) => { if (!S.ask) return; S.ask.to = S.ask.to === d.a ? null : d.a; S.ask.hint = null; drawAsk(); $('#askInput').focus(); },
  closeask: closeAsk, askq: (d) => askQ(d.q), askopen: (d) => { closeAsk(); go('focus', d.id); },
};
document.addEventListener('click', (e) => {
  if (e.target.id === 'whisperUndo') { const u = whisperUndo; $('#whisper').classList.remove('on'); whisperUndo = null; if (u) u(); return; }
  if (S.dayOpen && !e.target.closest('#day, [data-act="day"]')) { S.dayOpen = false; drawDay(); }
  const b = e.target.closest('[data-act]');
  if (b) { e.preventDefault(); const f = ACT[b.dataset.act]; if (f) f(b.dataset); return; }
  if (S.ask && e.target.id === 'ask') closeAsk();
  if (S.isl && !e.target.closest('#island')) { S.isl = false; S.sel = null; drawIsland(); }
});
// A module's form <form data-form="x"> submits to its act x, given the form's dataset and the form element (el).
document.addEventListener('submit', (e) => {
  e.preventDefault(); const f = e.target.dataset.form;
  if (f === 'ask') return submitAsk($('#askInput').value);
  const a = ACT[f]; if (a) a({ ...e.target.dataset, el: e.target });
});
document.addEventListener('focusout', () => setTimeout(() => { if (pending && !typing()) render(); }, 0));
// A held press defers background redraws (see render); the deferred one runs right after the click has been handled.
// Any way a press can end without a pointerup (a context menu, a drag, focus leaving the window) releases it too, and
// a release always runs the redraw that waited (review of 101).
const release = () => { pressing = false; setTimeout(() => { if (pending && !typing() && !pressing) render(); }, 0); };
document.addEventListener('pointerdown', (e) => { const inView = !!e.target.closest?.('#view'); if (!inView) release(); pressing = inView && e.button === 0 && !e.ctrlKey; }, true);
for (const ev of ['pointerup', 'pointercancel', 'contextmenu', 'dragstart', 'lostpointercapture']) document.addEventListener(ev, release, true);
window.addEventListener('blur', release);
document.addEventListener('keydown', (e) => {
  const k = e.key;
  if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === 'k') { e.preventDefault(); S.ask ? closeAsk() : openAsk('ask'); return; }
  if (S.ask) { if (k === 'Escape') closeAsk(); return; } // the sheet keeps the keyboard while it is open
  if ((k === 'Enter' || k === ' ') && e.target.matches?.('[role=button][data-act]')) { e.preventDefault(); e.target.click(); return; }
  const typingIn = e.target.closest?.('input, textarea, select, [contenteditable]');
  if (k === 'Escape') {
    if (S.dayOpen) { S.dayOpen = false; drawDay(); } else if (S.isl) { S.isl = false; S.sel = null; drawIsland(); } else if (typingIn) e.target.blur(); else if (S.view !== 'brief') go(UP[S.view] || 'brief');
    return;
  }
  if (typingIn || e.metaKey || e.ctrlKey || e.altKey) return; // typing is never a shortcut
  // Arrow keys and Enter in Focus are brief-focus.js's own (capture phase).
  if (k.toLowerCase() === 'n') { e.preventDefault(); openAsk('write'); return; }
  // Enter on the letter begins (as v12), unless a link or button has the focus.
  if (S.view === 'brief' && k === 'Enter' && !e.target.closest?.('a, button') && ORDER().length) { e.preventDefault(); begin(); }
});
// A horizontal swipe in Focus turns the page, like a book.
let touch = null;
document.addEventListener('touchstart', (e) => { touch = S.view === 'focus' && e.touches.length === 1 && !e.target.closest('textarea, input, pre, [contenteditable]') ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
document.addEventListener('touchend', (e) => { if (!touch) return; const t = e.changedTouches[0], dx = t.clientX - touch.x, dy = t.clientY - touch.y; touch = null; if (Math.abs(dx) > 60 && Math.abs(dy) < 40) flipTo(dx < 0 ? 1 : -1); }, { passive: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { obPolls = 0; load(); } });

// Build the two modules with the page's helpers, then merge their views and acts over the core.
const X = { openWrite: (to) => openAsk('write', to), S, esc, call, post, whisper, render, go, parts, ORDER, sentence, clause, nameOf, domainName, day, hm, span, dateOf, num, cap, actsOf, corrOf, heldOf, closer, paidLabel, CLOSING, COVERED, settle, later, finish, leave, undoDone, dropIsland, load, setTheme, isLate, tomorrow, drawAsk, orbMood, askQ };
const build = (factory, name) => { if (typeof factory !== 'function') { console.error(`Brief: ${name} is missing`); return {}; } try { return factory(X) || {}; } catch (err) { console.error(`Brief: ${name} failed to start`, err); return {}; } };
I = build(window.BriefIsland, 'brief-island.js'); X.cardDay = build(window.BriefDay, 'brief-day.js'); X.reader = build(window.BriefReader, 'brief-reader.js'); F = build(window.BriefFocus, 'brief-focus.js'); X.sendWithGrace = F.sendWithGrace; X.sending = F.sending || (() => false); V = build(window.BriefViews, 'brief-views.js'); TD = build(window.BriefTidy, 'brief-tidy.js'); TU = build(window.BriefTune, 'brief-tune.js'); AG = build(window.BriefAsk, 'brief-ask.js'); X.askSettings = AG.settings; const LU = build(window.BriefLumen, 'brief-lumen.js'); X.lumen = LU;
VIEWS = { brief, ...(F.views || {}), ...(V.views || {}), ...(TD.views || {}) };
ACT = { ...CORE, ...(I.acts || {}), ...(X.reader.acts || {}), ...(F.acts || {}), ...(V.acts || {}), ...(TD.acts || {}), ...(TU.acts || {}), ...(AG.acts || {}), ...(LU.acts || {}), tuneagain: () => { go('brief'); TU.start?.(); }, ...SHELL };
applyTheme(); mountOrbs(); render(); load(); loadDay();
})();
