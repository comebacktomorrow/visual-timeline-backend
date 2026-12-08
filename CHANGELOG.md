# Changelog

## Unreleased

- Split from
  [comebacktomorrow/visual-timeline](https://github.com/comebacktomorrow/visual-timeline)
  at
  [324a301](https://github.com/comebacktomorrow/visual-timeline/commit/324a301721839852c97850e2309d6b10c3690ae0)
  (v2.0.0-rc.1), keeping the history of `worker/`, `web/`, `selfhost/` and
  `docs/API.md`, `docs/VIEWER.md`, `docs/INFINITY.md`. Earlier changes are in
  the plugin's
  [CHANGELOG](https://github.com/comebacktomorrow/visual-timeline/blob/main/CHANGELOG.md).
- `web/vt-core.js` is now built from a pinned plugin release
  (`web/vt-core.source`, `scripts/update-core.mjs`) rather than from source in
  the same repository; CI checks it.
- Self-host: Grafana installs the plugin from its GitHub release zip
  (`VT_PLUGIN_VERSION`, default 2.0.0-rc.1) instead of building it from
  source.
- Added `docs/SITE-TOKENS.md`, a design proposal for site provisioning and
  the upload-token lifecycle.
- Added `docs/COMMISSIONING.md`: one path to bring a site or host online
  (create the site or a device token, deliver it through the secrets store,
  configure the uploader, probe for `411`, rotate and decommission).
- Site tokens, phase 1b first slice: `worker/admin/`, a separate admin Worker
  behind Cloudflare Access with a page and JSON API to list sites and add,
  rotate and revoke upload tokens. Writes go through one Durable Object
  (serialised, audited, never a token in logs or the audit log) and produce
  the same KV records as `worker/scripts/sites.mjs`, whose record rules move
  to `worker/lib/site-records.mjs`. The upload Worker and clients are
  unchanged.
- The standalone viewer behind Cloudflare Access: the admin Worker can serve
  `web/app.html` and the data reads (`/sources`, `/frames`, `/states`,
  `/frame/…`) on its Access host, authorized by the Access JWT, so no viewer
  key is in the page address. Anyone the Access policy lets in may view
  every site; only `ADMIN_PRINCIPALS` get the admin page and API. The
  viewer is the host's front page (`/`), and the admin page moves to
  `/admin`. The viewer is off until `FRAMES` and `ASSETS` are bound, and `/`
  then leads to `/admin`. The JWT check moves to
  `worker/lib/access-jwt.mjs`. The upload Worker, Grafana's reads and `?k=`
  links are unchanged.
