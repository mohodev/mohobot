# MohoBot container image.
#
# Primary deployment is a resident local Node.js process (see docs/DEPLOY.md);
# this image is the optional Docker / Maritime-compatible packaging of the
# same app. It must not change core behaviour: configuration still comes from
# data/ + environment, and the admin console is the only HTTP surface.
#
# Stages:
#   builder   - full workspace install + `npm run build` (tsc + dashboard -> webui/)
#   prod-deps - root production dependencies only, better-sqlite3 compiled here
#   runtime   - slim image: dist/ + webui/ + prod node_modules + data seed

# ---------------------------------------------------------------- builder
FROM node:22-bookworm-slim AS builder

# ca-certificates for registry/font fetches; python3/make/g++ so native
# modules (better-sqlite3) can compile instead of relying on prebuilds.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install first (layer-cached on lockfile changes only). The dashboard is an
# npm workspace, so its package.json must be present for `npm ci`.
COPY package.json package-lock.json ./
COPY dashboard/package.json dashboard/package.json
RUN npm ci --no-audit --no-fund

COPY . .

# Builds dist/ (src + plugins + extensions) and the dashboard into webui/.
# Note: dashboard/vite.config.ts references a shiki runtime from a sibling
# AstrBot checkout (../astrbot/...). That file is not in this repo; the Vite
# plugin warns and skips the t2i asset, so the build succeeds without it and
# only the t2i shiki asset is absent from the image. See docs/DEPLOY.md.
RUN npm run build

# -------------------------------------------------------------- prod-deps
FROM node:22-bookworm-slim AS prod-deps

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./

# The dashboard is build-time only (its output is webui/); shipping its
# dependency tree would roughly triple the runtime image. Dropping the
# workspaces field keeps `npm ci` pinned by the same lockfile for the root
# production dependencies (verified: 60 packages, dashboard tree excluded).
RUN node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));delete p.workspaces;fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n')"

# Compile better-sqlite3 inside the image, matching the runtime stage's
# Node/glibc exactly. Note: better-sqlite3 v13 ships prebuilds/ in the npm
# tarball and its install script prefers them, so npm_config_build_from_source
# alone does not compile anything; run node-gyp with --force_build=1 (the
# package's own build-release flag) and drop the bundled prebuilds so the
# compiled binary is the one that loads.
RUN npm ci --omit=dev --no-audit --no-fund \
 && cd node_modules/better-sqlite3 \
 && rm -rf build \
 && npx --yes node-gyp rebuild --release --force_build=1 \
 && rm -rf prebuilds \
 && test -f build/Release/better_sqlite3.node

# ---------------------------------------------------------------- runtime
FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data/tmp

# MOHO_ROOT pins the app root (config/data/webui discovery) independent of cwd.
# TMPDIR lives under /data so temp files survive on the persistent volume and
# never fill the image layer; the entrypoint falls back to /tmp if /data is
# not writable.
ENV NODE_ENV=production \
    MOHO_ROOT=/app \
    TMPDIR=/data/tmp

WORKDIR /app

COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json app.js ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/webui ./webui

# Files the runtime reads from the repo root besides dist/ and webui/:
#   docs/openapi.yaml    - served by the admin API
#   dashboard/package.json - dashboard version reporting
#   plugins/, extensions/  - manifests/assets + hot-reload watch paths
#                          (compiled code itself loads from dist/)
COPY docs/openapi.yaml docs/openapi.yaml
COPY dashboard/package.json dashboard/package.json
COPY plugins ./plugins
COPY extensions ./extensions

# Seed copy of data/ (tracked config/prompts only; .dockerignore keeps out
# databases, .env files and local overlays). The entrypoint seeds the
# persistent data directory from this on first boot; /app/data itself is
# intentionally absent from the image so a mounted volume is never shadowed.
COPY data ./data-seed

COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Default admin port for local Docker use. When $PORT is injected (Maritime),
# the entrypoint maps it onto the admin server instead; see docs/DEPLOY.md.
EXPOSE 3210

# Liveness only: the public setup-status endpoint proves the admin HTTP
# server is answering. There is no unauthenticated /health route yet.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const p=process.env.MOHO_ADMIN_PORT||process.env.PORT||3210;fetch('http://127.0.0.1:'+p+'/api/setup/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "app.js"]
