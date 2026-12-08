# Commissioning: bringing a site or host online

One path from "a new site" to "its frames are in Grafana", for a deployment
whose upload tokens are per-site records in KV (`SITE_TOKENS`, see
[SITE-TOKENS.md](SITE-TOKENS.md)). The steps are the same for every uploader;
only step 3 depends on which one you run.

| Step | What | Tool |
| --- | --- | --- |
| 1 | Create the site, or a token for one more device | the admin page or `sites.mjs` |
| 2 | Get the token to the device | your fleet's secrets store |
| 3 | Configure the uploader | the uploader's own config |
| 4 | Probe, then check frames arrive | `sites.mjs probe`, the viewer, Grafana |
| 5 | Later: rotate, or decommission | the admin page or `sites.mjs` |

Names below are placeholders: `site-a` is a site, `host-1` a device,
`$VT` the upload Worker's base URL (for example
`https://<your-worker>.workers.dev`, no trailing `/upload`).

The wire contract is the same for every uploader and hasn't changed with the
move to KV: `POST $VT/upload` with `Authorization: Bearer <token>`,
`X-Site`, `X-Source` and `X-Cadence`; `401` when the token isn't valid for
that site ([API.md](API.md)).

## Before you start: pick the ids

- **Site** (`X-Site`): one per venue or group of sources, such as `site-a`.
  Site and source ids must match `^[a-z0-9][a-z0-9_-]{0,62}$`. Anything else
  is `400 bad site/source`, not `401`. If your uploader derives the id from a
  display name (most do: lowercase, other characters become `-`), derive it
  the same way here and use exactly that.
- **Source** (`X-Source`): one per screen or camera, unique within the site.
  Usually the hostname, lowercased.
- **Site token or device token?** A site token is shared by every device at
  the site; a device token (`--device host-1`) belongs to one device, so
  revoking it touches nobody else. Neither is tied to a source: **any token in
  a site's record can upload as any source in that site.** The upload Worker
  accepts both the same way, and the uploader can't tell them apart.

## 1. Create the site (or a device token)

Use **one tool per site at a time**, about 90 s apart: KV can serve an
overwritten record for up to a minute.

**From the admin page** (`/admin` on the admin Worker, behind Cloudflare
Access; [worker/README.md](../worker/README.md), "Optional: the admin
page"): **Add a site**, with a label and, for a device token, the device.
For another token on an existing site, use **Rotate** on that site's row
with the device filled in. The new token is shown **once**, in a dialog with a
copy button; it's gone when the dialog closes.

**From the script**, run in the directory that holds the deployed
`wrangler.jsonc` (or pass `--config`), logged in to Cloudflare with
`wrangler login`:

```bash
node scripts/sites.mjs add site-a --label initial --url "$VT"     # a new site and its first token
node scripts/sites.mjs rotate site-a --device host-1 --label host-1 --url "$VT"   # a token for one more device
```

The token is written once, to `.site-tokens/<site>.<id>.token` (mode 0600),
and never printed (unless you pass `--print`). With `--url`, the script then
probes until the Worker answers `411`. Things to know:

- `add` refuses a site that already has a record, even a revoked (empty) one.
  Give it a token with `rotate` instead.
- `rotate --device host-1` expires only host-1's earlier tokens, and only
  after the overlap (default 7 days). A first device token expires nothing.
  `rotate` without `--device` expires the earlier **site** tokens.
- A brand-new site can read as "not found" for up to about 60 s if a device
  tried it in the minute before you added it (KV caches the miss). The probe
  keeps trying for two minutes; wait it out rather than adding again.

Move the token into the secrets store (step 2), then delete the
`.site-tokens/` file. Nobody needs a plaintext copy after that.

## 2. Get the token to the device

The token goes through your fleet's secrets store, not through Visual
Timeline: SITE-TOKENS.md §4, "Delivery to devices". Where the store is SOPS
with an age recipient per device:

- put the token in the file the device's agent decrypts (a site file, for a
  site token; the device's own file, for a device token);
- a new device gets it by being added as a recipient (its `age1…` key in the
  creation rules) and the file being re-encrypted (`sops updatekeys`);
- the agent reads it in memory; it isn't written anywhere in plaintext.

A fleet without such a store keeps the token in per-host config, readable
only by the uploader's account. Either way: never in a public repository, a
dashboard URL, a ticket or a chat.

## 3. Configure the uploader

Every uploader needs the same five things:

| Setting | Value |
| --- | --- |
| URL | `$VT` (some uploaders want `$VT/upload`: check which) |
| Site | `site-a`, exactly the id from step 1 (sent as `X-Site`) |
| Source | the screen or camera id (sent as `X-Source`) |
| Cadence | seconds between frames, 5 to 3600 (sent as `X-Cadence`) |
| Token | from step 2 (sent as `Authorization: Bearer`) |

Optional: `X-Timezone` (the source's IANA zone, if its frames show a clock),
`X-Location`, `X-Tags`, and a slower `hi` variant ([API.md](API.md)).

**The self-hosted camera uploader** ([`selfhost/snapshot-uploader.sh`](../selfhost/snapshot-uploader.sh)):

- One camera, from the environment: `VT_URL=$VT`, `VT_SITE=site-a`,
  `VT_SOURCE=<camera id>`, `VT_TOKEN=<token>`, `SNAPSHOT_URL=…`, and
  optionally `CADENCE` (default 60).
- Many cameras, from a file ([`cameras.example.json`](../selfhost/cameras.example.json)):
  `"backend"` (or `VT_URL`), and per camera `site`, `id` (the source),
  `url`, optional `cadence`. Tokens come from the environment variable
  `UPLOAD_TOKENS`, a `{"site-a": "<token>"}` map, so the file never holds
  them. This is only the uploader's own lookup table: against a Worker with
  site records, put each site's token from step 1 in it. (On the
  self-hosted stack the backend itself still reads the same map.)

**Your own uploader:** "Implementing your own uploader" in
[API.md](API.md). Drop a failed frame rather than queueing it, and back off
on `401` instead of retrying every frame.

## 4. Probe, then check frames arrive

A bodyless `POST /upload` answers **`411`** when the token is live for that
site, and writes nothing:

```bash
node scripts/sites.mjs probe site-a --token-file .site-tokens/site-a.<id>.token --url "$VT"
# site-a  411 live    (401 refused: wrong site, wrong token, revoked or expired)
```

Or by hand ([API.md](API.md), "Checking which tokens are live"); put the
token in a header file (`-H @file`) so it stays out of `ps` and your shell
history. Use `curl`:
Cloudflare can answer some other clients with `403 1010`, which looks like
an auth failure and isn't one.

Once the uploader runs, check in order:

1. **The Worker's log:** `wrangler tail` shows `upload accepted` with the
   token id once per isolate, or `upload refused` with a `reason`
   (`no-site`, `bad-token`, `expired`, `revoked`).
2. **The registry:** `GET $VT/sources?site=site-a` with a viewer token lists
   each source, its site, cadence and zone.
3. **The viewer:** the standalone viewer shows the new site's chip and its
   first frames (behind Access on the admin Worker, or `/app.html` with a
   viewer key).
4. **Grafana:** the dashboard's Site variable lists `site-a`
   ([INFINITY.md](INFINITY.md), "Site and Host variables"). If a viewer token
   is limited to some `sites`, add `site-a` there too, or that consumer sees
   `403` for it while uploads work.

| Symptom | Likely cause |
| --- | --- |
| `401` on every frame, probe `401` | the site has no record (step 1), the device has another site's token, or the uploader's site id differs from the record's |
| `401` for a minute after `add`, then `411` | the "not found" cache above; nothing to do |
| `400 bad site/source` | an id outside `^[a-z0-9][a-z0-9_-]{0,62}$` |
| `403` with error 1010 | Cloudflare refused the client's fingerprint, not the token: use `curl` |
| uploads fine, site missing in one dashboard | that viewer token is limited to other `sites` |

## 5. Rotate and decommission

**Rotate** (a leaked token, a device leaving, or routine):

```bash
node scripts/sites.mjs rotate site-a --overlap 7d --url "$VT"
```

The new token is written once, as in step 1; the site's earlier tokens keep
working until the overlap ends. Put the new token in the secrets store, wait
for each device to pick it up, and watch `wrangler tail`: `upload accepted`
shows which token id each upload matched, so a device still on the old token
is visible. `--overlap 0` cuts over at once (it asks first); add
`--device host-1` to rotate one device's token only. The admin page's
**Rotate** does the same, with the overlap as a field.

**Revoke one token** (one device): `node scripts/sites.mjs revoke site-a --id <token id>`.
Token ids are in `sites list` and on the admin page; tokens never are.

**Decommission a site:** `node scripts/sites.mjs revoke site-a`, or
**Revoke site** on the page. This **empties** the record and never deletes it
(SITE-TOKENS.md §4, "Break-glass"), so `list` shows the site as `REVOKED`
and every token is refused within about 90 s. Then take the token out of the
secrets store and stop or unconfigure the uploader. Frames already stored
stay until retention removes them. To bring the site back later, `rotate`
it (`add` refuses an existing record).

## Trying it locally

The whole path runs against `wrangler dev` with local KV, no Cloudflare
account. Add a `kv_namespaces` entry for `SITE_TOKENS` (any id) to a copy of
`worker/wrangler.jsonc` named `wrangler.local.jsonc` (git-ignored), then, in
`worker/`:

```bash
npx wrangler dev -c wrangler.local.jsonc        # in another terminal
S="node scripts/sites.mjs --local --config wrangler.local.jsonc --url http://localhost:8787"
$S retire-legacy --yes          # a fresh namespace has no legacy map to retire
$S add site-a                   # token to .site-tokens/, probed until 411
$S rotate site-a --device host-1
$S list
$S revoke site-a --yes          # the probe now answers 401
```

Delete `.site-tokens/`, `.sites-journal.json`, `.sites-audit.jsonl` and
`.wrangler/` afterwards.
