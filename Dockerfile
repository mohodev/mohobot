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
#               templates; state lives on the /data volume via the native
#               MOHO_DATA_DIR=/data/mohobot-data (no /app/data symlink)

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

# gosu: the entrypoint starts as root only to create/chown the data dirs
# on the volume (migrating a legacy root-owned volume), then drops to the
# unprivileged `node` user before exec'ing the app. There is deliberately
# no USER directive: with USER node the entrypoint could not fix ownership
# of an existing root-owned volume. `docker run --user node` is supported
# when the volume is already node-owned; see docs/DEPLOY.md.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates gosu \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data/mohobot-data /data/tmp \
 && chown -R node:node /data

# MOHO_SEED_DIR points seedDataDir() at the single seed-template copy
# shipped below (/app/data-seed); without it the app would look in
# <APP_ROOT>/data and the image would need the templates twice.
# MOHO_ROOT pins the app root (config/webui discovery) independent of cwd.
# MOHO_DATA_DIR is the native persistence switch (src/core/data-dir.ts):
# every mutable path -- config, characters, SQLite, runtime state, logs,
# .secrets -- resolves under it. It points at /data/mohobot-data rather
# than /data itself so existing volumes from the legacy symlink layout
# (which already kept state there) migrate with zero moves, and TMPDIR /
# the platform's HOME=/data stay outside the app state tree. Operators may
# override it; the entrypoint still adopts a legacy stateful /app/data or
# symlink target over an empty resolved dir so state is never orphaned.
# TMPDIR lives under /data so temp files stay on the persistent volume and
# never fill the image layer (or RAM-backed /tmp on Maritime); the
# entrypoint falls back to /tmp if /data is not writable.
ENV NODE_ENV=production \
    MOHO_ROOT=/app \
    MOHO_DATA_DIR=/data/mohobot-data \
    MOHO_SEED_DIR=/app/data-seed \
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

# Seed templates from data/, shipped ONCE as data-seed/ (~228K):
# MOHO_SEED_DIR (above) makes it both the app's native seed source
# (seedDataDir() copies its allowlisted templates fill-missing into
# MOHO_DATA_DIR on every boot) and the entrypoint's first-boot seed.
# There is deliberately no /app/data in the image: state belongs in
# MOHO_DATA_DIR, and a volume/symlink mounted at /app/data by a legacy
# deployment is adopted by the entrypoint exactly as before.
#
# ALLOWLIST, default-deny: each template is copied by explicit name --
# never `COPY data ./data-seed`. A whole-tree copy would bake whatever
# else happens to sit in the builder's data/ (local overlays, .env*,
# databases, private notes) into the image; .dockerignore additionally
# keeps everything under data/ out of the build context except these
# same files. This list mirrors SEED_FILES in src/core/data-dir.ts and
# the entrypoint's seed allowlist; src/core/deploy-hardening.test.ts
# fails if the three drift apart.
COPY data/config/global.yaml data-seed/config/global.yaml
COPY data/config/bots/main.yaml data-seed/config/bots/main.yaml
COPY data/config/global.local.example.yaml data-seed/config/global.local.example.yaml
COPY data/provider.yaml data-seed/provider.yaml
COPY data/provider.example.yaml data-seed/provider.example.yaml
COPY data/config.example.json data-seed/config.example.json
COPY data/.env.example data-seed/.env.example
COPY data/characters/moho.md data-seed/characters/moho.md
COPY data/prompts/moho-system.md data-seed/prompts/moho-system.md
COPY data/models/free-endpoint-catalog.json data-seed/models/free-endpoint-catalog.json
COPY ["data/prompts/V6 图片识别提示词.txt", "data-seed/prompts/V6 图片识别提示词.txt"]
COPY data/prompts/乐正绫1.0.txt data-seed/prompts/乐正绫1.0.txt
COPY data/prompts/初音未来1.0.txt data-seed/prompts/初音未来1.0.txt
COPY data/prompts/墨清弦1.0.txt data-seed/prompts/墨清弦1.0.txt
COPY data/prompts/天依1.0.txt data-seed/prompts/天依1.0.txt
COPY data/prompts/天依测试.txt data-seed/prompts/天依测试.txt
COPY data/prompts/心华1.0.txt data-seed/prompts/心华1.0.txt
COPY data/prompts/摩柯1.0.txt data-seed/prompts/摩柯1.0.txt
COPY data/prompts/星尘1.0.txt data-seed/prompts/星尘1.0.txt
COPY data/prompts/海伊1.0.txt data-seed/prompts/海伊1.0.txt
COPY data/prompts/言和1.0.txt data-seed/prompts/言和1.0.txt
COPY data/prompts/诗岸1.0.txt data-seed/prompts/诗岸1.0.txt
COPY data/prompts/赤羽1.0.txt data-seed/prompts/赤羽1.0.txt
COPY data/prompts/龙牙1.0.txt data-seed/prompts/龙牙1.0.txt
COPY data/admin/prompt-source.json data-seed/admin/prompt-source.json
COPY data/admin/prompt-source-vc.json data-seed/admin/prompt-source-vc.json

COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Default admin port for local Docker use. When $PORT is injected (Maritime),
# the entrypoint maps it onto the admin server instead; see docs/DEPLOY.md.
EXPOSE 3210

# Liveness only: the Maritime contract's unauthenticated GET /health
# (minimal {status:"ok"}, no side effects) proves the admin HTTP server
# is answering. Authenticated readiness is GET /readyz, not probed here.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const p=process.env.MOHO_ADMIN_PORT||process.env.PORT||3210;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "app.js"]
