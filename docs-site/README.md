# Evumi documentation

English Markdown documentation served by Evumi at `/docs`, with an OpenAPI reference generated from the same source as `GET /api/openapi.json`. The application build includes these pages; no separate host or service is needed.

For an optional standalone Mintlify preview:

```sh
npm --prefix docs-site ci
bun run docs:sync
npm --prefix docs-site run dev
npm --prefix docs-site run validate
npm --prefix docs-site run check:openapi
```

Preview: http://localhost:3014. Reuse your existing browser tab.

The CLI is pinned in `package-lock.json`; docs dependencies are separate from Bun workspaces and the Docker runtime. Do not run the development preview on a production 1 GiB analytics VPS.

To publish with Mintlify, connect this repository and set its documentation directory to `/docs-site`. Use your organization's existing Mintlify project or create one through its dashboard. No production documentation project/domain is created automatically by these files. Update `docs.json` dashboard/GitHub links for a fork. The dashboard always links to its bundled `/docs` reference.

After an API or release version change, regenerate OpenAPI with `bun run docs:sync`; `bun run docs:check` detects stale output. Content structure is inspired by Fish Audio's documentation repository; content describes Evumi's implemented behavior.
