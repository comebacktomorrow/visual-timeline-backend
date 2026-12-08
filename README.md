# Visual Timeline backend

[![Checks](https://github.com/comebacktomorrow/visual-timeline-backend/actions/workflows/checks.yml/badge.svg)](https://github.com/comebacktomorrow/visual-timeline-backend/actions/workflows/checks.yml)
[![License](https://img.shields.io/github/license/comebacktomorrow/visual-timeline-backend)](LICENSE)

The reference frames backend for
[Visual Timeline](https://github.com/comebacktomorrow/visual-timeline), the
Grafana plugin that draws a scrubbable timeline and multiview of image feeds
(kiosk screens, security cameras, website thumbnails, anything that can post a
JPEG on a heartbeat).

It stores timestamped frames and serves them back over a small HTTP API. Run
it on **Cloudflare Workers + R2**, or **self-hosted** on your own hardware
with Docker Compose. Grafana reads it through the
[Infinity](https://grafana.com/grafana/plugins/yesoreyeram-infinity-datasource/)
data source, like any other source; the plugin has no backend-specific mode.
The plugin doesn't need this backend: it reads frames from any data source
whose rows have a time, an image and a host.

## What's here

| Path | What it is |
| --- | --- |
| [`worker/`](worker/README.md) | The backend: a single-file Cloudflare Worker over R2, with cadence-aligned storage, immutable frame caching, per-site upload tokens and private-by-default reads (a viewer token plus signed, expiring image URLs). Its README covers running it locally with a simulated fleet and deploying it. |
| [`selfhost/`](selfhost/README.md) | The same worker on workerd (Cloudflare's open-source Workers runtime), plus a Grafana with the plugin and a ready data source, in one Docker Compose file. Experimental. |
| [`web/`](docs/VIEWER.md) | The standalone viewer the worker serves: an app (`app.html`), an embeddable timeline (`index.html`) and a fleet simulator (`sim.html`), for where the plugin can't be installed. The app can also be served behind Cloudflare Access by the admin Worker, with no key in its address. |
| [`docs/`](docs/API.md) | The HTTP API, the Infinity setup and the viewer's URL parameters. |

## Documentation

- [docs/API.md](docs/API.md): the HTTP API (upload, frames, sources, states), with curl examples. Any server that speaks it will do; this is one.
- [docs/INFINITY.md](docs/INFINITY.md): reading the backend in Grafana with Infinity: the data source, the frames query, Site and Host variables, pauses and host details.
- [docs/VIEWER.md](docs/VIEWER.md): the standalone viewer and its URL parameters.
- [worker/README.md](worker/README.md): running and deploying the worker, its settings and limits.
- [selfhost/README.md](selfhost/README.md): the self-hosted stack.
- [docs/COMMISSIONING.md](docs/COMMISSIONING.md): bringing a site or host online, end to end: create the site, deliver its token, configure the uploader, probe, rotate and decommission.
- [docs/SITE-TOKENS.md](docs/SITE-TOKENS.md): site provisioning and the upload-token lifecycle. Phase 1a (per-site records in KV and the `sites` script) and the first slice of phase 1b (the admin page, `worker/admin/`) are built.
  The admin Worker can also serve the standalone viewer behind Cloudflare Access, with no key in the page address.

Using the plugin? Its documentation is in the
[plugin repository](https://github.com/comebacktomorrow/visual-timeline).
Coming from the plugin's 1.x API mode, see its
[docs/MIGRATING-2.0.md](https://github.com/comebacktomorrow/visual-timeline/blob/main/docs/MIGRATING-2.0.md).

## The viewer's timeline core

The standalone viewer draws with the same code as the Grafana panel: the
plugin's `src/core.ts`, bundled as `web/vt-core.js`. `web/vt-core.source`
names the plugin release (tag or commit) it was built from. To move to
another release:

```bash
npm ci
node scripts/update-core.mjs v2.0.0-rc.1
```

It downloads that release's source from GitHub and bundles it with the
esbuild version the plugin uses (pinned in `package.json`; the script says
when the pins need bumping). CI rebuilds the recorded release and fails if
`web/vt-core.js` differs.

## Checks

`npm test` in `worker/` runs the worker's tests (Node 22 or later, no install
needed). CI also checks the vt-core bundle and fails on any high or critical
npm advisory in either lockfile that `.github/audit-accept.toml` hasn't
accepted.

## History

This repository was split from the plugin repository; its history keeps the
commits that touched these files. See [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
