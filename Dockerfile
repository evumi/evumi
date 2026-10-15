FROM oven/bun:1.3.14-slim AS build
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
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.3.14-slim
WORKDIR /app
ENV NODE_ENV=production BIND_HOST=0.0.0.0
COPY --from=build --chown=bun:bun /app /app
RUN mkdir -p /data/control /data/analytics /data/imports && chown -R bun:bun /data
USER bun
EXPOSE 8787
CMD ["bun", "run", "apps/server/src/index.ts"]
