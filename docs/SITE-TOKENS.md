# Design: site provisioning and the upload-token lifecycle

Status: **phase 1a built and in use** (`worker/scripts/sites.mjs`). **Phase 1b:
a first slice is built and in use** (`worker/admin/`, see "Phase 1b, first
slice" in §3). The rest of phase 1b, and phases 2 to 4, are proposals.

## Problem

Write auth is one Cloudflare secret, `UPLOAD_TOKENS` = `{site: token}`
(`worker/src/index.js`, `authorize`). Adding a site means re-putting the whole
map. A secret can't be read back, so the map is rebuilt from an outside record
and every site is probed before and after. A stale record silently revokes
other sites, and that has nearly happened once. Rotating or revoking one site
has the same blast radius, nothing records who changed what, and none of it
can be automated.

The longer-term goal is for **an orchestrator to create sites**, with people
stepping in only for exceptions. That makes provisioning an API, and makes the
credential that calls it the most valuable secret in the system. So this note
covers the whole lifecycle, not just storage. The orchestrator doesn't exist
yet, so the work is phased (§7): the part that fixes today's pain comes first.

## Recommendation in one paragraph

Tokens move into **Workers KV, one hashed record per site**. The upload Worker
**only reads** them, falling back to `UPLOAD_TOKENS` for sites KV has never
heard of.

- **Phase 1a (now):** a small wrangler-backed script adds, rotates and
  revokes one site at a time.
- **Phase 1b (when an orchestrator is close):** a separate **admin Worker**
  owns every write through a REST API. It sits behind **Cloudflare Access**
  and serialises writes through a **Durable Object**. People reach it via SSO
  and a thin admin page, and the orchestrator reaches it with an Access
  **service token**. Each caller has a role and a site scope, and every change
  is audited.

The record format is the same in both phases. Uploading clients (the Windows
kiosk agent, the BrightSign screenshot plugin) are unchanged.

```
 Phase 1a:  operator ── sites script (wrangler, Cloudflare login) ──write──→ KV SITE_TOKENS ←──read── upload Worker ← devices

 Phase 1b:  orchestrator ──(Access service token)──┐                                                   (Bearer + X-Site, unchanged)
            admin page   ──(Access SSO)────────────┤→ admin Worker → Durable Object ──write──→ KV SITE_TOKENS
            sites script ──(either)────────────────┘                  (serialises writes, idempotency, audit)
```

## Where things stand (8 Dec 2026)

- **Phase 1a is built** (the `sites` script and the optional `SITE_TOKENS`
  read path in the upload Worker) and the **migration is done** (§5): every
  site was imported with its existing token and probed, `UPLOAD_TOKENS` was
  deleted, and `sites retire-legacy` was run, so `sites add` is allowed.
  Uploads authenticate from KV alone; no device changed.
- **Rolling back is no longer just `wrangler rollback`.** A worker version
  from before the KV read path needs `UPLOAD_TOKENS` back first, from the
  operator's record. A bad KV record is fixed in KV, not by rolling back.
- **Learned in production:** a key read in the minute before it is first
  written can read as missing for up to about 60 s, because KV caches "not
  found"; and remote `wrangler kv key get` exits non-zero (a 404) for a
  missing key.
- **The first slice of phase 1b is deployed:** the admin page, behind
  Cloudflare Access, with one admin. Sites can be listed, added, rotated and
  revoked from a browser as well as with the script.
- **The standalone viewer is deployed behind the same Access application**
  (8 Dec), served by the admin Worker at `/`, with the admin page at `/admin`
  (see "Out of scope / follow-ups").
- **Next:** the rest of phase 1b (roles, site scopes, service tokens, the
  script calling the API) waits for an orchestrator.

## 1. Storage: one KV record per site

Key `site:<site-id>` in namespace `SITE_TOKENS`:

```json
{
  "tokens": [
    { "id": "k7f3a9c2", "sha256": "<hex>", "label": "initial",
      "created": 1764547200000, "by": "operator" },
    { "id": "k01be44d", "sha256": "<hex>", "label": "legacy",
      "created": 1764547200000, "expires": 1765152000000, "by": "import" }
  ]
}
```

- `id` is random, not derived from the token, so it can be shown, logged and
  used to revoke one token.
- `expires` (ms) is optional; an expired token is refused. It gives rotation
  overlap.
- Optional `device` names the one host a token belongs to (see Granularity).
- At most 5 site tokens plus 100 device tokens per site.
- `"tokens": []` means **revoked**: the site accepts nothing, and it shadows
  any `UPLOAD_TOKENS` entry.
- **A site record is never deleted, only emptied.** While the legacy fallback
  exists, deleting a key would let the site fall through to its old
  `UPLOAD_TOKENS` token. Neither the script nor the API has a delete, and
  break-glass edits follow the same rule (§4).
- Plain SHA-256 is enough: tokens are 24 random bytes, so there is nothing to
  brute-force. The hash only means a KV read never yields a usable credential.

**Why KV for reads.** It's one key per site, read on every upload, cached at
the edge, and needs no schema. Production has no D1 bound, and binding the
existing `DB` would also switch on the frame index, which is a separate
decision. KV's eventual consistency (about a minute to reach every edge) is
fine for provisioning, and the tools say so.

**Why writes need more than KV (phase 1b).** KV has no transactions or
compare-and-swap, and every change is a read-modify-write of one site's
value. With device tokens minted by an orchestrator in parallel, two
concurrent writes to one site would lose one of them. Idempotency records kept
in KV have the same flaw: a retry that lands at another edge may not see the
first write, and mints twice. So in phase 1b, every write goes through **one
Durable Object** (`SiteRegistry`, a single instance; admin write volume is
tiny):

- The DO holds the authoritative copy of each site's record in its own
  storage, and applies changes one at a time.
- After each change it writes the site's KV record, the read projection the
  upload Worker uses.
- It holds the idempotency records and the audit log, both strongly
  consistent.

This keeps D1 and the frame index out of it. In phase 1a the script is the
only writer and is run by one operator at a time, so plain KV writes are
enough there, with one check, **tested before building (8 Dec 2026)**:
whether a `wrangler` read straight after a write sees it. On a scratch
namespace (since deleted):

- a **new key** was visible to `wrangler kv key get` at once, unless it had
  been read in the minute before (then KV can keep answering "not found" for
  up to about 60 s; seen in production, see "Where things stand");
- an **overwrite** was not: 7 of 8 immediate reads returned the previous
  value, and the new value appeared after 29 s and 52 s in two timed runs
  (Cloudflare documents up to 60 s);
- `wrangler kv key list` showed a new key at once.

So two quick commands on one site (`add` then `rotate`, or two device
tokens) would each read the record from before the other wrote, and the
first token would vanish. The script therefore keeps a revision number in
each record and a local journal of the revision it last wrote per site, and
refuses a second write to a site ("try again in N s") until KV shows that
revision.

## 2. Upload Worker: read-only, wire contract unchanged

```
record = SITE_TOKENS?.get("site:" + site)        // memoised per isolate ~30 s
if record:  accept iff sha256(bearer) matches a token that hasn't expired
else:       today's UPLOAD_TOKENS lookup, unchanged
```

- `Authorization: Bearer <token>` + `X-Site`, `401` on mismatch, `411` on the
  bodyless probe: all unchanged.
- The constant-time compare runs over every live token, with no early exit.
- Without the `SITE_TOKENS` binding, behaviour is exactly today's, so a
  self-hosted deployment needs nothing new.
- A refusal logs `{msg: "upload refused", site, reason: "no-site" |
  "bad-token" | "expired" | "revoked"}`, once per isolate per site and never
  with the token. Accepted uploads log the matched token id. The response
  stays a plain `401`, so the wire doesn't reveal which sites exist, but
  `wrangler tail` can tell "never provisioned" from "wrong token".
- A fallback to `UPLOAD_TOKENS` is logged too, so you can see when the legacy
  map is still in use.
- The upload Worker has **no code path that writes tokens**. A bug or
  compromise there can't mint credentials.

## 3. Admin surfaces

### Phase 1a: the `sites` script

`worker/scripts/sites.mjs`, run from the directory holding the deployed
`wrangler.jsonc`. It talks to KV through `wrangler`, so admin auth is the
operator's Cloudflare login, which already protects `UPLOAD_TOKENS` today.
It never prints a token unless asked.

| Command | Does |
|---|---|
| `sites add <site> [--label x] [--device d]` | Refuses until the legacy map is retired (§5), and if the site already has a KV record (use `rotate`). Generates a token, stores its hash, writes the token to a 0600 output file (or to stdout with `--print`), then probes until `411`. |
| `sites rotate <site> [--overlap 7d]` | Adds a new token; existing tokens get `expires = now + overlap`. `--overlap 0` cuts over immediately, after a confirmation. Refuses a site with no KV record. |
| `sites revoke <site> [--id k…]` | Removes one token, or empties the record (the site is then refused even if it's in `UPLOAD_TOKENS`). Asks for confirmation. |
| `sites list` | Site, token ids, labels, devices, created and expires, and whether each site is in KV or revoked. Never tokens, never hashes. |
| `sites import --from <file>` | Migration: writes a KV record for each site in a `{site: token}` file using its **existing** token (label `legacy`). |
| `sites retire-legacy` | Migration's last step, after `UPLOAD_TOKENS` is deleted: writes `meta:legacy-retired`, which `add` checks. |
| `sites probe <site> --token-file <f>` | Bodyless `POST /upload`; prints `411 live` or `401 refused`. Uses `curl` (Cloudflare can answer some non-browser fingerprints with `403 1010`). |

### Phase 1b: admin Worker and API

A separate Worker on its own hostname (`<your-admin-worker>.workers.dev`),
with the `SITE_TOKENS` namespace and the `SiteRegistry` Durable Object bound.
The **whole hostname** is an Access application, so nothing reaches the
Worker unauthenticated. It is separate from the upload Worker because Access
protects hostnames: putting `/admin/*` on the upload Worker's host would mean
either protecting uploads too or running admin code on the internet-facing
upload host.

| Method and path | Role | Does |
|---|---|---|
| `GET /api/sites` | reader | Every site: in KV or revoked, token ids, labels, devices, created, expires, `by`. Never tokens or hashes. |
| `GET /api/sites/{site}` | reader | One site, same shape. |
| `POST /api/sites/{site}` | provisioner | Creates the site with its first token. `409` if it already has a KV record. Returns `{id, token}` **once**. (By phase 1b the legacy map is gone, §5.) |
| `POST /api/sites/{site}/tokens` `{overlap?, device?}` | provisioner | A new token. With `overlap`, existing site tokens get `expires = now + overlap`. **A provisioner's overlap has a floor of 24 h**, and only an admin may pass less (including `0`). Returns `{id, token}` once. |
| `DELETE /api/sites/{site}/tokens/{id}` | admin | Revokes one token. |
| `POST /api/sites/{site}/revoke` | admin | Revokes the site (empties the record; never deletes it). |
| `POST /api/import` `{site: token, …}` | admin | Recovery: re-creates sites from a `{site: token}` record, using **existing** tokens. (The migration itself is done in phase 1a.) |
| `GET /api/audit?site=&since=` | reader | The audit trail. |

- Every mutating call takes an `Idempotency-Key` header. The DO stores the key
  with its result, so an orchestrator retry after a timeout gets the same
  token id back (`"replay": true`) instead of minting a second token. The
  plaintext isn't kept, so a replay carries no token. If the first response
  was truly lost, the caller mints again, and the first token is an orphan
  nobody holds. Orphans don't expire on their own, so the rule is: a token
  that no upload has matched within 7 days of minting (the upload log
  carries the matched token id) is revoked. `sites list` and the API show
  each token's age to make that check easy.
- Responses that carry a token are `Cache-Control: no-store`, and the token
  appears in exactly one response, ever.
- Site ids are validated with the same `ID_RE` as uploads, so the API can't
  create a site the upload path would reject with `400`.
- After a write, the response includes `"propagation": "up to 60 s"`. The
  caller confirms with the bodyless probe (`411`) before handing the token to
  a device.

**Admin page.** A static page served by the admin Worker, listing sites and
offering add, rotate and revoke. It is SSO-protected by the same Access
application and needs no client-side secret.

**Phase 1b, first slice (built and deployed, 8 Dec 2026).** Brought forward so sites can be
created from a browser before an orchestrator exists. In `worker/admin/`:

- the admin Worker on its own hostname, the `SiteRegistry` Durable Object
  (serialised writes, authoritative copy, audit log), and the admin page;
- the API above minus `POST /api/import`, with the same paths and answers;
- the `Cf-Access-Jwt-Assertion` check (team keys, `aud`, `iss`, expiry) and
  `ADMIN_PRINCIPALS`, refusing everything while either is unset;
- the record rules shared with the script (`worker/lib/site-records.mjs`).

Not yet: roles other than admin and site scopes (every listed principal is
an admin; other roles are refused), service tokens for an orchestrator,
`Idempotency-Key`, `POST /api/import`, and moving the script onto the API.
Until then the script and the page both write KV; the rule is one tool per
site at a time, with about 90 s between them (the registry adopts a newer
KV revision, the script's journal knows only its own writes).

## 4. The security lifecycle

**Admin identity.**
- **Phase 1a:** the operator's Cloudflare login, through `wrangler`.
- **Phase 1b:** Cloudflare Access authenticates every request before it
  reaches the admin Worker:
  - People sign in with SSO (or email OTP), through an **Allow** policy.
  - The orchestrator uses an **Access service token** (`CF-Access-Client-Id`
    / `-Secret` headers), which is created, rotated and revoked in the
    Cloudflare dashboard and can have an expiry. Its policy must use the
    **Service Auth** action, not Allow, or the orchestrator is sent to the
    login page.
  - The admin Worker **also** verifies the `Cf-Access-Jwt-Assertion` JWT
    (Access signing keys, application `aud`), so a misconfigured route can't
    bypass Access. There is no admin secret in the Worker's code or config.

**Authorization (phase 1b).** The JWT identity (a user's email, or the service
token's client id) maps to a role and site scope through a Worker var,
`ADMIN_PRINCIPALS`:

```json
{ "<orchestrator service-token client id>": { "role": "provisioner", "sites": "*" },
  "<operator email>":                         { "role": "admin",       "sites": "*" } }
```

| Role | Can | Can't |
|---|---|---|
| reader | list sites, read the audit trail | change anything |
| provisioner | create sites; mint tokens, with rotation overlap **≥ 24 h**; within its scope (`"*"` or a list of sites) | revoke, import, cut over with overlap under 24 h, read anything that authenticates |
| admin | everything, including immediate cut-over | — |

An identity that passes Access but isn't in the map gets `403`. A leaked
orchestrator credential can mint tokens, which are visible in the audit trail
and revocable, but **can't disable a site**: it can neither revoke nor force
the existing tokens to expire before 24 h, so a site keeps uploading while an
admin responds.

**Creating a token.** Tokens are generated where the write happens (the script,
or the DO), as 24 bytes from a cryptographic random source. Only the hash is
stored, and the plaintext goes back once.

**Delivery to devices.** The fleet's secrets store does this, so Visual
Timeline doesn't need a delivery channel of its own. Where the fleet uses SOPS
with per-device age recipients:

- the store holds the token only as ciphertext, encrypted to every approved
  device;
- the device's agent reads it from there;
- a new device gets access by being added as a recipient, and the file is
  re-encrypted.

Nobody needs a plaintext copy after minting, and the secrets store replaces
any hand-kept record of tokens. Devices that aren't in such a store yet keep
their current per-host config.

**Granularity.** A token is either:
- a **site token**, shared by the site's devices (today's model, which current
  clients expect), or
- a **device token**, one per host (the `device` field).

Both pass the same check, and neither is tied to a source: the upload Worker
accepts any token in a site's record for any `X-Source` in that site, so a
leaked device token can upload as any host there. Device tokens mean adding a
device mints a token rather than sharing one, and revoking a device touches
nobody else. They need per-device secret files on the fleet side, and no
client change.

**Rotation.** No schedule yet; the pieces are in place (several tokens,
expiry, audit, matched-token-id logging):

1. Mint a new token with an overlap.
2. Push it to the site's devices.
3. Confirm uploads with the new token. The upload log carries the matched
   token id, so "old token still in use" is visible.
4. Let the old token expire, or (admin only) revoke it early.

Overlap is a time-box, so a device that never got the push stops uploading
visibly instead of holding a stale credential forever. A provisioner can't
make that time-box shorter than 24 h; only an admin can cut over immediately.

**Revocation.** Revoke one token (one compromised device) or the whole site
(decommissioning) by emptying the record. It takes effect within about 90 s
(KV propagation plus the isolate memo).

**Expiry of everything.** Upload tokens: optional per token (set by rotation).
Service tokens: Access expiry, renewed in the dashboard. Human sessions: the
Access session length.

**Audit (phase 1b).** Every admin write records `{at, principal, role, action,
site, token_id, idempotency_key, ip}`, never a token or hash, in two places:

- a structured Workers log line;
- the DO's storage, under keys `audit:<zero-padded 13-digit ms>:<rand>`, so a
  lexicographic list comes back in time order.

In phase 1a, the script logs the same fields to a local append-only file.

**Break-glass.** If Access or the admin Worker is down, uploads are unaffected:
the upload Worker only reads KV. An operator with the Cloudflare login can
still edit a site's KV record directly (`wrangler kv key put`). Two rules:

- **Never delete a key; empty it** (`{"tokens": []}`), or the site falls back
  to its legacy token while `UPLOAD_TOKENS` exists.
- In phase 1b the DO is authoritative, so its next write for that site would
  overwrite a hand edit. Repeat the change through the API once it's back.

## 5. Migration

**Done on 8 Dec 2026**, in this order; see "Where things stand".

The order matters. A secret can't be read back, so nothing (not the script,
not the admin Worker) can tell whether a site is in `UPLOAD_TOKENS`. A KV
record for a site that's still only in the map would shadow its legacy token
and refuse every device there: the very failure this note is about. So no
site is added until the map is gone.

1. Create `SITE_TOKENS`, bind it to the upload Worker, and deploy. KV is
   empty, so every site falls through to the map: no behaviour change.
2. **Before importing, probe every site with the token from the operator's
   record**, while only the map is live. `411` proves the record matches what
   the devices use. A site that answers `401` has a stale record: don't
   import it until the right token is found, because its KV record would
   shadow the map and refuse its devices.
3. `sites import` **every** existing site from the record (same tokens, no
   device changes), in one sitting. Each token is the one the map already
   holds, so devices see no change while the record spreads to every edge.
4. Probe every site again, and watch the upload log until each site's devices
   have been accepted with the imported token id and nothing is refused as
   `bad-token`. **Rollback, only until the next step:** deleting a site's KV
   record puts it back on the map.
5. Delete the `UPLOAD_TOKENS` secret: one step, no map to rebuild. The
   fallback logs (§2) should show nothing fell through after step 3. Then
   `sites retire-legacy` writes `meta:legacy-retired` to KV. From here on,
   records are never deleted (§1).
6. From then on, new sites go in with `sites add`, which refuses until that
   marker exists.
7. Phase 1b later: deploy the admin Worker, the DO, the Access application and
   policies, and `ADMIN_PRINCIPALS`. The DO seeds itself from the current KV
   records. The script switches to calling the API.

## 6. Alternatives weighed

- **The script alone, using the Cloudflare login as admin auth.** This is
  phase 1a and it fixes today's problem. On its own it can't be automated
  without handing an orchestrator a Cloudflare API token, which would be far
  broader than "mint upload tokens". Phase 1b adds the automation.
- **`/admin/*` on the upload Worker with an `ADMIN_TOKEN` secret.** One Worker
  instead of two, but a hand-rolled shared secret with no SSO, no per-caller
  identity and no expiry, on the same host that takes uploads from the
  internet.
- **Admin writes straight to KV (no Durable Object).** Fine for one operator
  running a script, but lost updates and double-minted retries once an
  orchestrator writes in parallel (§1).
- **D1 for tokens.** Transactional and strongly consistent, but it either
  brings in the frame index or needs a second database, and it would put a
  query on every upload. A DO in front of KV gives serialised writes while
  reads stay at the edge.
- **Distinguishing "unknown site" on the wire** (for example `403`). This would
  change the contract devices rely on and allow enumerating sites. Logs cover
  diagnosis instead.

## 7. Decisions so far (2 Dec) and phasing

1. **Orchestrator:** planned, not built. Phase 1a stands on its own; the
   rest of phase 1b is built when an orchestrator is close. Its first slice
   (the admin page) was brought forward on 8 Dec (§3).
2. **No tenant prefix.** A provisioner's scope is `"*"` or an explicit site
   list. The safety comes from what the role can't do (revoke, cut over
   early, import, read anything that authenticates), not from a name pattern.
3. **Copies of tokens:** the fleet's secrets store holds them as ciphertext;
   nobody keeps a plaintext copy.
4. **Admin hostname (1b):** its own `workers.dev` host with Access, alongside
   the upload Worker's.
5. **Rotation:** pieces in place, no schedule yet. The wider secrets-management
   discussion comes first.

**Guiding principle: little interdependence.** Bootstrap once, then each part
manages itself.

- **Phase 1a (build now, no client change):** per-site KV records with site or
  device tokens, the read-only upload path with its fallback, and the `sites`
  script. Adding a site is one command, and nothing else moves.
- **Phase 1b (when an orchestrator is close):** the admin Worker, the Durable
  Object, Access, roles, audit and the admin page. Same records.
- **Phase 2 (with the orchestrator):** the orchestrator bootstraps a site once
  (creates it, mints per-device tokens into each device's sealed secrets) and
  is then out of the upload path.
- **Phase 3 (optional, needs client changes):** devices **rotate their own
  token** with Visual Timeline directly (`POST /token/rotate`, authenticated by
  the current token; the new one overlaps, the old one expires). The
  orchestrator isn't needed for routine rotation, and devices don't depend on
  each other.
- **Phase 4 (optional, needs client changes):** the Worker **asks clients to
  change their capture settings** through the upload reply (§8).

**Alternative to phase 2, where the orchestrator never sees the token
(brokered trust, the OIDC / SPIFFE pattern):**

1. The device makes a key pair (on BrightSign, RSA in the secure store).
2. The orchestrator **signs a statement** ("device `<serial>` with public key
   K may upload to site S, until T") and hands it to the device. It handles no
   secret.
3. The device calls `POST /enroll` on Visual Timeline with the statement.
4. Visual Timeline checks the signature against the orchestrator's
   **public** key (configured once per orchestrator) and returns a device
   token encrypted to K.

Visual Timeline trusts one issuer key, not a device registry, so the coupling
stays as loose as an identity provider's. The same record format and upload
check apply. This belongs to the wider fleet-secrets discussion, not this
build.

## 8. Phase 4: the Worker asks clients to change settings

Devices sit behind NAT and can't be called, but every upload is already a
check-in. So the upload reply can carry "here's how I'd like you to run". This
is the **desired state, not commands** pattern (device shadows, device twins,
a Kubernetes spec and its reconcile loop).

**Shape.**

- **The Worker holds desired settings** per site, with per-source overrides,
  and a version number that goes up on every change.
- **The upload reply carries them.** Today it is `{ok, key, ts}`; it gains
  `desired`:

  ```json
  { "ok": true, "key": "…", "ts": 1765152000000,
    "desired": { "v": 7, "cadence": 60, "hiCadence": 900 } }
  ```

  The field is additive, so clients that don't know it ignore it.
- **The client applies what it can, within its own limits,** and reports what
  it is actually running on its next upload. That's an `X-Config-Version`
  header, plus the `X-Cadence` and `X-Variant` it already sends. A lost reply
  costs nothing: the next upload gets the same answer. Both sides can see when
  a device hasn't caught up (desired `v` ahead of reported).
- **A device that's paused or quiet** isn't uploading, so it uses a light
  `GET /config?site=&source=` poll on its usual upload token, at its own
  slow interval. That's also how it learns to resume.

**What can be asked for.** An allow-list of **capture** settings only:

| Setting | Meaning |
|---|---|
| `cadence` | lo-variant capture interval (s) |
| `hiCadence` | hi-variant capture interval (s), or `0` for none |
| `quality`, `maxWidth` | JPEG encoding |
| `pauseUntil`, `pauseReason` | a declared pause, as `/declare` records today |
| `rotateToken` | phase 3: rotate the token at the next convenient moment |

Never URLs (including the upload address), never anything that runs code or
changes things outside capture.

**Guardrails.**

- **The client has the last word.** It keeps hard limits (for example cadence
  5–3600 s, the bounds uploads already enforce) and refuses anything outside
  them or not on its list. A compromised Worker can at most make capture
  slower or pause it; it can't take over a device.
- **One owner per setting.** Where a fleet already decides a device's
  behaviour from several sources (for example the narrowest scope winning),
  Visual Timeline's wishes are **one source in that decision**, scoped to the
  capture component, not a second boss for the device. Which settings Visual
  Timeline owns, and which the fleet keeps, is agreed per fleet. Without that
  agreement, the orchestrator and Visual Timeline could fight over the same
  setting.
- **Same admin path as tokens.** Desired settings are set through the phase 1b
  API (`PUT /api/sites/{site}/settings`, `PUT
  /api/sites/{site}/sources/{source}/settings`). That's admin or provisioner
  only, serialised by the Durable Object, audited, and projected to KV next to
  the token records, so the upload path reads them for free.

**The model shift.** Today the client declares its cadence and the Worker
records it. With phase 4 the Worker can also say what it wants; the client
still declares what it is actually doing, and the registry keeps recording
the declaration. Viewers continue to show what happened, not what was asked
for.

**Cost.** Changes to every uploading client (the Windows kiosk agent and the
BrightSign plugin), and the per-fleet ownership agreement above. Nothing in
phases 1a–3 needs to change to leave room for it.

## Out of scope / follow-ups

- **Commissioning docs for the uploading agents: written (9 Dec 2026),**
  [COMMISSIONING.md](COMMISSIONING.md). "Mint the token" is now `sites add`
  (or `rotate --device` for one more device) or the admin page, then the
  fleet's secrets store, the uploader's config and the `411` probe.
- The orchestrator's side: calling the API, delivering tokens, scheduled
  rotation.
- **The standalone viewer behind Access: built and deployed (8 Dec
  2026).** Rather than a hostname of its own, `app.html` is served by the
  admin Worker on its existing Access host, with the data reads, so no key is
  in the page address. Who may look is the Access policy (every signed-in
  person sees every site); `ADMIN_PRINCIPALS` still gates the admin page and
  API. The JWT check moved to `worker/lib/access-jwt.mjs`. The upload Worker
  is unchanged: Grafana reads there with the viewer token, and unattended
  screens, which can't sign in, keep a site-scoped `?k=` link. See "The
  standalone viewer behind Access" in `worker/README.md`.
- Viewer tokens (`VIEWER_TOKEN`) have the same whole-map shape. The same record
  format and admin surfaces could carry them later.
