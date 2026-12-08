# Reference backend: Cloudflare Worker + R2

A single-file [Cloudflare Worker](https://developers.cloudflare.com/workers/)
that implements the frames API in [docs/API.md](../docs/API.md) on top of an R2
bucket. The Grafana panel binds to that API contract, not to this Worker, so
any server that speaks it will do. This one is here so you can run a real
fleet without writing a backend, and it fits the Workers/R2 free tier.

What it does:

- **Cadence-aligned storage.** Uploads snap to the source's cadence grid, so
  storage keys are deterministic and a missing key means a missing frame.
- **Immutable frame caching.** A frame never changes once written, so images
  are served with a one-year immutable cache header.
- **Per-step downsampling.** `/frames` returns at most one frame per step,
  however many the window holds.
- **Per-site upload tokens.** Each site has its own write token.
- **Private reads by default.** A viewer token guards the API, and signed,
  expiring image URLs let images load without that token appearing in them.
  Without a viewer token, reads are refused unless you open them on purpose
  (`OPEN_READS=1`).
- **The standalone viewer.** It also serves `web/` (the standalone app,
  embeddable viewer and fleet simulator) from the same origin; see
  [docs/VIEWER.md](../docs/VIEWER.md).

To run it on your own hardware for good rather than on Cloudflare, use the
Docker Compose stack in [selfhost/](../selfhost/README.md), which runs this
same code.

## Upgrading: reads now fail closed

> **Behaviour change.** Earlier versions served reads to anyone when
> `VIEWER_TOKEN` was unset. Now a worker without `VIEWER_TOKEN` answers every
> read (`/sources`, `/states`, `/frames`, `/frame/…`) with 401, and logs
> "reads refused". Before you deploy this version:
>
> - if your deployment has a `VIEWER_TOKEN`, nothing changes;
> - if it relies on open reads on purpose, set the plain variable
>   `OPEN_READS` to `1` (in `wrangler.jsonc` `vars`, or the dashboard);
> - for local dev, copy `.dev.vars.example` to `.dev.vars` again: it now
>   sets `OPEN_READS=1`, and `.dev.vars` is no longer tracked.
>
> Two smaller changes in the same release: the viewer token is accepted as
> `?k=` only on `/frame/…` image URLs (API calls send it as
> `Authorization: Bearer`), and a `VIEWER_TOKEN` map entry whose `sites`
> isn't a non-empty list of site ids now grants nothing instead of every
> site.

## Run it locally (no Cloudflare account)

```bash
cd worker && npm install
cp .dev.vars.example .dev.vars      # throwaway local-dev settings (gitignored)
npx wrangler dev --port 8787        # local Worker + local R2, settings from .dev.vars
```

Then open:

1. `http://localhost:8787/sim.html` and click **Backfill last 60 min** (and,
   optionally, start live ticking). A simulated 5-source fleet uploads
   canvas-rendered frames through the real `/upload` path, including an
   outage and a hi-res variant.
2. `http://localhost:8787/app.html`: the standalone app on that data.

`.dev.vars.example` holds throwaway upload tokens for `site-a` and `site-b`,
and opens reads with `OPEN_READS=1` (no viewer token). Copy it rather than renaming it:
`.dev.vars` is gitignored, so your local values stay out of the repository.
To upload real frames with curl, see "Try it with curl" in
[docs/API.md](../docs/API.md).

To read it from a local Grafana, use the Infinity data source with the URL
`http://localhost:8787` (no token: `.dev.vars` opens reads), as in
[docs/INFINITY.md](../docs/INFINITY.md); the Visual Timeline panel draws the
frame rows it returns. If Grafana runs in
Docker, use `http://host.docker.internal:8787` instead and start the Worker
with `--var PUBLIC_URL:http://localhost:8787`, so the image URLs it returns
are ones your browser can reach.

## Tests

```bash
cd worker && npm test
```

These are contract tests for the API, run against the Worker in Node with an
in-memory bucket. They don't need a Cloudflare account.
`test/site-tokens.test.js` covers write auth with KV site tokens, and
`test/sites.test.js` the `scripts/sites.mjs` core against a KV that serves
overwritten values late, as the real one does. `test/admin.test.js` covers
the admin Worker, and `test/viewer.test.js` the standalone viewer behind
Access, both with locally signed Access JWTs.

## Deploy to Cloudflare

1. Create the bucket, and set its name in `wrangler.jsonc` if you use a
   different one:

   ```bash
   npx wrangler r2 bucket create visual-timeline-frames
   ```

2. Set the secrets. `wrangler secret put` prompts for each value, so nothing
   lands in your shell history:

   ```bash
   npx wrangler secret put UPLOAD_TOKENS   # {"site-a": "<token>", ...}: the whole map, every time
   npx wrangler secret put VIEWER_TOKEN    # a token, or a map of named consumers
   npx wrangler secret put IMG_SIGN_KEY    # any long random string
   ```

   `UPLOAD_TOKENS` is one secret holding every site's token, and writing it
   replaces the whole map, so keep your own record of what is deployed. To
   add, rotate and revoke one site at a time instead, bind a KV namespace
   for site tokens (below).
   Without `VIEWER_TOKEN`, the worker refuses every read (401) and logs
   why. To let anyone who knows the URL read the frames instead, for a demo,
   set the plain variable `OPEN_READS` to `1`; it has no effect once
   `VIEWER_TOKEN` is set.
   "Write auth" and "Read auth" in [docs/API.md](../docs/API.md) cover all
   three, plus the optional `IMG_BASE` and `PUBLIC_URL`.

   To delete old frames, also set `RETENTION_DAYS` (for example 90), as a
   plain variable in `wrangler.jsonc` (`"vars": { "RETENTION_DAYS": "90" }`)
   or in the Cloudflare dashboard. See "Retention" in
   [docs/API.md](../docs/API.md).

3. Deploy:

   ```bash
   npx wrangler deploy
   ```

   Wrangler prints the Worker's URL. In Grafana, read it through an Infinity
   data source with a viewer token from `VIEWER_TOKEN`
   ([docs/INFINITY.md](../docs/INFINITY.md)). The standalone viewer is at
   `<that URL>/app.html`.

`npx wrangler rollback` returns to the previous version if a deploy goes
wrong.

### Optional: a frame index in D1

Without one, `/frames` finds frames by listing R2, which costs a Class A
operation per 1000 frames on every uncached request and caps how much one
request can cover. With a D1 database bound as `DB`, uploads also record each
frame in a table, and `/frames` reads that instead, in 6-hour chunks that are
cached and shared by every zoom level and viewer. The table creates itself.

1. Create the database:

   ```bash
   npx wrangler d1 create visual-timeline-index
   ```

2. Add the binding it prints to `wrangler.jsonc`:

   ```jsonc
   "d1_databases": [
     { "binding": "DB", "database_name": "visual-timeline-index", "database_id": "<the id it printed>" }
   ]
   ```

3. Deploy (`npx wrangler deploy`). New frames are indexed from then on.

4. Index the frames already in R2, once per site, with that site's upload
   token. Each call works through about 5,000 frames and says where to carry
   on:

   ```bash
   BASE=https://<your worker>; SITE=site-a; TOKEN=<site-a's upload token>
   CURSOR=
   while :; do
     R=$(curl -s -X POST "$BASE/reindex" --url-query "cursor=$CURSOR" \
       -H "Authorization: Bearer $TOKEN" -H "X-Site: $SITE")
     echo "$R"
     [ "$(echo "$R" | jq -r .done)" = true ] && break
     CURSOR=$(echo "$R" | jq -r '.cursor // empty')
     [ -n "$CURSOR" ] || break   # an error: the response says why
   done
   ```

   Until a site is indexed, its older frames don't show: the worker reads the
   index alone once `DB` is bound.

On the free plan, D1 allows 100,000 rows written and 5 million read a day.
Each upload writes one row, and retention deletes one per frame it removes,
so that's about 50,000 uploads a day (35 hosts at one frame a minute) with
retention on. Reads are the frames in each chunk a request misses in the
cache: a live 6-hour chunk is read again every 15 seconds while someone
watches it.

### Optional: site tokens in KV (one site at a time)

With a KV namespace bound as `SITE_TOKENS`, each site's upload tokens are a
record of their own (key `site:<id>`, tokens stored as SHA-256 hashes), so
adding, rotating or revoking one site never touches another. The worker only
reads the namespace; `scripts/sites.mjs` writes it, through `wrangler` and
your Cloudflare login. A site with no KV record still uses `UPLOAD_TOKENS`,
so binding the namespace changes nothing until you write a record. The
design, and why it works this way, is [docs/SITE-TOKENS.md](../docs/SITE-TOKENS.md).

1. Create the namespace and bind it in `wrangler.jsonc`, then deploy:

   ```bash
   npx wrangler kv namespace create SITE_TOKENS
   ```

   ```jsonc
   "kv_namespaces": [
     { "binding": "SITE_TOKENS", "id": "<the id it printed>" }
   ]
   ```

2. Run the script from the directory that holds that `wrangler.jsonc`:

   ```bash
   node scripts/sites.mjs list                         # ids, labels, dates; never tokens
   node scripts/sites.mjs add site-c --url "$BASE"      # new site: token to .site-tokens/, then probed
   node scripts/sites.mjs rotate site-c --overlap 7d   # new token; the old ones expire in 7 days
   node scripts/sites.mjs rotate site-c --device player-2   # a token for one device
   node scripts/sites.mjs revoke site-c --id k1a2b3c4d # one token; without --id, the whole site
   ```

   A new token goes to `.site-tokens/<site>.<id>.token` (mode 0600), or to
   stdout with `--print`; nothing else ever shows it. Every change is
   appended to `.sites-audit.jsonl`. KV can serve an overwritten record for
   up to about a minute, so a second change to the same site within that
   time is refused with a "try again in N s" rather than built on the stale
   record (`.sites-journal.json` remembers what this machine last wrote).
   A change reaches every upload within about 90 s. A **new** site is the
   exception to "new keys show at once": if a device tried it in the minute
   before `add`, KV may keep answering "not found" there for up to about
   60 s more.

3. **Sites already in `UPLOAD_TOKENS`: migrate before adding any.** A secret
   can't be read back, so nothing can tell which sites are in the map, and a
   KV record for one of them would shadow its token and refuse its devices.
   So `add` is refused until the map is retired:

   ```bash
   node scripts/sites.mjs probe --from record.json --url "$BASE"   # every site 411 first
   node scripts/sites.mjs import --from record.json   # same tokens: no device changes
   node scripts/sites.mjs probe --from record.json --url "$BASE"   # still 411
   # watch `wrangler tail` until every site's uploads are "upload accepted" with
   # its imported token id, then:
   npx wrangler secret delete UPLOAD_TOKENS
   node scripts/sites.mjs retire-legacy               # add is allowed from here
   ```

   `record.json` is your `{site: token}` record; keys starting with `_` and
   `IMG_SIGN_KEY` are skipped. The full order and its rollback point are
   §5 of [docs/SITE-TOKENS.md](../docs/SITE-TOKENS.md).

Two rules: **never delete a site's record**, empty it (`revoke`), because
while `UPLOAD_TOKENS` exists a deleted record lets the site fall back to its
legacy token; and keep `.site-tokens/`, `.sites-journal.json` and
`.sites-audit.jsonl` out of version control (they are in `.gitignore`).

The worker logs, once per isolate, which token id each site's uploads
matched (`upload accepted`), why one was refused (`upload refused` with
`reason`: `no-site`, `bad-token`, `expired` or `revoked`), and when a site
used the legacy map. Never a token or a hash.

Bringing a site or host online end to end (the token, the secrets store,
the uploader's settings, the probe, rotation and decommissioning) is
[docs/COMMISSIONING.md](../docs/COMMISSIONING.md).

### Optional: the admin page (site tokens from a browser)

`admin/` is a second, separate Worker: a page and a JSON API to list sites
and to add, rotate and revoke their upload tokens, without `wrangler` or the
command line. It writes the same `SITE_TOKENS` records as
`scripts/sites.mjs` (the record rules are shared, in `lib/site-records.mjs`),
so the upload Worker, players and uploading clients need no change. This is
the first slice of phase 1b in [docs/SITE-TOKENS.md](../docs/SITE-TOKENS.md)
§3–§4; roles, site scopes, orchestrator service tokens and idempotency keys
come later.

- **Its own hostname, behind Cloudflare Access.** The whole host is an Access
  application, and the Worker *also* checks every request's
  `Cf-Access-Jwt-Assertion` JWT (signature against your team's keys, the
  application's audience, the issuer, expiry) and the signed-in email against
  `ADMIN_PRINCIPALS`. Until `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and
  `ADMIN_PRINCIPALS` are all set, it refuses every request, the page
  included. There is no admin secret in its code or config.
- **One Durable Object for every write.** `SiteRegistry` (one instance)
  applies changes one at a time and keeps the authoritative copy of each
  record, so two quick changes to a site can't lose each other even though KV
  can serve an overwritten value for up to a minute. It writes KV first, then
  its own copy, so a failed KV write hands out no token. It seeds itself from
  KV: sites the script created are picked up, and a KV record with a newer
  revision than its own wins.
- **Tokens shown once.** Add and rotate return the new token once
  (`Cache-Control: no-store`); the page shows it in a dialog with a copy
  button and forgets it on close. Only the hash is stored.
- **Revoke empties, never deletes.** Revoking a site leaves `{"tokens": []}`.
- **An audit log.** Every write is a log line and an entry in the Durable
  Object under `audit:<13-digit ms>:<random>` (newest first at
  `/api/audit`): who, what, which site and token ids, the revision, the
  caller's IP. Never a token, a hash or the JWT.

| Method and path | Does |
| --- | --- |
| `GET /admin` | The admin page. (`/` is the standalone viewer when it is set up, below; otherwise it leads here.) |
| `GET /api/sites` | Every site: token ids, labels, devices, created, expires, by. Never tokens or hashes. |
| `GET /api/sites/{site}` | One site. |
| `POST /api/sites/{site}` `{label?, device?}` | Creates the site with its first token; `409` if it exists. Returns `{id, token}` once. |
| `POST /api/sites/{site}/tokens` `{overlap?, label?, device?}` | Rotates: a new token, and the existing site tokens (or that device's) expire after `overlap` (`7d` default, `24h`, `0` = now). Returns `{id, token}` once. |
| `DELETE /api/sites/{site}/tokens/{id}` | Revokes one token. |
| `POST /api/sites/{site}/revoke` | Revokes the site (empties the record). |
| `GET /api/audit?site=&since=&limit=` | The audit log, newest first. |

Anyone Access lets in who isn't in `ADMIN_PRINCIPALS` gets `403` from all of
these.

Writes must be same-origin `application/json` requests, so another site's
page can't drive the API through an admin's browser. A change reaches every
upload within about 90 s; confirm a new token with the bodyless probe (`411`,
`node scripts/sites.mjs probe <site> --token-file <f>`) before handing it to
devices. Adding a site is refused until the legacy map is retired, as with
the script.

**Set it up** (the order keeps it closed throughout: unconfigured, it refuses
everything):

1. Put the `SITE_TOKENS` namespace id (the one the upload Worker binds) in
   `admin/wrangler.jsonc`, or in a copy of it at
   `admin/wrangler.local.jsonc` (git-ignored, next to the original so its
   paths still resolve) and pass that to `-c` below. Then deploy from
   `worker/`:

   ```bash
   npx wrangler deploy -c admin/wrangler.jsonc
   ```

   It is served at `visual-timeline-admin.<your-subdomain>.workers.dev` and
   answers `503` to everything for now. Version preview URLs are off
   (`preview_urls: false`): they are other hostnames, outside the Access
   application.

2. Put the hostname behind Access. Either turn on Cloudflare Access for the
   Worker's `workers.dev` route in the dashboard (Workers & Pages → the
   Worker → Settings → Domains & Routes), which creates the Access
   application for you, or create it in Zero Trust → Access → Applications →
   Add an application → Self-hosted, with the Worker's whole hostname (no
   path). Give it an **Allow** policy that includes only the admins' emails
   (and, if this host serves the standalone viewer, the viewers': see
   below).

3. Note the application's **Audience (AUD) tag** (on the application's
   overview) and your **team domain**, `https://<team>.cloudflareaccess.com`
   (Zero Trust → Settings).

4. Set the three settings, as `vars` in your copy of the config or as
   secrets, and deploy again:

   ```bash
   npx wrangler secret put ACCESS_TEAM_DOMAIN -c admin/wrangler.jsonc   # https://<team>.cloudflareaccess.com
   npx wrangler secret put ACCESS_AUD -c admin/wrangler.jsonc           # the AUD tag
   npx wrangler secret put ADMIN_PRINCIPALS -c admin/wrangler.jsonc     # ["admin-a@example.com"]
   ```

   `ADMIN_PRINCIPALS` is a JSON array of emails, or the design's map
   `{"<email>": {"role": "admin"}}`. Only admins exist in this slice; an entry
   with any other role is not an admin. Changing the list is redeploying (or
   re-putting) it; changing who may sign in at all is the Access policy.

5. Check it: open `https://<host>/admin` and sign in; the page shows
   "Signed in as …". Without a session, `curl -s -o /dev/null -w '%{http_code}\n'
   https://<host>/api/sites` must not be `200` (Access answers with a
   redirect to its login, and the Worker refuses anything without a valid
   JWT with `403`). `wrangler tail -c admin/wrangler.jsonc` shows `admin
   refused` with a reason (never the JWT) for each refusal.

**The page and the script together.** Use one tool per site at a time. The
registry adopts a record the script wrote once KV shows its newer revision,
and the script's journal only knows its own writes, so after changing a site
with one, wait about 90 s before changing the same site with the other. A
hand edit (`wrangler kv key put`) follows the same rule and, as always,
empties a record rather than deleting it. Moving the script onto this API is
a later step.

**Locally,** `wrangler dev -c admin/wrangler.jsonc` refuses every request,
because nothing local signs Access JWTs; `npm test` covers the Worker with a
locally signed JWT, a fake KV and a fake Durable Object.

#### The standalone viewer behind Access

The admin Worker can also serve the standalone viewer (`web/app.html`, see
[docs/VIEWER.md](../docs/VIEWER.md)) on its Access-protected host. The page,
its API calls and its images are all on that host, so the browser's Access
cookie authorizes every request and **no viewer key is in any address**:
nothing to leak through history, bookmarks or pasted links.

- **Who may look is the Access policy.** Anyone it lets in (a verified
  `Cf-Access-Jwt-Assertion` with an email) gets the viewer and every site.
  `ADMIN_PRINCIPALS` still decides who gets the admin page and API, so adding
  a viewer to the Access policy gives them the viewer and a `403` for
  everything else.
- **What it serves:** the viewer as the host's front page (`GET /`, also at
  `/app.html`), `/vt-core.js` and the data reads
  (`/sources`, `/frames`, `/states`, `/frame/…`) with the same answers as the
  upload Worker, read straight from the frames bucket. Nothing else from
  `web/`, and no writes: `/upload`, `/declare` and `/reindex` aren't routes
  here. A viewer key (`?k=`, Bearer) is neither needed nor accepted. The page
  is sent with a Content-Security-Policy that keeps every load on this host,
  and can't be framed.
- **Unchanged elsewhere:** the upload Worker, its viewer token and its pages
  stay as they are. Grafana keeps reading with the viewer token on the
  server. Unattended screens can't sign in to Access, so they keep a
  site-scoped `?k=` link on the upload Worker (or Grafana in kiosk mode), and
  the iframe embed (`index.html`) stays there too.

**Turn it on** (it's off until both bindings exist):

1. In your copy of `admin/wrangler.jsonc`, set the `FRAMES` bucket to the
   upload Worker's `bucket_name`, keep the `assets` block as it is
   (`run_worker_first: true` puts every request through the Access check
   first), and copy the upload Worker's `RETENTION_DAYS` into `vars`, so
   history older than the cutoff reads as "no data" rather than offline. Put
   it in the file, not the dashboard: `wrangler deploy` replaces dashboard
   variables with the file's `vars` (secrets are kept). `RETENTION_DAYS_HI`
   only affects pruning, which happens on upload, so it isn't needed.
   Leave `IMG_BASE`, `PUBLIC_URL`, `IMG_DELIVERY` and `IMG_SIGN_KEY` unset
   here, so image URLs stay on this host. The binding can write to the bucket,
   as every R2 binding can, but this Worker has no code path that does.
2. Deploy again (`npx wrangler deploy -c admin/wrangler.local.jsonc`).
3. Add the viewers to the Access application's Allow policy (emails, an
   email domain or an identity-provider group).
4. Check it: sign in as a viewer and open `https://<host>/` (the viewer,
   showing frames rather than "demo data"); `/admin` and `/api/sites` must
   answer `403` for them. Without a session, `/sources` must not be `200`.

An Access session ends after the application's session duration; the page
then can't load new frames until it is reloaded and the person signs in
again.

### Optional: images straight from R2 (presigned links)

By default the worker serves every image itself, at `/frame/…`: one worker
request per image view, cache hits included. On the free plan's 100,000
requests a day, a few long views of a large fleet use that up. With presigned
links, `/frames` hands out R2 links that browsers load straight from R2: one
R2 read each (10 million a month free) and no worker request.

1. In the Cloudflare dashboard, under **R2 → Manage API tokens**, create a
   token with **Object Read only** permission, limited to the frames bucket.
   Note its **Access Key ID** and **Secret Access Key**.
2. Set them as secrets:

   ```bash
   npx wrangler secret put R2_ACCESS_KEY_ID
   npx wrangler secret put R2_SECRET_ACCESS_KEY
   ```

3. Add the rest as plain variables in `wrangler.jsonc`, with your account id
   (the dashboard shows it, and R2's S3 endpoint is built from it):

   ```jsonc
   "vars": {
     "IMG_DELIVERY": "presigned",
     "R2_S3_ENDPOINT": "https://<account id>.r2.cloudflarestorage.com",
     "R2_BUCKET": "visual-timeline-frames"
   }
   ```

4. Deploy. If a setting is missing, the worker logs which and keeps serving
   images itself.

Links are signed per 6-hour block and last 30 hours, so a frame keeps the same
URL for the whole block and browsers reuse their cached copy. `/frame/…` keeps
working for links already handed out and for the standalone viewer. R2's S3
endpoint isn't cached at Cloudflare's edge, so every first view of an image is
an R2 read; a public bucket on a custom domain (`IMG_BASE`) is cached and free,
but makes every frame public.

## Limits

The worker keeps every site's sources in one shared registry
(`index.json`), so one site's upload token can't grow it without limit.
The bounds are far past any real fleet:

- **1,000 sources per site.** An upload for a new source past that is
  refused with 409, and nothing is stored.
- **1,000 history events per source** (pace changes, pauses and resumes).
  With `RETENTION_DAYS` set, events from before the cutoff go first, which
  doesn't change what `/sources` reports; past the cap, the oldest go.
- **300 registry writes per site a minute**, counted in each Worker isolate
  (a bound per isolate, not across them). Past it, an upload is still
  stored, and its source is registered by a later upload; a `/declare` gets
  a 429 with `Retry-After: 60`.
- **Uploads:** a JPEG of at most 2 MB, as below.
- **With a frame index (D1):** a `/frames` window, and its step, of at most
  400 days. Each 6-hour chunk of the window is a D1 query and
  a cache entry per source, so this bounds one request's work. Without the
  index, the R2 scan budget bounds it instead.

## Uploading frames

An uploader captures a JPEG on its cadence and POSTs it to `/upload` with
its site, source, cadence and per-site token
([docs/COMMISSIONING.md](../docs/COMMISSIONING.md) has the steps for a new
site or host). If an upload fails, it drops
the frame and moves on: the gap is the signal. The worker checks the body it
actually receives: at most 2 MB (413 past that, whatever `Content-Length`
says), and a JPEG, starting with the bytes `FF D8 FF` (415 otherwise). "Implementing your own
uploader" in [docs/API.md](../docs/API.md) has the details.
