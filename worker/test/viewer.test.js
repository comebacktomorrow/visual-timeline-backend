/* The standalone viewer behind Cloudflare Access: web/app.html, served by the
 * admin Worker on its Access-protected host, reads with the Access JWT and no
 * viewer key; the upload Worker's own reads (Grafana, unattended screens) are
 * unchanged. No Cloudflare account and no installs: R2, the web assets and the
 * Access certs endpoint are fakes, and the JWTs are signed here. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import admin from '../admin/src/index.js';
import { _clearKeyCache } from '../admin/src/access.js';
import upload from '../src/index.js';

const TEAM = 'https://team-a.cloudflareaccess.com';
const AUD = 'aud-0123456789abcdef';
const ADMIN = 'admin-a@example.com';
const VIEWER = 'viewer-a@example.com';      // let in by the Access policy, not an admin
const ORIGIN = 'https://admin.example';
const VIEWER_KEY = 'viewer-key-0123456789';
const MIN = 60e3;
const NOW = Math.floor(Date.now() / MIN) * MIN;
const WEB = new URL('../../web/', import.meta.url);

/* ---------------- fakes ---------------- */

async function keypair(kid) {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  return { kid, privateKey, jwk: { kty: 'RSA', kid, alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e } };
}
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
async function sign(key, claims, { kid = key.kid } = {}) {
  const head = b64u(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })) + '.' + b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(head));
  return head + '.' + b64u(new Uint8Array(sig));
}
const claimsFor = (email, over = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return { aud: [AUD], email, iss: TEAM, iat: now, nbf: now, exp: now + 3600, type: 'app', sub: 'user-1', ...over };
};

const KEY = await keypair('kid-1');
const OTHER = await keypair('kid-1');     // same kid, different key: a forged signature
_clearKeyCache();

/* R2 holding two sites' registry and an hour of 60 s frames for each. */
function frames() {
  const index = { sites: {} };
  const keys = [];
  for (const site of ['site-a', 'site-b']) {
    index.sites[site] = { 'source-1': { cadence: MIN, history: [{ since: NOW - 3600e3, variant: 'lo', cadence: MIN }] } };
    for (let t = NOW - 3600e3; t <= NOW; t += MIN) {keys.push(`lo/${site}/source-1/${t}.jpg`);}
  }
  keys.sort();
  const stats = { gets: 0, lists: 0, puts: 0 };
  return {
    stats,
    async list({ prefix, limit = 1000, startAfter, cursor }) {
      stats.lists++;
      let i = cursor ? Number(cursor) : keys.findIndex((k) => k > (startAfter ?? ''));
      if (i < 0) {i = keys.length;}
      const page = keys.slice(i, i + limit).filter((k) => k.startsWith(prefix));
      return { objects: page.map((key) => ({ key })), truncated: i + limit < keys.length, cursor: String(i + limit) };
    },
    async get(key) {
      stats.gets++;
      if (key === 'index.json') {return { text: async () => JSON.stringify(index) };}
      return keys.includes(key) ? { body: 'jpeg', httpEtag: '"etag"' } : null;
    },
    async put() { stats.puts++; return {}; },
  };
}

/* The Workers assets binding over web/. */
function assets() {
  const calls = [];
  return {
    calls,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      try {
        const body = readFileSync(new URL('.' + path, WEB));
        const type = path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8';
        return new Response(body, { headers: { 'content-type': type, 'cache-control': 'public, max-age=0, must-revalidate' } });
      } catch { return new Response('not found', { status: 404 }); }
    },
  };
}

globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = typeof input === 'string' ? input : input.url;
  if (u === TEAM + '/cdn-cgi/access/certs') {return Response.json({ keys: [KEY.jwk] });}
  return realFetch(input, init);
};

/* The admin Worker with the viewer set up (FRAMES and ASSETS bound). */
function deployment({ viewer = true, env: extra = {} } = {}) {
  const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_PRINCIPALS: JSON.stringify([ADMIN]), ...extra };
  const calls = { registry: 0 };
  env.SITE_REGISTRY = { idFromName: (n) => n, get: () => ({ fetch: () => { calls.registry++; return Response.json({}); } }) };
  if (viewer) {
    env.FRAMES = frames();
    env.ASSETS = assets();
  }
  return { env, calls };
}

async function req(d, method, path, { jwt, headers = {}, body } = {}) {
  const h = { ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...headers };
  const res = await admin.fetch(new Request(ORIGIN + path, { method, headers: h, body }), d.env, { waitUntil() {} });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, body: type.startsWith('application/json') ? await res.json() : type.startsWith('image/') ? null : await res.text() };
}

async function logged(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(orig)) {console[level] = (...a) => lines.push(a.map(String).join(' '));}
  try { await fn(); } finally { Object.assign(console, orig); }
  return lines;
}

const jwtAdmin = await sign(KEY, claimsFor(ADMIN));
const jwtViewer = await sign(KEY, claimsFor(VIEWER));
const framesPath = (site = 'site-a') => `/frames?site=${site}&source=source-1&from=${NOW - 3600e3}&to=${NOW}&step=${5 * MIN}`;

/* ---------------- accepted ---------------- */

test('anyone the Access policy lets in can use the viewer: page, script, every site, images on this host', async () => {
  const d = deployment();
  const front = await req(d, 'GET', '/', { jwt: jwtViewer });
  assert.equal(front.status, 200, 'the viewer is the front page');
  assert.match(front.body, /<script src="vt-core\.js"><\/script>/);
  assert.match(front.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  d.env.ASSETS.calls.length = 0;
  const page = await req(d, 'GET', '/app.html', { jwt: jwtViewer });
  assert.equal(page.status, 200);
  assert.match(page.body, /<script src="vt-core\.js"><\/script>/);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const core = await req(d, 'GET', '/vt-core.js', { jwt: jwtViewer });
  assert.equal(core.status, 200);
  assert.match(core.body, /var VTCore/);
  assert.deepEqual(d.env.ASSETS.calls, ['/app.html', '/vt-core.js'], 'only the viewer files come from the assets');

  const sources = await req(d, 'GET', '/sources', { jwt: jwtViewer });
  assert.equal(sources.status, 200);
  assert.deepEqual(sources.body.map((s) => s.site), ['site-a', 'site-b'], 'every site: the Access policy decides who looks');
  assert.equal(sources.headers.get('access-control-allow-origin'), null, 'same-origin only');

  for (const site of ['site-a', 'site-b']) {
    const f = await req(d, 'GET', framesPath(site), { jwt: jwtViewer });
    assert.equal(f.status, 200);
    assert.ok(f.body.length > 0);
    for (const row of f.body) {
      const u = new URL(row.url);
      assert.equal(u.origin, ORIGIN, 'images are on this host, so the Access cookie goes with them');
      assert.equal(u.search, '', 'no key and no signature in an image URL');
    }
    const img = await req(d, 'GET', new URL(f.body[0].url).pathname, { jwt: jwtViewer });
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.equal(img.headers.get('access-control-allow-origin'), null);
  }
  const states = await req(d, 'GET', '/states', { jwt: jwtViewer });
  assert.equal(states.status, 200);
  assert.equal(d.calls.registry, 0);
});

test('the viewer reads with no key in the page URL: the core sends no header and adds no ?k=', async () => {
  const d = deployment();
  const VTCore = new Function(readFileSync(new URL('vt-core.js', WEB), 'utf8') + '\nreturn VTCore;')();
  const seen = [];
  const prev = globalThis.fetch;
  // the browser on the Access host: same-origin calls, the Access edge adds the JWT from the cookie
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    if (u.origin !== ORIGIN) {return prev(input, init);}
    const headers = new Headers(init.headers);
    seen.push({ path: u.pathname + u.search, authorization: headers.get('authorization') });
    headers.set('cf-access-jwt-assertion', jwtViewer);
    return admin.fetch(new Request(u, { ...init, headers }), d.env, { waitUntil() {} });
  };
  try {
    // what app.html and index.html do when the address has no k
    const api = VTCore.makeApiBackend(ORIGIN, '');
    const list = await api.kiosks(null);
    assert.deepEqual(list.map((s) => s.site), ['site-a', 'site-b']);
    const rows = await api.frames('site-a', 'source-1', NOW - 3600e3, NOW, 5 * MIN);
    assert.ok(rows.length > 0);
    for (const r of rows) {assert.doesNotMatch(r.url, /[?&]k=/, 'no key in an image URL');}
  } finally { globalThis.fetch = prev; }
  assert.ok(seen.length >= 2);
  for (const s of seen) {
    assert.equal(s.authorization, null, `${s.path}: no Authorization header`);
    assert.doesNotMatch(s.path, /[?&]k=/, `${s.path}: no key in the address`);
  }
});

test('a signed-in person who is not an admin gets the viewer, and nothing of the admin page or API', async () => {
  const d = deployment();
  const lines = await logged(async () => {
    for (const [method, path] of [['GET', '/admin'], ['GET', '/admin/'], ['GET', '/admin/app.js'], ['GET', '/admin/app.css'], ['GET', '/index.html'], ['GET', '/api/me'], ['GET', '/api/sites'],
      ['GET', '/api/audit'], ['POST', '/api/sites/site-a'], ['POST', '/api/sites/site-a/revoke']]) {
      const r = await req(d, method, path, { jwt: jwtViewer, headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(r.status, 403, `${method} ${path}`);
    }
  });
  assert.equal(d.calls.registry, 0, 'never reaches the registry');
  assert.ok(lines.some((l) => l.includes('not in ADMIN_PRINCIPALS') && l.includes(VIEWER)));

  // an admin gets the admin page at /admin, and the same viewer at /
  const a = await req(d, 'GET', '/admin', { jwt: jwtAdmin });
  assert.equal(a.status, 200);
  assert.match(a.body, /<title>Site tokens<\/title>/);
  const v = await req(d, 'GET', '/', { jwt: jwtAdmin });
  assert.equal(v.status, 200);
  assert.match(v.body, /vt-core\.js/);
});

/* ---------------- refused ---------------- */

test('without a valid Access JWT the viewer serves nothing and reads nothing', async () => {
  const d = deployment();
  const now = Math.floor(Date.now() / 1000);
  const cases = {
    'no header': null,
    'garbage': 'a.b.c',
    'forged signature': await sign(OTHER, claimsFor(VIEWER)),
    'unknown kid': await sign(KEY, claimsFor(VIEWER), { kid: 'kid-unknown' }),
    'wrong aud': await sign(KEY, claimsFor(VIEWER, { aud: ['aud-other'] })),
    'wrong iss': await sign(KEY, claimsFor(VIEWER, { iss: 'https://team-b.cloudflareaccess.com' })),
    'expired': await sign(KEY, claimsFor(VIEWER, { exp: now - 120 })),
    'service token (no email)': await sign(KEY, claimsFor(undefined, { common_name: 'client-id.access' })),
  };
  const lines = await logged(async () => {
    for (const [name, jwt] of Object.entries(cases)) {
      for (const path of ['/', '/app.html', '/admin', '/vt-core.js', '/sources', framesPath(), '/states', `/frame/lo/site-a/source-1/${NOW}.jpg`]) {
        const r = await req(d, 'GET', path, { jwt });
        assert.equal(r.status, 403, `${name}: ${path}`);
        assert.equal(r.body, 'forbidden');
      }
    }
  });
  assert.deepEqual(d.env.FRAMES.stats, { gets: 0, lists: 0, puts: 0 }, 'the bucket is never touched');
  assert.deepEqual(d.env.ASSETS.calls, []);
  for (const jwt of Object.values(cases).filter(Boolean)) {
    assert.ok(lines.every((l) => !l.includes(jwt)), 'no JWT in the log');
  }
});

test('a viewer key is no way in on the Access host, as Bearer or ?k=', async () => {
  const d = deployment({ env: { VIEWER_TOKEN: VIEWER_KEY, OPEN_READS: '1' } });
  await logged(async () => {
    for (const path of ['/sources', framesPath(), `/frame/lo/site-a/source-1/${NOW}.jpg?k=${VIEWER_KEY}`, `/app.html?k=${VIEWER_KEY}`]) {
      assert.equal((await req(d, 'GET', path, { headers: { authorization: 'Bearer ' + VIEWER_KEY } })).status, 403, path);
    }
  });
  assert.deepEqual(d.env.FRAMES.stats, { gets: 0, lists: 0, puts: 0 });
});

test('the Access host takes no writes to the frames API, from anyone', async () => {
  const d = deployment();
  await logged(async () => {
    for (const jwt of [jwtAdmin, jwtViewer]) {
      for (const [method, path] of [['POST', '/upload'], ['POST', '/declare'], ['POST', '/reindex'], ['POST', '/frames'], ['PUT', '/frame/lo/site-a/source-1/1.jpg']]) {
        const r = await req(d, method, path, { jwt, headers: { authorization: 'Bearer x', 'x-site': 'site-a', 'x-source': 'source-1' }, body: 'x' });
        assert.ok(r.status === 403 || r.status === 404, `${method} ${path}: ${r.status}`);
      }
    }
  });
  assert.equal(d.env.FRAMES.stats.puts, 0);
  assert.equal(d.env.ASSETS.calls.length, 0, 'sim.html, index.html and the rest of web/ are not served here');
});

test('without FRAMES and ASSETS bound, the admin Worker is the admin page alone', async () => {
  const d = deployment({ viewer: false });
  await logged(async () => {
    assert.equal((await req(d, 'GET', '/', { jwt: jwtViewer })).status, 403, 'no viewer here, and not an admin');
    const root = await req(d, 'GET', '/', { jwt: jwtAdmin });
    assert.equal(root.status, 302, 'an admin is sent on to the admin page');
    assert.equal(root.headers.get('location'), '/admin');
    assert.equal((await req(d, 'GET', '/sources', { jwt: jwtViewer })).status, 403);
    assert.equal((await req(d, 'GET', '/app.html', { jwt: jwtAdmin })).status, 404);
    assert.equal((await req(d, 'GET', '/sources', { jwt: jwtAdmin })).status, 404);
  });
});

/* ---------------- the upload Worker, unchanged ---------------- */

test('on the upload Worker, viewer-token reads are unchanged and an Access JWT grants nothing', async () => {
  const env = { FRAMES: frames(), ASSETS: assets(), VIEWER_TOKEN: VIEWER_KEY,
    // even with Access settings copied into its config, the upload Worker doesn't read a JWT
    ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
  const call = (path, headers = {}) => upload.fetch(new Request('https://w.example' + path, { headers }), env, { waitUntil() {} });
  const bearer = { authorization: 'Bearer ' + VIEWER_KEY };

  // Grafana's server-side reads
  const s = await call('/sources', bearer);
  assert.equal(s.status, 200);
  assert.equal(s.headers.get('access-control-allow-origin'), '*');
  const f = await call(framesPath(), bearer);
  assert.equal(f.status, 200);
  const rows = await f.json();
  assert.ok(rows.length > 0);
  assert.equal(new URL(rows[0].url).origin, 'https://w.example');
  // an unattended screen's ?k= on image URLs
  assert.equal((await call(`/frame/lo/site-a/source-1/${NOW}.jpg?k=${VIEWER_KEY}`)).status, 200);

  for (const path of ['/sources', framesPath(), `/frame/lo/site-a/source-1/${NOW}.jpg`]) {
    assert.equal((await call(path, { 'cf-access-jwt-assertion': jwtAdmin })).status, 401, path);
    assert.equal((await call(path)).status, 401, path);
  }
});
