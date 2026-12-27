# The cloud image: the API under the cloud profile, serving the built web app (cloud build) and
# /v1 on one port. Build from the repo root: docker build -f apps/api/Dockerfile .
# The sign-in settings are the API's, read when the container starts (docs/deploy/cloud-build.md).
FROM node:24-bookworm-slim AS build

ARG PNPM_VERSION=10.34.9
RUN npm install --global "pnpm@${PNPM_VERSION}"

WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The driver patch the lockfile names; the install fails without it.
COPY patches ./patches
COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/web ./apps/web

# Scripts off: the root prepare script installs git hooks, which a build has no use for.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@whenture/api..." --filter "@whenture/web..."

RUN WHENTURE_PROFILE=cloud pnpm --filter @whenture/web build
RUN pnpm --filter @whenture/api build
# Workspace packages are bundled into dist/, so only npm production dependencies remain.
RUN pnpm --filter @whenture/api deploy --legacy --prod --ignore-scripts /out

FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    WHENTURE_PROFILE=cloud \
    API_HOST=0.0.0.0 \
    API_PORT=8080 \
    WEB_ROOT=/app/web

WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
COPY --from=build /repo/apps/web/dist ./web

# The image's own unprivileged user; nothing in /app is writable by it.
RUN useradd --system --uid 10003 --no-create-home --shell /usr/sbin/nologin whenture

USER 10003
EXPOSE 8080
# The API. The deploy step that sets up the database is `node dist/migrate.js`, run once per
# release with OWNER_DATABASE_URL, never by this process.
CMD ["node", "dist/main.js"]
