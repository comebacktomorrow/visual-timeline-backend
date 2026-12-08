/* The admin page: static, served by the admin Worker behind Access. It
 * holds no secret; the browser's Access cookie authenticates its API calls.
 * A new token is shown once, in a dialog with a copy button, and dropped
 * from the page when the dialog closes. Everything from the API goes into
 * the DOM as text, never as HTML. (Strings here so node:test can import the
 * Worker without a bundler; no backticks inside them.) */

export const PAGE_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Site tokens</title>
<link rel="stylesheet" href="/admin/app.css">
<script src="/admin/app.js" defer></script>
</head>
<body>
<header>
  <h1>Site tokens</h1>
  <p id="me" class="muted"></p>
</header>
<main>
  <p id="status" role="status" aria-live="polite"></p>

  <section aria-labelledby="add-h">
    <h2 id="add-h">Add a site</h2>
    <form id="add">
      <label>Site id <input name="site" required pattern="[a-z0-9][a-z0-9_\-]{0,62}" autocomplete="off" spellcheck="false" placeholder="site-a"></label>
      <label>Label <input name="label" maxlength="64" placeholder="initial"></label>
      <label>Device <input name="device" pattern="[a-z0-9][a-z0-9_\-]{0,62}" autocomplete="off" spellcheck="false" placeholder="optional"></label>
      <button type="submit">Add site</button>
    </form>
    <p class="muted">Lowercase letters, digits, - and _. A site that already exists is refused: rotate it instead.</p>
  </section>

  <section aria-labelledby="sites-h">
    <div class="row"><h2 id="sites-h">Sites</h2><button id="reload" type="button" class="quiet">Refresh</button></div>
    <p id="legacy" class="warn" hidden>The legacy UPLOAD_TOKENS map isn't retired, so adding sites is refused.</p>
    <div id="sites"></div>
  </section>

  <section aria-labelledby="audit-h">
    <div class="row"><h2 id="audit-h">Recent changes</h2><button id="reload-audit" type="button" class="quiet">Refresh</button></div>
    <ol id="audit" class="audit"></ol>
  </section>
</main>

<dialog id="rotate-dlg">
  <form method="dialog" id="rotate-form">
    <h2>Rotate <span id="rotate-site"></span></h2>
    <p>A new token is minted. The existing <span id="rotate-kind">site tokens</span> keep working for the overlap, then stop.</p>
    <label>Overlap
      <select name="overlap">
        <option value="7d" selected>7 days</option>
        <option value="24h">24 hours</option>
        <option value="1h">1 hour</option>
        <option value="0">None: old tokens stop now</option>
      </select>
    </label>
    <label>Label <input name="label" maxlength="64" placeholder="rotated"></label>
    <label>Device <span class="muted">(optional: rotate only this device's tokens)</span> <input name="device" pattern="[a-z0-9][a-z0-9_\-]{0,62}" autocomplete="off" spellcheck="false"></label>
    <div class="actions"><button value="cancel" class="quiet" formnovalidate>Cancel</button><button value="ok">Rotate</button></div>
  </form>
</dialog>

<dialog id="token-dlg" aria-labelledby="token-h">
  <h2 id="token-h">New token for <span id="token-site"></span></h2>
  <p class="warn">This is the only time it is shown. Copy it into the site's secrets now.</p>
  <div class="row"><input id="token-value" readonly spellcheck="false" autocomplete="off" aria-label="Token"><button id="copy" type="button">Copy</button></div>
  <p class="muted">Token id <code id="token-id"></code>. <span id="token-prop"></span>. Confirm with the bodyless probe (411) before handing it to devices.</p>
  <div class="actions"><button id="token-done" type="button">I've stored it</button></div>
</dialog>
</body>
</html>
`;

export const PAGE_CSS = String.raw`
:root { color-scheme: light dark; --bg: #fafaf9; --fg: #1c1917; --muted: #78716c; --line: #e7e5e4; --card: #fff;
  --accent: #1d4ed8; --danger: #b91c1c; --warn-bg: #fef3c7; --warn-fg: #78350f; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #1c1917; --fg: #f5f5f4; --muted: #a8a29e; --line: #44403c; --card: #292524;
    --accent: #93c5fd; --danger: #fca5a5; --warn-bg: #451a03; --warn-fg: #fde68a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
header, main { max-width: 960px; margin: 0 auto; padding: 0 16px; }
header { padding-top: 24px; display: flex; align-items: baseline; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
h1 { font-size: 1.5rem; margin: 0; }
h2 { font-size: 1.1rem; margin: 0 0 8px; }
section { margin: 24px 0; }
.muted { color: var(--muted); font-size: .9em; }
.warn { background: var(--warn-bg); color: var(--warn-fg); padding: 8px 12px; border-radius: 6px; }
.row { display: flex; align-items: center; gap: 8px; justify-content: space-between; flex-wrap: wrap; }
form#add { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
label { display: flex; flex-direction: column; gap: 4px; font-size: .9em; }
input, select { font: inherit; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--fg); min-width: 0; }
button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--bg); cursor: pointer; }
button.quiet { background: transparent; color: var(--accent); }
button.danger { background: transparent; border-color: var(--danger); color: var(--danger); }
button:disabled { opacity: .5; cursor: default; }
#status:empty { display: none; }
#status { padding: 8px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); }
#status.error { border-color: var(--danger); color: var(--danger); }
.site { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin-bottom: 12px; }
.site h3 { margin: 0; font-size: 1rem; font-family: ui-monospace, monospace; }
.site .actions { display: flex; gap: 8px; }
.revoked { color: var(--danger); font-weight: 600; }
.tokens { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: .9em; }
.tokens th, .tokens td { text-align: left; padding: 4px 8px 4px 0; border-top: 1px solid var(--line); vertical-align: top; }
.tokens th { font-weight: 500; color: var(--muted); }
code, .mono { font-family: ui-monospace, monospace; }
.scroll { overflow-x: auto; }
.audit { padding-left: 20px; font-size: .9em; }
.audit li { margin: 2px 0; }
dialog { border: 1px solid var(--line); border-radius: 10px; background: var(--card); color: var(--fg); max-width: min(560px, calc(100vw - 32px)); width: 100%; }
dialog::backdrop { background: rgb(0 0 0 / .4); }
dialog form { display: flex; flex-direction: column; gap: 12px; }
dialog .actions { display: flex; gap: 8px; justify-content: flex-end; }
#token-value { flex: 1; font-family: ui-monospace, monospace; }
`;

export const PAGE_JS = String.raw`'use strict';
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var state = { sites: [] };

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') { n.textContent = attrs[k]; } else if (k === 'class') { n.className = attrs[k]; } else { n.setAttribute(k, attrs[k]); }
    });
    (kids || []).forEach(function (c) { if (c) { n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); } });
    return n;
  }
  function say(msg, isError) { var s = $('status'); s.textContent = msg || ''; s.className = isError ? 'error' : ''; }
  function when(ms) {
    if (!ms) { return ''; }
    var d = new Date(ms);
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  async function call(method, path, body) {
    var init = { method: method, headers: { accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' };
    if (method !== 'GET') { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body || {}); }
    var res = await fetch(path, init);
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) { throw new Error((data && data.error) || ('HTTP ' + res.status + (res.status === 403 ? ': signed out, or not an admin' : ''))); }
    return data;
  }

  function showToken(res) {
    $('token-site').textContent = res.site;
    $('token-id').textContent = res.id;
    $('token-prop').textContent = 'Every upload edge accepts it within ' + (res.propagation || 'about 90 s');
    $('token-value').value = res.token;
    $('copy').textContent = 'Copy';
    $('token-dlg').showModal();
    $('token-value').select();
  }
  function forgetToken() { $('token-value').value = ''; $('token-id').textContent = ''; }

  function render() {
    var root = $('sites');
    root.replaceChildren();
    if (!state.sites.length) { root.appendChild(el('p', { class: 'muted', text: 'No sites yet.' })); return; }
    state.sites.forEach(function (s) {
      var head = el('div', { class: 'row' }, [
        el('h3', { text: s.site }),
        el('span', s.revoked ? { class: 'revoked', text: 'Revoked: accepts no token' } : { class: 'muted', text: s.tokens.length + (s.tokens.length === 1 ? ' token' : ' tokens') + (s.rev ? ', revision ' + s.rev : '') }),
        el('div', { class: 'actions' }, [
          el('button', { type: 'button', class: 'quiet', 'data-act': 'rotate', 'data-site': s.site, text: 'Rotate' }),
          s.revoked ? null : el('button', { type: 'button', class: 'danger', 'data-act': 'revoke-site', 'data-site': s.site, text: 'Revoke site' }),
        ]),
      ]);
      var card = el('div', { class: 'site' }, [head]);
      if (s.tokens.length) {
        var rows = s.tokens.map(function (t) {
          return el('tr', {}, [
            el('td', { class: 'mono', text: t.id }),
            el('td', { text: t.device ? 'device ' + t.device : 'site' }),
            el('td', { text: t.label || '' }),
            el('td', { text: when(t.created) + (t.by ? ' by ' + t.by : '') }),
            el('td', { text: t.expires ? when(t.expires) : 'never' }),
            el('td', {}, [el('button', { type: 'button', class: 'danger', 'data-act': 'revoke-token', 'data-site': s.site, 'data-id': t.id, text: 'Revoke' })]),
          ]);
        });
        card.appendChild(el('div', { class: 'scroll' }, [el('table', { class: 'tokens' }, [
          el('thead', {}, [el('tr', {}, ['Id', 'Kind', 'Label', 'Created', 'Expires', ''].map(function (h) { return el('th', { text: h }); }))]),
          el('tbody', {}, rows),
        ])]));
      }
      root.appendChild(card);
    });
  }

  async function load() {
    try {
      var data = await call('GET', '/api/sites');
      state.sites = data.sites;
      $('legacy').hidden = !!data.legacyRetired;
      render();
    } catch (e) { say('Couldn\'t load sites: ' + e.message, true); }
    loadAudit();
  }

  async function loadAudit() {
    var list = $('audit');
    try {
      var data = await call('GET', '/api/audit?limit=25');
      list.replaceChildren();
      if (!data.entries.length) { list.appendChild(el('li', { class: 'muted', text: 'Nothing yet.' })); }
      data.entries.forEach(function (a) {
        var ids = a.token_id ? a.token_id : (a.token_ids || []).join(', ');
        list.appendChild(el('li', {}, [
          el('span', { class: 'muted', text: when(a.at) + ' ' }),
          (a.principal || '?') + ' ' + a.action + ' ' + a.site + (ids ? ' (' + ids + ')' : ''),
        ]));
      });
    } catch (e) { list.replaceChildren(el('li', { class: 'muted', text: 'Couldn\'t load: ' + e.message })); }
  }

  async function act(fn, busy) {
    busy.disabled = true;
    say('');
    try { await fn(); } catch (e) { say(e.message, true); } finally { busy.disabled = false; }
  }

  $('add').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var f = ev.target;
    act(async function () {
      var res = await call('POST', '/api/sites/' + encodeURIComponent(f.site.value.trim()), { label: f.label.value, device: f.device.value.trim() });
      f.reset();
      showToken(res);
      say('Added ' + res.site + '.');
      load();
    }, f.querySelector('button'));
  });

  var rotating = null;
  $('rotate-dlg').addEventListener('close', function () {
    var dlg = $('rotate-dlg'), f = $('rotate-form'), site = rotating;
    rotating = null;
    if (dlg.returnValue !== 'ok' || !site) { return; }
    var overlap = f.overlap.value, device = f.device.value.trim(), label = f.label.value;
    f.reset();
    if (overlap === '0' && !confirm('Old ' + (device ? 'tokens of device ' + device : 'site tokens') + ' of ' + site + ' stop working now, before devices can have the new one. Continue?')) { return; }
    act(async function () {
      var res = await call('POST', '/api/sites/' + encodeURIComponent(site) + '/tokens', { overlap: overlap, label: label, device: device });
      showToken(res);
      say('Rotated ' + site + (res.expiring && res.expiring.length ? ': ' + res.expiring.join(', ') + (overlap === '0' ? ' stopped now' : ' expire after the overlap') : '') + '.');
      load();
    }, $('reload'));
  });

  $('sites').addEventListener('click', function (ev) {
    var b = ev.target.closest('button[data-act]');
    if (!b) { return; }
    var site = b.getAttribute('data-site'), id = b.getAttribute('data-id');
    if (b.getAttribute('data-act') === 'rotate') {
      rotating = site;
      $('rotate-site').textContent = site;
      $('rotate-dlg').returnValue = '';
      $('rotate-dlg').showModal();
      return;
    }
    if (b.getAttribute('data-act') === 'revoke-token') {
      if (!confirm('Revoke token ' + id + ' of ' + site + '? Devices using it are refused within about 90 s.')) { return; }
      act(async function () { await call('DELETE', '/api/sites/' + encodeURIComponent(site) + '/tokens/' + encodeURIComponent(id)); say('Revoked ' + id + '.'); load(); }, b);
      return;
    }
    if (b.getAttribute('data-act') === 'revoke-site') {
      var typed = prompt('Revoke every token of ' + site + '? Its devices are refused within about 90 s. Type the site id to confirm.');
      if (typed !== site) { if (typed !== null) { say('Not revoked: the id didn\'t match.', true); } return; }
      act(async function () { await call('POST', '/api/sites/' + encodeURIComponent(site) + '/revoke'); say('Revoked ' + site + '.'); load(); }, b);
    }
  });

  $('copy').addEventListener('click', async function () {
    try { await navigator.clipboard.writeText($('token-value').value); $('copy').textContent = 'Copied'; }
    catch (e) { $('token-value').select(); $('copy').textContent = 'Press Ctrl/Cmd+C'; }
  });
  $('token-done').addEventListener('click', function () { $('token-dlg').close(); });
  $('token-dlg').addEventListener('close', forgetToken);
  $('token-dlg').addEventListener('cancel', function (ev) {
    if (!confirm('Close without storing the token? It can\'t be shown again.')) { ev.preventDefault(); }
  });
  $('reload').addEventListener('click', load);
  $('reload-audit').addEventListener('click', loadAudit);

  call('GET', '/api/me').then(function (m) { $('me').textContent = 'Signed in as ' + m.principal; }).catch(function () {});
  load();
})();
`;
