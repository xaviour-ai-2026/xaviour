/*
  Xaviour "Brief" page: Settings › Lumen (XAV-101, 6 Dec 2026). "Connect Lumen" makes an access token for the owner's
  Lumen browser, shows it ONCE to copy, and lists the live tokens so each can be revoked.

    GET  /api/vnext/tokens              → { tokens: [{ id, scopes, createdAt, expiresAt, lastSeenAt }], max }
    POST /api/vnext/tokens { scopes }   → { token, id, scopes, expiresAt }     scopes: ["read"] or ["read","act"]
    POST /api/vnext/tokens/:id/revoke   → { ok }

  Why the page holds the token only in memory: the server never stores it (only its hash), so once this part is left
  or "Done" is pressed it cannot be shown again; a lost token is revoked and a new one made. A token can read the Brief
  and, if chosen, decide on cards. It can never send email or make other tokens: the server refuses, not this page.

  Built by brief.js as window.BriefLumen(X) → { part, load, acts }.
*/
window.BriefLumen = (X) => {
  const { esc, call, whisper } = X;
  const L = { tokens: null, failed: false, max: 5, fresh: null, act: true, busy: null };
  const day = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };
  const what = (scopes) => ((scopes || []).includes('act') ? 'Read and act' : 'Read only');

  async function load() {
    const r = await call('GET', '/api/vnext/tokens');
    L.failed = !r.ok; L.tokens = r.ok ? (r.body?.tokens || []) : (L.tokens || []); if (r.ok && r.body?.max) L.max = r.body.max;
    X.render(true);
  }
  async function create() {
    if (L.busy) return;
    L.busy = 'new'; X.render(true);
    const r = await call('POST', '/api/vnext/tokens', { scopes: L.act ? ['read', 'act'] : ['read'] });
    L.busy = null;
    if (!r.ok) { whisper(r.status === 409 ? `You already have ${L.max} tokens. Revoke one first.` : 'The token was not made. Try again in a moment.'); X.render(true); return; }
    L.fresh = { token: r.body.token, scopes: r.body.scopes, copied: false };
    await load();
  }
  async function revoke(id) {
    if (L.busy) return;
    L.busy = id; X.render(true);
    const r = await call('POST', `/api/vnext/tokens/${encodeURIComponent(id)}/revoke`, {});
    L.busy = null;
    whisper(r.ok || r.status === 404 ? 'Revoked. That token no longer works.' : 'That did not go through. The token still works.');
    await load();
  }
  async function copy() {
    if (!L.fresh) return;
    try { await navigator.clipboard.writeText(L.fresh.token); L.fresh.copied = true; whisper('Copied. Paste it into Lumen.'); }
    catch { whisper('Copying was blocked. Select the token and copy it by hand.'); }
    X.render(true);
  }

  const freshCard = () => (L.fresh ? `<div class="mcard lumen-new" role="status"><div class="mrow"><div><b>Copy this token into Lumen now.</b><small>It is shown only once. Xaviour keeps no copy; if you lose it, revoke it below and make a new one.</small>
      <code class="lumen-token" tabindex="0">${esc(L.fresh.token)}</code></div></div>
      <div class="go"><button class="primary" data-act="lumencopy">${L.fresh.copied ? 'Copied' : 'Copy token'}</button><button class="pill" data-act="lumendone">Done</button></div></div>` : '');
  const rows = () => (L.tokens === null ? '<div class="mrow"><div class="dim">Reading your tokens…</div></div>'
    : L.failed ? '<div class="mrow"><div class="dim">Your tokens could not be read just now.</div></div>'
    : L.tokens.map((t) => `<div class="mrow"><div>${esc(what(t.scopes))}<small>Made ${esc(day(t.createdAt))} · works until ${esc(day(t.expiresAt))} · ${t.lastSeenAt ? `last used ${esc(day(t.lastSeenAt))}` : 'not used yet'}</small></div>
        <span class="mact"><button class="soft" data-act="lumenrevoke" data-id="${esc(t.id)}" ${L.busy ? 'disabled' : ''}>${L.busy === t.id ? 'Revoking…' : 'Revoke'}</button></span></div>`).join('')
      || '<div class="mrow"><div class="dim">No tokens yet. Lumen is not connected.</div></div>');

  /** The Settings part. */
  const part = () => `<h1>Lumen.</h1><p class="lead">Let your Lumen browser show your Brief and, if you allow it, decide on cards for you. It can never send email.</p>
    ${freshCard()}
    <h2 class="sec">Connect Lumen</h2>
    <div class="seg dial">${[[true, 'Read and act'], [false, 'Read only']].map((x) => `<button class="${x[0] === L.act ? 'on' : ''}" data-act="lumenscope" data-t="${x[0] ? '1' : '0'}">${x[1]}</button>`).join('')}</div>
    <p class="calfoot">${L.act ? 'Lumen can read your Brief and cards and ask questions. It can also decide on cards (done, not relevant, later), prepare drafts, archive a sender’s mail and change what Xaviour has learned. It cannot send.' : 'Lumen can read your Brief and cards and ask questions. It cannot change anything.'}</p>
    <div class="go"><button class="pill" data-act="lumencreate" ${L.busy ? 'disabled' : ''}>${L.busy === 'new' ? 'Making a token…' : 'Create a token'}</button></div>
    <h2 class="sec">Tokens that work now</h2><div class="mcard">${rows()}</div>
    <p class="calfoot">A token works for 30 days, then stops by itself. Revoke one and it stops at once. You can have up to ${esc(String(L.max))}.</p>`;

  const acts = { lumencreate: create, lumenrevoke: (d) => revoke(d.id), lumencopy: copy, lumendone: () => { L.fresh = null; X.render(true); }, lumenscope: (d) => { L.act = d.t === '1'; X.render(true); } };
  return { part, load, acts };
};
