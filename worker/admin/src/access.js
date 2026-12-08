/* Who is calling: the Cloudflare Access JWT, checked here as well as at the
 * edge, so a route that somehow skips Access still gets nothing
 * (docs/SITE-TOKENS.md §4).
 *
 *   ACCESS_TEAM_DOMAIN  https://<team>.cloudflareaccess.com (the JWT's iss;
 *                       its signing keys are at /cdn-cgi/access/certs)
 *   ACCESS_AUD          the Access application's audience (AUD) tag
 *   ADMIN_PRINCIPALS    who may use the admin page and API: a JSON array of
 *                       emails, or the design's map {"<email>": {"role":
 *                       "admin"}}. Roles and site scopes aren't built yet, so
 *                       only "admin" entries count; any other role is not an
 *                       admin. Anyone else the Access application lets in may
 *                       use the standalone viewer only (index.js).
 *
 * Any of the three unset or unreadable: every request is refused. The JWT
 * check itself is in worker/lib/access-jwt.mjs. Nothing here logs or returns
 * the JWT.
 */

import { teamConfig, verifyAccessJwt } from '../../lib/access-jwt.mjs';

export { _clearKeyCache } from '../../lib/access-jwt.mjs';

export function accessConfig(env) {
  const t = teamConfig(env);
  const admins = parsePrincipals(env.ADMIN_PRINCIPALS);
  const missing = [...(t.missing || []), !admins && 'ADMIN_PRINCIPALS'].filter(Boolean);
  return missing.length ? { missing } : { team: t.team, aud: t.aud, admins };
}

/* → Set of lowercased principals with the admin role, or null when unset or
 * unreadable (refuse everything) */
export function parsePrincipals(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {return null;}
  let v;
  try { v = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  const out = new Set();
  if (Array.isArray(v)) {
    for (const p of v) {if (typeof p === 'string' && p.trim()) {out.add(p.trim().toLowerCase());}}
  } else if (v && typeof v === 'object') {
    for (const [p, grant] of Object.entries(v)) {
      if (grant && typeof grant === 'object' && grant.role === 'admin') {out.add(p.trim().toLowerCase());}
    }
  } else {return null;}
  return out.size ? out : null;
}

/* → {ok: true, principal, admin} for anyone the Access application let in
 * (admin: whether ADMIN_PRINCIPALS lists them), or {ok: false, status,
 * reason}. Only admins reach the admin API and page; anyone signed in may
 * use the viewer (index.js). `reason` is for the log, never the response. */
export async function verifyAccess(request, env, opts = {}) {
  const cfg = accessConfig(env);
  if (cfg.missing) {return { ok: false, status: 503, reason: 'not configured: ' + cfg.missing.join(', ') };}
  const who = await verifyAccessJwt(request, cfg, opts);
  if (!who.ok) {return who;}
  return { ok: true, principal: who.principal, admin: cfg.admins.has(who.principal) };
}
