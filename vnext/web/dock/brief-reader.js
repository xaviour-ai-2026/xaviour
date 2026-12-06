/*
  Xaviour "Brief" page: the email reader. Release 108 moved it here from brief-focus.js at its own seam (that file had
  reached its size limit) and reframed it (owner's ask, 18 Nov 2026): one bordered card that always fits between the
  top bar and the dock, with a header that stays (‹ Back, sender, date, Clean text / Original HTML), the email
  scrolling inside it, and a footer that stays (Reply, Forward in Gmail, Done). Nothing runs behind the dock.
  Built by brief.js as window.BriefReader(X) → { stamp, again, get, load, line, frame, acts }.
  Data: GET /api/vnext/situations/:id/source/latest (the card's newest message from someone else, read from Gmail for
  the owner, never stored). Release 108: its answer also carries `reply` ("ok" | "no_reply_address" | "no_message"),
  so a sender that cannot receive replies is said on the Reply button instead of opening a composer that cannot work.
  The sender's HTML is shown only on request, inert: scripts off, every remote load blocked by the page's own policy.
*/
window.BriefReader = (X) => {
  const { S, esc, call, render } = X;
  const enc = encodeURIComponent;
  const SRC = {};                                   // one email per card and page view, by "latest:<card>"
  const PLAIN = new Set(), FORMATTED = new Set();   // PLAIN: the HTML came out empty; FORMATTED: the owner asked for it
  const cardOf = (id) => S.cards.find((x) => x.situationId === id);
  const clock = (d) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  /** "Today 06:58", "Thu 17:31", "2 Oct": the v12 story stamps. */
  function stamp(iso) {
    const d = new Date(iso); if (!iso || Number.isNaN(d.getTime())) return '';
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000);
    if (days === 0) return `Today ${clock(d)}`;
    if (days === 1) return `Yesterday ${clock(d)}`;
    if (days > 1 && days < 7) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${clock(d)}`;
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  // A read that failed in passing (offline for a moment, a busy server) is asked once more before it counts as failed.
  const transient = (r) => r.status === 0 || r.status >= 500;
  const again = (fn) => fn().then((r) => (transient(r) ? new Promise((ok) => setTimeout(ok, 1500)).then(fn) : r));
  // Gmail that has not answered in 15 s counts as failed (status -1: not retried), so the reader never waits for ever.
  const timed = (p, ms = 15000) => Promise.race([p, new Promise((ok) => setTimeout(() => ok({ ok: false, status: -1, body: null }), ms))]);

  /* ── Reading: once per card version; the email already shown stays on screen while it is read again ── */
  const key = (id) => `latest:${id}`;
  const get = (id) => SRC[key(id)];
  function load(id, force, onReady) {
    const k = key(id), v = cardOf(id)?.version, cur = SRC[k];
    if (cur?.loading || (cur && !cur.err && cur.v === v && !force)) return;
    if (cur?.err && !force) return;   // a failed read waits for "Try again" (it was re-asked on every redraw: 173 times in 2 min, 28 Nov)
    SRC[k] = cur && !cur.err ? { ...cur, loading: true } : { loading: true };
    again(() => timed(call('GET', `/api/vnext/situations/${enc(id)}/source/latest`))).then((r) => { SRC[k] = r.ok && r.body ? { ...r.body, v } : cur && !cur.err ? { ...cur, loading: false } : { err: true, reconnect: r.status === 409 && r.body?.reconnectRequired === true, slow: r.status === -1 }; onReady?.(); });
  }
  const nameOf = (m, fallback = '') => (m?.from?.name && m.from.name !== m.from.email ? m.from.name : m?.from?.email || m?.from?.name || fallback);
  /** The rail's email line: who and when, and "Read the email", which opens the reader in the centre. */
  function line(c) {
    const m = get(c.situationId), who = m && !m.err && m.from ? nameOf(m) : '';
    return `<h2 class="sec">The email</h2><p class="mailline">${who ? `<span class="dim">${esc(who)}${m.at ? ` · ${esc(stamp(m.at))}` : ''}</span><br>` : ''}<a href="#" class="inline strong" data-act="readmail">Read the email</a></p>`;
  }

  /* ── The body: clean text by default; the sender's own formatting only on request, made inert ── */
  /* The sender's HTML in a frame with scripts off: links open a new tab without a referrer. The page's policy (inherited
     by srcdoc) blocks every remote load, so a web image can never arrive: it is hidden here instead of showing a broken
     picture with its alt text (owner's ask). Pictures carried inside the email itself (data:) still show. */
  // Web pictures are taken out of the markup before it is shown (they could never load), so nothing is even asked for.
  const noWebImages = (html) => String(html).replace(/<img\b[^>]{0,4000}>/gi, (t) => (/\bsrc\s*=\s*["']?data:/i.test(t) ? t : ''));
  const frameDoc = (html) => `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><base target="_blank"><style>
    html{overflow-x:auto} body{margin:0;padding:2px;font:15px/1.55 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;color:#1A1C1F;overflow-wrap:anywhere}
    img{max-width:100%;height:auto} img:not([src^="data:"]){display:none!important} a{color:#1265F2} table{max-width:100%!important}</style></head><body>${noWebImages(html)}</body></html>`;
  // Plain text as a page: links lose their <angle brackets> and show as their site only (tracking links ran for lines),
  // picture placeholders ("[image: logo]", "[cid:…]") go, and runs of blank lines collapse.
  const tidyText = (t) => esc(String(t || '').replace(/\[(?:image|inline image|cid)[^\]\n]{0,160}\]/gi, '').replace(/<\s*(https?:\/\/[^>\s]+)\s*>/g, '$1').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim())
    .replace(/(https?:\/\/[^\s<]+)/g, (u) => { try { const h = new URL(u.replace(/&amp;/g, '&')).hostname.replace(/^www\./, ''); return `<a class="lnk" href="${u}" target="_blank" rel="noopener noreferrer">${esc(h)} ↗</a>`; } catch { return u; } });
  // The frame's document is built once per message (not on every redraw while Original HTML is showing).
  const DOCS = {};
  const docOf = (h, html) => (DOCS[h]?.html === html ? DOCS[h].doc : (DOCS[h] = { html, doc: esc(frameDoc(html)) }).doc);
  // Does this HTML have at least 25 visible characters outside its tags? One pass, stops early (review of 101: a regex
  // here took seconds on hostile markup).
  function hasWords(html) {
    let inTag = false, n = 0;
    for (let i = 0; i < html.length; i++) {
      const ch = html[i];
      if (ch === '<') inTag = true; else if (ch === '>') inTag = false; else if (!inTag && ch > ' ' && ++n >= 25) return true;
    }
    return false;
  }
  // Once the frame has loaded: pictures that did not arrive are removed (a second guard beside the style above), a frame
  // left without words falls back to the clean text by itself, and the frame takes its content's height so the reader's
  // own body is the only thing that scrolls.
  document.addEventListener('load', (e) => {
    const f = e.target; if (!f.classList?.contains('mail-frame')) return;
    try {
      const doc = f.contentDocument;
      doc?.querySelectorAll('img').forEach((img) => { if (!img.complete || !img.naturalWidth) img.remove(); });
      const words = (doc?.body?.innerText || '').replace(/\s+/g, ' ').trim();
      if (words.length < 25) { PLAIN.add(f.dataset.h); FORMATTED.delete(f.dataset.h); render(true); return; }
      const fit = () => { try { f.style.height = `${doc.documentElement.scrollHeight + 8}px`; } catch { /* sized by CSS */ } };
      fit(); setTimeout(fit, 400);
    } catch { /* sized by CSS */ }
  }, true);

  /**
   * The reader card. `o`: { m (the message, or its loading / err state), h (its handle), back: { act, label },
   * acts (the footer's buttons, HTML), note (a line above them), toggles (offer Original HTML), retry (act of "Try
   * again"), reading (what is being read, for the loading line), fallbackFrom }.
   */
  function frame(o) {
    const { m, h, back } = o;
    const wait = !m || (m.loading && !m.from), bad = !wait && m.err, ok = !wait && !bad;
    // An HTML part with no readable words (a cut or empty one) is never offered: the clean text is the email.
    if (ok && m.html && !PLAIN.has(h) && !hasWords(m.html)) PLAIN.add(h);
    const canHtml = ok && o.toggles !== false && !!m.html && !PLAIN.has(h), plain = !canHtml || !FORMATTED.has(h);
    const seg = canHtml ? `<span class="seg rseg" role="group" aria-label="How the email is shown"><button class="${plain ? 'on' : ''}" data-act="mailview" data-h="${esc(h)}" data-m="plain" aria-pressed="${plain}">Clean<i> text</i></button><button class="${plain ? '' : 'on'}" data-act="mailview" data-h="${esc(h)}" data-m="html" aria-pressed="${!plain}">Original<i> HTML</i></button></span>` : '';
    const who = ok ? nameOf(m, o.fallbackFrom) : o.fallbackFrom || '';
    const when = ok ? [m.at ? stamp(m.at) : '', m.to?.length ? `to ${m.to.slice(0, 2).join(', ')}${m.to.length > 2 ? '…' : ''}` : ''].filter(Boolean).join(' · ') : '';
    const gmail = ok && /^https:\/\//.test(m.gmailUrl || '') ? `<a class="inline" href="${esc(m.gmailUrl)}" target="_blank" rel="noopener noreferrer">Open in Gmail ↗</a>` : '';
    const notes = !ok ? '' : [plain ? '' : 'Scripts are off and pictures from the web are not loaded.', m.truncated ? 'This email is long: the rest is in Gmail.' : '', m.attachments?.length ? `Attachments: ${esc(m.attachments.join(', '))}` : '', gmail].filter(Boolean).join(' · ');
    const body = wait ? `<p class="calfoot">Reading ${esc(o.reading || 'the email')} from Gmail…</p>`
      : bad ? (m.reconnect ? '<p class="calfoot">Google needs you to reconnect before Xaviour can read this email. <a class="inline strong" href="/api/auth/google/start">Reconnect Google</a></p>'
        : `<p class="calfoot">${m.slow ? 'Gmail is taking too long to answer.' : 'Gmail could not be read just now.'} <a href="#" class="inline" data-act="${esc(o.retry || 'retrymail')}">Try again</a></p>`)
        : `<h1 class="rsubj">${esc(m.subject || '(no subject)')}</h1>${plain ? `<div class="txt">${tidyText(m.text) || '<span class="dim">This email has no readable text. Open it in Gmail.</span>'}</div>`
          : `<iframe class="mail-frame" title="The email, as the sender formatted it" data-h="${esc(h)}" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc="${docOf(h, m.html)}"></iframe>`}${notes ? `<p class="rnote">${notes}</p>` : ''}`;
    const foot = ok && (o.acts || o.note) ? `<footer class="rfoot">${o.note ? `<p class="rwhy">${esc(o.note)}</p>` : ''}${o.acts ? `<div class="go">${o.acts}</div>` : ''}</footer>` : '';
    return `<div class="fleft bookpage"><article class="reader" aria-label="The email">
      <header class="rhead"><button class="soft rback" data-act="${esc(back.act)}" title="${esc(back.label)}">‹ Back</button>
        <p class="rwho"><b>${esc(who)}</b>${when ? `<small>${esc(when)}</small>` : ''}</p>${seg}</header>
      <div class="rbody" tabindex="0">${body}</div>${foot}</article></div>`;
  }

  const acts = {
    // Clean text ⇄ Original HTML, for the message the button names (a card's email or a person's conversation).
    mailview: (d) => { if (!d.h) return; if (d.m === 'html') FORMATTED.add(d.h); else FORMATTED.delete(d.h); render(true); },
  };
  return { stamp, again, get, load, line, frame, acts };
};
