# Publishing Evumi

The app and tracker share a semantic version. A `v*` tag on `main` triggers `.github/workflows/release.yml` to validate, build and publish the release.

## Prepare a release

1. Update the root and `packages/tracker/package.json` versions and add a dated `CHANGELOG.md` entry. Refresh the Bun lockfile and generated API specification.
2. Run `bun run check`, `bun run test`, `bun run build`, `bun run sdk:verify` and `bun run docs:check`.
3. Commit the reviewed files, push `main`, then push the matching version tag. Never move a published tag.

## Credentials and registries

- `GITHUB_TOKEN` publishes the private `ghcr.io/evumi/evumi` container and the private `@evumi/tracker` GitHub Packages mirror.
- Repository Actions secret `NPM_TOKEN` publishes `@evumi/tracker` publicly to `https://registry.npmjs.org`. Use a granular token restricted to the `@evumi` scope with package publishing permission; no organization administration is needed. Noninteractive token publication currently needs the token's bypass-2FA option. Set an expiration, keep the value in GitHub Secrets, and rotate it before expiry. Do not place it in the repository, client code or installation skills.
- npm is deprecating direct publication with bypass-2FA tokens in January 2027. After the first package exists, migrate this workflow to npm trusted publishing (OIDC), with the exact owner `evumi`, repository `evumi`, workflow `release.yml`, and GitHub-hosted runner. Do not claim OIDC is configured until npm's package settings and a real workflow run verify it.

The workflow builds one SDK archive and publishes those exact bytes to both registries, comparing each registry's SHA-512 integrity. Registry/access flags are explicit in `scripts/publish-tracker.ts`; the shared package metadata intentionally has no `publishConfig` that could redirect one destination. npm is public while both GitHub package types remain private.

A normal release uses `latest`; prereleases use `next`. Failed draft releases may be rerun only when an existing SDK version has the same bytes. A mismatch requires a new version, not deletion or replacement. Docker, both package publications and the GitHub Release are separate gates.

The release includes the tracker archive and checksum, `release-manifest.json` listing both registries and the immutable Docker digest, and `compose.release.yml`. Check the actual Actions results before declaring a release published.

## Install the tracker

```sh
npm install @evumi/tracker
# Or pin a released version:
npm install @evumi/tracker@<version>
```

No authentication is needed for public npm. Remove an old `@evumi:registry=https://npm.pkg.github.com` scope override, or change only that scope to `https://registry.npmjs.org`.

Existing GitHub Packages users may retain their scope override and `read:packages` credentials. The instance's `/sdk/evumi-tracker-<version>.tgz` download is also retained. The generated AI integration skill defaults to the versioned npm package and provides the tarball as a fallback.

Set `domain` to the tracked site and `apiHost` to the self-hosted Evumi HTTP(S) origin. The SDK appends `/api/event`; no collector token is required. A package registry is a download source, not an event destination.

## Deploy the image

Authenticate to private GHCR using an existing `read:packages` credential passed through stdin, then combine the release's digest-pinned override with its `compose.yml`:

```sh
docker compose -f compose.yml -f compose.release.yml --profile local-redis pull
docker compose -f compose.yml -f compose.release.yml --profile local-redis up -d --no-build
```

For an app-only upgrade use the health-checked slot switch in the [deployment skill](../skills/evumi-deployment/SKILL.md). Keep the single analytics writer running when unchanged. Preserve Compose project, data volumes, queue ledger, auth/encryption secrets and `APP_URL`; back up state before an upgrade. Early Mizu instances must retain their persisted compatibility identifiers and credentials.

References: [npm tokens](https://docs.npmjs.com/creating-and-viewing-access-tokens/), [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/), [GitHub npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry).

## Recover a release after a private mirror billing failure

`recover-release.yml` is a manual, main-only recovery path for an existing immutable
stable tag. Supply the tag and its original release Actions run ID. It requires
successful original checks, tests, build, SDK verification and both image builds,
verifies the image platforms and source labels, and extracts the SDK archive from
the existing image instead of rebuilding or replacing that version.

Only the explicit GitHub Packages account billing-limit failure may defer the
private npm mirror. Public npm publication and integrity verification remain
required. The release manifest lists only published registries and records the
deferred mirror; release notes disclose it. No quota, billing, visibility or
published tag is changed. Other failures stop recovery. Inspect all publication
gates separately before deploying the application image.

When Actions artifact storage is full, `export-image.yml` can use the `release`
destination. It requires a private repository and an already published release,
verifies the digest/revision, then attaches the Linux amd64 Docker archive and
checksum without exporting registry credentials. Existing assets are not replaced.
