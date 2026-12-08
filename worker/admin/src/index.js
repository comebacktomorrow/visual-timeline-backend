/* The site tokens admin Worker (docs/SITE-TOKENS.md §3, phase 1b, first
 * slice): a browser page and a JSON API to list sites and to add, rotate and
 * revoke their upload tokens. It writes the same KV records
 * (SITE_TOKENS, key site:<id>) as worker/scripts/sites.mjs, through one
 * Durable Object (SiteRegistry) that serialises every write and keeps the
 * audit log. The upload Worker only reads them, and is unchanged.
 *
 * The whole hostname sits behind a Cloudflare Access application, and every
 * request, the page included, must also carry a valid Access JWT
 * (access.js). The admin page and API are for emails in ADMIN_PRINCIPALS
 * only. Unconfigured = everything refused.
 *
 * It also serves the standalone viewer (web/app.html) to anyone the Access
 * application lets in, admin or not, when the frames bucket (FRAMES) and the
 * web assets (ASSETS) are bound. Page, API calls and images are all on this
 * host, so the browser's Access cookie authorizes them and no viewer key is
 * in any address. Every signed-in person sees every site: who may look is
 * decided by the Access policy. Grafana, players and unattended screens keep
 * reading from the upload Worker with the viewer token, unchanged.
 *
 *   GET    /, /app.html, /vt-core.js         the standalone viewer
 *   GET    /sources, /frames, /states,       its data reads, as on the upload
 *          /frame/{variant}/{site}/…         Worker (docs/API.md)
 *
 *   GET    /admin                            the admin page (/ leads here when there's no viewer)
 *   GET    /api/me                           {principal}
 *   GET    /api/sites                        every site (ids, labels, dates; never tokens or hashes)
 *   GET    /api/sites/{site}                 one site
 *   POST   /api/sites/{site}                 {label?, device?} create it; returns {id, token} once
 *   POST   /api/sites/{site}/tokens          {overlap?, label?, device?} rotate; returns {id, token} once
 *   DELETE /api/sites/{site}/tokens/{id}     revoke one token
 *   POST   /api/sites/{site}/revoke          revoke the site (the record is emptied, never deleted)
 *   GET    /api/audit?site=&since=&limit=    the audit trail, newest first
 *
 * Deferred to later slices: roles and site scopes, orchestrator service
 * tokens, Idempotency-Key, import, and moving the sites script onto this API.
 */
import { verifyAccess } from './access.js';
import { PAGE_HTML, PAGE_JS, PAGE_CSS } from './page.js';
import { ID_RE, DEFAULT_OVERLAP, parseDuration, SitesError } from '../../lib/site-records.mjs';
import { isReadPath, handleRead } from '../../src/index.js';

export { SiteRegistry } from './registry.js';

const PROPAGATION = 'about 90 s (up to 60 s for KV, 30 s of upload Worker cache)';
const LABEL_MAX = 64;

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/* app.html keeps its script and styles inline, and the core draws with
 * inline styles; everything it loads is on this host */
const VIEWER_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// path → the file in web/: the viewer is the host's front page
const VIEWER_FILES = new Map([['/', '/app.html'], ['/app.html', '/app.html'], ['/vt-core.js', '/vt-core.js']]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      const who = await verifyAccess(request, env);
      if (!who.ok) {
        console.warn(JSON.stringify({ msg: 'admin refused', reason: who.reason, path: url.pathname,
          ...(who.principal ? { principal: who.principal } : {}) }));
        return text(who.status === 503 ? 'admin is not available' : 'forbidden', who.status === 503 ? 503 : 403);
      }
      const viewed = await viewer(request, env, ctx, url);
      if (viewed) {return viewed;}
      if (!who.admin) {
        console.warn(JSON.stringify({ msg: 'admin refused', reason: 'not in ADMIN_PRINCIPALS', path: url.pathname, principal: who.principal }));
        return text('forbidden', 403);
      }
      if (request.method === 'GET' && !url.pathname.startsWith('/api/')) {return page(url.pathname);}
      if (!url.pathname.startsWith('/api/')) {return text('not found', 404);}
      const csrf = crossSite(request, url);
      if (csrf) {
        console.warn(JSON.stringify({ msg: 'admin refused', reason: csrf, path: url.pathname, principal: who.principal }));
        return json({ error: 'cross-site request refused' }, 403);
      }
      return await api(request, env, url, who.principal);
    } catch (err) {
      // a message only: no request headers, no body
      console.error(JSON.stringify({ msg: 'admin error', path: url.pathname, error: String((err && err.message) || err) }));
      return json({ error: 'internal error' }, 500);
    }
  },
};

/* ---------------- the standalone viewer ---------------- */

const viewerEnabled = (env) => Boolean(env.FRAMES && env.ASSETS);

/* The viewer's page, script and data reads, for anyone signed in, or null
 * when the request isn't one (or the viewer isn't set up here). Reads are
 * for every site ({sites: null}); a viewer key (?k=, Bearer) is neither
 * needed nor looked at. */
async function viewer(request, env, ctx, url) {
  if (request.method !== 'GET' || !viewerEnabled(env)) {return null;}
  const file = VIEWER_FILES.get(url.pathname);
  if (file) {
    const res = await env.ASSETS.fetch(new Request(new URL(file, url.origin)));
    const html = file.endsWith('.html');
    const headers = { ...SECURITY, 'content-type': res.headers.get('content-type') || (html ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8') };
    if (html) {headers['content-security-policy'] = VIEWER_CSP;} else {headers['cache-control'] = 'no-cache';}
    return new Response(res.body, { status: res.status, headers });
  }
  if (!isReadPath(url.pathname)) {return null;}
  const res = await handleRead(url, env, ctx, { sites: null });
  // same-origin only: none of the upload Worker's CORS headers
  const out = new Response(res.body, res);
  for (const h of [...out.headers.keys()]) {if (h.startsWith('access-control-')) {out.headers.delete(h);}}
  for (const [h, v] of Object.entries(SECURITY)) {if (h !== 'cache-control') {out.headers.set(h, v);}}
  return out;
}

/* A browser page on another origin can't make these calls: writes must be
 * same-origin JSON (a cross-site form can't send application/json without a
 * preflight, which nothing here answers). */
function crossSite(request, url) {
  if (request.method === 'GET' || request.method === 'HEAD') {return null;}
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) {return 'origin ' + origin;}
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') {return 'sec-fetch-site ' + site;}
  if (request.method === 'POST' && !/^application\/json\b/i.test(request.headers.get('content-type') || '')) {return 'not json';}
  return null;
}

async function api(request, env, url, principal) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1);   // after 'api'
  const m = request.method;
  const ip = request.headers.get('cf-connecting-ip') || undefined;
  const call = (op, args = {}) => registry(env, op, { ...args, principal, ip });

  if (parts[0] === 'me' && parts.length === 1 && m === 'GET') {return json({ principal });}
  if (parts[0] === 'audit' && parts.length === 1 && m === 'GET') {
    const site = url.searchParams.get('site') || undefined;
    if (site && !ID_RE.test(site)) {return json({ error: 'bad site id' }, 400);}
    return call('audit', { site, since: Number(url.searchParams.get('since')) || undefined, limit: url.searchParams.get('limit') || undefined });
  }
  if (parts[0] !== 'sites') {return json({ error: 'not found' }, 404);}
  if (parts.length === 1 && m === 'GET') {return call('list');}

  const site = parts[1];
  if (!ID_RE.test(site)) {return json({ error: 'bad site id: lowercase letters, digits, - and _, at most 63, not starting with - or _' }, 400);}
  if (parts.length === 2 && m === 'GET') {return call('get', { site });}

  let body;
  try {
    body = m === 'POST' ? await readBody(request) : {};
  } catch (err) {
    return json({ error: err instanceof SitesError ? err.message : 'bad request body' }, 400);
  }
  if (parts.length === 2 && m === 'POST') {return issued(await call('add', { site, label: body.label, device: body.device }));}
  if (parts.length === 3 && parts[2] === 'tokens' && m === 'POST') {
    return issued(await call('rotate', { site, overlap: body.overlap, label: body.label, device: body.device }));
  }
  if (parts.length === 4 && parts[2] === 'tokens' && m === 'DELETE') {
    if (!/^k[0-9a-f]{8}$/.test(parts[3])) {return json({ error: 'bad token id' }, 400);}
    return call('revoke', { site, id: parts[3] });
  }
  if (parts.length === 3 && parts[2] === 'revoke' && m === 'POST') {return call('revoke', { site });}
  return json({ error: 'not found' }, 404);
}

/* {label?, device?, overlap?} checked and normalised; overlap → ms */
async function readBody(request) {
  const raw = await request.text();
  if (raw.length > 4096) {throw new SitesError('request body too large');}
  let b;
  try { b = raw ? JSON.parse(raw) : {}; } catch { throw new SitesError('request body isn\'t JSON'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) {throw new SitesError('request body must be a JSON object');}
  const out = {};
  if (b.label !== undefined && b.label !== '') {
    if (typeof b.label !== 'string' || b.label.length > LABEL_MAX || /[\u0000-\u001f]/.test(b.label)) {throw new SitesError(`label: a string of at most ${LABEL_MAX} characters`);}
    out.label = b.label.trim();
  }
  if (b.device !== undefined && b.device !== '') {
    if (typeof b.device !== 'string' || !ID_RE.test(b.device)) {throw new SitesError('device: same rules as a site id');}
    out.device = b.device;
  }
  out.overlap = b.overlap === undefined || b.overlap === '' ? DEFAULT_OVERLAP
    : typeof b.overlap === 'number' && Number.isFinite(b.overlap) && b.overlap >= 0 ? Math.floor(b.overlap)
      : parseDuration(b.overlap);
  return out;
}

async function registry(env, op, args) {
  const stub = env.SITE_REGISTRY.get(env.SITE_REGISTRY.idFromName('registry'));
  const res = await stub.fetch(new Request('https://registry/' + op, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
  }));
  return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json', ...SECURITY } });
}

/* a response carrying a new token: shown once, never cached */
async function issued(res) {
  if (!res.ok) {return res;}
  const body = await res.json();
  return json({ ...body, propagation: PROPAGATION });
}

/* The admin page lives under /admin; / is the viewer, or, where the viewer
 * isn't set up, a way to the admin page. */
function page(path) {
  if (path === '/admin' || path === '/admin/') {
    return new Response(PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, ...SECURITY } });
  }
  if (path === '/admin/app.js') {return new Response(PAGE_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', ...SECURITY } });}
  if (path === '/admin/app.css') {return new Response(PAGE_CSS, { headers: { 'content-type': 'text/css; charset=utf-8', ...SECURITY } });}
  if (path === '/') {return new Response(null, { status: 302, headers: { location: '/admin', ...SECURITY } });}
  return text('not found', 404);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...SECURITY } });
}
function text(body, status) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...SECURITY } });
}
