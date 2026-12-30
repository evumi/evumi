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

FROM --platform=$BUILDPLATFORM oven/bun:1.4.4-slim AS build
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
FROM oven/bun:1.4.4-slim AS runtime
WORKDIR /app
COPY --from=manifests /app/ ./
ARG TARGETARCH
RUN --mount=type=cache,id=bun-runtime-${TARGETARCH},target=/root/.bun/install/cache bun install --production --frozen-lockfile --omit peer --filter '!@evumi/tracker'
COPY . .
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/packages/i18n/src/paraglide packages/i18n/src/paraglide
COPY --from=build /app/packages/tracker-assets/public packages/tracker-assets/public

# Litestream replicates the control database in multi-node mode (EVUMI_OWNERSHIP=redis).
# Pinned release archives, verified by BuildKit against their published SHA-256.
FROM scratch AS litestream-amd64
ADD --checksum=sha256:d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea \
    https://github.com/benbjohnson/litestream/releases/download/v0.5.18/litestream-0.5.18-linux-x86_64.tar.gz /litestream.tar.gz
FROM scratch AS litestream-arm64
ADD --checksum=sha256:922a09e6a7ac67f2095571894dc6382e94e1dd4cdd9674883ddf1a8e74ab982d \
    https://github.com/benbjohnson/litestream/releases/download/v0.5.18/litestream-0.5.18-linux-arm64.tar.gz /litestream.tar.gz
FROM litestream-${TARGETARCH} AS litestream-archive
FROM oven/bun:1.4.4-slim AS litestream
COPY --from=litestream-archive /litestream.tar.gz /tmp/litestream.tar.gz
RUN tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream && chmod 0755 /usr/local/bin/litestream

FROM oven/bun:1.4.4-slim
# DuckDB writer protocols analytics implements (Berth checks this before overlapping writers).
LABEL dev.berth.duckdb.writer="handoff-v1"
WORKDIR /app
ENV NODE_ENV=production BIND_HOST=0.0.0.0
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=runtime --chown=bun:bun /app /app
# /var/lib/evumi-instance is the mount point for a private per-container identity directory
# (docs/single-writer-recovery.md); a new Docker volume mounted there inherits this ownership.
RUN mkdir -p /data/control /data/analytics /data/imports /var/lib/evumi-instance && chown -R bun:bun /data /var/lib/evumi-instance \
    && chmod 0700 /var/lib/evumi-instance
USER bun
EXPOSE 8787
CMD ["bun", "run", "apps/server/src/index.ts"]
