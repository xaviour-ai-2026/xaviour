/* Dock & Focus · account and feedback (td77 beta). Lives in the settings page: Send feedback (the existing
   POST /api/feedback — type + the words typed, never mail content), Disconnect Google (POST
   /api/auth/google/disconnect: revokes at Google first, reports a failed revocation honestly), Sign out, and the
   documented deletion route (privacy@xaviour.ai, handled within one month — the Privacy policy's own words).
   Same-origin fetch only: the page's CSP allows no form posts. */
(() => {
  const $ = id => document.getElementById(id);
  const post = (url, body) => fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const say = (el, text, ok) => { el.textContent = text; el.className = `note ${ok ? 'ok' : 'warn'}`; };

  // ── Send feedback ──
  const fb = $('fbForm'), fbMsg = $('fbMsg'), fbOut = $('fbOut');
  fb?.addEventListener('submit', async e => {
    e.preventDefault();
    const message = fbMsg.value.trim(), type = $('fbType').value;
    if (!message) { say(fbOut, 'Write a sentence or two first.', false); fbMsg.focus(); return; }
    const btn = fb.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const r = await post('/api/feedback', { type, message, includeContext: false });
      if (r.status === 201) { fbMsg.value = ''; say(fbOut, 'Thank you — sent. The founder reads every message.', true); }
      else if (r.status === 429) say(fbOut, 'You’ve sent a lot this hour. Please try again later.', false);
      else if (r.status === 401) location.href = '/';
      else say(fbOut, 'That didn’t send. Nothing was lost — please try again.', false);
    } catch { say(fbOut, 'That didn’t send (no connection). Please try again.', false); }
    btn.disabled = false; btn.textContent = 'Send feedback';
  });

  // ── Disconnect Google (two steps: the first press explains, the second acts) ──
  const dc = $('disconnectBtn'), dcOut = $('acctOut');
  dc?.addEventListener('click', async () => {
    if (dc.dataset.armed !== '1') { dc.dataset.armed = '1'; dc.textContent = 'Disconnect and stop reading'; say(dcOut, 'Xaviour revokes its access at Google and stops reading your mail. You can reconnect at any time.', false); return; }
    dc.disabled = true; dc.textContent = 'Disconnecting…';
    try {
      // Every stored account, including one already marked for reconnect (it may still hold a refresh token to revoke).
      const res = await fetch('/api/auth/google/status', { credentials: 'same-origin' });
      if (res.status === 401) { location.href = '/'; return; }
      if (!res.ok) throw new Error(String(res.status));
      const ids = ((await res.json()).accounts || []).map(a => a.accountId);
      if (!ids.length) { dc.disabled = false; dc.textContent = 'Disconnect'; dc.dataset.armed = ''; say(dcOut, 'No Google account is connected to Xaviour.', true); return; }
      for (const accountId of ids) { const r = await post('/api/auth/google/disconnect', { accountId }); if (!r.ok) throw new Error(String(r.status)); }
      say(dcOut, 'Disconnected. Xaviour’s access was revoked at Google.', true);
      setTimeout(() => { location.href = '/'; }, 900);
    } catch { dc.disabled = false; dc.textContent = 'Disconnect and stop reading'; say(dcOut, 'Google didn’t confirm the revocation, so Xaviour is still connected. Please try again.', false); }
  });

  // ── Sign out ──
  $('signOutBtn')?.addEventListener('click', async () => { try { await post('/api/auth/logout'); } finally { location.href = '/'; } });
})();
