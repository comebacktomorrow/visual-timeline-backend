/* The site tokens admin Worker (worker/admin, docs/SITE-TOKENS.md phase 1b):
 * the Access JWT check, the Durable Object's serialised writes, records the
 * upload Worker accepts, and no token in logs or the audit log. No Cloudflare
 * account and no installs: KV, the Durable Object's storage and the Access
 * certs endpoint are fakes, and the JWTs are signed here. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import admin, { SiteRegistry } from '../admin/src/index.js';
import { _clearKeyCache, parsePrincipals } from '../admin/src/access.js';
import upload from '../src/index.js';
import { sites, LEGACY_MARKER } from '../scripts/sites.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const TEAM = 'https://team-a.cloudflareaccess.com';
const AUD = 'aud-0123456789abcdef';
const ADMIN = 'admin-a@example.com';
const ORIGIN = 'https://admin.example';
const DAY = 864e5;
const tick = () => new Promise((r) => setTimeout(r, Math.random() * 3));

/* ---------------- fakes ---------------- */

/* The Workers KV binding: get → string|null, put, list({prefix}). With
 * stale, an overwrite is never visible to get() (the measured worst case,
 * held forever); with slow, every call yields so concurrent writes interleave. */
function fakeKv({ stale = false, slow = false } = {}) {
  const map = new Map();
  return {
    map,
    async get(key) {
      if (slow) {await tick();}
      const e = map.get(key);
      return e ? (stale ? e.first : e.value) : null;
    },
    async put(key, value) {
      if (slow) {await tick();}
      assert.equal(typeof value, 'string');
      const e = map.get(key);
      map.set(key, { value, first: e ? e.first : value });
    },
    async list({ prefix = '' } = {}) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
    },
    record(site) { const e = map.get('site:' + site); return e && JSON.parse(e.value); },
  };
}

/* Durable Object storage (the key-value API): structured clones, list() in key order. */
function fakeStorage() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.has(key) ? structuredClone(map.get(key)) : undefined; },
    async put(k, v) {
      const entries = typeof k === 'object' ? Object.entries(k) : [[k, v]];
      for (const [key, val] of entries) {map.set(key, structuredClone(val));}
    },
    async list({ prefix = '', start, reverse = false, limit = Infinity } = {}) {
      let keys = [...map.keys()].filter((k) => k.startsWith(prefix) && (start === undefined || k >= start)).sort();
      if (reverse) {keys.reverse();}
      return new Map(keys.slice(0, limit).map((k) => [k, structuredClone(map.get(k))]));
    },
  };
}

async function keypair(kid) {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  return { kid, privateKey, jwk: { kty: 'RSA', kid, alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e } };
}
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
async function sign(key, claims, { kid = key.kid, alg = 'RS256' } = {}) {
  const head = b64u(JSON.stringify({ alg, kid, typ: 'JWT' })) + '.' + b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(head));
  return head + '.' + b64u(new Uint8Array(sig));
}
const claimsFor = (email, over = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return { aud: [AUD], email, iss: TEAM, iat: now, nbf: now, exp: now + 3600, type: 'app', sub: 'user-1', ...over };
};

const KEY = await keypair('kid-1');
const OTHER = await keypair('kid-1');     // same kid, different key: a forged signature
let certsUp = true;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = typeof input === 'string' ? input : input.url;
  if (u === TEAM + '/cdn-cgi/access/certs') {
    return certsUp ? Response.json({ keys: [KEY.jwk] }) : new Response('down', { status: 502 });
  }
  return realFetch(input, init);
};

/* A deployment: the admin Worker with one SiteRegistry instance behind a fake namespace. */
function deployment({ kv = fakeKv(), retired = true, env: extra = {} } = {}) {
  if (retired) {kv.map.set(LEGACY_MARKER, { value: '{}', first: '{}' });}
  const storage = fakeStorage();
  const env = {
    SITE_TOKENS: kv, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_PRINCIPALS: JSON.stringify([ADMIN]), ...extra,
  };
  const registry = new SiteRegistry({ storage }, env);
  const calls = { registry: 0 };
  env.SITE_REGISTRY = {
    idFromName: (n) => n,
    get: () => ({ fetch: (req) => { calls.registry++; return registry.fetch(req); } }),
  };
  return { env, kv, storage, registry, calls };
}

let jwtAdmin;
async function req(d, method, path, { body, jwt = jwtAdmin, headers = {} } = {}) {
  const h = { ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...headers };
  if (body !== undefined) {h['content-type'] ??= 'application/json'; h.origin ??= ORIGIN;}
  const res = await admin.fetch(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), d.env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, body: type.startsWith('application/json') ? await res.json() : await res.text() };
}
const post = (d, path, body = {}, o) => req(d, 'POST', path, { body, ...o });

/* The upload Worker's bodyless probe against the same namespace: 411 accepted, 401 refused. */
async function probe(kv, site, token) {
  const binding = { get: async (k) => (kv.map.get(k) ? kv.map.get(k).value : null) };   // fresh isolate memo
  const res = await upload.fetch(new Request('https://w.example/upload', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'x-site': site, 'x-source': 'probe', 'x-cadence': '60', 'x-variant': 'lo' },
  }), { FRAMES: {}, SITE_TOKENS: binding, ASSETS: { fetch: () => new Response('') } }, { waitUntil() {} });
  return res.status;
}

async function logged(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(orig)) {console[level] = (...a) => lines.push(a.map(String).join(' '));}
  try { await fn(); } finally { Object.assign(console, orig); }
  return lines;
}

jwtAdmin = await sign(KEY, claimsFor(ADMIN));

/* ---------------- refusing ---------------- */

test('unconfigured, the admin Worker refuses everything and never reaches the registry', async () => {
  for (const unset of ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ADMIN_PRINCIPALS']) {
    for (const value of [undefined, '']) {
      const d = deployment({ env: { [unset]: value } });
      let a, b, c;
      const lines = await logged(async () => {
        a = await req(d, 'GET', '/');
        b = await req(d, 'GET', '/api/sites');
        c = await post(d, '/api/sites/site-a');
      });
      assert.deepEqual([a.status, b.status, c.status], [503, 503, 503], unset);
      assert.equal(d.calls.registry, 0);
      assert.ok(lines.every((l) => l.includes(unset)), 'the log says what is missing');
    }
  }
  // an allow-list that can't be read, or lists nobody, is unset too
  for (const bad of ['not json', '[]', '{}', '"x"', '{"a@example.com": {"role": "reader"}}']) {
    assert.equal(parsePrincipals(bad), null, bad);
    const d = deployment({ env: { ADMIN_PRINCIPALS: bad } });
    await logged(async () => assert.equal((await req(d, 'GET', '/api/sites')).status, 503, bad));
  }
});

test('the Access JWT: every way it can be wrong is refused', async () => {
  const d = deployment();
  const now = Math.floor(Date.now() / 1000);
  const cases = {
    'no header': null,
    'not a jwt': 'nope',
    'garbage parts': 'a.b.c',
    'forged signature': await sign(OTHER, claimsFor(ADMIN)),
    'alg none': (await sign(KEY, claimsFor(ADMIN), { alg: 'none' })).split('.').slice(0, 2).join('.') + '.',
    'alg HS256': await sign(KEY, claimsFor(ADMIN), { alg: 'HS256' }),
    'unknown kid': await sign(KEY, claimsFor(ADMIN), { kid: 'kid-unknown' }),
    'wrong aud': await sign(KEY, claimsFor(ADMIN, { aud: ['aud-other'] })),
    'wrong iss': await sign(KEY, claimsFor(ADMIN, { iss: 'https://team-b.cloudflareaccess.com' })),
    'expired': await sign(KEY, claimsFor(ADMIN, { exp: now - 120 })),
    'not yet valid': await sign(KEY, claimsFor(ADMIN, { nbf: now + 600 })),
    'no exp': await sign(KEY, claimsFor(ADMIN, { exp: undefined })),
    'not an admin': await sign(KEY, claimsFor('someone@example.com')),
    'service token (no email)': await sign(KEY, claimsFor(undefined, { common_name: 'client-id.access' })),
  };
  const lines = await logged(async () => {
    for (const [name, jwt] of Object.entries(cases)) {
      for (const [method, path] of [['GET', '/'], ['GET', '/api/sites'], ['POST', '/api/sites/site-a']]) {
        const r = await req(d, method, path, { jwt, ...(method === 'POST' ? { body: {} } : {}) });
        assert.equal(r.status, 403, `${name}: ${method} ${path}`);
        assert.equal(r.body, 'forbidden', 'the reason stays in the log');
      }
    }
  });
  assert.equal(d.calls.registry, 0, 'a refused request never reaches the registry');
  for (const jwt of Object.values(cases).filter(Boolean)) {
    assert.ok(lines.every((l) => !l.includes(jwt)), 'no JWT in the log');
  }
  const ok = await req(d, 'GET', '/api/me');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { principal: ADMIN });
  // case doesn't matter in the allow-list, and the design's role map works
  const d2 = deployment({ env: { ADMIN_PRINCIPALS: JSON.stringify({ 'Admin-A@Example.com': { role: 'admin', sites: '*' } }) } });
  assert.equal((await req(d2, 'GET', '/api/me', { jwt: await sign(KEY, claimsFor('ADMIN-A@example.com')) })).status, 200);
});

test('Access certs unavailable: refused, not let through', async () => {
  _clearKeyCache();
  certsUp = false;
  try {
    const d = deployment();
    await logged(async () => assert.equal((await req(d, 'GET', '/api/sites')).status, 503));
    assert.equal(d.calls.registry, 0);
  } finally { certsUp = true; }
});

test('writes must be same-origin JSON', async () => {
  const d = deployment();
  await logged(async () => {
    assert.equal((await post(d, '/api/sites/site-a', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await post(d, '/api/sites/site-a', {}, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await post(d, '/api/sites/site-a', {}, { headers: { 'content-type': 'text/plain' } })).status, 403);
  });
  assert.equal(d.calls.registry, 0);
  assert.equal(d.kv.record('site-a'), undefined);
});

test('the page is served at /admin only to an admin, with a CSP, and never cached', async () => {
  const d = deployment();
  const r = await req(d, 'GET', '/admin');
  assert.equal(r.status, 200);
  assert.match(r.body, /<title>Site tokens<\/title>/);
  assert.match(r.body, /<script src="\/admin\/app\.js"/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await req(d, 'GET', '/admin/')).status, 200);
  assert.equal((await req(d, 'GET', '/admin/app.js')).status, 200);
  assert.equal((await req(d, 'GET', '/admin/app.css')).status, 200);
  // without the viewer, / leads to the admin page
  const root = await req(d, 'GET', '/');
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/admin');
  await logged(async () => assert.equal((await req(d, 'GET', '/admin', { jwt: null })).status, 403));
});

/* ---------------- the records ---------------- */

test('round trip: the upload Worker accepts what the admin Worker minted, through rotate and revoke', async () => {
  const d = deployment();
  await logged(async () => {
    const a = await post(d, '/api/sites/site-a', { label: 'first' });
    assert.equal(a.status, 200);
    assert.match(a.body.token, /^[0-9a-f]{48}$/);
    assert.match(a.body.id, /^k[0-9a-f]{8}$/);
    assert.match(a.body.propagation, /60 s/);
    assert.equal(await probe(d.kv, 'site-a', a.body.token), 411, 'added: accepted');
    assert.equal(await probe(d.kv, 'site-a', 'wrong'), 401);

    const again = await post(d, '/api/sites/site-a');
    assert.equal(again.status, 409, 'add refuses a site that exists');

    const b = await post(d, '/api/sites/site-a/tokens', { overlap: '7d' });
    assert.equal(b.status, 200);
    assert.deepEqual(b.body.expiring, [a.body.id]);
    assert.equal(await probe(d.kv, 'site-a', a.body.token), 411, 'old token works during the overlap');
    assert.equal(await probe(d.kv, 'site-a', b.body.token), 411, 'new token works');
    const exp = d.kv.record('site-a').tokens.find((t) => t.id === a.body.id).expires;
    assert.ok(Math.abs(exp - (Date.now() + 7 * DAY)) < 60e3, 'the old token expires after the overlap');

    const c = await post(d, '/api/sites/site-a/tokens', { overlap: '0' });
    assert.equal(await probe(d.kv, 'site-a', a.body.token), 401, 'cut over: first token gone');
    assert.equal(await probe(d.kv, 'site-a', b.body.token), 401, 'cut over: second token gone');
    assert.equal(await probe(d.kv, 'site-a', c.body.token), 411);

    const dev = await post(d, '/api/sites/site-a/tokens', { device: 'host-1', label: 'host one' });
    assert.equal(await probe(d.kv, 'site-a', dev.body.token), 411, 'a device token');
    const one = await req(d, 'DELETE', `/api/sites/site-a/tokens/${dev.body.id}`, { headers: { origin: ORIGIN } });
    assert.deepEqual(one.body.removed, [dev.body.id]);
    assert.equal(await probe(d.kv, 'site-a', dev.body.token), 401, 'one token revoked');
    assert.equal(await probe(d.kv, 'site-a', c.body.token), 411, 'the others unaffected');

    const all = await post(d, '/api/sites/site-a/revoke');
    assert.equal(all.status, 200);
    assert.equal(all.body.revoked, true);
    assert.equal(await probe(d.kv, 'site-a', c.body.token), 401, 'site revoked');
    assert.deepEqual(d.kv.record('site-a').tokens, [], 'emptied, never deleted');

    const list = await req(d, 'GET', '/api/sites');
    assert.deepEqual(list.body.sites.map((s) => [s.site, s.revoked]), [['site-a', true]]);
    assert.equal(list.body.legacyRetired, true);
    assert.equal((await post(d, '/api/sites/site-a/tokens', {})).status, 200, 'a revoked site can be given a token again');
  });
});

test('API errors: bad ids, unknown sites and tokens, an unretired legacy map', async () => {
  const d = deployment();
  await logged(async () => {
    assert.equal((await post(d, '/api/sites/-bad')).status, 400);
    assert.equal((await post(d, '/api/sites/Site-A')).status, 400);
    assert.equal((await post(d, '/api/sites/site-a', { label: 'x'.repeat(65) })).status, 400);
    assert.equal((await post(d, '/api/sites/site-a', { device: 'Bad Device' })).status, 400);
    assert.equal((await post(d, '/api/sites/site-a/tokens', { overlap: 'soon' })).status, 400);
    assert.equal((await post(d, '/api/sites/site-z/tokens')).status, 404);
    assert.equal((await post(d, '/api/sites/site-z/revoke')).status, 404);
    assert.equal((await req(d, 'GET', '/api/sites/site-z')).status, 404);
    await post(d, '/api/sites/site-a');
    assert.equal((await req(d, 'DELETE', '/api/sites/site-a/tokens/k00000000', { headers: { origin: ORIGIN } })).status, 404);
    for (let i = 0; i < 4; i++) {assert.equal((await post(d, '/api/sites/site-a/tokens')).status, 200);}
    assert.equal((await post(d, '/api/sites/site-a/tokens')).status, 400, 'at most 5 site tokens');
  });
  const u = deployment({ retired: false });
  await logged(async () => {
    const r = await post(u, '/api/sites/site-a');
    assert.equal(r.status, 400);
    assert.match(r.body.error, /legacy/);
  });
  assert.equal(u.kv.record('site-a'), undefined);
});

test('the Durable Object serialises writes: concurrent changes to one site are all kept, though KV reads stale', async () => {
  const d = deployment({ kv: fakeKv({ stale: true, slow: true }) });
  let first;
  await logged(async () => {
    first = await post(d, '/api/sites/site-a');
    const devices = Array.from({ length: 8 }, (_, i) => 'host-' + i);
    const res = await Promise.all(devices.map((device) => post(d, '/api/sites/site-a/tokens', { device })));
    assert.ok(res.every((r) => r.status === 200));
  });
  const stored = await d.storage.get('site:site-a');
  assert.equal(stored.rev, 9, 'one revision per write');
  assert.equal(stored.tokens.length, 9, 'the site token and all eight device tokens');
  assert.deepEqual(JSON.parse(d.kv.map.get('site:site-a').value), stored, 'KV holds the latest copy');
  assert.equal(await probe(d.kv, 'site-a', first.body.token), 411);

  // without the queue, the same writes lose each other (the test can tell)
  const loose = deployment({ kv: fakeKv({ stale: true, slow: true }) });
  loose.registry.serial = (fn) => fn();
  await logged(async () => {
    await post(loose, '/api/sites/site-a');
    await Promise.all(Array.from({ length: 8 }, (_, i) => post(loose, '/api/sites/site-a/tokens', { device: 'host-' + i })));
  });
  assert.ok((await loose.storage.get('site:site-a')).tokens.length < 9, 'unserialised writes are lost');
});

test('a failed KV write stores nothing and hands out no token', async () => {
  const d = deployment();
  await logged(async () => { await post(d, '/api/sites/site-a'); });
  const put = d.kv.put;
  d.kv.put = async () => { throw new Error('kv unavailable'); };
  let r;
  await logged(async () => { r = await post(d, '/api/sites/site-a/tokens'); });
  assert.equal(r.status, 500);
  assert.equal(r.body.token, undefined);
  assert.equal((await d.storage.get('site:site-a')).rev, 1);
  d.kv.put = put;
  await logged(async () => assert.equal((await post(d, '/api/sites/site-a/tokens')).status, 200, 'the queue carries on'));
});

test('the registry seeds itself from KV: records the sites script wrote are kept, a newer one wins, a stale one is ignored', async () => {
  const d = deployment();
  // the sites script (phase 1a) wrote site-a and site-b
  const script = sites({ kv: { get: d.kv.get, put: d.kv.put, list: async (p) => (await d.kv.list({ prefix: p })).keys.map((k) => k.name) },
    journal: { get() {}, set() {} }, by: 'operator' });
  const a1 = await script.add('site-a');
  await script.add('site-b');
  await logged(async () => {
    const list = await req(d, 'GET', '/api/sites');
    assert.deepEqual(list.body.sites.map((s) => s.site), ['site-a', 'site-b']);
    const r = await post(d, '/api/sites/site-a/tokens');
    assert.equal(r.status, 200);
    assert.equal(await probe(d.kv, 'site-a', a1.token), 411, 'the script\'s token survives the first admin write');
    assert.equal(await probe(d.kv, 'site-a', r.body.token), 411);
    assert.equal((await d.storage.get('site:site-a')).rev, 2);

    // the script writes again later (KV now shows a newer revision): that wins
    const a3 = await script.rotate('site-a', { overlap: DAY });
    const r2 = await post(d, '/api/sites/site-a/tokens', { device: 'host-1' });
    const rec = d.kv.record('site-a');
    assert.equal(rec.rev, 4);
    assert.ok(rec.tokens.some((t) => t.id === a3.id) && rec.tokens.some((t) => t.id === r2.body.id));
  });

  // KV serving an old value (rev 1) while the registry holds rev 2: the registry's copy wins
  const s = deployment({ kv: fakeKv({ stale: true }) });
  await logged(async () => {
    const x = await post(s, '/api/sites/site-a');
    const y = await post(s, '/api/sites/site-a/tokens');
    const z = await post(s, '/api/sites/site-a/tokens', { device: 'host-1' });
    const rec = await s.storage.get('site:site-a');
    assert.deepEqual(rec.tokens.map((t) => t.id), [x.body.id, y.body.id, z.body.id]);
  });
});

test('no token, hash or JWT in the logs or the audit log; audit keys sort in time order', async () => {
  const d = deployment();
  const secrets = [jwtAdmin];
  let t = Date.UTC(2026, 11, 8);
  d.registry.now = () => (t += 1000);
  const lines = await logged(async () => {
    const a = await post(d, '/api/sites/site-a');
    const b = await post(d, '/api/sites/site-a/tokens', { overlap: '0' });
    const c = await post(d, '/api/sites/site-b', { device: 'host-1' });
    await req(d, 'DELETE', `/api/sites/site-b/tokens/${c.body.id}`, { headers: { origin: ORIGIN } });
    await post(d, '/api/sites/site-a/revoke');
    for (const r of [a, b, c]) {secrets.push(r.body.token, sha(r.body.token));}
  });
  const audit = [...d.storage.map.entries()].filter(([k]) => k.startsWith('audit:'));
  assert.equal(audit.length, 5);
  for (const [k] of audit) {assert.match(k, /^audit:\d{13}:[0-9a-f]{8}$/);}
  const keys = audit.map(([k]) => k);
  assert.deepEqual([...keys].sort(), keys.slice().sort((x, y) => d.storage.map.get(x).at - d.storage.map.get(y).at));
  const auditText = JSON.stringify(audit);
  const writes = lines.filter((l) => l.includes('admin write'));
  assert.equal(writes.length, 5, 'one log line per write');
  for (const s of secrets) {
    assert.ok(!auditText.includes(s), 'no secret in the audit log');
    assert.ok(lines.every((l) => !l.includes(s)), 'no secret in the logs');
  }
  const entries = audit.map(([, v]) => v);
  assert.deepEqual(entries.map((e) => e.action), ['add', 'rotate', 'add', 'revoke-token', 'revoke-site']);
  assert.ok(entries.every((e) => e.principal === ADMIN && e.site));

  const api = await req(d, 'GET', '/api/audit?site=site-a');
  assert.deepEqual(api.body.entries.map((e) => e.action), ['revoke-site', 'rotate', 'add'], 'newest first, one site');
  assert.ok(!JSON.stringify(api.body).includes('sha256'));
  const list = await req(d, 'GET', '/api/sites');
  assert.ok(!JSON.stringify(list.body).includes('sha256'), 'listings carry no hashes');
});
