# The Visual Timeline backend, self-hosted: the reference worker
# (worker/src/index.js, unchanged) on workerd, Cloudflare's open-source
# Workers runtime, through wrangler's local mode. Frames are stored on the
# /data volume; tokens and settings come from the env file mounted at
# /config/vt.env. Build from the repository root (selfhost/docker-compose.yml
# does this).
FROM node:24-slim

# workerd loads the system's CA certificates at startup and refuses to run
# without them (since wrangler 4.159's workerd); node:24-slim has none
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The backend runs as the unprivileged node user (start-backend.sh drops to
# it), and wrangler writes its working files beside the worker, so node owns
# the worker folder and installs its packages.
WORKDIR /app/worker
RUN chown node:node /app/worker && mkdir /data && chown node:node /data
COPY --chown=node:node worker/package.json worker/package-lock.json ./
USER node
RUN npm ci --no-audit --no-fund
USER root

# Only what the worker serves: its code and config, and the web pages it
# serves as static assets (wrangler.jsonc points at ../web). The worker's
# .dev.vars (throwaway local-dev tokens) is deliberately not copied.
COPY worker/src ./src
COPY worker/wrangler.jsonc ./
COPY web /app/web
COPY selfhost/check-env.sh selfhost/start-backend.sh /usr/local/bin/

ENV WRANGLER_SEND_METRICS=false
EXPOSE 8787
# start as root only to hand /data and the env file to node, then refuse to
# serve with .env.example's placeholder secrets still in place
ENTRYPOINT ["sh", "/usr/local/bin/start-backend.sh", \
            "sh", "/usr/local/bin/check-env.sh", "/dev/shm/vt.env", \
            "UPLOAD_TOKENS", "VIEWER_TOKEN", "IMG_SIGN_KEY", "--"]
CMD ["npx", "wrangler", "dev", \
     "--ip", "0.0.0.0", "--port", "8787", \
     "--persist-to", "/data", \
     "--env-file", "/dev/shm/vt.env", \
     "--show-interactive-dev-session=false"]
