/*
  Xaviour "Brief" page: tuning (release 114). Three optional questions, asked INSIDE the letter, and later at most
  one small offer a day. No pop-up and no takeover: the greeting stays above and the rest of the Brief stays below.

    1. Who should never wait?            people who answer the user most  → their cards come first
    2. What can I keep out of your way?  senders with a lot of mail the user never answered → "quietly noted", listed
                                         in Tidy with a way back; nothing is moved or deleted in Gmail
    3. When should I speak up?           how much the bar at the top of the page shows (never email, never push)

  Built by brief.js as window.BriefTune(X) → { line, acts }. `line()` is the piece of the letter this module owns:
  the invitation, the open card, the thank-you, or today's offer.
  Data: GET /api/vnext/calibration → { people, lists, level }   POST /api/vnext/calibration { people | lists | level |
        finish | later }   POST /api/vnext/offer { kind, subject, accept }   header.calibrate, header.offer.
  The server offers the candidates and accepts only those back. Every value is escaped.

  One more question lives here (22 Nov 2026): the one-time Gmail notice. `followLine()` is the line under "Done":
  until the user has answered (header.gmailAsk), it asks whether finished cards should be tidied in Gmail too. The
  server changes nothing in Gmail before a yes. POST /api/vnext/calibration { follow } saves the answer; Settings has
  the same switch afterwards.
*/
window.BriefTune = (X) => {
  const { S, esc, call, whisper } = X;
  const SHOWN = 3;   // rows before "+ Show more", so the card and its buttons stay on one screen
  // step: 0 closed · 1 people · 2 lists · 3 level · 4 thank-you. pick: what is ticked now (saved only on the main button).
  const T = { step: 0, data: null, busy: false, more: {}, people: new Set(), lists: new Set(), level: 'all', answered: 0 };
  const LEVELS = [['needs', 'Only what needs me today', 'Deadlines, sign-in codes and replies being sent.'], ['look', 'Also what is close at hand', 'The above, plus today’s bookings, travel and appointments.'], ['all', 'Everything Xaviour notices', 'Every timely item, parcels included.']];
  const TICK = '<span class="c-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>';
  const initials = (a) => (a.split('@')[0].split(/[._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('') || '?').toUpperCase();
  const hours = (h) => (h < 1 ? 'within the hour' : h < 20 ? `within ${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'}` : `within ${Math.round(h / 24) || 1} day${Math.round(h / 24) > 1 ? 's' : ''}`);
  const steps = () => [1, 2, 3].filter((n) => (n === 1 ? T.data?.people.length : n === 2 ? T.data?.lists.length : true));   // a card with nothing to offer is left out
  const pos = () => { const all = steps(); return { n: all.indexOf(T.step) + 1, of: all.length, first: all[0] === T.step }; };

  const nav = (primary) => `<div class="c-go"><button class="primary" data-act="tunenext"${T.busy ? ' disabled' : ''}>${primary}</button><button class="pill" data-act="tuneskip"${T.busy ? ' disabled' : ''}>Skip</button><span class="c-spacer"></span>${pos().first ? '' : '<button class="soft" data-act="tuneback">Back</button>'}</div>`;
  const some = (list, key, row) => { const open = T.more[key]; return `<div class="c-rows">${(open ? list : list.slice(0, SHOWN)).map(row).join('')}</div>${list.length > SHOWN ? `<button class="c-more" data-act="tunemore" data-k="${key}">${open ? 'Show fewer' : `+ Show ${list.length - SHOWN} more`}</button>` : ''}`; };
  const head = (title, why) => { const p = pos(); return `<p class="c-step">${p.n} of ${p.of} · optional</p><h2 id="tuneh">${title}</h2><p class="c-why">${why}</p>`; };
  function card() {
    const d = T.data;
    if (T.step === 1) return `<section class="tune" aria-labelledby="tuneh">${head('Who should never wait?', 'The people who write back to you most. Mail from anyone you tick goes to the top of your Brief.')}
      ${some(d.people, 'p', (p) => `<button class="c-row" data-act="tunetoggle" data-k="p" data-v="${esc(p.address)}" aria-pressed="${T.people.has(p.address)}"><span class="c-face" aria-hidden="true">${esc(initials(p.address))}</span><span class="c-who"><b>${esc(p.address)}</b><small>${p.replies} repl${p.replies === 1 ? 'y' : 'ies'} to you this year${p.usualHours != null ? ` · usually ${hours(p.usualHours)}` : ''}</small></span>${TICK}</button>`)}
      ${nav('These look right')}<p class="c-foot">Change this at any time in Settings › Memory.</p></section>`;
    if (T.step === 2) return `<section class="tune" aria-labelledby="tuneh">${head('What can I keep out of your way?', 'They send a lot and you never answer. Switched on, their mail stays out of your Brief; Tidy lists them. Nothing is deleted.')}
      ${some(d.lists, 'l', (p) => `<div class="c-row"><span class="c-who"><b>${esc(X.domainName ? X.domainName(p.domain) : p.domain)}</b><small>${p.messages} email${p.messages === 1 ? '' : 's'} this year · ${p.replies ? `you replied ${p.replies === 1 ? 'once' : `${p.replies} times`}` : 'you never replied'}</small></span><button class="switch${T.lists.has(p.domain) ? ' on' : ''}" role="switch" aria-checked="${T.lists.has(p.domain)}" aria-label="Keep ${esc(p.domain)} out of my Brief" data-act="tunetoggle" data-k="l" data-v="${esc(p.domain)}"><i></i></button></div>`)}
      ${nav('Keep these out')}<p class="c-foot">In Tidy, one tap brings a sender back.</p></section>`;
    return `<section class="tune" aria-labelledby="tuneh">${head('When should I speak up?', 'This sets what shows in the bar at the top of the page while you work. Your Brief itself always has everything.')}
      <div class="c-rows" role="radiogroup" aria-labelledby="tuneh">${LEVELS.map(([k, n, why]) => `<button class="c-row" role="radio" aria-checked="${T.level === k}" data-act="tunepick" data-v="${k}"><span class="c-who"><b>${n}</b><small>${why}</small></span>${TICK}</button>`).join('')}</div>
      ${nav('Use this')}<p class="c-foot">Xaviour never sends you email or push notifications.</p></section>`;
  }
  /** The piece of the letter this module owns right now ('' = nothing). */
  function line() {
    if (T.step >= 1 && T.step <= 3 && T.data) return card();
    if (T.step === 4) return `<p class="say note" role="status">${T.answered ? 'Thank you. Your Brief is tuned' : 'No changes made'}; you can set any of it in Settings › Memory. <button class="pill" data-act="tunedone">Got it</button></p>`;
    if (S.header?.calibrate) return `<p class="say note" role="status">Three quick questions would make your Brief sharper. Each takes a few seconds and can be skipped. <button class="pill" data-act="tunestart"${T.busy ? ' disabled' : ''}>Start</button><button class="pill" data-act="tunelater">Not now</button></p>`;
    const o = S.header?.offer;
    if (!o) return '';
    const name = esc(o.kind === 'mute' && X.domainName ? X.domainName(o.subject) : o.subject), go = `<button class="pill" data-act="offeryes">${o.kind === 'mute' ? 'Yes, keep it out' : 'Yes'}</button><button class="pill" data-act="offerno">No</button>`;
    return o.kind === 'mute' ? `<p class="say note" role="status">You have marked several emails from ${name} not relevant lately. Keep ${name} out of your Brief? Tidy would list it; nothing is deleted. ${go}</p>`
      : `<p class="say note" role="status">You often write back to ${name}. Should their mail never wait? ${go}</p>`;
  }
  // A newly opened card is brought wholly into view: moved only as far as needed, never under the top bar, and its
  // buttons never behind the dock that floats over the bottom of the page.
  function place() {
    requestAnimationFrame(() => { const v = document.querySelector('#view'), c = v?.querySelector('.tune'); if (!c) return; const vr = v.getBoundingClientRect(), r = c.getBoundingClientRect(), dock = document.querySelector('nav.dock')?.getBoundingClientRect();
      const floor = Math.min(vr.bottom, dock && dock.top > vr.top ? dock.top - 44 : vr.bottom), over = r.bottom + 14 - floor;   // 44: the page fades out just above the dock
      const room = r.top - 12 - vr.top; if (over > 0) v.scrollTop += Math.min(over, Math.max(0, room)); else if (room < 0) v.scrollTop += room; });
  }
  const show = () => { X.render(true); place(); };
  async function start() {
    if (T.busy) return;
    T.busy = true; X.render(true);
    const r = await call('GET', '/api/vnext/calibration');
    T.busy = false;
    if (!r.ok) { whisper('That did not open. Try again in a moment.'); X.render(true); return; }
    T.data = { people: r.body.people || [], lists: r.body.lists || [], level: r.body.level || 'all' };
    // What is already chosen stays ticked. With nobody chosen yet the first three people are suggested (saved only on
    // the button); senders are never pre-switched: keeping one out is always the user's own tap (review of 114).
    const on = (rows, key) => new Set(rows.filter((x) => x.on).map((x) => x[key]));
    T.people = T.data.people.some((x) => x.on) ? on(T.data.people, 'address') : new Set(T.data.people.slice(0, SHOWN).map((x) => x.address)); T.lists = on(T.data.lists, 'domain'); T.level = T.data.level; T.more = {}; T.answered = 0;
    T.step = steps()[0]; show();
  }
  async function finish() { T.step = 4; show(); await call('POST', '/api/vnext/calibration', { finish: true }); if (S.header) S.header.calibrate = false; }
  function move(by) { const all = steps(), i = all.indexOf(T.step) + by; if (i >= all.length) { finish(); return; } T.step = all[Math.max(0, i)]; show(); }
  async function next() {
    if (T.busy) return;
    const body = T.step === 1 ? { people: [...T.people] } : T.step === 2 ? { lists: [...T.lists] } : { level: T.level };
    T.busy = true; X.render(true);
    const r = await call('POST', '/api/vnext/calibration', body);
    T.busy = false;
    if (!r.ok) { whisper('That was not saved. Try again in a moment.'); X.render(true); return; }
    T.answered++; move(1);
  }
  async function answer(accept) {
    const o = S.header?.offer; if (!o) return;
    delete S.header.offer; X.render(true);
    const r = await call('POST', '/api/vnext/offer', { kind: o.kind, subject: o.subject, accept });
    whisper(!r.ok ? 'That was not saved. Xaviour will ask again.' : accept ? (o.kind === 'mute' ? 'Done. You will find it in Tidy.' : 'Done. Their mail comes first.') : 'Understood. Xaviour will not ask again.');
    if (r.ok && accept) X.load();
  }
  // The one-time Gmail notice, shown under "Done" once a card has been finished. Asked once; either answer ends it.
  const followLine = () => (S.header?.gmailAsk
    ? `<div class="followask" role="group" aria-labelledby="followq"><p id="followq"><b>Shall I tidy finished cards in Gmail too?</b> From now on, when you finish a card, its mail would be archived under “Xaviour/Done” and marked read. Nothing is deleted, starred mail is left alone, and Undo puts it back. Until you say yes, Xaviour changes nothing in your Gmail.</p><div class="c-go"><button class="primary" data-act="followyes"${T.fbusy ? ' disabled' : ''}>Yes, tidy Gmail too</button><button class="pill" data-act="followno"${T.fbusy ? ' disabled' : ''}>No, leave Gmail as it is</button></div></div>`
    : S.header?.gmailFollow ? '<p class="calfoot">Finished cards are archived and marked read in Gmail. Undo puts them back.</p>' : '');
  async function followAnswer(yes) {
    if (T.fbusy || !S.header?.gmailAsk) return;
    T.fbusy = true; X.render(true);
    const r = await call('POST', '/api/vnext/calibration', { follow: yes });
    T.fbusy = false;
    if (r.ok) { delete S.header.gmailAsk; S.header.gmailFollow = yes; }
    whisper(!r.ok ? 'That was not saved. Try again in a moment.' : yes ? 'Done. From the next card you finish, Gmail follows.' : 'Understood. Gmail stays as it is. Settings has the switch.');
    X.render(true);
  }
  const acts = {
    followyes: () => followAnswer(true), followno: () => followAnswer(false),
    tunestart: start,
    tunelater: () => { if (S.header) S.header.calibrate = false; call('POST', '/api/vnext/calibration', { later: true }); whisper('No problem. You will find this in Settings › Memory.'); X.render(true); },
    tunetoggle: (d) => { const set = d.k === 'p' ? T.people : T.lists; if (set.has(d.v)) set.delete(d.v); else set.add(d.v); X.render(true); },
    tunepick: (d) => { T.level = d.v; X.render(true); },
    tunemore: (d) => { T.more[d.k] = !T.more[d.k]; show(); },
    tunenext: next, tuneskip: () => move(1), tuneback: () => move(-1),
    tunedone: () => { T.step = 0; X.render(true); X.load(); },
    offeryes: () => answer(true), offerno: () => answer(false),
  };
  return { line, acts, start, followLine };
};
