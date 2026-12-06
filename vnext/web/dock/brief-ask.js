/*
  Xaviour "Brief" page: Ask over Gmail (XAV-90, 22 Nov 2026). The Ask sheet itself (the orb, the questions the cards
  can answer, "New message") stays in brief.js. This module takes over only when the server says the answer is not on
  a card but in Gmail (answer.gmail), and then shows what really happens, one step at a time:

    notice   the first time only: what looking in Gmail means, yes or no (asked once; Settings has the switch)
    search   POST /api/vnext/ask/gmail { step: "search", question, q, broader }  → the matches, no email text
    read     POST /api/vnext/ask/gmail { step: "answer", question, ids }        → the answer from at most three emails
    done     the answer, the emails it was written from (each opens in Gmail), then the matches that were not read

  Built by brief.js as window.BriefAsk(X) → { body, take, settings, acts }. `body(a)` is the sheet's content while a
  Gmail answer is under way or shown (null otherwise, and brief.js draws its own). The page never decides what may be
  read: the server checks its switch and the user's yes on every step. Every value is escaped; an email link is used
  only when it points at Gmail. Nothing here changes anything in Gmail.
*/
window.BriefAsk = (X) => {
  const { S, esc, call, whisper } = X;
  const when = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) }); };
  const gmail = (u) => (typeof u === 'string' && u.startsWith('https://mail.google.com/') ? u : '');
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const mail = (m, num) => { const u = gmail(m.url), inner = `${num ? `<span class="g-n">${num}</span>` : ''}<span class="g-t"><b>${esc(m.subject)}</b><small>${esc(m.from)}${num && m.line ? ` · ${esc(m.line)}` : ''}</small></span><span class="g-when">${esc(when(m.at))}</span>${u ? '<span class="g-go">Open ↗</span>' : ''}`;
    return u ? `<a class="g-mail" href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="Opens this email in Gmail">${inner}</a>` : `<div class="g-mail">${inner}</div>`; };
  const step = (state, text) => `<div class="g-step ${state}"><i></i>${esc(text)}</div>`;
  const steps = (g) => { const found = g.matched ?? 0, reading = (g.matches || []).filter((m) => m.read).length;
    return `<div class="g-steps" role="status">${g.step === 'search' ? step('now', 'Searching your Gmail…') : step('done', `Searched your Gmail: ${g.more ? `${found} or more emails match` : n(found, 'email matches', 'emails match')}`)}${g.step === 'read' ? step('now', `Reading the ${reading === 1 ? 'one that fits best' : `${reading} that fit best`}…`) : g.step === 'done' && g.text && g.sources?.length ? step('done', `Read ${g.sources.length === 1 ? 'one email' : `the ${g.sources.length} that fit best`} in full`) : ''}</div>`; };
  // The answer is plain text from the server: escaped first, then each [n] that names an email read becomes its number.
  const cited = (text, max) => esc(text).replace(/\s*\[(\d)\]/g, (m, d) => (Number(d) >= 1 && Number(d) <= max ? `<span class="g-ref">${d}</span>` : ''));

  function body(a) {
    const g = a?.g; if (!g) return null;
    const q = `<div class="aq">${esc(a.q)}</div>`;
    if (g.step === 'notice') return `${q}<div class="g-ask"><p class="aa">That is not on any of your cards. Shall I look in your Gmail?</p>
      <p>I would search your Gmail for this question, then read the few emails that fit best (three at most) to answer you. Those emails go to the same AI provider that reads your Brief, with names and addresses replaced by placeholders where I can. Nothing from them is stored, and nothing in Gmail is changed. I will ask this once; Settings has the switch.</p>
      <div class="g-btns"><button class="primary" data-act="askgyes"${g.busy ? ' disabled' : ''}>Yes, look in Gmail</button><button class="pill" data-act="askgno"${g.busy ? ' disabled' : ''}>Not now</button></div></div>`;
    if (g.step === 'search' || g.step === 'read') return q + steps(g);
    if (g.step === 'none') return `${q}<div class="g-steps">${step('done', 'Searched your Gmail: nothing matches')}</div><p class="aa">I could not find any email about that. <span class="dim">Try another name for it, or the month it happened.</span></p><small class="g-foot">No email was read, because none matched.</small>`;
    if (g.step === 'failed') return `${q}<p class="aa">${esc(g.text)}</p><small class="asrc">Nothing was changed.</small>`;
    const read = g.sources || [], rest = (g.matches || []).filter((m) => !read.some((s) => s.id === m.id)), lineOf = (s) => (g.matches || []).find((m) => m.id === s.id)?.line;
    return `${q}${steps(g)}<p class="aa">${g.text ? cited(g.text, read.length) : esc(g.limitation || 'Xaviour could not answer that from these emails.')}</p>
      ${read.length ? `<p class="g-sec">${g.text ? 'From these emails' : 'The emails that fit best'}</p>${read.map((s) => mail({ ...s, line: lineOf(s) }, s.n)).join('')}` : ''}
      ${rest.length ? (g.open ? `<p class="g-sec">Also matched, not read</p>${rest.map((m) => mail(m, 0)).join('')}<button class="g-more" data-act="askgmore">Show fewer</button>` : `<button class="g-more" data-act="askgmore">${n(rest.length, 'more email', 'more emails')} matched (not read)</button>`) : ''}
      <small class="g-foot">${g.text ? `Xaviour searched your Gmail and read ${read.length === 1 ? 'one email' : `${read.length} emails`} in full to write this. Nothing from them was stored. It can be wrong: open an email to check.` : 'No answer was written. Nothing was stored, and nothing in Gmail was changed.'}</small>`;
  }

  const same = (q) => S.ask && S.ask.q === q && S.ask.g;   // the sheet still shows this question
  const set = (q, g) => { S.ask = { mode: 'ask', q, g }; X.drawAsk(); };
  const fail = (q, r) => { X.orbMood('idle'); set(q, { step: 'failed', text: r.status === 409 ? 'Gmail is not connected right now. Reconnect it in Settings and ask again.' : r.status === 429 ? 'One moment: I am still on your last question. Ask again shortly.' : r.status === 404 ? 'Looking in Gmail is not available right now.' : 'I could not reach your Gmail just now. Try again in a moment.' }); };
  const notYet = (q) => { if (S.header) S.header.askGmail = 'ask'; X.orbMood('listen'); set(q, { step: 'notice' }); };   // the server says the yes is missing (withdrawn elsewhere)
  let turn = 0;   // each run has its own number: a second run for the same words ends the first

  /** The two Gmail steps, each shown while it really runs. */
  async function run(q, plan) {
    const me = ++turn, live = () => me === turn && same(q);
    set(q, { step: 'search' }); X.orbMood('think');
    const found = await call('POST', '/api/vnext/ask/gmail', { step: 'search', question: q, q: plan.q, ...(plan.broader ? { broader: plan.broader } : {}) });
    if (!live()) return;
    if (found.status === 403) { notYet(q); return; }
    if (!found.ok) { fail(q, found); return; }
    const matches = found.body.matches || [], ids = matches.filter((m) => m.read).map((m) => m.id);
    if (!ids.length) { X.orbMood('speak', .5); set(q, { step: 'none' }); return; }
    const g = { step: 'read', matches, matched: found.body.matched, more: found.body.more };
    set(q, g);
    const ans = await call('POST', '/api/vnext/ask/gmail', { step: 'answer', question: q, ids });
    if (!live()) return;
    if (ans.status === 403) { notYet(q); return; }
    if (!ans.ok) { fail(q, ans); return; }
    // No answer could be written (budget, model away): the emails that were going to be read are still shown, as links.
    const sources = ans.body.sources || matches.filter((m) => m.read).map((m, i) => ({ ...m, n: i + 1 }));
    set(q, { ...g, step: 'done', text: ans.body.text || '', limitation: ans.body.limitation, sources });
    X.orbMood('speak', .8); setTimeout(() => X.orbMood(S.ask ? 'listen' : 'idle'), 1600);
  }
  /** Called by brief.js when an answer says "this is in Gmail". */
  function take(q, answer) {
    const p = answer.gmail;
    if (p.step === 'search' && p.q) { run(q, p); return true; }
    if (p.step === 'consent') { X.orbMood('listen'); set(q, { step: 'notice' }); return true; }
    return false;   // "off": brief.js shows the server's own sentence
  }
  async function consent(yes) {
    const a = S.ask; if (!a?.g || a.g.step !== 'notice' || a.g.busy) return;
    const q = a.q; a.g.busy = true; X.drawAsk();
    const r = await call('POST', '/api/vnext/calibration', { askGmail: yes });
    if (!same(q)) return;
    if (!r.ok) { a.g.busy = false; X.drawAsk(); whisper('That was not saved. Try again in a moment.'); return; }
    if (S.header) S.header.askGmail = yes ? 'on' : 'off';
    if (yes) { X.askQ(q); return; }   // ask again: the server now plans the search
    S.ask = { mode: 'ask', q, answer: { text: 'Understood, I will not look in Gmail. Settings has the switch if you change your mind.', cards: [] } }; X.drawAsk();
  }

  // Settings › Memory: the same choice as the notice, shown only where the feature exists (the header says so).
  const settings = () => { const st = S.header?.askGmail; if (!st) return ''; const on = st === 'on';
    return `<div class="mcard g-set"><div class="mrow"><div>Let Ask look in Gmail<small>${on ? 'On: when a question is not on your cards, Xaviour searches your Gmail and reads the few emails that fit best (three at most) to answer. Nothing from them is stored.' : 'Off: Ask answers only from your cards.'}</small></div><span class="mact"><button class="switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" aria-label="Let Ask look in Gmail" data-act="askgtoggle"><i></i></button></span></div></div>`; };
  let saving = false;   // one save at a time
  async function toggle() {
    if (saving || !S.header?.askGmail) return;
    const was = S.header.askGmail, next = was !== 'on'; saving = true; S.header.askGmail = next ? 'on' : 'off'; X.render(true);
    const r = await call('POST', '/api/vnext/calibration', { askGmail: next }); saving = false;
    if (!r.ok) { S.header.askGmail = was; whisper('That was not saved. Try again in a moment.'); X.render(true); }
  }

  const acts = { askgyes: () => consent(true), askgno: () => consent(false), askgtoggle: toggle, askgmore: () => { if (S.ask?.g) { S.ask.g.open = !S.ask.g.open; X.drawAsk(); } } };
  return { body, take, settings, acts };
};
