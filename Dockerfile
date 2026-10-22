FROM scratch AS manifests
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/analytics/package.json apps/analytics/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/analytics/package.json packages/analytics/package.json
COPY packages/auth/package.json packages/auth/package.json
COPY packages/data-table/package.json packages/data-table/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/imports/package.json packages/imports/package.json
COPY packages/plausible-compat/package.json packages/plausible-compat/package.json
COPY packages/queue/package.json packages/queue/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/tracker/package.json packages/tracker/package.json
COPY packages/tracker-assets/package.json packages/tracker-assets/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY packages/i18n/package.json packages/i18n/package.json

FROM --platform=$BUILDPLATFORM oven/bun:1.3.14-slim AS build
WORKDIR /app
COPY --from=manifests /app/ ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY . .
RUN bun run build && bun run sdk:verify

# Build tools and framework-adapter development dependencies (including Next.js)
# are not needed by the collector, analytics service or compiled dashboard.
# Required runtime peers are explicit dependencies in the consuming workspaces.
# Keep this stage on the target platform: DuckDB's native package must match it.
# CI overrides only the build stage with its already verified JS/static assets.
FROM oven/bun:1.3.14-slim AS runtime
WORKDIR /app
COPY --from=manifests /app/ ./
ARG TARGETARCH
RUN --mount=type=cache,id=bun-runtime-${TARGETARCH},target=/root/.bun/install/cache bun install --production --frozen-lockfile --omit peer --filter '!@evumi/tracker'
COPY . .
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/packages/i18n/src/paraglide packages/i18n/src/paraglide
COPY --from=build /app/packages/tracker-assets/public packages/tracker-assets/public

FROM oven/bun:1.3.14-slim
WORKDIR /app
ENV NODE_ENV=production BIND_HOST=0.0.0.0
COPY --from=runtime --chown=bun:bun /app /app
RUN mkdir -p /data/control /data/analytics /data/imports && chown -R bun:bun /data
USER bun
EXPOSE 8787
CMD ["bun", "run", "apps/server/src/index.ts"]
