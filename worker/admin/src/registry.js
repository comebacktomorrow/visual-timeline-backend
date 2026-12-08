/* SiteRegistry: the one Durable Object every admin write goes through
 * (docs/SITE-TOKENS.md §1, phase 1b). A single instance (idFromName
 * 'registry').
 *
 * - Writes run one at a time. Input gates alone don't give that: a KV call is
 *   outside I/O, so another request could start mid-write. An explicit queue
 *   does.
 * - Its own storage holds the authoritative copy of each site's record. KV
 *   can serve an overwritten value for up to about 60 s, so a change is
 *   always built on this copy, never on a KV read alone. The KV record is the
 *   projection the upload Worker reads.
 * - It seeds itself from KV: a site it hasn't written yet is read from KV,
 *   and a KV record with a newer revision than its own (the sites script, or
 *   a hand edit) wins. A KV read that is older than its own copy is stale and
 *   ignored.
 * - The audit log is here too: audit:<13-digit ms>:<rand>, so a listing
 *   comes back in time order. Never a token or a hash.
 *
 * Interface: POST https://registry/<op> with a JSON body; see OPS.
 */
import {
  LEGACY_MARKER, SitesError, keyOf, checkSite, parseRecord, finish, listRow,
  addChange, rotateChange, revokeChange,
} from '../../lib/site-records.mjs';

const rev = (rec) => (rec ? Number(rec.rev) || 0 : 0);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function auditKey(t) {
  const r = crypto.getRandomValues(new Uint8Array(4));
  return `audit:${String(Math.floor(t)).padStart(13, '0')}:${[...r].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export class SiteRegistry {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
    this.tail = Promise.resolve();
    this.now = () => Date.now();
  }

  /* fn runs after every write queued before it has finished */
  serial(fn) {
    const run = this.tail.then(() => fn());
    this.tail = run.catch(() => {});
    return run;
  }

  /* The record to build on: this object's copy unless KV shows a newer one. */
  async current(site) {
    const mine = (await this.storage.get(keyOf(site))) || null;
    const kv = parseRecord(await this.env.SITE_TOKENS.get(keyOf(site)), site);
    if (!mine) {return kv;}
    if (kv && (rev(kv) > rev(mine) || (rev(kv) === rev(mine) && !same(kv, mine)))) {return kv;}
    return mine;
  }

  /* Read-modify-write of one site, queued behind every other write. KV is
   * written first: if that fails nothing is stored and no token is handed
   * out; if the object's own put then failed, KV would be ahead and the next
   * write adopts it. */
  write(site, action, mutate, { principal, ip, detail = () => ({}) }) {
    return this.serial(async () => {
      const before = await this.current(site);
      const t = this.now();
      const next = finish(site, mutate(before, t), rev(before), t);
      await this.env.SITE_TOKENS.put(keyOf(site), JSON.stringify(next));
      const entry = { at: t, principal, role: 'admin', action, site, ...detail(), rev: next.rev, ip };
      await this.storage.put({ [keyOf(site)]: next, [auditKey(t)]: entry });
      console.log(JSON.stringify({ msg: 'admin write', ...entry }));
      return next;
    });
  }

  async siteKeys() {
    const names = new Set();
    let cursor;
    do {
      const page = await this.env.SITE_TOKENS.list({ prefix: 'site:', cursor });
      for (const k of page.keys) {names.add(k.name);}
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    for (const k of (await this.storage.list({ prefix: 'site:' })).keys()) {names.add(k);}
    return [...names].sort();
  }

  async fetch(request) {
    const op = new URL(request.url).pathname.slice(1);
    let body = {};
    try { body = request.method === 'POST' ? await request.json() : {}; } catch { body = {}; }
    try {
      if (!Object.hasOwn(OPS, op)) {return reply({ error: 'unknown op' }, 404);}
      return reply(await OPS[op].call(this, body));
    } catch (err) {
      if (err instanceof SitesError) {
        return reply({ error: err.message }, err.code === 'exists' ? 409 : err.code === 'missing' ? 404 : 400);
      }
      throw err;
    }
  }
}

/* Each op gets the parsed body: {principal, ip, ...args}. The Worker has
 * already checked the caller and the arguments' shapes. */
const OPS = {
  async list() {
    const sites = [];
    for (const key of await this.siteKeys()) {
      const site = key.slice('site:'.length);
      sites.push(listRow(site, await this.current(site)));
    }
    return { legacyRetired: (await this.env.SITE_TOKENS.get(LEGACY_MARKER)) !== null, sites };
  },

  async get({ site }) {
    checkSite(site);
    const rec = await this.current(site);
    if (!rec) {throw new SitesError(`no site ${site}`, 'missing');}
    return listRow(site, rec);
  },

  async add({ site, label, device, principal, ip }) {
    checkSite(site);
    if ((await this.env.SITE_TOKENS.get(LEGACY_MARKER)) === null) {
      throw new SitesError('the legacy UPLOAD_TOKENS map hasn\'t been retired yet (docs/SITE-TOKENS.md §5); finish the migration first');
    }
    const out = {};
    const rec = await this.write(site, 'add', addChange(site, { label, device, by: principal }, out),
      { principal, ip, detail: () => ({ token_id: out.id, ...(device ? { device } : {}) }) });
    return { site, id: out.id, token: out.token, rev: rec.rev };
  },

  async rotate({ site, overlap, label, device, principal, ip }) {
    checkSite(site);
    const out = {};
    const rec = await this.write(site, 'rotate', rotateChange(site, { overlap, label, device, by: principal }, out),
      { principal, ip, detail: () => ({ token_id: out.id, expiring: out.expiring, overlap_ms: overlap, ...(device ? { device } : {}) }) });
    return { site, id: out.id, token: out.token, rev: rec.rev, expiring: out.expiring };
  },

  /* one token, or the whole site (emptied, never deleted) */
  async revoke({ site, id, principal, ip }) {
    checkSite(site);
    const out = {};
    const rec = await this.write(site, id ? 'revoke-token' : 'revoke-site', (before, t) => {
      if (!before) {throw new SitesError(`no site ${site}`, 'missing');}
      return revokeChange(site, { id }, out)(before, t);
    }, { principal, ip, detail: () => ({ token_ids: out.removed }) });
    return { site, removed: out.removed, revoked: rec.tokens.length === 0, rev: rec.rev };
  },

  /* newest first; since = ms */
  async audit({ site, since, limit = 100 }) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const opts = { prefix: 'audit:', reverse: true, limit: site ? 5000 : n };
    if (Number.isFinite(since) && since > 0) {opts.start = 'audit:' + String(Math.floor(since)).padStart(13, '0');}
    const entries = [];
    for (const v of (await this.storage.list(opts)).values()) {
      if (site && v.site !== site) {continue;}
      entries.push(v);
      if (entries.length >= n) {break;}
    }
    return { entries };
  },
};

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
