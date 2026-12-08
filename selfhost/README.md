# Self-hosting Visual Timeline (experimental)

Everything on your own hardware, in one Docker Compose file: the frames
backend and a Grafana with the
[Visual Timeline plugin](https://github.com/comebacktomorrow/visual-timeline)
and a ready data source. Frames never
leave your network, and there are no request quotas or cloud accounts.

> **Experimental.** It works, and it runs the same backend code as the
> Cloudflare deployment, but it makes no promises yet:
>
> - the backend runs on wrangler's local mode, which is built as a
>   development server, not a hardened production host;
> - the file layout, settings and storage may change between releases, and
>   an update could mean starting the frames volume afresh.
>
> Good for a home lab or a small site. For anything you depend on, deploy the
> backend to Cloudflare instead ([worker/README.md](../worker/README.md)).

- **Backend** (`http://localhost:8787`): the reference worker from
  [`worker/`](../worker), unchanged, running on workerd (Cloudflare's
  open-source Workers runtime) through wrangler's local mode. It stores frames
  on a Docker volume and also serves the standalone viewer at `/app.html`.
- **Grafana** (`http://localhost:3000`): with the Visual Timeline app, the
  [Infinity](https://grafana.com/grafana/plugins/yesoreyeram-infinity-datasource/)
  data source reading the backend (**Visual Timeline worker**), and a starter
  dashboard with Site and Host dropdowns. Grafana downloads Infinity from the
  Grafana catalog on its first start. Already run Grafana? See
  [Use your own Grafana](#use-your-own-grafana).

You need Docker with Compose v2, and a clone of this repository
([visual-timeline-backend](https://github.com/comebacktomorrow/visual-timeline-backend)).
Grafana installs the plugin itself, from the plugin's
[GitHub releases](https://github.com/comebacktomorrow/visual-timeline/releases):
`VT_PLUGIN_VERSION` in `.env` picks the release (see `.env.example`).

Declared pauses and each host's time zone, location and tags come from the
backend's `/states` and `/sources` through two more queries, as in
[docs/INFINITY.md](../docs/INFINITY.md), "Pauses" and "Host details".

Coming from 1.x? The stack replaces its Visual Timeline API data source and
starter dashboard itself, and your frames are kept. See
the plugin's
[docs/MIGRATING-2.0.md](https://github.com/comebacktomorrow/visual-timeline/blob/main/docs/MIGRATING-2.0.md).

## Start it

```bash
cp selfhost/.env.example selfhost/.env
# edit selfhost/.env: replace every value (openssl rand -hex 24 makes a token)
docker compose -f selfhost/docker-compose.yml up -d
```

The backend and Grafana refuse to start while a token, key or password in
`.env` is missing, empty, or still the example's `replace-with-...`
placeholder; `docker compose -f selfhost/docker-compose.yml logs` names
which one. `VIEWER_TOKEN` is one of them: the backend refuses every read
without a viewer token, and Grafana reads with this one.

The first run builds the backend image and downloads the plugin, so it
takes a few minutes. Then open Grafana (user `admin`, password `GF_SECURITY_ADMIN_PASSWORD`
from `.env`; Grafana sets it only when it first creates the account, so change
it in Grafana after that) and the **Visual Timeline** dashboard. It's empty
until something uploads frames. The data source is provisioned from `.env` and
read-only in Grafana: to change its token, edit `VIEWER_TOKEN`, then
`down` and `up -d` the stack (without `-v`, frames and dashboards are kept).

Ports taken? Set `VT_PORT` and `GRAFANA_PORT` when you run compose, and keep
`PUBLIC_URL` in `.env` on the same port as `VT_PORT`.

Both ports listen on `127.0.0.1` only, so out of the box only this machine
can open them. To use the stack from other machines, see
[View it from other machines](#view-it-from-other-machines).

## Send it frames

A source is anything that can POST a JPEG on a schedule (a camera, a kiosk
screen, a web page screenshot) to `/upload` with its site's upload token. The
site is the key in `UPLOAD_TOKENS` (`home` in the example).

**Cameras.** List them in `selfhost/cameras.json` and the stack's uploader
service posts a snapshot from each one a minute, shrunk to 640 px wide:

```bash
cp selfhost/cameras.example.json selfhost/cameras.json
# edit selfhost/cameras.json: one entry per camera
# then uncomment COMPOSE_PROFILES=cameras in selfhost/.env, and:
docker compose -f selfhost/docker-compose.yml up -d
```

Each camera has a `site` (a key in `UPLOAD_TOKENS`, which is where its upload
token comes from), an `id`, and its snapshot `url` (`http://` or `https://`).
Optionally:

- `auth`: `user:password` for the camera, sent as digest auth, or as basic
  auth with `"auth_type": "basic"`;
- `timezone`: an IANA name such as `Australia/Brisbane`, if the camera burns a
  clock into the image;
- `cadence` (seconds, default 60) and `width` (pixels, default 640).

`auth_type`, `cadence` and `width` can also be set once at the top of the
file for every camera. [`snapshot-uploader.sh`](snapshot-uploader.sh) lists
the snapshot URLs of common cameras and of Frigate. `cameras.json` holds
camera passwords, so it is gitignored. After editing it, run
`docker compose -f selfhost/docker-compose.yml restart uploader`, and
`docker compose -f selfhost/docker-compose.yml logs uploader` shows what
each camera is doing.

Each camera runs on its own schedule, so a slow or dead one never delays the
others. A failed snapshot or upload is dropped rather than retried: the gap on
the timeline is how you see a camera was down.

The script also runs outside Docker (it needs `curl`, `ffmpeg` and `jq`),
anywhere that can reach both the cameras and the backend:

```bash
UPLOAD_TOKENS='{"home": "<the home upload token>"}' \
VT_URL=http://localhost:8787 sh selfhost/snapshot-uploader.sh selfhost/cameras.json
```

For a single camera it takes environment variables instead of a file; see
the top of the script.

**Anything else.** One frame with curl:

```bash
curl -X POST http://localhost:8787/upload \
  -H "Authorization: Bearer <the home upload token>" \
  -H "X-Site: home" -H "X-Source: test" -H "X-Cadence: 60" \
  -H "Content-Type: image/jpeg" --data-binary @frame.jpg
```

The full upload contract, including time zones, hi-res variants and declared
pauses, is in [docs/API.md](../docs/API.md).

## View it from other machines

The backend and Grafana listen on `127.0.0.1` only. For other machines on
your network, in `.env`:

1. set `VT_BIND=0.0.0.0` and `GRAFANA_BIND=0.0.0.0`, so both listen on every
   interface (or set a LAN address to listen on that one alone);
2. set `PUBLIC_URL` to the address browsers use to reach the backend, the
   host's name or address (`PUBLIC_URL=http://nas.lan:8787`): image URLs are
   built on it;

then `docker compose -f selfhost/docker-compose.yml up -d` again.

Docker publishes ports past host firewalls such as ufw, so a bound port is
open to everything that can reach the machine. This stack is meant for a
trusted network. To reach it from the internet, put it behind a reverse
proxy with TLS on the same machine (it reaches the default `127.0.0.1`
ports, and its address is then `PUBLIC_URL`) rather than exposing the
ports.

## Use your own Grafana

Start only the backend:

```bash
docker compose -f selfhost/docker-compose.yml up -d backend
```

The backend listens on `127.0.0.1` only. If your Grafana runs on another
machine, or in a container that reaches the backend through the host, set
`VT_BIND` in `.env` as in
[View it from other machines](#view-it-from-other-machines).

Then, in your Grafana:

1. Install the plugin from the Grafana catalog, or unzip a
   [release](https://github.com/comebacktomorrow/visual-timeline/releases)
   into Grafana's plugins folder. Until the catalog signs it, allow
   `savvycocoa1919-visualtimeline-app`, `savvycocoa1919-visualtimeline-panel`
   and `savvycocoa1919-visualtimeline-datasource` in
   `allow_loading_unsigned_plugins`, then restart Grafana.
2. Install [Infinity](https://grafana.com/grafana/plugins/yesoreyeram-infinity-datasource/)
   and add an Infinity data source for the backend, with `VIEWER_TOKEN` as its
   bearer token and the backend's address (one your Grafana server can reach)
   as its allowed host: [docs/INFINITY.md](../docs/INFINITY.md). The images
   load from `PUBLIC_URL`, so that must be reachable from the browsers viewing
   the dashboards.
3. Import [grafana/dashboards/visual-timeline.json](grafana/dashboards/visual-timeline.json),
   choosing your Infinity data source and replacing `http://backend:8787` in
   its queries with the backend's address, or add a **Visual Timeline** panel
   with the frames query from docs/INFINITY.md.

## Storage

`RETENTION_DAYS` in `.env` (30 in the example) sets how many days of frames
are kept; older ones are deleted, about once an hour, and dashboards show
that time as **No data**. `RETENTION_DAYS_HI` can keep hi-res frames for a
shorter time. Remove `RETENTION_DAYS` to keep everything.

A 640 px camera frame is typically 30–80 KB, so one camera at one frame a
minute uses roughly 40–120 MB a day: about 1–3.5 GB per camera at 30 days.
Plan the disk accordingly.

- Frames live in the `visual-timeline-selfhost_frames` Docker volume, in workerd's
  local storage format (not a folder of JPEGs). Back up the volume to back up
  the frames.
- `docker compose -f selfhost/docker-compose.yml down -v` deletes **all**
  frames and Grafana's data. Without `-v`, both are kept.

## Update

```bash
git pull
docker compose -f selfhost/docker-compose.yml up -d --build
```

That updates the backend. The plugin updates when `VT_PLUGIN_VERSION`
changes (in `.env`, or its default in `docker-compose.yml` after a pull):
Grafana installs the pinned version when it starts.

> **Upgrading from the stack in the plugin repository** (before the backend
> moved to its own repository): that stack built the plugin from source and
> mounted it into Grafana. This one installs a release instead, so clone
> this repository, copy your `selfhost/.env` (and `cameras.json`) across,
> and run `up -d --build` from here. Keep the compose project name
> (`visual-timeline-selfhost`, set in `docker-compose.yml`) so the frames
> and Grafana volumes carry over.

> **Upgrading from a version that published the ports on every
> interface:** the backend and Grafana now listen on `127.0.0.1` only. If
> you view the stack from other machines, set `VT_BIND=0.0.0.0` and
> `GRAFANA_BIND=0.0.0.0` in `.env` before running `up -d` (see
> [View it from other machines](#view-it-from-other-machines)). The backend
> and Grafana also refuse to start if a required value in `.env` is empty.

## How it works, and its limits

The backend is the same code that runs on Cloudflare: wrangler's local mode
runs it on workerd with Miniflare's local R2 storage. That makes this stack a
good fit for a home lab or a small site, but wrangler's local mode is built as
a development server, not a hardened production host. For a public or larger
deployment, deploy the same worker to Cloudflare (see
[worker/README.md](../worker/README.md)).
