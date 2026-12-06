/* Xaviour Dock & Focus · how a situation is told (pure: no DOM, no network). Loaded by the page as a classic script
   (global DockBrief) and by node tests via require. Every sentence comes from fields the backend already sends: the
   reason code and its sentence, the party, the due date, the notice families and ask topics (detail.open), the
   evidence with its status (detail.evidence) and the actions the card offers. No model writes here, nothing is
   inferred from a body, and an action outside Xaviour (paying, signing in) is never said to have happened. A draft's
   text is never told as a fact. One state per card (state(), below) keeps every part of Focus saying the same thing. */
(function (root) {
  'use strict';
  // A date, or null when the value is not one (a deadline the reader could not parse is never shown as "Invalid Date").
  const day = iso => { const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(String(iso)) ? iso + 'T12:00:00Z' : iso);
    return Number.isNaN(t) ? null : new Date(t).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', timeZone: 'UTC'}); };
  const ACT = ['NOTICE_ACTION', 'EVIDENCE_ACTION', 'USER_CLAIMED'];
  const WAIT = ['WAITING_ON_OTHER', 'WAITING_ON_VENDOR'];   // someone owes you a reply (OWNED_BY_OTHER: nobody does)

  // ── One state per card (2026-11-13). The headline, the status line, the narrative, the open-items label and the
  // controls all read it, so Focus cannot say "Closed" beside "Still open" or "isn't sure" beside "waiting on you".
  // It comes from the card's own codes only. closed: the server filed it as handled · waiting: someone else's move ·
  // judgment: Xaviour isn't sure, or it is your call · know: only worth knowing · needs_you: yours to do.
  const isClosed = c => c.candidateSection === 'HANDLED';
  // Guardian found statements in the prepared draft that nothing backs. A draft is never evidence, so such a card is
  // not told as a confident "waiting on your reply" (the card carries the codes; the detail repeats them).
  const flaggedCard = c => (c.preparedAction?.guardian?.codes || []).includes('UNSUPPORTED_CLAIM');
  // An "open ask" that is not a conversation: automated mail or an obligation, which the server itself says it would
  // never draft a reply to. It is acted on at the sender's own site; it is never worded as a request for an email reply.
  const notReply = c => c.reasonCode === 'OPEN_ASK' && !c.preparedAction && !isClosed(c)
    && (c.party?.kind === 'organisation' || c.engagement === 'notice' || c.engagement === 'obligation' || c.draft?.why === 'NOT_A_CONVERSATION');
  // A payment notice whose status nothing confirms: the server's own sentence still says "not confirmed as paid" (it says
  // "was paid" once a receipt or confirmed body evidence exists). Nothing shows it settled, owed or paid, so the next
  // step is to look at the message; never "nothing to do", never "pay", never "paid".
  const unknownPay = c => !isClosed(c) && c.reasonCode === 'NOTICE_KNOW' && /not confirmed as paid/.test(String(c.reason || ''));
  const CHECK_OWED = 'Open the message to check whether anything is still owed';
  function state(c){
    if (isClosed(c)) return 'closed';
    if (c.candidateSection === 'WAITING' || c.engagement === 'replied') return 'waiting';
    if (c.candidateSection === 'DECIDE' || ['uncertain', 'first_contact'].includes(c.engagement) || c.reasonCode === 'NOT_UNDERSTOOD' || flaggedCard(c)) return 'judgment';
    return c.candidateSection === 'WORTH_KNOWING' ? 'know' : 'needs_you';
  }

  // Today's order: a person waiting on you first, then a dated or classified notice, then a message that only says
  // "action required". The server's order is kept inside each rank (live now, due date, newest).
  function rank(c){
    if (c.candidateSection !== 'NOW') return 9;
    if (c.reasonCode === 'OPEN_ASK') return c.preparedAction ? 0 : 1;
    if (c.reasonCode === 'NOTICE_ACTION') return c.dueAt ? 2 : 3;
    if (c.reasonCode === 'EVIDENCE_ACTION') return c.dueAt ? 3 : 4;
    return 3;
  }
  const prioritise = cards => cards.map((c, i) => [c, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);

  // The situation in one line: the reason's first sentence ("An account is past due"), not the subject line.
  // The party is already named on the card, so a sentence that opens with it is told without it.
  const ABOUT_THEM = [[/^is waiting on you$/, 'Waiting on your reply'], [/^asked you something that is still open$/, 'Asked you something you haven’t answered'],
    [/^may be asking something of you$/, 'May be asking something of you'], [/^says they are working on it$/, 'Working on it, they say']];
  function headline(c){
    let first = String(c.reason || '').split(/(?<=[.?!])\s+/)[0].replace(/[.]$/, '');
    const who = c.party?.display;
    // The row says what the state says: an automated "ask" is something done on their side; an uncertain card (or one
    // whose only reply is a draft Guardian flagged) is not "waiting on your reply".
    if (notReply(c)) return 'Asks you to do something on their side';
    if (!isClosed(c) && c.engagement === 'uncertain' && !/may be asking/.test(first)) return 'Asked you something · Xaviour isn’t sure it needs you';
    if (!isClosed(c) && c.reasonCode === 'OPEN_ASK' && flaggedCard(c) && !['uncertain', 'first_contact'].includes(c.engagement)) return 'May need your reply · Xaviour isn’t sure';
    if (who && first.startsWith(who + ' ')) { const rest = first.slice(who.length + 1), hit = ABOUT_THEM.find(([re]) => re.test(rest));
      first = hit ? hit[1] : rest[0].toUpperCase() + rest.slice(1); }
    // The server's catch-all ("A consequential notice") says nothing; the subject line says more.
    if (/^A consequential notice/.test(first) && c.title) return c.title;
    return first || c.title || 'A message';
  }

  // What happens next and whose move it is, in a few words (the card's footer line).
  function outcome(c){
    const who = c.party?.display || 'the sender', due = c.dueAt ? day(c.dueAt) : null;
    // Engagement first (the server's own class, td80): who this is and what kind of conversation decides the next step,
    // never "unanswered" alone. Without the field (an older server) the reason code decides, as before.
    const eng = c.engagement, dr = c.draft;
    if (eng === 'unsolicited') return {owner: 'none', text: 'Sent to a list · no reply expected'};
    if (eng === 'replied') return {owner: 'them', text: `You replied · waiting on ${who}`};
    // A closed card is closed whatever it was before; a flagged draft or an uncertain card is never "reply ready".
    if (isClosed(c)) return {owner: 'none', text: c.reasonCode === 'CLOSED' ? 'Closed · nothing needed from you' : 'Nothing to do'};
    if (c.preparedAction && flaggedCard(c) && eng !== 'uncertain') return {owner: 'you', text: 'Read it first · Xaviour’s draft isn’t verified'};
    if (c.preparedAction && eng !== 'uncertain') return {owner: 'you', text: 'Reply ready · you review and send'};
    if (notReply(c)) return {owner: 'you', text: `You act on ${who}’s side, then mark it done`};
    if (eng === 'first_contact') return {owner: 'you', text: 'First contact · your call whether to reply'};
    if (eng === 'uncertain' && c.relationship?.basis === 'unknown') return {owner: 'you', text: 'Couldn’t check your history · your call'};
    if (eng === 'uncertain') return {owner: 'you', text: 'May be asking · take a look'};
    if (eng === 'obligation' && c.recommendation?.move) return {owner: 'you', text: String(c.recommendation.move).split(/(?<=\.)\s/)[0].replace(/\.$/, '')};
    if (c.reasonCode === 'OPEN_ASK' && dr?.state === 'possible') return {owner: 'you', text: 'Open it · Xaviour prepares a reply for you to check'};
    if (c.reasonCode === 'OPEN_ASK' && dr?.state === 'none') return {owner: 'you', text: dr.why === 'OWN_PROMISE' ? 'Your promise · do it, then mark it done' : 'Your answer is needed · Xaviour can’t verify one'};
    if (c.reasonCode === 'OPEN_ASK') return {owner: 'you', text: 'Open it: Xaviour drafts a reply if it can verify the answer'};
    if (c.reasonCode === 'DELIVERY_FAILED') return {owner: 'you', text: 'Your message did not arrive: check the address and send it again'};
    if (ACT.includes(c.reasonCode)) return {owner: 'you', text: due ? `You act on ${who}’s side by ${due}` : `You act on ${who}’s side, then mark it done`};
    if (c.reasonCode === 'NOT_UNDERSTOOD') return {owner: 'you', text: 'Read it yourself · Xaviour won’t judge it'};
    if (c.reasonCode === 'EVENT_UPCOMING') return {owner: 'none', text: due ? `Keep ${due} free` : 'Keep the time free'};
    if (WAIT.includes(c.reasonCode)) return {owner: 'them', text: `Their move · Xaviour watches for ${who}`};
    if (c.reasonCode === 'OWNED_BY_OTHER') return {owner: 'them', text: 'Someone else’s, you said · Xaviour keeps an eye on it'};
    if (unknownPay(c)) return {owner: 'you', text: CHECK_OWED};
    if (c.candidateSection === 'WORTH_KNOWING' || c.candidateSection === 'HANDLED') return {owner: 'none', text: 'Nothing to do'};
    return {owner: 'you', text: c.recommendation?.move || 'Your call'};
  }

  // Notice families and ask topics, told about this party ({p}). Unknown codes fall back to the subject line.
  const HAPPENED = {
    payment_failure: '{p} says a payment failed', account_past_due: '{p} wrote about a payment on your account that is due or overdue',
    suspension_risk: '{p} says your account may be suspended', payment_partial: '{p} shows a payment that is only partly made',
    payment_refund: '{p} says it is sending money back to you', security_violation: '{p} reported a security incident that may involve you',
    security_alert: '{p} sent a security alert', auth_security: 'A sign-in or security change on your {p} account',
    account_control_change: '{p} says control of your account changed', deprecation: '{p} is retiring something you use',
    budget_threshold: '{p} says a budget limit was reached', support_case_reply: '{p} replied to your support case',
    support_case_opened: '{p} opened a support case', booking_change: '{p} changed a booking',
    registration_pending: 'A registration with {p} is waiting for approval', event_reminder: '{p} reminded you of an event you registered for',
    action_required: '{p} says you need to do something', action_advised: '{p} advises you to do something',
    // 2026-11-13: say only what is known. A deposit asked for is not "due soon"; a payment notice is not "paid".
    payment_requested: '{p} asks for a deposit payment', payment_notice: '{p} sent a payment notice about a deposit; it does not say the payment was made',
    deposit_paid: '{p} says a deposit was paid'
  };
  // Xaviour's recommendation for a notice you act on outside Xaviour: what to check, where, conditional where unsure.
  const DO = {
    payment_failure: 'Check the payment method in your {p} account and retry the payment there if it is yours.',
    account_past_due: 'Check your {p} billing; if the amount is yours, settle it there.',
    suspension_risk: 'Check your {p} account status and do what they ask there, before access is cut.',
    payment_partial: 'Check the remaining balance with {p} and pay the rest there if it is due.',
    security_violation: 'Read the notice and follow {p}’s steps (for example changing a password) on their site.',
    security_alert: 'If this was not you, secure your {p} account on their site.',
    auth_security: 'If this was you, there is nothing to do; if not, secure your {p} account.',
    account_control_change: 'Check that the change to your {p} account was yours.',
    deprecation: 'Check whether you still use it, and move to what {p} recommends before it is retired.',
    budget_threshold: 'Check the spend in {p} and adjust the budget or usage if needed.',
    booking_change: 'Check the new booking details with {p}.',
    action_required: 'Read what {p} asks and do it on their side if it applies to you.',
    action_advised: 'Read what {p} advises and decide whether it applies to you.',
    // A payment message with no family the server classified: where to look, never whether it has been made.
    payment: 'Check what {p} asks on their own site. If a payment is yours to make, make it there; Xaviour can’t tell whether it has been made.'
  };
  const fill = (s, p) => s.replace(/\{p\}/g, p);
  // Why there is no draft, from the server's closed code (td80): said plainly, never a promise of one.
  const WHY_NO_DRAFT = {
    NO_VERIFIED_ANSWER: 'nothing it has verified answers what {p} asked', FIRST_CONTACT: 'you haven’t written to {p} before; it waits for your call',
    UNCERTAIN: 'it isn’t clear this asks anything of you', OWN_PROMISE: 'a promise you made is kept by doing it, not by another email',
    NOT_A_CONVERSATION: 'this isn’t a conversation to reply to', GUARDIAN: 'its draft stated things it couldn’t verify',
    SOURCE_NOT_CURRENT: 'your mailbox isn’t current, so it waits for the next read',
    RELATIONSHIP_UNKNOWN: 'it couldn’t check whether you’ve written to {p} before, so it won’t assume either way'
  };
  // What is yours to do, per engagement class, when there is no draft to check.
  const ENGAGED_YOU = {
    first_contact: 'Decide whether this deserves your reply. If it does, answer {p} in Gmail; if not, tell Xaviour.',
    uncertain: 'Read it and tell Xaviour whether it needs you.',
    unsolicited: 'Nothing. It was sent to a list; read it only if it interests you.',
    replied: 'Nothing for now. You answered; Xaviour watches for {p}’s reply.',
    obligation: 'Do it on {p}’s own site. Xaviour can’t sign in, pay or change settings there for you.',
    established: 'Read what {p} asked and answer in Gmail.'
  };
  const codesOf = d => [...new Set((d?.open || []).flatMap(o => o.topics || []))];
  // The family a notice is told by: a payment notice the server's own sentence now says was paid (its body evidence was
  // confirmed) is told as a deposit paid, never as "not confirmed" beside "was paid".
  const toldCodes = (c, d) => codesOf(d).map(k => k === 'payment_notice' && /^A deposit was paid/.test(String(c.reason || '')) ? 'deposit_paid' : k);
  const evidenceOf = (d, pred) => (d?.evidence || []).filter(e => e.predicate === pred && e.status !== 'SUPERSEDED');

  // Focus's brief: what happened, why it matters (with how sure Xaviour is), what it recommends, and who does what.
  // canReply: the composer can actually be used here (a draft that has not expired, approve offered) — the page knows.
  function brief(c, d, offered, canReply = !!(d?.prepared && d.prepared.draft != null)){
    const p = c.party?.display || 'The sender', codes = toldCodes(c, d), code = codes.find(k => HAPPENED[k]);
    // closed: the server filed it as handled. nr: an "ask" that is not a conversation (acted on at their site, no reply).
    const closed = isClosed(c), nr = notReply(c), eng = c.engagement;
    if (closed) canReply = false;                              // nothing is drafted, checked or sent on a closed card
    const isAct = ACT.includes(c.reasonCode) || nr, dueEv = evidenceOf(d, 'deadline').find(e => day(e.value)), due = (c.dueAt && day(c.dueAt)) || (dueEv ? day(dueEv.value) : null);
    const subject = c.title ? `“${c.title}”` : '';
    const happened = c.reasonCode === 'OPEN_ASK' ? `${p} wrote to you${subject ? ` about ${subject}` : ''}`
      : c.reasonCode === 'NOT_UNDERSTOOD' ? `A message${p !== 'You' ? ` from ${p}` : ''} that Xaviour could not read safely${subject ? `: ${subject}` : ''}`
      : WAIT.includes(c.reasonCode) ? `You are waiting on ${c.waiting?.on || p}${subject ? ` about ${subject}` : ''}`
      : c.reasonCode === 'OWNED_BY_OTHER' ? `You said someone else owns this${subject ? `: ${subject}` : ''}`
      : code ? `${fill(HAPPENED[code], p)}${subject ? ` — ${subject}` : ''}` : `${p} sent ${subject || 'a message'}`;

    // "A consequential notice" is the server's word for a notice it could not place in a family: not news to the reader.
    // The server's sentence for an automated "ask" ("asked you something that is still open") reads as a conversation; say what it is.
    const matters = [nr ? `${p}’s message asks you to do something on their side.` : String(c.reason || '').replace(/^A consequential notice[.,]\s*/, '').trim()];
    if (due && !c.dueAt && dueEv) matters.push(`The message mentions ${due}${dueEv.status === 'CONFIRMED' ? '' : ' (Xaviour’s reading, not confirmed)'}.`);
    else if (due) matters.push(c.reasonCode === 'EVENT_UPCOMING' ? `On ${due}.` : `${c.dueAt < (c.freshness?.asOf || '') ? 'It was due' : 'Due'} ${due}.`);
    // How sure: an obligation that rests only on Xaviour's unconfirmed reading of the message is said to be so.
    let unsure = null;
    const actEv = evidenceOf(d, 'action_required');
    if (c.reasonCode === 'EVIDENCE_ACTION' && actEv.length && actEv.every(e => e.status !== 'CONFIRMED') && !code)
      unsure = 'Only the message’s own wording says you need to act; Xaviour has not confirmed it applies to you. It may be routine.';
    if (c.reasonCode === 'NOT_UNDERSTOOD') unsure = 'Xaviour won’t guess what this asks. Open the full email to read it.';
    if (c.freshness?.sourceState && c.freshness.sourceState !== 'current') unsure = [unsure, c.recommendation?.note].filter(Boolean).join(' ');

    // A reply leads only when the draft passed Guardian and the card itself is a confident, open request.
    const check = closed ? {ok: true, claims: []} : draftCheck(d), flagged = !check.ok || flaggedCard(c), leadReply = canReply && !flagged && !closed && eng !== 'uncertain';
    const money = codes.some(x => MONEY.includes(x)) || evidenceOf(d, 'payment_status').length > 0;
    const generic = /sender's system|Act before|act now/.test(c.recommendation?.move || '');
    const firm = c.dueAt ? due : dueEv?.status === 'CONFIRMED' ? due : null;     // a date Xaviour only read is not a deadline it sets
    let recommends = isAct && (generic || nr || !c.recommendation?.move)
      ? `${fill(DO[code] || (nr && money ? DO.payment : DO.action_required), p)}${firm ? ` ${c.dueAt && c.dueAt < (c.freshness?.asOf || '') ? `It was due ${firm}.` : `By ${firm}.`}` : ''} Then tell Xaviour it’s dealt with.`
: c.reasonCode === 'OPEN_ASK' && canReply && !check.ok ? 'Read the email before replying. Xaviour prepared a draft, but it states things Xaviour couldn’t verify, so it isn’t suggesting it. A draft is never proof that something happened.'
      : c.reasonCode === 'OPEN_ASK' && d?.prepared && !canReply ? 'The reply Xaviour prepared can’t be used right now. Open this again later, or reply in Gmail.'
: c.reasonCode === 'OPEN_ASK' && d && !d.prepared ? `Read what ${p} asked and reply in Gmail if it needs an answer. Xaviour didn’t draft one: nothing it verified answers the question.`
      : c.reasonCode === 'OPEN_ASK' && canReply ? `Read the draft Xaviour prepared for ${p}; edit it or tell Xaviour what to change, then review and send.`
      : c.recommendation?.move || 'Nothing yet.';

    // Who does what: Xaviour's part is only what this card can actually do here; the rest is yours.
    const acts = (offered || []).map(a => a.action), ack = (offered || []).find(a => a.action === 'acknowledge' || a.action === 'dismiss'), xaviour = [];
    if (leadReply) xaviour.push('drafted a reply you can edit or ask it to change', 'sends it in the same Gmail thread only after you confirm');
    else if (canReply) xaviour.push('has a draft ready if you decide to reply; check what it says first');
    else if (nr) xaviour.push(`didn’t draft a reply: ${WHY_NO_DRAFT.NOT_A_CONVERSATION}`);
    else if (c.draft?.state === 'none' && c.draft.why !== 'NOT_A_CONVERSATION' && WHY_NO_DRAFT[c.draft.why]) xaviour.push(`didn’t draft a reply: ${fill(WHY_NO_DRAFT[c.draft.why], p)}`);
    else if (c.reasonCode === 'OPEN_ASK' && !d?.prepared) xaviour.push('drafts a reply only when facts it verified answer the question');
    if (acts.includes('defer')) xaviour.push('brings this back tomorrow if you ask');
    if (ack) xaviour.push(`files it once you choose “${ack.label}”`);
    if (WAIT.includes(c.reasonCode)) xaviour.push(`watches for ${c.waiting?.on || p}’s reply; nothing is sent to them`);
    if (c.reasonCode === 'OWNED_BY_OTHER') xaviour.push('keeps an eye on it; nothing is sent to anyone');
    if (closed && (c.correctionOptions || []).some(o => o.correction === 'this_is_mine')) xaviour.push('keeps this out of your way; you can bring it back');
    // The per-class "what is yours" speaks for open conversations only: not for a closed card (a list mailing aside,
    // which is closed and says so) and not for something done on the sender's site.
    const engYou = ENGAGED_YOU[eng] && !nr && (!closed || eng === 'unsolicited') && (eng !== 'established' || c.reasonCode === 'OPEN_ASK') ? fill(ENGAGED_YOU[eng], p) : null;
    const you = closed && !engYou ? (c.reasonCode === 'CLOSED' ? 'Nothing. Bring it back if it still needs you.' : null)
      : leadReply ? 'Check the draft, then review and send.'
      : engYou && !canReply ? engYou
      : canReply ? 'Read the email and decide whether it needs a reply at all.'
      : d?.prepared ? 'The prepared reply can’t be used right now; reply in Gmail if it can’t wait.'
      : isAct ? `Do it on ${p}’s side — Xaviour can’t sign in, pay or change settings there for you.`
      : c.reasonCode === 'OPEN_ASK' ? 'Reply in Gmail, or wait for a draft once Xaviour can verify the answer.'
      : c.reasonCode === 'NOT_UNDERSTOOD' ? 'Read the original and tell Xaviour you have.'
      : WAIT.includes(c.reasonCode) ? null : unknownPay(c) ? 'Check the message: Xaviour can’t tell from this notice whether anything is still owed.' : c.candidateSection === 'WORTH_KNOWING' ? 'Nothing — read it if you like.' : null;
    // Something only to know about says so plainly, rather than borrowing an action.
    let k = kind(c, d); const none = k.key === 'info' && !acts.some(a => a !== 'defer');
    // A flagged draft is not "prepared for you to check" in any useful sense; the server's sentence says it is.
    const said = matters.filter(Boolean).join(' ').replace(leadReply || !d?.prepared ? /$^/ : /\s*A reply is prepared for you to check\./, '');
    // A request Xaviour could not confirm (a flagged draft, or an unknown sender with nothing verified) is told as its
    // reading, not as a fact: unknown senders can ask real things, so the action stays available, just not asserted.
    const doubt = c.reasonCode === 'OPEN_ASK' && flagged && !closed && !['first_contact', 'uncertain'].includes(eng), open = unresolved(c, d, doubt);
    if (doubt) k = {key: 'request', label: 'Maybe a request · not confirmed'};
    // The server's class-aware move speaks for the classes the old codes could not tell apart.
    const engMove = ['unsolicited', 'first_contact', 'uncertain', 'replied', 'obligation'].includes(eng) && c.recommendation?.move && !canReply ? c.recommendation.move : null;
    if (engMove) recommends = engMove;
    if (unknownPay(c)) recommends = CHECK_OWED + '.';
    return {happened, matters: doubt ? `Xaviour read this as a question for you, but couldn’t confirm what is asked or that it needs a reply.` : said, recommends: none && !c.recommendation?.move ? 'Nothing needed from you.' : recommends, unsure, xaviour, you,
      kind: k, leadReply, check, open, state: state(c)};
  }

  // What kind of situation this is, from the codes (never from a guess about the body): a real request needing a reply,
  // something you do on the sender's side, a security or money notice, or something only to know about.
  const SECURITY = ['security_violation', 'security_alert', 'auth_security', 'account_control_change'];
  const MONEY = ['payment_failure', 'account_past_due', 'suspension_risk', 'payment_partial', 'payment_refund', 'budget_threshold', 'payment_due', 'deposit_paid', 'payment_requested', 'payment_notice'];
  function kind(c, d){
    const codes = codesOf(d), who = c.party?.display || 'the sender', closed = isClosed(c);
    if (c.engagement === 'unsolicited') return {key: 'info', label: 'Sent to a list · no reply expected'};
    // A closed card says so first; the engagement classes below describe open conversations, so a closed one skips them.
    if (closed && c.reasonCode === 'CLOSED') return {key: 'info', label: 'Closed · nothing needed from you'};
    const eng = closed ? null : c.engagement;
    // Automated mail the server read an ask out of: a payment or a step on their site, never a request for a reply.
    if (notReply(c)) return codes.some(k => MONEY.includes(k)) || evidenceOf(d, 'payment_status').length ? {key: 'money', label: 'Payment · act on their site'} : {key: 'external', label: `Something to do on ${who}’s side`};
    if (eng === 'first_contact') return {key: 'decide', label: 'First contact · your call'};
    if (eng === 'uncertain' && c.relationship?.basis === 'unknown') return {key: 'decide', label: 'Couldn’t check your history · your call'};
    if (eng === 'uncertain') return {key: 'decide', label: 'May be asking · Xaviour isn’t sure'};
    if (eng === 'replied') return {key: 'waiting', label: 'You replied · their move'};
    // An obligation (payment, security) is never "for your information", even when it is filed as worth knowing.
    if (eng === 'obligation') return codes.some(k => SECURITY.includes(k)) || /security|sign-in|signed in/i.test(`${c.reason} ${c.title}`)
      ? {key: 'security', label: 'Security · check it on their site'} : {key: 'money', label: 'Payment · act on their site'};
    if (c.reasonCode === 'OPEN_ASK') return {key: 'request', label: c.relationshipLabel && !/not known/i.test(c.relationshipLabel) ? `A request from ${String(c.relationshipLabel).toLowerCase() === 'personal' ? 'someone you know' : 'your ' + String(c.relationshipLabel).toLowerCase()}` : 'A request for you'};
    if (c.reasonCode === 'NOT_UNDERSTOOD') return {key: 'unclear', label: 'Xaviour couldn’t read this'};
    if (WAIT.includes(c.reasonCode) || c.reasonCode === 'OWNED_BY_OTHER') return {key: 'waiting', label: 'Someone else’s move'};
    if (unknownPay(c)) return {key: 'money', label: 'Payment notice · status unknown'};
    // The server placed it as only worth knowing: it stays information, whatever family the notice is.
    if (!ACT.includes(c.reasonCode) && (c.candidateSection === 'WORTH_KNOWING' || c.candidateSection === 'HANDLED'))
      return {key: 'info', label: codes.some(k => SECURITY.includes(k)) ? 'Security notice · for your information' : codes.some(k => MONEY.includes(k)) ? 'Billing notice · for your information' : 'For your information'};
    if (codes.some(k => SECURITY.includes(k))) return {key: 'security', label: 'Security notice'};
    if (codes.some(k => MONEY.includes(k))) return {key: 'money', label: 'Billing or payment notice'};
    if (ACT.includes(c.reasonCode)) return {key: 'external', label: `Something to do on ${who}’s side`};
    if (c.reasonCode === 'EVENT_UPCOMING') return {key: 'info', label: 'On your calendar'};
    return {key: 'info', label: 'For your information'};
  }

  // The prepared draft, checked before Xaviour leads with it. Guardian's UNSUPPORTED_CLAIM means statements in it are
  // not backed by evidence (an acknowledgement, a confirmation, a fact restated); the sentences that read like one are
  // quoted so you can see what to check. Guardian decides; the quotes only point.
  const CLAIM = /\b(noted|confirm(?:ed|s)?|scheduled|booked|registered|attend(?:ing)?|I will|I['’]ll|see you|has been|have been|is located|received|sorted|done)\b/i;
  function draftCheck(d){
    const p = d?.prepared, codes = p?.guardian?.codes || [];
    if (!p || p.draft == null || !codes.includes('UNSUPPORTED_CLAIM')) return {ok: true, claims: []};
    const claims = String(p.draft).split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(x => x && CLAIM.test(x)).slice(0, 3);
    return {ok: false, claims};
  }

  // What is still open, in words: each ask or commitment the projection holds, then what Xaviour could not confirm.
  function unresolved(c, d, flagged){
    const out = [];
    for (const o of d?.open || []) {
      const t = (o.topics || []).filter(k => !HAPPENED[k]).map(k => String(k).replace(/_/g, ' '));
      if (o.kind === 'ask') out.push(`${o.party === 'You' ? 'You' : o.party} asked something${t.length ? ` about ${t.join(', ')}` : ''}`);
      else if (o.kind === 'commitment') out.push(`${o.party === 'You' ? 'You said you’d do something' : `${o.party} said they’d do something`}${t.length ? ` (${t.join(', ')})` : ''}`);
    }
    return [...new Set(out)];
  }

  // Focus's Insights as a short briefing, adapted to the situation: a headline, a few plain paragraphs (what happened,
  // the context that matters, what is still open) and the one next step. fact(e) words one piece of evidence (the page
  // passes V4's wording); a reading Xaviour has not confirmed is said to be one.
  // A notice's headline from its family, in measured words (a payment "due", not the server's "past due").
  const HEAD = {
    payment_failure: 'A payment to {p} failed', account_past_due: 'A payment on your {p} account is due', suspension_risk: 'Your {p} account may be suspended',
    payment_partial: 'A payment to {p} is only partly made', payment_refund: '{p} says it is refunding you', security_violation: '{p} reported a security incident',
    security_alert: 'A security alert from {p}', auth_security: 'A sign-in or security change at {p}', account_control_change: 'Control of your {p} account changed',
    deprecation: '{p} is retiring something you use', budget_threshold: 'A budget limit was reached at {p}', booking_change: '{p} changed a booking',
    payment_requested: '{p} asks for a deposit payment', payment_notice: 'A deposit payment notice from {p}, not confirmed as paid',
    deposit_paid: '{p} says a deposit was paid'
  };
  const when = iso => { const t = Date.parse(iso); return Number.isNaN(t) ? null : new Date(t).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'}); };
  function story(c, d, b, fact){
    const p = c.party?.display || 'The sender', k = b.kind.key, doubt = /not confirmed/.test(b.kind.label);
    const fam = toldCodes(c, d).find(x => HEAD[x]), short = String(c.title || '').length <= 56 ? c.title : null;
    // A closed card is told as closed: the engagement classes (first contact, uncertain) describe open conversations.
    const closed = isClosed(c), shut = closed && c.reasonCode === 'CLOSED', nr = notReply(c), eng = closed ? null : c.engagement;
    const unknownRel = eng === 'uncertain' && c.relationship?.basis === 'unknown';
    const head = shut ? headline(c) : nr ? (k === 'money' ? `A payment notice from ${p}` : `${p} asks you to act on their side`) : eng === 'first_contact' ? `First message from ${p}` : unknownRel ? `${p} wrote to you` : eng === 'uncertain' ? `${p} may be asking something` : doubt ? 'Xaviour isn’t sure this needs a reply'
      : k === 'request' ? `${p} is waiting on your answer`
      : k === 'info' ? (fam ? `${fill(HEAD[fam], p)}: nothing for you to do` : short ? `${short}: nothing for you to do` : 'Nothing here for you to do')
      : fam ? fill(HEAD[fam], p) : headline(c);
    // The opening says the situation once, in the reader's terms: who, what about, and what that means for you.
    const rel = String(c.relationshipLabel || ''), known = c.party?.kind === 'person' && rel && !/not known|unknown/i.test(rel);
    const who = known ? `${p}, ${/^[aeiou]/i.test(rel) ? 'an' : 'a'} ${rel.toLowerCase()},` : p, subj = c.title ? ` (“${c.title}”)` : '';
    const asked = [...new Set((d?.open || []).filter(o => o.kind === 'ask').flatMap(o => o.topics || []).filter(t => !HAPPENED[t]).map(t => String(t).replace(/_/g, ' ')))];
    const first = shut ? `${b.happened}. ${String(c.reason || '').trim()}`
      : nr ? `${b.happened}. This isn’t a conversation to reply to.`
      : eng === 'first_contact' ? `${p} wrote to you for the first time${subj}.`
      : unknownRel ? `${p} wrote to you${subj}.`
      : eng === 'uncertain' ? `${p} wrote to you${subj}. Xaviour found no clear question for you in it, so it won’t treat it as one.`
      : k === 'request' && !doubt
      ? `${who} asked you ${asked.length ? `about ${asked.join(' and ')}` : 'something'}${subj} and is waiting on your answer.${b.leadReply ? ' Xaviour drafted a reply from what it could verify, ready for you to check.' : ''}`
      : k === 'info' ? `${b.happened}. Xaviour filed it as worth knowing: it asks nothing of you.`
      // A notice: what happened and any date; the server's own sentence ("An account is past due. It needs you to act.")
      // would only repeat the headline and the panel on the right.
      : ['security', 'money', 'external'].includes(k) ? [b.happened + '.', b.matters.replace(String(c.reason || '').trim(), '').trim()].filter(Boolean).join(' ')
      : [b.happened + '.', b.matters].filter(Boolean).join(' ');
    // Context: who they are to you, how long the conversation is, what you already said you'd do, what the message states.
    const ctx = [], msgs = (d?.timeline || []).filter(t => t.source === 'Gmail'), mine = msgs.filter(t => t.direction === 'from_you');
    // How Xaviour knows this person (the server's relationship basis, td80): history is evidence of a relationship, never a
    // reason to reply; "couldn't check" is said as such, never as "never written before".
    const basis = c.relationship?.basis;
    if (basis === 'history') ctx.push(`You’ve written to ${p} before, though not recently.`);
    else if (basis === 'unknown' && c.party?.kind === 'person') ctx.push(`Xaviour couldn’t check whether you’ve written to ${p} before.`);
    else if (k !== 'info' && c.party?.kind === 'person' && !known && (!basis || basis === 'none')) ctx.push(`You haven’t written to ${p} before, as far as Xaviour knows.`);
    if (msgs.length > 1) ctx.push(`This is a conversation of ${msgs.length} messages${mine.length ? `; you last wrote on ${when(mine[mine.length - 1].at)}` : ''}.`);
    for (const o of d?.open || []) if (o.kind === 'commitment' && o.party === 'You') ctx.push(`Earlier you said you would follow up${(o.topics || []).length ? ` on ${o.topics.map(t => String(t).replace(/_/g, ' ')).join(', ')}` : ''}.`);
    for (const e of (d?.evidence || []).filter(e => e.status !== 'SUPERSEDED' && fact && !/^(none|no|unknown|false|n\/a)$/i.test(String(e.value).trim())))
      { const f = fact(e); if (f) ctx.push(`${f}${e.status === 'CONFIRMED' ? '.' : ' (Xaviour’s reading, not confirmed).'}`); }
    for (const ev of (d?.calendar?.events || []).slice(0, 2)) ctx.push(`Your calendar has “${ev.title}” on ${when(ev.at)}.`);
    // "Still open" repeats nothing already said: the ask the opening named, or a commitment the context told.
    const open = b.open.filter(x => !((k === 'request' && !doubt || k === 'decide') && / asked something/.test(x)) && !(/^You said you’d do something/.test(x) && ctx.some(y => /^Earlier you said/.test(y))));
    const next = shut || (k === 'info' && /^Nothing/.test(b.recommends)) ? null : b.leadReply ? 'Check the reply, change anything you like, then send it.' : b.recommends;
    // Context sentences are told once each (two open commitments on one topic are one sentence). On a closed card the
    // items the detail still lists are what it WAS about, never "still open".
    return {headline: head, paras: [first, [...new Set(ctx)].join(' ')].filter(Boolean), open, openLabel: closed ? 'What this was about' : 'Still open', unsure: b.unsure, next};
  }

  // A word-level comparison of two drafts for "see what changed": words only in the new text are marked added, words
  // only in the old one removed. Long texts are not compared (the new text is shown whole).
  function diffWords(a, b){
    const A = String(a).split(/(\s+)/), B = String(b).split(/(\s+)/);
    if (A.length * B.length > 640000) return [{t: String(b), op: 'same'}];
    const L = Array.from({length: A.length + 1}, () => new Uint16Array(B.length + 1));
    for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const out = []; let i = 0, j = 0;
    const push = (t, op) => { const last = out[out.length - 1]; if (last && last.op === op) last.t += t; else out.push({t, op}); };
    while (i < A.length && j < B.length) {
      if (A[i] === B[j]) { push(A[i], 'same'); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) { if (!/^\s+$/.test(A[i])) push(A[i], 'del'); i++; }
      else { push(B[j], 'add'); j++; }
    }
    while (i < A.length) { if (!/^\s+$/.test(A[i])) push(A[i], 'del'); i++; }
    while (j < B.length) push(B[j++], 'add');
    return out;
  }

  // The controls Focus may show, in order, from what the card offers and nothing else (offered: the card's decisions).
  // primary/decisions: the card's own decisions ("Remind me tomorrow" is its defer). surfaced: the one correction shown
  // as a button without first saying Xaviour is wrong — "Already handled" on an open card, "Bring back" on a closed one —
  // and only when the card offers it. more: the other corrections, behind "Something's not right?". feedback: the
  // owner-only "Did Xaviour get this right?" pair, present only when the card offers it; the page draws it last.
  // lead: 'open_email' when reading the message IS the next step (a payment notice of unknown status): the page leads
  // with its existing "Open full email", then the card's own actions.
  function controls(c, offered){
    const st = state(c), corr = c.correctionOptions || [], by = k => corr.find(o => o.correction === k) || null;
    const right = by('xaviour_got_this_right'), wrong = right && by('xaviour_got_this_wrong');
    const surfaced = by(st === 'closed' ? 'this_is_mine' : 'already_handled');
    const primary = (offered || []).find(a => a.action !== 'defer') || null;
    return {state: st, lead: unknownPay(c) ? 'open_email' : null, primary, decisions: (offered || []).filter(a => a !== primary), surfaced,
      more: corr.filter(o => o !== right && o !== wrong && o !== surfaced), feedback: right ? {right, wrong} : null};
  }

  const api = {rank, prioritise, headline, outcome, brief, kind, draftCheck, unresolved, story, diffWords, state, controls};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DockBrief = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
