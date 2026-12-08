/* The Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`), verified in the
 * Worker as well as at the edge, so a route that somehow skips Access still
 * gets nothing (docs/SITE-TOKENS.md §4). Shared by everything that sits
 * behind an Access application: today the admin Worker, which also serves
 * the standalone viewer.
 *
 * Checks: RS256 signed by one of the team's Access signing keys
 * (<team>/cdn-cgi/access/certs), iss = the team domain, aud includes the
 * application's AUD tag, not expired, not before nbf. The identity is the
 * signed-in person's email; a service token's JWT (no email) is refused.
 *
 * Nothing here logs or returns the JWT. */

const SKEW_S = 30;                 // clock allowance for exp and nbf
const KEYS_TTL = 60 * 60e3;        // signing keys are re-fetched hourly
const REFETCH_GAP = 60e3;          // and on an unknown kid, at most once a minute
const MAX_JWT = 16 * 1024;

/* ACCESS_TEAM_DOMAIN (with or without https://) and ACCESS_AUD →
 * {team, aud}, or {missing: [names]} when either is unset or unusable */
export function teamConfig(env) {
  const raw = String(env.ACCESS_TEAM_DOMAIN || '').trim().replace(/\/+$/, '');
  const team = raw && !/^https?:\/\//.test(raw) ? 'https://' + raw : raw;
  const aud = String(env.ACCESS_AUD || '').trim();
  const missing = [
    !/^https:\/\/[^/]+$/.test(team) && 'ACCESS_TEAM_DOMAIN',
    !aud && 'ACCESS_AUD',
  ].filter(Boolean);
  return missing.length ? { missing } : { team, aud };
}

/* → {ok: true, principal} (a lowercased email) or {ok: false, status,
 * reason}. `reason` is for the log, never the response body. */
export async function verifyAccessJwt(request, { team, aud }, { now = Date.now(), fetchImpl = (...a) => fetch(...a) } = {}) {
  const jwt = request.headers.get('cf-access-jwt-assertion');
  if (!jwt) {return { ok: false, status: 401, reason: 'no access jwt' };}
  if (jwt.length > MAX_JWT) {return { ok: false, status: 401, reason: 'jwt too long' };}
  const parts = jwt.split('.');
  if (parts.length !== 3) {return { ok: false, status: 401, reason: 'jwt malformed' };}
  let header, claims, sig;
  try {
    header = JSON.parse(text(b64url(parts[0])));
    claims = JSON.parse(text(b64url(parts[1])));
    sig = b64url(parts[2]);
  } catch { return { ok: false, status: 401, reason: 'jwt malformed' }; }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') {return { ok: false, status: 401, reason: 'jwt alg or kid' };}

  let key;
  try { key = await signingKey(team, header.kid, now, fetchImpl); } catch { return { ok: false, status: 503, reason: 'access certs unavailable' }; }
  if (!key) {return { ok: false, status: 401, reason: 'jwt unknown kid' };}
  const signed = new TextEncoder().encode(parts[0] + '.' + parts[1]);
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed))) {return { ok: false, status: 401, reason: 'jwt signature' };}

  const t = now / 1000;
  if (!claims || typeof claims !== 'object') {return { ok: false, status: 401, reason: 'jwt claims' };}
  if (claims.iss !== team) {return { ok: false, status: 401, reason: 'jwt iss' };}
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) {return { ok: false, status: 401, reason: 'jwt aud' };}
  if (!Number.isFinite(claims.exp) || claims.exp < t - SKEW_S) {return { ok: false, status: 401, reason: 'jwt expired' };}
  if (Number.isFinite(claims.nbf) && claims.nbf > t + SKEW_S) {return { ok: false, status: 401, reason: 'jwt not yet valid' };}

  // a person signed in with SSO; service tokens (common_name) aren't supported yet
  const principal = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!principal) {return { ok: false, status: 403, reason: 'no email in jwt (service tokens not supported yet)' };}
  return { ok: true, principal };
}

/* Access signing keys by team, cached per isolate. */
const keyCache = new Map();
async function signingKey(team, kid, now, fetchImpl) {
  let c = keyCache.get(team);
  const stale = !c || now - c.at > KEYS_TTL;
  const unknown = c && !c.keys.has(kid) && now - c.at > REFETCH_GAP;
  if (stale || unknown) {
    const res = await fetchImpl(team + '/cdn-cgi/access/certs', { headers: { accept: 'application/json' } });
    if (!res.ok) {throw new Error('certs ' + res.status);}
    const body = await res.json();
    const keys = new Map();
    for (const jwk of (body && Array.isArray(body.keys) ? body.keys : [])) {
      if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') {continue;}
      try {
        keys.set(jwk.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
      } catch { /* skip a key we can't use */ }
    }
    c = { at: now, keys };
    keyCache.set(team, c);
  }
  return c.keys.get(kid) || null;
}

export function _clearKeyCache() { keyCache.clear(); }

function b64url(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) {out[i] = b.charCodeAt(i);}
  return out;
}
const text = (bytes) => new TextDecoder().decode(bytes);
