/* Write auth with per-site token records in KV (SITE_TOKENS), and the
 * UPLOAD_TOKENS fallback (docs/SITE-TOKENS.md §2). No Cloudflare account
 * needed: the KV namespace is a Map. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');

/* A KV namespace the worker only reads: get(key) → string | null. */
function kv(records = {}, { fail = false } = {}) {
  const map = new Map(Object.entries(records).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const stats = { gets: 0 };
  return {
    stats,
    async get(key) {
      stats.gets++;
      if (fail) {throw new Error('kv unavailable');}
      return map.has(key) ? map.get(key) : null;
    },
    async put() { throw new Error('the upload worker must never write SITE_TOKENS'); },
  };
}

const call = (path, env, init) =>
  worker.fetch(new Request('https://w.example' + path, init),
    { ASSETS: { fetch: () => new Response('') }, FRAMES: {}, ...env }, { waitUntil() {} });

/* The bodyless probe: 411 = authorized, 401 = refused, 400 = malformed id.
 * It stops before touching R2, so FRAMES can be empty. */
const probe = (env, site, token) => call('/upload', env, {
  method: 'POST',
  headers: {
    ...(token === undefined ? {} : { authorization: 'Bearer ' + token }),
    'x-site': site, 'x-source': 'probe', 'x-cadence': '60', 'x-variant': 'lo',
  },
});

/* Collects everything the worker logs while fn runs. */
async function logged(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(orig)) {console[level] = (m) => lines.push({ level, m: String(m) });}
  try { await fn(); } finally { Object.assign(console, orig); }
  return lines;
}
const parsed = (lines) => lines.map((l) => { try { return { level: l.level, ...JSON.parse(l.m) }; } catch { return l; } });

const LEGACY = JSON.stringify({ 'site-a': 'legacy-a', 'site-b': 'legacy-b' });

test('without SITE_TOKENS, write auth is exactly UPLOAD_TOKENS, and logs nothing new', async () => {
  const env = { UPLOAD_TOKENS: LEGACY };
  let statuses;
  const lines = await logged(async () => {
    statuses = [
      (await probe(env, 'site-a', 'legacy-a')).status,
      (await probe(env, 'site-a', 'wrong')).status,
      (await probe(env, 'site-b', 'legacy-a')).status,
      (await probe(env, 'site-c', 'legacy-a')).status,
      (await probe(env, 'site-a', undefined)).status,
      (await probe(env, '-bad', 'legacy-a')).status,
    ];
  });
  assert.deepEqual(statuses, [411, 401, 401, 401, 401, 400]);
  assert.deepEqual(lines, [], 'no auth log lines without the binding');
});

test('with SITE_TOKENS bound but no record, a site falls back to UPLOAD_TOKENS, and says so once', async () => {
  const env = { UPLOAD_TOKENS: LEGACY, SITE_TOKENS: kv() };
  let a, b;
  const lines = parsed(await logged(async () => {
    a = (await probe(env, 'site-a', 'legacy-a')).status;
    b = (await probe(env, 'site-a', 'legacy-a')).status;
  }));
  assert.equal(a, 411);
  assert.equal(b, 411);
  const fallback = lines.filter((l) => /legacy fallback/.test(l.msg));
  assert.equal(fallback.length, 1, 'once per isolate per site');
  assert.equal(fallback[0].site, 'site-a');
});

test('a site KV has a record of is decided by the record alone', async () => {
  const env = {
    UPLOAD_TOKENS: LEGACY,
    SITE_TOKENS: kv({ 'site:site-a': { tokens: [{ id: 'k0000001', sha256: sha('kv-a') }] } }),
  };
  let statuses;
  const lines = parsed(await logged(async () => {
    statuses = [
      (await probe(env, 'site-a', 'kv-a')).status,
      (await probe(env, 'site-a', 'legacy-a')).status,
      (await probe(env, 'site-b', 'kv-a')).status,
      (await probe(env, 'site-b', 'legacy-b')).status,
    ];
  }));
  assert.deepEqual(statuses, [411, 401, 401, 411],
    'the KV token works; the legacy one is shadowed; a token only works for its own site; other sites still fall back');
  assert.ok(lines.some((l) => l.msg === 'upload accepted' && l.site === 'site-a' && l.token === 'k0000001'),
    'the matched token id is logged');
  assert.ok(lines.some((l) => l.msg === 'upload refused' && l.site === 'site-a' && l.reason === 'bad-token'));
});

test('an empty record revokes the site, even with a valid legacy token', async () => {
  const env = { UPLOAD_TOKENS: LEGACY, SITE_TOKENS: kv({ 'site:site-a': { tokens: [] } }) };
  let status;
  const lines = parsed(await logged(async () => { status = (await probe(env, 'site-a', 'legacy-a')).status; }));
  assert.equal(status, 401);
  assert.ok(lines.some((l) => l.msg === 'upload refused' && l.reason === 'revoked'));
});

test('rotation overlap: an expired token is refused, the new one accepted', async () => {
  const env = {
    SITE_TOKENS: kv({
      'site:site-a': {
        tokens: [
          { id: 'k-old', sha256: sha('old'), expires: Date.now() - 1000 },
          { id: 'k-mid', sha256: sha('mid'), expires: Date.now() + 3600e3 },
          { id: 'k-new', sha256: sha('new') },
        ],
      },
    }),
  };
  let statuses;
  const lines = parsed(await logged(async () => {
    statuses = [
      (await probe(env, 'site-a', 'old')).status,
      (await probe(env, 'site-a', 'mid')).status,
      (await probe(env, 'site-a', 'new')).status,
    ];
  }));
  assert.deepEqual(statuses, [401, 411, 411]);
  assert.ok(lines.some((l) => l.msg === 'upload refused' && l.reason === 'expired'));
});

test('a site in neither KV nor UPLOAD_TOKENS is refused as never provisioned', async () => {
  const env = { UPLOAD_TOKENS: LEGACY, SITE_TOKENS: kv() };
  let status;
  const lines = parsed(await logged(async () => { status = (await probe(env, 'site-c', 'legacy-a')).status; }));
  assert.equal(status, 401);
  assert.ok(lines.some((l) => l.msg === 'upload refused' && l.site === 'site-c' && l.reason === 'no-site'));
});

test('an unreadable record refuses the site instead of falling back', async () => {
  const cases = { 'bad-1': 'not json', 'bad-2': '{"tokens": "x"}', 'bad-3': '[]' };
  for (const [site, bad] of Object.entries(cases)) {
    const env = { UPLOAD_TOKENS: JSON.stringify({ [site]: 'legacy' }), SITE_TOKENS: kv({ ['site:' + site]: bad }) };
    let status;
    const lines = parsed(await logged(async () => { status = (await probe(env, site, 'legacy')).status; }));
    assert.equal(status, 401, `record ${bad}`);
    assert.ok(lines.some((l) => l.level === 'error' && /unreadable/.test(l.msg)), `record ${bad} is logged`);
  }
});

test('malformed token entries are ignored, and the good ones still work', async () => {
  const env = {
    SITE_TOKENS: kv({
      'site:site-a': {
        tokens: [{ id: 'k-bad', sha256: 'short' }, { sha256: sha('noid') }, { id: 'k-good', sha256: sha('good') }],
      },
    }),
  };
  await logged(async () => {
    assert.equal((await probe(env, 'site-a', 'good')).status, 411);
    assert.equal((await probe(env, 'site-a', 'noid')).status, 401);
  });
});

test('a KV read that fails is a 500, never a fall back to UPLOAD_TOKENS', async () => {
  const env = { UPLOAD_TOKENS: LEGACY, SITE_TOKENS: kv({}, { fail: true }) };
  let status;
  await logged(async () => { status = (await probe(env, 'site-a', 'legacy-a')).status; });
  assert.equal(status, 500);
});

test('records are memoised per isolate: one KV read per site per half minute', async () => {
  const SITE_TOKENS = kv({ 'site:site-a': { tokens: [{ id: 'k1', sha256: sha('kv-a') }] } });
  const env = { SITE_TOKENS };
  await logged(async () => {
    for (let i = 0; i < 5; i++) {assert.equal((await probe(env, 'site-a', 'kv-a')).status, 411);}
    await probe(env, 'site-z', 'x');
    await probe(env, 'site-z', 'x');
  });
  assert.equal(SITE_TOKENS.stats.gets, 2, 'one read for site-a, one for site-z (a missing record is memoised too)');
});

test('/declare authorizes through the same records', async () => {
  const env = { SITE_TOKENS: kv({ 'site:site-a': { tokens: [] } }), UPLOAD_TOKENS: LEGACY };
  let status;
  await logged(async () => {
    status = (await call('/declare', env, {
      method: 'POST',
      headers: { authorization: 'Bearer legacy-a', 'x-site': 'site-a', 'x-source': 'probe', 'x-event': 'pause' },
    })).status;
  });
  assert.equal(status, 401, 'a revoked site cannot declare either');
});

test('auth logs never carry a token or a hash', async () => {
  const env = {
    UPLOAD_TOKENS: LEGACY,
    SITE_TOKENS: kv({ 'site:site-a': { tokens: [{ id: 'k1', sha256: sha('kv-a'), expires: Date.now() + 1e6 }] } }),
  };
  const lines = await logged(async () => {
    await probe(env, 'site-a', 'kv-a');
    await probe(env, 'site-a', 'wrong-token-value');
    await probe(env, 'site-b', 'legacy-b');
    await probe(env, 'site-b', 'wrong-legacy');
  });
  const all = lines.map((l) => l.m).join('\n');
  for (const secret of ['kv-a', 'wrong-token-value', 'legacy-b', 'wrong-legacy', sha('kv-a'), sha('wrong-token-value')]) {
    assert.ok(!all.includes(secret), `logs leak ${secret.slice(0, 8)}…`);
  }
});
