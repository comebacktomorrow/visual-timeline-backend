/* Site token records: the rules every writer of SITE_TOKENS shares
 * (docs/SITE-TOKENS.md §1). Used by the sites script (phase 1a) and the admin
 * Worker's Durable Object (phase 1b), so both write the same records the
 * upload Worker reads.
 *
 * A record is {tokens: [{id, sha256, created, by, label?, device?, expires?}],
 * rev, updated}, stored at key site:<id>. Only hashes are stored. A record is
 * never deleted, only emptied.
 *
 * Pure functions apart from the random source: no KV, no clock of their own.
 * node:crypto works in Node and in Workers with nodejs_compat.
 */
import { randomBytes, createHash } from 'node:crypto';

export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const LEGACY_MARKER = 'meta:legacy-retired';
export const MAX_SITE_TOKENS = 5;
export const MAX_DEVICE_TOKENS = 100;
export const DAY = 864e5;
export const DEFAULT_OVERLAP = 7 * DAY;

/* code: 'exists' or 'missing' where a caller maps it to an answer (409, 404). */
export class SitesError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export const keyOf = (site) => 'site:' + site;
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const newToken = () => randomBytes(24).toString('hex');
export const newId = () => 'k' + randomBytes(4).toString('hex');

export function checkSite(site) {
  if (typeof site !== 'string' || !ID_RE.test(site)) {
    throw new SitesError(`bad site id ${JSON.stringify(site)}: lowercase letters, digits, - and _, at most 63, not starting with - or _`);
  }
}

/* "7d", "24h", "30m", "90s", "0" → ms */
export function parseDuration(s) {
  const m = /^(\d+)([dhms]?)$/.exec(String(s).trim());
  if (!m) {throw new SitesError(`bad duration ${JSON.stringify(s)}: use e.g. 7d, 24h, 30m or 0`);}
  return Number(m[1]) * { d: DAY, h: 3600e3, m: 60e3, s: 1e3, '': 1e3 }[m[2]];
}

/* The stored JSON (or an already-parsed object) → record, null when there is
 * none. A record that isn't {tokens: [...]} stops the writer: it must be
 * fixed by hand, not overwritten. */
export function parseRecord(raw, site) {
  if (raw === null || raw === undefined) {return null;}
  let rec;
  if (typeof raw === 'string') {
    try { rec = JSON.parse(raw); } catch { rec = null; }
  } else {rec = raw;}
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.tokens)) {
    throw new SitesError(`site ${site}: the KV record isn't a {tokens: [...]} object; fix it by hand before changing it`);
  }
  return rec;
}

/* A new token and its record entry. The token is returned once and never stored. */
export function mint(t, { label, device, by }) {
  const token = newToken();
  const entry = { id: newId(), sha256: sha256(token), created: t, by };
  if (label) {entry.label = String(label);}
  if (device) {checkSite(device); entry.device = device;}
  return { token, entry };
}

/* After a change: expired tokens dropped, caps checked, the revision bumped. */
export function finish(site, next, rev, t) {
  next.tokens = next.tokens.filter((tok) => tok.expires === undefined || tok.expires > t);
  const siteTokens = next.tokens.filter((tok) => !tok.device).length;
  const deviceTokens = next.tokens.length - siteTokens;
  if (siteTokens > MAX_SITE_TOKENS) {throw new SitesError(`site ${site} would have ${siteTokens} site tokens; at most ${MAX_SITE_TOKENS}. Revoke one first`);}
  if (deviceTokens > MAX_DEVICE_TOKENS) {throw new SitesError(`site ${site} would have ${deviceTokens} device tokens; at most ${MAX_DEVICE_TOKENS}`);}
  next.rev = rev + 1;
  next.updated = t;
  return next;
}

/* The changes themselves, as mutate(record, t) functions. Each sets out.* to
 * what the caller reports (the new token, the ids touched). */

export function addChange(site, { label, device, by }, out) {
  return (rec, t) => {
    if (rec) {throw new SitesError(`site ${site} already exists; use rotate to give it another token`, 'exists');}
    const minted = mint(t, { label: label || 'initial', device, by });
    out.id = minted.entry.id; out.token = minted.token;
    return { tokens: [minted.entry] };
  };
}

/* A new token; the existing tokens of the same kind (site tokens, or one
 * device's tokens) expire after `overlap` ms. 0 cuts over now. */
export function rotateChange(site, { overlap = DEFAULT_OVERLAP, label, device, by }, out) {
  if (!Number.isFinite(overlap) || overlap < 0) {throw new SitesError(`bad overlap ${JSON.stringify(overlap)}`);}
  return (rec, t) => {
    if (!rec) {throw new SitesError(`site ${site} has no KV record; add it (or import it) first`, 'missing');}
    const until = t + overlap;
    const same = (tok) => (device ? tok.device === device : !tok.device);
    out.expiring = [];
    const tokens = rec.tokens.map((tok) => {
      if (!same(tok)) {return tok;}
      out.expiring.push(tok.id);
      return tok.expires <= until ? tok : { ...tok, expires: until };
    });
    const minted = mint(t, { label: label || 'rotated', device, by });
    out.id = minted.entry.id; out.token = minted.token;
    return { ...rec, tokens: [...tokens, minted.entry] };
  };
}

/* One token by id, or every token: the record is emptied, never deleted. */
export function revokeChange(site, { id }, out) {
  return (rec) => {
    if (id) {
      if (!rec || !rec.tokens.some((t) => t.id === id)) {throw new SitesError(`site ${site} has no token ${id}`, 'missing');}
      out.removed = [id];
      return { ...rec, tokens: rec.tokens.filter((t) => t.id !== id) };
    }
    out.removed = rec ? rec.tokens.map((t) => t.id) : [];
    return { ...(rec || {}), tokens: [] };
  };
}

/* What a listing shows of a record: never a hash, never a token. */
export function listRow(site, rec) {
  return {
    site,
    rev: rec ? rec.rev : undefined,
    updated: rec ? rec.updated : undefined,
    revoked: !rec || rec.tokens.length === 0,
    tokens: (rec ? rec.tokens : []).map(({ id, label, device, created, expires, by }) =>
      ({ id, label, device, created, expires, by })),
  };
}
