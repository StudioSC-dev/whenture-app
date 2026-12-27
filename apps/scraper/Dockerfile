# Build from the repo root: docker build -f apps/scraper/Dockerfile .
FROM node:24-bookworm-slim AS build

ARG PNPM_VERSION=10.34.9
RUN npm install --global "pnpm@${PNPM_VERSION}"

WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The driver patch the lockfile names; the install fails without it.
COPY patches ./patches
COPY packages ./packages
COPY apps/scraper ./apps/scraper

# Scripts off: the root prepare script installs git hooks, which a build has no use for.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@whenture/scraper..."
RUN pnpm --filter @whenture/scraper build
# Workspace packages are bundled into dist/main.js, so only npm production dependencies remain.
# With scripts off, deploy links no bins; link the playwright CLI so `npx playwright` finds it.
RUN pnpm --filter @whenture/scraper deploy --legacy --prod --ignore-scripts /out \
    && mkdir -p /out/node_modules/.bin \
    && ln -s ../playwright/cli.js /out/node_modules/.bin/playwright

FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    TZ=Asia/Manila \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist

# The Chromium headless shell and the system libraries it needs, at the version this lockfile pins.
RUN npx playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10002 app \
    && mkdir -p /data/raw /home/app/.profile-data \
    && chown app:app /data/raw /home/app/.profile-data

USER app
CMD ["node", "dist/main.js", "run"]
