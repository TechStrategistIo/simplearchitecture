# syntax=docker/dockerfile:1
# One image: the API, which also serves the built web app (one origin). See guide/hosting.md.
# Every setting comes from environment variables; nothing secret is in here.

# Node 26 LTS on Alpine, pinned by tag and by digest (the multi-platform index), so Dependabot
# updates both together (checked 2026-12-07). Named twice: the build stage runs on the build
# machine's own platform, the rest on the target's (linux/amd64 or linux/arm64). Keep both lines
# in step.
FROM node:26.14.0-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS base
# BusyBox from Alpine's own repository, for CVE-2026-124747 (fixed in 1.38.0-r12): the Node
# images still carry 1.38.0-r9 (checked 2026-12-22). Remove once the pinned image has the fix.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client
FROM --platform=$BUILDPLATFORM node:26.14.0-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build-base

# --- Build: all dependencies, then shared/, backend/ and frontend/. Its output is JavaScript and
#     static files, the same on every platform, so it isn't emulated ---
FROM build-base AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY shared/ shared/
COPY backend/ backend/
COPY frontend/ frontend/
# The commit the image is built from, named with the version (guide/development.md, "Building the
# image yourself"). Optional: without it the app shows "unknown". Only hex is ever shown.
ARG SOURCE_COMMIT=""
RUN npm run build

# --- Production dependencies only: the backend's and shared's (the web app is static files) ---
FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci --omit=dev --workspace=backend --workspace=shared --no-audit --no-fund --ignore-scripts

# --- Assemble only what runs, then check it: the build fails on any source map, type
#     declaration, test, doc, .env or model data, or if the licence terms are missing
#     (deploy/check-image-files.sh; CI checks the finished image again) ---
FROM base AS app
WORKDIR /out
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/shared/package.json shared/
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/backend/package.json backend/
COPY --from=build /app/backend/dist backend/dist
COPY --from=build /app/backend/migrations backend/migrations
COPY --from=build /app/frontend/dist frontend/dist
COPY config/oef-mapping.json config/oef-mapping.json
COPY LICENSE LICENSE
COPY deploy/prune-app.sh deploy/check-image-files.sh /tools/
# The frontend workspace link points at nothing in the image.
RUN rm -f node_modules/@simplearchitecture/frontend \
    && sh /tools/prune-app.sh /out \
    && chmod -R go-w /out \
    && sh /tools/check-image-files.sh /out

# --- Runtime ---
FROM base AS runtime
# The project's own licence (the LICENSE file), which has no SPDX identifier.
LABEL org.opencontainers.image.licenses="LicenseRef-SimpleArchitecture"
# npm, npx, corepack and yarn aren't used at runtime: removed, with any vulnerabilities in them.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
# Production fixes the port (8080) and everything else but the ten settings
# (guide/hosting.md#settings).
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read-only to the app user: the app can't change its own code. Nothing is
# written at runtime (models and sessions are in PostgreSQL), so the root file system can be
# read-only.
COPY --from=app /out ./
# The image's own non-root user (uid 1000).
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# The database commands run the same way, e.g. `node backend/dist/db/migrate-cli.js`.
CMD ["node", "backend/dist/server.js"]
