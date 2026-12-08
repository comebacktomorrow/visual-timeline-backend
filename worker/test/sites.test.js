/* The sites script's core (scripts/sites.mjs) against an in-memory KV that,
 * like the real one, can serve an overwritten value for a while after the
 * write (measured 29–52 s with wrangler). And the round trip: a token the
 * script mints is accepted by the upload worker. No Cloudflare account. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sites, parseDuration, wranglerKv, LEGACY_MARKER, KV_SETTLE_MS, SitesError } from '../scripts/sites.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const DAY = 864e5;

/* KV whose overwrites stay invisible to get() for `lag` ms; a new key is
 * visible at once (as measured). The clock is the test's. */
function staleKv(clock, lag = 0) {
  const map = new Map();
  return {
    map,
    async get(key) {
      const e = map.get(key);
      if (!e) {return null;}
      return e.prev !== undefined && clock.t - e.at < lag ? e.prev : e.value;
    },
    async put(key, value) {
      const e = map.get(key);
      map.set(key, { value, at: clock.t, prev: e ? e.value : undefined });
    },
    async list(prefix) { return [...map.keys()].filter((k) => k.startsWith(prefix)); },
    record(site) { const e = map.get('site:' + site); return e && JSON.parse(e.value); },
  };
}
function memJournal() {
  const m = new Map();
  return { get: (s) => m.get(s), set: (s, e) => m.set(s, e) };
}
function setup({ lag = 0, retired = true } = {}) {
  const clock = { t: Date.UTC(2026, 11, 8) };
  const kv = staleKv(clock, lag);
  if (retired) {kv.map.set(LEGACY_MARKER, { value: '{}', at: 0 });}
  const core = sites({ kv, journal: memJournal(), now: () => clock.t, by: 'tester' });
  return { clock, kv, core };
}

test('add is refused until the legacy map is retired', async () => {
  const { core } = setup({ retired: false });
  await assert.rejects(core.add('site-a'), /hasn't been retired/);
  await core.retireLegacy();
  const res = await core.add('site-a');
  assert.equal(res.site, 'site-a');
});

test('add stores a hash, never the token, and refuses a site that exists', async () => {
  const { kv, core } = setup();
  const res = await core.add('site-a', { label: 'first' });
  assert.match(res.token, /^[0-9a-f]{48}$/, '24 random bytes, hex');
  assert.match(res.id, /^k[0-9a-f]{8}$/);
  const stored = kv.map.get('site:site-a').value;
  assert.ok(!stored.includes(res.token), 'plaintext token is not stored');
  const rec = JSON.parse(stored);
  assert.equal(rec.tokens[0].sha256, sha(res.token));
  assert.equal(rec.tokens[0].label, 'first');
  assert.equal(rec.tokens[0].by, 'tester');
  assert.equal(rec.rev, 1);
  await assert.rejects(core.add('site-a'), /already exists; use rotate/);
  await assert.rejects(core.add('Bad Site'), /bad site id/);
});

test('rotate expires the old site tokens after the overlap, and leaves device tokens alone', async () => {
  const { clock, kv, core } = setup();
  const first = await core.add('site-a');
  const dev = await core.rotate('site-a', { device: 'player-1' });
  const second = await core.rotate('site-a', { overlap: 2 * DAY });
  const rec = kv.record('site-a');
  const byId = Object.fromEntries(rec.tokens.map((t) => [t.id, t]));
  assert.equal(byId[first.id].expires, clock.t + 2 * DAY, 'old site token: expires after the overlap');
  assert.equal(byId[dev.id].expires, undefined, 'device token untouched');
  assert.equal(byId[second.id].expires, undefined);
  assert.equal(byId[dev.id].device, 'player-1');
  assert.equal(rec.rev, 3);
  await assert.rejects(core.rotate('site-b'), /no KV record/);
});

test('rotate --overlap 0 cuts over now: the old token is gone from the record', async () => {
  const { kv, core } = setup();
  const first = await core.add('site-a');
  const second = await core.rotate('site-a', { overlap: 0 });
  assert.deepEqual(kv.record('site-a').tokens.map((t) => t.id), [second.id]);
  assert.deepEqual(second.expiring, [first.id], 'reported as cut over');
  assert.notEqual(first.id, second.id);
});

test('a second change while KV still shows the old record is refused, not lost', async () => {
  const { clock, kv, core } = setup({ lag: 60e3 });
  const a = await core.add('site-a');            // a new key: visible at once
  const b = await core.rotate('site-a', { device: 'player-1' });   // overwrite: stale for 60 s
  clock.t += 5e3;
  await assert.rejects(core.rotate('site-a', { device: 'player-2' }), /KV doesn't show it yet; try again in about \d+ s/);
  clock.t += 60e3;
  const c = await core.rotate('site-a', { device: 'player-2' });
  const ids = kv.record('site-a').tokens.map((t) => t.id);
  assert.deepEqual(ids, [a.id, b.id, c.id], 'no token lost');
});

test('a journal ahead of KV long after the write is reported, and --force overrides', async () => {
  const { clock, kv, core } = setup();
  await core.add('site-a');
  await core.rotate('site-a', { device: 'player-1' });
  kv.map.delete('site:site-a');                    // someone deleted the record by hand
  clock.t += KV_SETTLE_MS + 1;
  await assert.rejects(core.rotate('site-a'), /wrote revision 2, but KV shows no record/);
  await assert.rejects(core.revoke('site-a'), SitesError);
  const res = await core.revoke('site-a', { force: true });
  assert.equal(res.revoked, true);
});

test('revoke removes one token by id, or empties the record without deleting it', async () => {
  const { clock, kv, core } = setup();
  const a = await core.add('site-a');
  const b = await core.rotate('site-a', { device: 'player-1' });
  clock.t += KV_SETTLE_MS;
  const one = await core.revoke('site-a', { id: b.id });
  assert.deepEqual(one.removed, [b.id]);
  assert.deepEqual(kv.record('site-a').tokens.map((t) => t.id), [a.id]);
  await assert.rejects(core.revoke('site-a', { id: 'k-none' }), /has no token k-none/);
  clock.t += KV_SETTLE_MS;
  const all = await core.revoke('site-a');
  assert.equal(all.revoked, true);
  assert.ok(kv.map.has('site:site-a'), 'the key stays');
  assert.deepEqual(kv.record('site-a').tokens, []);
  // a site KV has never seen can be revoked too: it shadows its legacy entry
  const legacy = await core.revoke('site-x');
  assert.equal(legacy.revoked, true);
  assert.deepEqual(kv.record('site-x').tokens, []);
});

test('import takes the existing tokens, skips what isn\'t an upload token, and stores only hashes', async () => {
  const { kv, core } = setup({ retired: false });
  await core.add('site-a').catch(() => {});        // refused: not retired; import doesn't need it
  const res = await core.import({
    'site-a': 'legacy-a', 'site-b': 'legacy-b',
    _viewer: 'v', _viewer_map: '{}', IMG_SIGN_KEY: 'k', 'Bad Id': 'x', 'site-c': '',
  });
  assert.deepEqual(res.imported.map((i) => i.site), ['site-a', 'site-b']);
  assert.deepEqual(res.skipped.map((s) => s.site).sort(), ['Bad Id', 'IMG_SIGN_KEY', '_viewer', '_viewer_map', 'site-c']);
  assert.equal(kv.record('site-a').tokens[0].sha256, sha('legacy-a'));
  assert.equal(kv.record('site-a').tokens[0].label, 'legacy');
  for (const [, e] of kv.map) {assert.ok(!e.value.includes('legacy-a') && !e.value.includes('legacy-b'));}
  const again = await core.import({ 'site-a': 'legacy-a' });
  assert.deepEqual(again.skipped, [{ site: 'site-a', why: 'already has a KV record' }]);
});

test('list shows ids, labels and dates, never hashes or tokens', async () => {
  const { core } = setup();
  const a = await core.add('site-a', { label: 'lobby' });
  await core.revoke('site-b');
  const out = await core.list();
  assert.equal(out.legacyRetired, true);
  assert.deepEqual(out.sites.map((s) => [s.site, s.revoked]), [['site-a', false], ['site-b', true]]);
  assert.equal(out.sites[0].tokens[0].id, a.id);
  assert.equal(out.sites[0].tokens[0].label, 'lobby');
  const text = JSON.stringify(out);
  assert.ok(!text.includes(a.token) && !text.includes(sha(a.token)) && !text.includes('sha256'));
});

test('a site holds at most 5 site tokens', async () => {
  const { clock, core } = setup();
  await core.add('site-a');
  for (let i = 0; i < 4; i++) {clock.t += KV_SETTLE_MS; await core.rotate('site-a', { overlap: 30 * DAY });}
  clock.t += KV_SETTLE_MS;
  await assert.rejects(core.rotate('site-a', { overlap: 30 * DAY }), /at most 5/);
});

test('expired tokens are dropped from the record on the next write', async () => {
  const { clock, kv, core } = setup();
  const a = await core.add('site-a');
  await core.rotate('site-a', { overlap: DAY });
  clock.t += 2 * DAY;
  await core.rotate('site-a', { device: 'player-1' });
  assert.ok(!kv.record('site-a').tokens.some((t) => t.id === a.id));
});

test('parseDuration', () => {
  assert.equal(parseDuration('7d'), 7 * DAY);
  assert.equal(parseDuration('24h'), DAY);
  assert.equal(parseDuration('0'), 0);
  assert.throws(() => parseDuration('soon'), /bad duration/);
});

test('round trip: the upload worker accepts what the script minted, and stops when it is revoked', async () => {
  const { clock, kv, core } = setup();
  const a = await core.add('site-a');
  const b = await core.rotate('site-a', { overlap: 0 });
  // the worker reads the same namespace; a fresh binding object = a fresh isolate memo
  const binding = () => ({ get: async (k) => (kv.map.get(k) ? kv.map.get(k).value : null) });
  const probe = (token) => worker.fetch(new Request('https://w.example/upload', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'x-site': 'site-a', 'x-source': 'probe', 'x-cadence': '60', 'x-variant': 'lo' },
  }), { FRAMES: {}, SITE_TOKENS: binding(), UPLOAD_TOKENS: JSON.stringify({ 'site-a': 'legacy' }) }, { waitUntil() {} });
  const quiet = console.log; const warn = console.warn; console.log = () => {}; console.warn = () => {};
  try {
    assert.equal((await probe(b.token)).status, 411, 'the new token is accepted');
    assert.equal((await probe(a.token)).status, 401, 'the cut-over token is not');
    assert.equal((await probe('legacy')).status, 401, 'the legacy token is shadowed');
    clock.t += KV_SETTLE_MS;
    await core.revoke('site-a');
    assert.equal((await probe(b.token)).status, 401, 'revoked');
  } finally { console.log = quiet; console.warn = warn; }
});

test('wranglerKv reads a missing remote key as null, and stops on any other failure', async () => {
  // a stand-in wrangler that answers like the real one against remote KV
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sites-wr-'));
  const bin = path.join(dir, 'wrangler');
  fs.writeFileSync(bin, `#!/bin/sh
key="$4"
case "$key" in
  site:there) printf '{"tokens":[]}' ;;
  site:gone) echo "Value not found" ;;
  site:missing) echo "X [ERROR] Failed to fetch https://api.cloudflare.com/client/v4/accounts/a/storage/kv/namespaces/n/values/site%3Amissing - 404: Not Found" >&2; exit 1 ;;
  *) echo "X [ERROR] Failed to fetch https://api.cloudflare.com/client/v4/accounts/a/storage/kv/namespaces/n/values/site%3Aother - 403: Forbidden" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  try {
    const kv = wranglerKv({ wrangler: bin, cwd: dir });
    assert.equal(await kv.get('site:there'), '{"tokens":[]}');
    assert.equal(await kv.get('site:gone'), null, 'local: "Value not found"');
    assert.equal(await kv.get('site:missing'), null, 'remote: a 404 for that key');
    await assert.rejects(kv.get('site:other'), SitesError, 'a 403 is not a missing key');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
