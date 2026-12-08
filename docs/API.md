# Visual Timeline — frames API

The Visual Timeline panel and web app bind to this small HTTP contract, not
to any particular backend. The Cloudflare Worker in `worker/` is the
reference implementation; anything that speaks this contract works — kiosk
screens, security cameras, website thumbnailers, render farms.

A `site` groups image `source`s. (The legacy `X-Kiosk` header, `kiosk=`
query param, and `/kiosks` endpoint remain as deprecated aliases.)

## Core ideas

- **Sources are hosts in Grafana.** The API calls each camera, screen or
  kiosk that uploads frames a *source* (`X-Source`, `/frames?source=`). In
  Grafana it's a *host*: the Host variable, the `host` filter key, and the
  `host:<id>` annotation tag all take a source's id.
- **Cadence is a heartbeat contract.** Every upload declares how often this
  source promises a frame (`X-Cadence`, seconds). Timestamps snap to that
  grid, keys become deterministic, and a *missing* frame means *offline* —
  the timeline renders gaps at their true temporal width.
- **Frames are immutable.** A frame URL never changes content, so clients
  and CDNs may cache forever.
- **Two variants.** `lo` (small, every capture — feeds timelines/tiles) and
  optional `hi` (larger, usually slower cadence — feeds the click-in
  preview, which falls back to `lo` on 404).
- **Cadence events.** Pace changes and deliberate pauses are structural
  events recorded in each source's `history`. Clients render each era on
  its own grid: sparse frames during a slow era aren't gaps, and a declared
  pause is neutral silence, not the red offline treatment. A source that
  dies unexpectedly never declares anything — its silence stays *offline*.

## Endpoints

### `POST /upload`

JPEG body. Headers:

| Header | Required | Meaning |
|---|---|---|
| `Authorization: Bearer <token>` | yes | per-site upload token |
| `X-Site` | yes | group id (`[a-z0-9][a-z0-9_-]*`) |
| `X-Source` | yes | source id (same charset) |
| `X-Cadence` | yes | promised seconds between frames (5–3600) |
| `X-Variant` | no | `lo` (default) or `hi` |
| `X-Timestamp` | no | epoch ms (backfill); default now; snapped to the cadence grid |
| `X-Location` | no | area/zone label within the site |
| `X-Timezone` | no | where the source is, as an IANA time zone name (`Australia/Sydney`, `America/New_York`) or `UTC`. Lets viewers label the source with its zone and show its times in local time. An invalid name is a `400`. |
| `X-Tags` | no | free-form labels: `env=prod,room=lobby` (≤8 pairs; keys `[a-z0-9_-]`, values `[a-z0-9 ._-]`) |

Response: `{"ok":true,"key":"lo/<site>/<source>/<ts>.jpg","ts":<snapped ms>}`

`X-Location`, `X-Timezone` and `X-Tags` are source metadata: send them on
every upload or only now and then. Leaving one out keeps the value already
registered; sending a new value replaces it.

`X-Timezone` names a zone, not an offset: send `Europe/London`, not `+01:00`
or `BST`, so that viewers follow the source's daylight-saving changes. Use
the IANA spelling (the name is matched case-insensitively against the
runtime's zone list and stored as listed; a name outside that list is kept
as sent). The reference worker answers an invalid name with
`400 {"error":"bad timezone: X-Timezone must be an IANA time zone name such as Europe/London or UTC"}`.
Data stays UTC epoch milliseconds either way: the zone only changes how
times are displayed.

### `POST /declare`

A source about to go deliberately silent (quiet hours, display off,
maintenance) says so **while it can still speak**. Headers:
`Authorization` (same per-site upload token), `X-Site`, `X-Source`,
`X-Event: pause`. Appends a paused entry to the source's `history`.
Idempotent (`{"ok":true,"note":"already paused"}` if already paused).

Resume needs no declaration — the next upload is the resume. The server
closes the paused era in the registry on that upload (best-effort); clients
also infer resume from frames appearing inside a paused era that no later
history event has closed yet, so a source that crashes *while paused* still
renders correctly. A pause that a later event closes is drawn whole: there
the registry is the truth.

### `GET /sources?site=<csv>`

Registry of known sources (built from upload declarations; cadence changes
and pauses are recorded in `history`). `site` omitted/`All` = every site.

```json
[{"id":"source-1","site":"site-a","location":"lobby","timezone":"Australia/Sydney",
  "tags":{"env":"prod"},"cadence":60000,"hiCadence":300000,
  "history":[{"since":1783488360000,"variant":"lo","cadence":60000},
             {"since":1783524213946,"variant":"lo","paused":true}]}]
```
Cadences are milliseconds. `history` entries mark eras: a `cadence` entry
starts a new pace, a `paused:true` entry starts declared silence, and the
next non-paused upload ends it. `timezone` is present only when the source
declared one (`X-Timezone`); clients treat a missing or unknown zone as "not
declared" and show the source's times in their own display zone, as before.

Under retention (`RETENTION_DAYS`, below), each history starts with a pause
whose `reason` is `"expired"`, from `since: 0` to the cutoff, followed by the
event in force at the cutoff, restated at the cutoff:

```json
"history":[{"since":0,"variant":"lo","paused":true,"reason":"expired","intended":true},
           {"since":1788696000000,"variant":"lo","cadence":60000}, ...]
```

Frames older than the cutoff have been (or are about to be) deleted, so
clients draw that span as "no data" rather than as offline. The Visual
Timeline panel labels it **NO DATA**; an older client that doesn't know the
reason draws it as a neutral pause.

The Visual Timeline panel shows a declared zone in the source's header as
its city and its offset from the dashboard's zone (`Sydney · +3h`). Its
**Thumbnail times** option (standalone app and embed: `?thumbs=source`) then
shows that source's own times (thumbnail timestamps, magnifier and preview
captions, last-seen messages) in its zone, marked with the offset:
`07:31:00 (+3h)`. The time axis and the crosshair stay in the dashboard's
zone.

### `GET /states?site=<csv>&sources=<csv>&to=`

Each source's declared pauses as rows of a state query (#126): what a
table-shaped Grafana data source such as Infinity reads to draw pauses, with
the panel's **Pauses frames** set on the `state` field
([INFINITY.md](INFINITY.md), "Pauses").

```json
[{"time":1783524213946,"site":"site-a","source":"source-1","state":"screen-sleep:unexpected"},
 {"time":1783527813946,"site":"site-a","source":"source-1","state":""}]
```

A pause's row holds its reason (`paused` without one), with `:unexpected`
added when the source said nobody intended it (`X-Intended: 0`); the event
that ends a pause (a frame's resume, or a new pace) is a row with an empty
state. Under retention, each source's history starts with an `expired` pause
up to the cutoff. `site` and `sources` filter as for `/frames`; `to` leaves out
later events. Same viewer auth and site scoping as `/sources`.

### `GET /frames?site=&source=&from=&to=&step=&variant=`

At most one frame per `step`-sized bucket (the frame nearest each bucket
tick), `from`/`to` epoch ms, `step` ms (a multiple of the source's cadence —
clients derive it from their pixel budget, Prometheus-style). The panel asks
for about one bucket per 7 px of width per source, as
`cadence × ceil(frames in range ÷ slots)`.

Image URLs should stay the same for a given frame from one response to the
next. Frames never change, so browsers can cache them for good, but only
while the URL (query string included) doesn't change. A backend that signs
its URLs should keep the signature stable over a block of hours, as the
reference worker does (see `IMG_SIGN_KEY` below).

```json
[{"site":"site-a","source":"source-1","ts":1783488360000,"url":"https://…/frame/lo/site-a/source-1/1783488360000.jpg",
  "url_hi":"https://…/frame/hi/site-a/source-1/1783488300000.jpg"}]
```

`url_hi`, present when the source uploads a hi variant, is the hi-res frame
nearest this one on the source's `hiCadence`, for a larger preview. It isn't
guaranteed to exist (a hi upload can fail), so clients fall back to `url`
when it doesn't load. Clients that predate it build the same URL themselves
(below).

Clients load each `url` exactly as returned, with one exception: a client
holding a viewer key appends `?k=<key>` to a bare URL (no query string) on
the API's own origin, because `<img>` can't send headers. A URL with its own
query string is taken to carry its own authorization (a signature, a
presigned query), and a URL on any other origin is taken to be public, so
neither is ever handed the viewer key.

A client that reaches the API through a proxy that adds the key for it (the
Grafana data source, see "Where the viewer token lives") holds no key, so it
loads every `url` as returned. Return absolute, browser-reachable URLs; a
relative one is resolved against the API's base URL. If reads need a key, the
URLs must be signed.

Picking each bucket's frame means scanning every frame in the window, so a
backend may cap the scan per request. The reference worker stops at 25,000
frames (about 17 days at a 60 s cadence). When it stops early, the
response carries `X-Frames-Truncated-After: <ts>`: nothing after `<ts>`
was examined. Request the rest with `from=<ts+1>`, and don't render that
span as offline.

### `GET /frames?site=<csv>&from=&to=&step=&variant=` (every source)

Without `source`, `/frames` answers for every source of the sites asked for
(`site` omitted or `All` = every site the viewer may read), as one table of
rows: what a table-shaped Grafana data source such as Infinity reads, with one
query for a whole dashboard. The rows are the same as above, sorted by site,
source and time. `sources=<csv>` keeps only those source ids (omitted or
`All` = every one), for a Host variable:

```json
[{"site":"site-a","source":"cam-1","ts":1783488360000,"url":"https://…/frame/lo/site-a/cam-1/1783488360000.jpg"},
 {"site":"site-a","source":"cam-2","ts":1783488300000,"url":"https://…/frame/lo/site-a/cam-2/1783488300000.jpg"}]
```

`step` is the finest spacing wanted (Grafana's `${__interval_ms}`). Each
source answers at that step rounded up to a whole multiple of its own cadence,
and coarser still when the window would need more than 800 frames from it, so
a 5-minute source asked for a 60 s step answers every 5 minutes. A source with
no frames of the `variant` (no `hiCadence` for `hi`) is left out.

The reference worker shares one scan budget (50 pages of 1000 keys) across
every source in the request. A source the budget didn't cover is named in
`X-Frames-Truncated-Sources`, as `site/source@ts` entries meaning nothing after
`ts` was examined for that source; `X-Frames-Truncated-After` carries the
earliest of those. A client that can't read headers (Infinity can't) draws the
unexamined span as offline, so keep windows and fleets within the budget.
Each source costs one page per 1000 frames in the window, and at least one:
50 pages cover 25 sources at a 60 s cadence over a day, or 50 sources over
16 hours. With a frame index (below) there is no budget: every source is
answered whole.

### Frame index (reference worker, optional)

With a D1 database bound as `DB`, `/upload` also records each frame in a D1
table, and `/frames` reads that table instead of listing R2, in 6-hour chunks
cached for 15 seconds while live and an hour once past. Nothing in the
contract changes, except that `X-Frames-Truncated-*` never appear. Setup and
free-plan sizes are in [worker/README.md](../worker/README.md).

### `POST /reindex?cursor=`

Fills the frame index from the frames R2 already holds for one site (both
variants): run it once after binding `DB` to a bucket with frames in it, or
to repair a missed write. `Authorization: Bearer <the site's upload token>`
and `X-Site: <site>`, as for uploads. Each call works through up to 5,000
frames and answers

```json
{"ok":true,"site":"site-a","indexed":5000,"done":false,"cursor":"lo:…"}
```

Call again with that `cursor` until `done` is `true`. Indexing a frame twice
is harmless. Without `DB` it's a 400.

### Presigned R2 links (reference worker, optional)

With `IMG_DELIVERY=presigned`, `/frames` hands out R2 presigned links
(`https://<account>.r2.cloudflarestorage.com/<bucket>/<key>?X-Amz-…`) for
`url` and `url_hi`, so browsers load images straight from R2: one R2 read per
image view and no worker request. Each link is signed for its own object as of
the start of the current 6-hour block and lasts 30 hours, so the same frame
has the same URL for a whole block (browsers cache by URL) and every link
stays valid for at least a day. `IMG_BASE`, when set, wins: public URLs need
no signing. Setup is in [worker/README.md](../worker/README.md).

### `GET /frame/{variant}/{site}/{source}/{ts}.jpg`

The frame image. Served with `Cache-Control: public, max-age=31536000,
immutable` + ETag. Missing frame → 404 (that's a gap, render it as one).

**Preview URLs.** A backend should return each frame's preview as `url_hi`
(above). The standalone viewer uses it as given. For a backend that doesn't,
it builds the **hi-variant URL** itself from the lo frame URL: it keeps
everything before `/frame/`, swaps in `/frame/hi/{site}/{source}/{ts}.jpg`
(site and source URL-encoded, `ts` snapped to the source's `hiCadence`) and
keeps the lo URL's query string. Only when a lo URL has no `/frame/` path does
it fall back to the API's base URL (adding `?k=` for a viewer key). So a
backend without `url_hi` that wants hi previews must:

- return image URLs whose path ends in `/frame/{variant}/{site}/{source}/{ts}.jpg`;
- serve the hi variant under the same base;
- accept the lo URL's query (its signature) for the hi variant too.

A backend that returns arbitrary image URLs (presigned object-store URLs,
say) still works; it just gets no hi-res preview.

## Write auth: adding a site (reference worker)

> **With a `SITE_TOKENS` KV namespace bound**, each site's tokens are a record
> of their own, and `worker/scripts/sites.mjs` adds, rotates and revokes one
> site without touching the others ([worker/README.md](../worker/README.md),
> "Optional: site tokens in KV"; design in [SITE-TOKENS.md](SITE-TOKENS.md)).
> The wire contract is the same either way: `Authorization: Bearer` plus
> `X-Site`, `401` on mismatch, `411` from the bodyless probe below. A site
> with no KV record uses the `UPLOAD_TOKENS` map described here.

`UPLOAD_TOKENS` is **one secret holding the whole map**, `{site: token}` —
not one secret per site:

```json
{"site-a": "tok...", "site-b": "tok..."}
```

`/upload` and `/declare` look up `tokens[X-Site]`, so a token is only ever
valid for the site it is filed under. A source uploading to a site with no
entry gets `401` while holding a token that works perfectly elsewhere — the
same response as a wrong token, which makes "this site was never
provisioned" easy to misread as "this credential is broken". Adding a site
is provisioning, never a retry.

Two consequences when you add one:

- **Writing the secret replaces the whole map.** Build the new JSON from
  your own record of what is deployed and re-put it complete; a map
  assembled from memory or from stale notes silently revokes every site it
  omits. Keep that record next to the deployment — on Cloudflare a secret
  cannot be read back.
- **Site ids are `^[a-z0-9][a-z0-9_-]{0,62}$`.** Over 63 characters, or a
  leading `-`, is rejected as `400 bad site/source` rather than `401` — a
  different symptom for what looks like the same problem. If your uploader
  derives ids from display names, derive the id and check it, rather than
  assuming the slug.

### Checking which tokens are live, without writing anything

`/upload` validates the headers, then authorizes, **then** requires
`content-length`. So a bodyless POST separates "this token is accepted" from
"this token is rejected" without storing a frame:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  -H "X-Site: $SITE" -H "X-Source: authprobe" \
  -H "X-Cadence: 60" -H "X-Variant: lo" \
  -H "Authorization: Bearer $TOKEN" --data-binary '' \
  "$BASE/upload"
# 411 → token accepted for this site   401 → not accepted   400 → malformed id
```

Probe every site before and after changing the map: that is what catches an
accidental revocation while it is still one command to undo.

## Read auth (reference worker)

Writes always require the per-site upload token, and an upload must be a
JPEG of at most 2 MB; the worker's other bounds (sources and history per
site, registry writes, a `/frames` window with a frame index) are in
[worker/README.md](../worker/README.md#limits). Reads are governed by
three env vars, composable per deployment:

- **`VIEWER_TOKEN`** (secret) — every data read (`/sources`, `/frames`,
  `/frame/*`) requires a viewer credential: `Authorization: Bearer` on API
  calls, and `?k=` only on image URLs (`<img>` can't send headers; API
  calls refuse `?k=`). Unset, reads are refused (401), unless the plain
  variable **`OPEN_READS=1`** opens them on purpose (dev/demo; ignored once
  a token is set). Either a single token string, or a JSON map of **named
  consumers** so a leaked dashboard costs one revocable entry, optionally
  scoped to sites:

  ```json
  {"grafana-cloud": "tok...",
   "lobby-wall": {"token": "tok...", "sites": ["site-a"]}}
  ```

  A site-scoped consumer sees only its sites in `/sources` and gets 403
  for out-of-scope `/frames` and `/frame/*`. A plain string entry sees
  every site; an object entry needs a non-empty `sites` array of valid ids,
  and one without (empty, a string, misspelled) grants nothing and is
  logged by name.
- **`IMG_SIGN_KEY`** (secret) — when set, `/frames` appends
  `?e=<expiry-ms>&sig=<hex HMAC-SHA256(site/source|expiry)>` to each image
  URL, and `/frame/*` accepts a valid signature as authorization on its
  own. The long-lived viewer token then never appears in image URLs
  (browser history, dashboard JSON, request logs); a leaked URL exposes
  one source's frames for 24–30 h. The expiry is rounded up to a 6-hour
  boundary, so every `/frames` response in that block returns the same
  URLs and browsers keep serving the (immutable) frames from their cache
  across refreshes. One signature covers both variants of a
  source, so clients reuse the lo URL's query string when constructing
  hi-variant URLs. The viewer token keeps working as a fallback.
- **`IMG_BASE`** — the explicit *public* opt-out for content that
  tolerates it: image URLs point at an R2 custom domain, bypassing the
  Worker (and its request quota) entirely. R2 domains can't verify
  signatures or tokens, and frame keys are predictable — **only** use
  this when the frames may be world-readable.

- **`PUBLIC_URL`** — the address browsers use to reach the worker, for a
  worker that is also called on one they can't reach. Image URLs are built on
  it instead of the address the request came in on, and are still signed.
  The self-hosted stack needs it: Grafana's data source calls the backend at
  `http://backend:8787` on the Docker network, but browsers load the images
  from, say, `http://nas.lan:8787`. Unset, image URLs use the request's own
  origin.

Default-private posture: set `VIEWER_TOKEN` + `IMG_SIGN_KEY`, leave
`IMG_BASE` unset.

**Cloudflare Access (the standalone viewer).** The reference admin Worker
(`worker/admin/`) can serve `web/app.html` and the same data reads on its own
hostname behind a Cloudflare Access application. There, a read is authorized
by a verified `Cf-Access-Jwt-Assertion` (the Access team's signing keys, the
application's audience, issuer and expiry, and an email) instead of the
viewer token, and covers every site; who may sign in is the Access policy.
Image URLs are built on that host, unsigned, so the browser's Access cookie
authorizes them as well. The upload Worker's own host is unchanged: it
accepts no JWT, and Grafana and unattended screens keep using the viewer
token there. See [worker/README.md](../worker/README.md), "The standalone
viewer behind Access".

## Retention (reference worker)

- **`RETENTION_DAYS`** — keep that many days of frames; older ones are
  deleted. Unset (or not a positive number) keeps everything.
- **`RETENTION_DAYS_HI`** — overrides it for the hi variant, whose frames are
  the large ones (e.g. 90 days of thumbnails, 7 of hi-res).

Pruning runs after uploads, so it needs no scheduler and works the same on
Cloudflare and self-hosted: at most once an hour per source, an upload sweeps
its site's sources (including ones that have stopped uploading), deleting a
few thousand of each source's oldest frames per sweep until only the window
is left. Turning retention on for a large existing bucket therefore catches
up over a few hours. `/sources` reports the cutoff in each source's history
(above). On Cloudflare, an R2 lifecycle rule could delete the frames instead,
but it can't tell viewers, so the gap would draw as offline.

### Where the viewer token lives

In Grafana, the viewer token belongs in the data source that reads the API,
on Grafana's server: a stock data source such as Infinity, with Bearer token
authentication, which Grafana stores encrypted and adds server-side. The
Visual Timeline panel draws the rows that data source returns (a time, an
image URL and a host per row) and never holds a token. The dashboard JSON
holds only the data source's uid, and Grafana's own login decides who can
view. (Version 1.x had its own API mode in the Visual Timeline data source,
with a proxy route that added the token; 2.0 removes it, #126.)

- Frame images still load straight from the API: an `<img>` can't carry the
  token, and image bytes don't pass through Grafana. So a backend with read
  auth **must sign its image URLs** (the reference worker's `IMG_SIGN_KEY`).
  The panel uses each image URL exactly as returned: it never appends `?k=`.
  Unsigned image URLs from a token-protected backend fail to load.
- The reference worker builds image URLs from the URL it was called on: the
  data source's URL, as seen from the Grafana server. That URL must also be
  one viewers' browsers can reach, or the worker must set `PUBLIC_URL`.

An API with open reads needs no token. The standalone app (`web/app.html`)
has no server side to hide a key in, so on the upload Worker it takes one in
the address (`?k=`): give it a dedicated, revocable viewer token per
consumer. For people, serve it from the admin Worker behind Access instead
(above): they sign in, and no key is in the address.

(Access in front of the API that *panels* read is a poor fit: it needs
cross-origin cookies and CORS-with-credentials, and it breaks the
wildcard-CORS embed story. That's why only the standalone viewer, whose
page, API calls and images share one origin, sits behind Access.)

## Try it with curl

```bash
BASE=http://localhost:8787          # wrangler dev (see worker/README.md)
TOKEN=dev-token                     # from worker/.dev.vars

# upload a frame (any JPEG)
curl -X POST $BASE/upload \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Site: site-a" -H "X-Source: source-1" \
  -H "X-Cadence: 60" -H "X-Location: lobby" \
  -H "X-Timezone: Australia/Sydney" \
  -H "Content-Type: image/jpeg" \
  --data-binary @some-frame.jpg

# backfill a historical frame (10 minutes ago)
curl -X POST $BASE/upload \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Site: site-a" -H "X-Source: source-1" -H "X-Cadence: 60" \
  -H "X-Timestamp: $(($(date +%s%3N) - 600000))" \
  --data-binary @some-frame.jpg

# a hi-res variant on a slower cadence
curl -X POST $BASE/upload \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Site: site-a" -H "X-Source: source-1" \
  -H "X-Cadence: 300" -H "X-Variant: hi" \
  --data-binary @some-frame-big.jpg

# what sources exist?
curl "$BASE/sources?site=site-a"

# change pace (quiet hours): just declare the new cadence on the next
# upload — the registry records the change and viewers re-grid that era
curl -X POST $BASE/upload \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Site: site-a" -H "X-Source: source-1" -H "X-Cadence: 600" \
  --data-binary @some-frame.jpg

# going quiet on purpose (quiet hours, display off)
curl -X POST $BASE/declare \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Site: site-a" -H "X-Source: source-1" -H "X-Event: pause"

# frames for the last hour, one per minute
NOW=$(date +%s%3N)
curl "$BASE/frames?site=site-a&source=source-1&from=$((NOW-3600000))&to=$NOW&step=60000"
```

macOS `date` lacks `%3N`; use `python3 -c 'import time; print(int(time.time()*1000))'`.

## Implementing your own uploader

Loop: capture → JPEG → POST, aligned to the cadence grid (send at epoch
multiples of the cadence). On failure: **drop the frame and log** — never
queue. A gap is the signal that the source was down; queued late frames
would erase it. See `web/sim.html` (browser canvas) for a reference
uploader; a Windows screen-capture uploader is ~40 lines of PowerShell
around `Graphics.CopyFromScreen` + `Invoke-RestMethod`.

Send `X-Timezone` with the machine's own zone if the frames show a clock
(a kiosk screen, a camera overlay), so viewers can read it: in a browser,
`Intl.DateTimeFormat().resolvedOptions().timeZone`; on Linux,
`timedatectl show -p Timezone --value`; in Python,
`tzlocal.get_localzone_name()`. On Windows, `Get-TimeZone` returns a Windows
zone id (`AUS Eastern Standard Time`), not an IANA name: map it first
(`[System.TimeZoneInfo]::TryConvertWindowsIdToIanaId` on .NET 6+).
Timestamps stay UTC epoch milliseconds whatever the zone.
