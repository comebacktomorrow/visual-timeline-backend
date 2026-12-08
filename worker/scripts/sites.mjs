#!/usr/bin/env node
/* sites: add, rotate and revoke one site's upload tokens without touching any
 * other site (docs/SITE-TOKENS.md, phase 1a).
 *
 * Tokens live in the KV namespace bound as SITE_TOKENS, one record per site
 * (key site:<id>), stored as SHA-256 hashes. This script and the admin Worker
 * (admin/, through its Durable Object) write them; the upload worker only
 * reads. Use one or the other for a site, about 90 s apart. The script talks
 * to KV through wrangler, so admin auth is your Cloudflare login. Run it from
 * the directory that holds the deployed wrangler.jsonc (or pass --config).
 *
 *   node scripts/sites.mjs list
 *   node scripts/sites.mjs add <site> [--label x] [--device d]
 *   node scripts/sites.mjs rotate <site> [--overlap 7d] [--device d] [--label x]
 *   node scripts/sites.mjs revoke <site> [--id <token id>]
 *   node scripts/sites.mjs import --from <{site: token} json file>
 *   node scripts/sites.mjs probe <site> --token-file <f>   |   probe --from <json file>
 *   node scripts/sites.mjs retire-legacy
 *
 * Common options: --url <worker base URL> (for probes; or VT_URL), --config
 * <wrangler config>, --wrangler <path> (default: ./node_modules/.bin, then
 * this repository's worker/node_modules, then the PATH), --local (wrangler's
 * local KV, for wrangler dev), --yes
 * (skip confirmations), --print (new token to stdout instead of a file).
 *
 * It never prints a token unless --print is given. New tokens go to
 * .site-tokens/<site>.<id>.token (mode 0600). Every change is appended to
 * .sites-audit.jsonl. .sites-journal.json remembers the last revision this
 * machine wrote for each site: KV can serve an overwritten value for up to
 * about a minute, so a second change to a site is refused until KV shows the
 * first, rather than building on a stale record and losing a token.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  ID_RE, LEGACY_MARKER, MAX_SITE_TOKENS, MAX_DEVICE_TOKENS, DAY, SitesError,
  keyOf, sha256, newToken, newId, checkSite, parseDuration, parseRecord, finish,
  addChange, rotateChange, revokeChange, listRow,
} from '../lib/site-records.mjs';

export { ID_RE, LEGACY_MARKER, MAX_SITE_TOKENS, MAX_DEVICE_TOKENS, SitesError, newToken, newId, checkSite, parseDuration };

/* how long KV may serve an overwritten value (measured 29–52 s; Cloudflare
 * documents up to 60 s), plus a margin */
export const KV_SETTLE_MS = 90e3;

/* The core, with KV, the journal and the clock injected (tests use fakes).
 *   kv:      { get(key) → string|null, put(key, string), list(prefix) → [key] }
 *   journal: { get(site) → {rev, at}|undefined, set(site, {rev, at}) }
 * The record rules themselves are in lib/site-records.mjs, shared with the
 * admin Worker.
 */
export function sites({ kv, journal, now = () => Date.now(), by = 'operator' }) {
  async function read(site) {
    return parseRecord(await kv.get(keyOf(site)), site);
  }

  /* Read-modify-write of one site's record, refused while KV still shows an
   * older revision than this machine last wrote. */
  async function write(site, mutate, { force = false } = {}) {
    const record = await read(site);
    const seen = journal.get(site);
    const rev = record ? Number(record.rev) || 0 : 0;
    if (seen && seen.rev > rev && !force) {
      const age = now() - seen.at;
      if (age < KV_SETTLE_MS) {
        throw new SitesError(`site ${site} was changed ${Math.round(age / 1000)} s ago and KV doesn't show it yet; ` +
          `try again in about ${Math.ceil((KV_SETTLE_MS - age) / 1000)} s`);
      }
      throw new SitesError(`site ${site}: this machine wrote revision ${seen.rev}, but KV shows ${record ? 'revision ' + rev : 'no record'}. ` +
        'Something else changed or removed it; check with `list`, then pass --force to write anyway');
    }
    const t = now();
    const next = finish(site, mutate(record, t), rev, t);
    await kv.put(keyOf(site), JSON.stringify(next));
    journal.set(site, { rev: next.rev, at: t });
    return next;
  }

  return {
    read,

    async add(site, { label, device } = {}) {
      checkSite(site);
      if ((await kv.get(LEGACY_MARKER)) === null) {
        throw new SitesError('the legacy UPLOAD_TOKENS map hasn\'t been retired yet (docs/SITE-TOKENS.md §5): ' +
          'a KV record for a site that is still only in the map would refuse its devices. Finish the migration, then add');
      }
      if (await read(site)) {throw new SitesError(`site ${site} already exists; use rotate to give it another token`);}
      const out = {};
      const record = await write(site, addChange(site, { label, device, by }, out));
      return { site, id: out.id, token: out.token, rev: record.rev };
    },

    async rotate(site, { overlap = 7 * DAY, label, device, force } = {}) {
      checkSite(site);
      const out = {};
      const record = await write(site, rotateChange(site, { overlap, label, device, by }, out), { force });
      return { site, id: out.id, token: out.token, rev: record.rev, expiring: out.expiring };
    },

    async revoke(site, { id, force } = {}) {
      checkSite(site);
      const out = {};
      const record = await write(site, revokeChange(site, { id }, out), { force });
      return { site, removed: out.removed, revoked: record.tokens.length === 0, rev: record.rev };
    },

    async import(map) {
      const out = { imported: [], skipped: [] };
      for (const [site, token] of Object.entries(map)) {
        if (site.startsWith('_') || site === 'IMG_SIGN_KEY') {out.skipped.push({ site, why: 'not an upload token' }); continue;}
        if (!ID_RE.test(site)) {out.skipped.push({ site, why: 'not a valid site id' }); continue;}
        if (typeof token !== 'string' || !token) {out.skipped.push({ site, why: 'no token' }); continue;}
        if (await read(site)) {out.skipped.push({ site, why: 'already has a KV record' }); continue;}
        const record = await write(site, (_rec, t) => ({
          tokens: [{ id: newId(), sha256: sha256(token), created: t, by: 'import', label: 'legacy' }],
        }));
        out.imported.push({ site, id: record.tokens[0].id });
      }
      return out;
    },

    async retireLegacy() {
      if ((await kv.get(LEGACY_MARKER)) !== null) {return { already: true };}
      await kv.put(LEGACY_MARKER, JSON.stringify({ at: now(), by }));
      return { already: false };
    },

    async list() {
      const keys = (await kv.list('site:')).filter((k) => k.startsWith('site:')).sort();
      const rows = [];
      for (const key of keys) {
        const site = key.slice('site:'.length);
        rows.push(listRow(site, await read(site)));
      }
      return { legacyRetired: (await kv.get(LEGACY_MARKER)) !== null, sites: rows };
    },
  };
}

/* ---------------- wrangler-backed KV ---------------- */

/* wrangler from the current directory's node_modules (the deployment's own
 * version), else this repository's worker/node_modules, else the PATH. */
export function findWrangler(cwd = process.cwd()) {
  for (const dir of [cwd, path.dirname(path.dirname(new URL(import.meta.url).pathname))]) {
    const bin = path.join(dir, 'node_modules', '.bin', 'wrangler');
    if (fs.existsSync(bin)) {return bin;}
  }
  return 'wrangler';
}

export function wranglerKv({ local = false, config, cwd = process.cwd(), wrangler = findWrangler(cwd) } = {}) {
  const common = ['--binding', 'SITE_TOKENS', local ? '--local' : '--remote', ...(config ? ['--config', config] : [])];
  const spawn = (args) => {
    const r = spawnSync(wrangler, ['kv', 'key', ...args, ...common],
      { cwd, encoding: 'utf8', maxBuffer: 16 << 20 });
    if (r.error) {throw new SitesError(`couldn't run wrangler: ${r.error.message}`);}
    return r;
  };
  const failed = (args, r) =>
    new SitesError(`wrangler kv key ${args[0]} failed:\n${(r.stderr || r.stdout || '').trim()}`);
  const run = (args) => {
    const r = spawn(args);
    if (r.status !== 0) {throw failed(args, r);}
    return r.stdout;
  };
  return {
    async get(key) {
      const args = ['get', key];
      const r = spawn(args);
      if (r.status !== 0) {
        // remote: a missing key is a failed fetch of its /values/ URL with a
        // 404; anything else (no namespace, no login) still stops the script
        const err = `${r.stderr || ''}${r.stdout || ''}`;
        if (err.includes(`/values/${encodeURIComponent(key)} - 404`)) {return null;}
        throw failed(args, r);
      }
      // local: wrangler prints this, exit 0; stored values here are JSON
      return r.stdout.trim() === 'Value not found' ? null : r.stdout;
    },
    async put(key, value) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sites-'));
      const file = path.join(dir, 'value.json');
      try {
        fs.writeFileSync(file, value, { mode: 0o600 });
        run(['put', key, '--path', file]);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
    async list(prefix) {
      const out = run(['list', '--prefix', prefix]);
      const start = out.indexOf('[');
      if (start < 0) {throw new SitesError(`wrangler kv key list: unexpected output:\n${out.trim()}`);}
      return JSON.parse(out.slice(start)).map((k) => k.name);
    },
  };
}

/* ---------------- local files ---------------- */

export function fileJournal(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
  return {
    get: (site) => data[site],
    set(site, entry) { data[site] = entry; fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n'); },
  };
}

function audit(file, entry) {
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
}

function saveToken(dir, site, id, token) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${site}.${id}.token`);
  fs.writeFileSync(file, token + '\n', { mode: 0o600, flag: 'wx' });
  return file;
}

/* ---------------- probe (curl) ---------------- */

/* A bodyless POST /upload: 411 = token accepted for the site, 401 = refused,
 * 400 = malformed id. Writes nothing. curl, because Cloudflare can answer
 * some non-browser client fingerprints with 403 (error 1010). The token goes
 * through a 0600 header file, not the command line. */
export function probe(url, site, token) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sites-probe-'));
  const headers = path.join(dir, 'headers');
  try {
    fs.writeFileSync(headers, `Authorization: Bearer ${token}\n`, { mode: 0o600 });
    const r = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'POST',
      '-H', `@${headers}`, '-H', `X-Site: ${site}`, '-H', 'X-Source: authprobe',
      '-H', 'X-Cadence: 60', '-H', 'X-Variant: lo', '--data-binary', '',
      url.replace(/\/+$/, '') + '/upload'], { encoding: 'utf8' });
    if (r.error) {throw new SitesError(`couldn't run curl: ${r.error.message}`);}
    return Number(r.stdout) || 0;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const probeWord = (s) => ({ 411: 'live', 401: 'refused', 400: 'malformed id', 403: 'blocked (not an auth answer)' })[s] || 'unexpected';

async function probeUntilLive(url, site, token, log, { tries = 12, every = 10e3 } = {}) {
  for (let i = 0; i < tries; i++) {
    const s = probe(url, site, token);
    if (s === 411) {log(`probe: ${site} live (411)`); return true;}
    log(`probe: ${site} ${s} ${probeWord(s)}; KV and the worker's cache can take up to ~90 s, waiting…`);
    await new Promise((r) => setTimeout(r, every));
  }
  log(`probe: ${site} still not live after ${Math.round(tries * every / 1000)} s. The token is stored; check with probe later`);
  return false;
}

/* ---------------- CLI ---------------- */

async function confirm(question, yes) {
  if (yes) {return true;}
  if (!process.stdin.isTTY) {throw new SitesError(`${question}\nNot a terminal: pass --yes to confirm`);}
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
}

const ago = (t) => {
  if (!t) {return '';}
  const d = Date.now() - t;
  return d < 0 ? `in ${Math.round(-d / 3600e3)} h` : d < 2 * DAY ? `${Math.round(d / 3600e3)} h ago` : `${Math.round(d / DAY)} d ago`;
};

export async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  const { values: o, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      label: { type: 'string' }, device: { type: 'string' }, overlap: { type: 'string' },
      id: { type: 'string' }, from: { type: 'string' }, 'token-file': { type: 'string' },
      url: { type: 'string' }, config: { type: 'string' }, local: { type: 'boolean' }, wrangler: { type: 'string' },
      yes: { type: 'boolean' }, print: { type: 'boolean' }, force: { type: 'boolean' },
      'no-probe': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, site] = positionals;
  if (!cmd || o.help) {
    log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n/, '').replace(/^\/?\s?\*\s?/gm, ''));
    return;
  }
  const by = os.userInfo().username || 'operator';
  const kv = wranglerKv({ local: o.local, config: o.config, ...(o.wrangler ? { wrangler: o.wrangler } : {}) });
  const core = sites({ kv, journal: fileJournal('.sites-journal.json'), by });
  const url = o.url || process.env.VT_URL;
  const record = (entry) => audit('.sites-audit.jsonl', { by, ...entry });
  const handOver = async (res) => {
    if (o.print) {process.stdout.write(res.token + '\n');}
    else {log(`token written to ${saveToken('.site-tokens', res.site, res.id, res.token)} (mode 0600)`);}
    if (url && !o['no-probe']) {await probeUntilLive(url, res.site, res.token, (m) => console.error(m));}
    else if (!url) {console.error('no --url (or VT_URL): skipping the probe');}
  };

  switch (cmd) {
    case 'list': {
      const { legacyRetired, sites: rows } = await core.list();
      log(`legacy UPLOAD_TOKENS map: ${legacyRetired ? 'retired' : 'not retired (add is refused until it is, §5)'}`);
      if (!rows.length) {log('no sites in KV'); break;}
      for (const r of rows) {
        log(`${r.site}  rev ${r.rev ?? '-'}  ${r.revoked ? 'REVOKED' : `${r.tokens.length} token(s)`}`);
        for (const t of r.tokens) {
          log(`  ${t.id}  ${t.device ? 'device ' + t.device : 'site'}  ${t.label || ''}  created ${ago(t.created)} by ${t.by || '?'}` +
            (t.expires ? `  expires ${ago(t.expires)}` : ''));
        }
      }
      break;
    }
    case 'add': {
      const res = await core.add(site, { label: o.label, device: o.device });
      record({ action: 'add', site: res.site, token_id: res.id, rev: res.rev, device: o.device });
      log(`added ${res.site} with token ${res.id}`);
      await handOver(res);
      break;
    }
    case 'rotate': {
      const overlap = parseDuration(o.overlap ?? '7d');
      if (overlap < DAY && !(await confirm(`Overlap ${o.overlap}: existing ${o.device ? `tokens of device ${o.device}` : 'site tokens'} of ${site} stop working ${overlap ? 'within a day' : 'NOW'}, before devices may have the new one. Continue?`, o.yes))) {return;}
      const res = await core.rotate(site, { overlap, label: o.label, device: o.device, force: o.force });
      record({ action: 'rotate', site: res.site, token_id: res.id, rev: res.rev, overlap_ms: overlap, device: o.device });
      log(`rotated ${res.site}: new token ${res.id}; ${res.expiring.length ? `${res.expiring.join(', ')} ${overlap ? `expire ${ago(Date.now() + overlap)}` : 'stopped working now'}` : 'nothing to expire'}`);
      await handOver(res);
      break;
    }
    case 'revoke': {
      const what = o.id ? `token ${o.id} of ${site}` : `EVERY token of ${site} (the site is refused, even if it's in UPLOAD_TOKENS)`;
      if (!(await confirm(`Revoke ${what}?`, o.yes))) {return;}
      const res = await core.revoke(site, { id: o.id, force: o.force });
      record({ action: 'revoke', site: res.site, token_ids: res.removed, rev: res.rev });
      log(`revoked ${res.removed.length ? res.removed.join(', ') : 'nothing (no tokens)'} for ${res.site}${res.revoked ? '; the site now accepts no token' : ''}. Takes effect within ~90 s`);
      break;
    }
    case 'import': {
      if (!o.from) {throw new SitesError('import needs --from <{site: token} json file>');}
      const res = await core.import(JSON.parse(fs.readFileSync(o.from, 'utf8')));
      for (const i of res.imported) {record({ action: 'import', site: i.site, token_id: i.id });}
      log(`imported ${res.imported.length}: ${res.imported.map((i) => `${i.site} (${i.id})`).join(', ') || '-'}`);
      for (const s of res.skipped) {log(`skipped ${s.site}: ${s.why}`);}
      break;
    }
    case 'probe': {
      if (!url) {throw new SitesError('probe needs --url (or VT_URL)');}
      let pairs;
      if (o.from) {
        pairs = Object.entries(JSON.parse(fs.readFileSync(o.from, 'utf8')))
          .filter(([s, t]) => ID_RE.test(s) && typeof t === 'string' && t);
      } else if (site && o['token-file']) {
        pairs = [[site, fs.readFileSync(o['token-file'], 'utf8').trim()]];
      } else {throw new SitesError('probe needs <site> --token-file <f>, or --from <json file>');}
      for (const [s, t] of pairs) {const code = probe(url, s, t); log(`${s}  ${code} ${probeWord(code)}`);}
      break;
    }
    case 'retire-legacy': {
      if (!(await confirm('Has the UPLOAD_TOKENS secret been deleted, and has every site been imported and probed (§5)?', o.yes))) {return;}
      const res = await core.retireLegacy();
      if (!res.already) {record({ action: 'retire-legacy' });}
      log(res.already ? 'already retired' : `wrote ${LEGACY_MARKER}: add is now allowed`);
      break;
    }
    default:
      throw new SitesError(`unknown command ${cmd}; run with --help`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof SitesError ? `sites: ${err.message}` : err);
    process.exit(1);
  });
}
