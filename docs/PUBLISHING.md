# Publishing Magnus packages

The release workflow is [`.github/workflows/publish.yml`](../.github/workflows/publish.yml).
It builds, tests and scans all seven payloads, then publishes libraries before
the applications that depend on them, and the `@hivemagnus/magnus` installer
last. After npm, it publishes the container images to GHCR. A dry run publishes
nothing.

## Required setup

1. Use a public GitHub repository for npm provenance. In GitHub Settings →
   Environments → `npm-publish`, configure a trusted maintainer as a required
   reviewer and disable administrator bypass. Allow the `main` branch for dry
   runs and `v*` tags for releases. If the maintainer also starts releases,
   allow that person to review their own deployment.
2. Verify npm ownership of the `@hivemagnus` scope and enable account 2FA.
   Authenticate interactively with `npm login` on a trusted machine when first
   publishing new packages or configuring trusted publishing. Never commit
   npm credentials.
3. For each existing package, configure its npm trusted publisher to match the
   GitHub owner and repository in `repository.url`, workflow filename
   `publish.yml`, and environment `npm-publish`. Enable the `npm publish`
   permission explicitly. Complete a successful publication within two days
   of creating the trusted publisher configuration.

GitHub required reviewers depend on the repository's visibility and plan;
see [GitHub environment availability](https://docs.github.com/en/rest/deployments/environments#about-deployment-environments).
The workflow refuses real publication if the required reviewer is missing.
The current npm CLI requires a package to exist before configuring trust;
see [npm trust prerequisites](https://docs.npmjs.com/cli/v11/commands/npm-trust/#prerequisites)
and [trusted publishing](https://docs.npmjs.com/trusted-publishers/).
For the initial publication, use the explicit bootstrap procedure below, then
configure trust for subsequent versions. OIDC alone cannot bootstrap package
names that do not exist yet.
An unauthenticated dry run cannot prove npm ownership or OIDC configuration.

## Release procedure

1. Run `npm run release:bump X.Y.Z`. It sets the root and every workspace
   version, the exact internal dependency pins, the server's
   `agent-version.json`, `package-lock.json` and
   the release manifest, and adds a CHANGELOG stub. Then write
   `release/X.Y.Z.json`: the summary, `breaking`, `minUpgradeFrom`, new
   required and optional settings, removed settings, and the migrations this
   release adds. Mark slow or one-way migrations with
   `prisma/migrations/<name>/magnus-impact.json`. Fill in the changelog,
   including **New environment variables** and **Migration impact**, and run
   `npm run release:manifest`. See [UPGRADING.md](../UPGRADING.md#release-notes-for-maintainers).
2. Build the versioned contracts and agent with `npm run contracts:build && npm run agent:build`
   to refresh the agent shrinkwrap's contracts tarball pin, then `npm run skills:build && npm run locks:refresh`
   for the server and console shrinkwraps. Then run `npm run lockfile:check`,
   `npm run audit:production` and `npm run verify`.
   Commit and push, and wait for CI to pass on that exact commit.
3. Run **Publish to npm** manually with `dry_run` enabled on that commit's ref.
   Inspect the result before proceeding.
4. Create an annotated `vX.Y.Z` tag on the verified commit and push that tag.
   Use a new version for fixes; never move an existing release tag.
5. Review and approve the `npm-publish` deployment in GitHub Actions. Real
   publication requires the matching release tag, including manual retries.
   The npm publisher must already be configured before approving an OIDC run.
6. Verify all six published package versions and provenance on npm, and the image tags
   on GHCR (see [Container images](#container-images)). A retry skips versions
   already published. Registry failures stop publication; a publication failure
   stops subsequent packages and may leave earlier packages published.

## CI paths

[`ci.yml`](../.github/workflows/ci.yml) first classifies the change
(`scripts/classify-pin-only.mjs`, the diff of a pull request against its base, or of a push to
`main` against the previous `main`). A change is **pin-only** when every changed file is one of:

- `CHANGELOG.md`, `UPGRADING.md`, a new or changed `release/X.Y.Z.json`;
- any `package-lock.json` or `npm-shrinkwrap.json`, `services/control-api/agent-version.json`, the
  generated `packages/contracts/src/ardent-openapi.ts`;
- a `package.json` whose only changes are its `version`, the pins of dependencies it already has,
  and `magnusRelease.version`, `.components`, `.summary` and `.notesUrl`;
- the reviewed extension pins between `// pin-only:begin` and `// pin-only:end` in
  `packages/agent/src/executors/ardent-extensions.ts` (new entries shaped like the existing ones, and
  comments; nothing outside the block may change), and its test;
- the version literals alone in `packages/agent/build-context-bundle.mjs` and
  `packages/agent/src/executors/ardent-context-adoption.ts` (the context engine pins), and the
  adoption test.

Anything else, including a deleted or renamed file, takes the full path. So do the nightly
scheduled run on `main`, a manual run, and the run the publish workflow starts on a release commit
(below).

| Job | Pin-only | Full |
| --- | --- | --- |
| Classify changes, Secrets and private data | yes | yes |
| Verify (Node 24 and 26): lockfile, audit, `npm run verify` (build, typecheck, unit tests, packs), context adoption | yes | yes |
| Verify: server integration, fleet gateway against sshd, browser navigation | skipped | yes |
| Pinned packages install like a node (`npm run check:pinned`) | yes | yes |
| Native systemd, root and Docker tests; Container images and Compose; Upgrade end to end | skipped | yes |
| CI result | yes | yes |

`npm run check:pinned` installs the packed agent from its tarball with its shrinkwrap (production
dependencies, no scripts), fetches the Ardent release the shrinkwrap pins exactly as the host
installer stages it and compares its SHA-512 with the shrinkwrap integrity, and fetches every
reviewed Lucent pin compiled into the packed agent, checking the archive integrity and the
extracted package tree (`packageTreeDigest` of the packed agent itself).

**CI result** is the single aggregate check: it passes only when every job the selected path needs
passed, and a heavy job may be skipped only on the pin-only path. The other job names are unchanged.

### Gate reuse and the release run

A pin-only pull request merges without the heavy jobs, so the publish workflow makes sure the full
set passed for the exact release tree before anything is published:

1. **Find a passed full CI run of this tree** (`scripts/find-ci-gate.mjs`, through the Actions API
   with the workflow token) looks for a CI run on `main` (a push, the nightly run or a manual run)
   whose commit has the tagged tree (`git rev-parse HEAD^{tree}`) and in which every full-path job
   passed: CI result, both Verify jobs, the pinned-install check and every heavy job. A pin-only run,
   which skipped them, never counts. A matching run still in progress is awaited for up to 20
   minutes, unless it already skipped or failed one of those jobs.
2. Without such a run, **CI on the release commit** runs the whole CI workflow on the tag (it is a
   reusable workflow; called from here it always takes the full path). It includes Verify, the checks
   the old Gates step ran.
3. **Image check** builds, executes and scans both architectures of every image in parallel with
   step 2. Nothing is pushed.
4. **publish** starts, and asks for the `npm-publish` approval, only when step 1 found a run or step 2
   passed, and every image check passed. It builds the payloads, checks them again (lockfile, audit,
   build, `check:packs`, release manifest) and publishes to npm.
5. **Image** jobs run after npm publication, as before: push by digest, execute and scan the pushed
   digest, then move the release tags to it. They check publish's result themselves: publish runs
   with `always()`, and CI on the release commit is skipped whenever a run is reused, so a job that
   only needed publish would be skipped with it (4.3.0 published npm without images this way).

No npm package and no image byte reaches a registry before the heavy jobs passed for that tree. The
GitHub Actions build cache (`cache-to: type=gha`) of the image push is the only thing written before
publication, and only in step 5.

**Images of a tag that is already on npm.** If a tag run published npm but pushed no image, run
Publish to npm by hand from `main` with `images_for_tag` set to the tag (`vX.Y.Z`) and `dry_run` off:

```bash
gh workflow run publish.yml --ref main -f images_for_tag=vX.Y.Z -f dry_run=false
```

Gate, CI, image check and publish are skipped; nothing reaches npm. Each Image job checks out the tag,
runs `scripts/check-image-release.mjs` from the workflow's commit (the tag matches the release
version, is on `main`, and every npm package of that version is published), then pushes, scans and
tags exactly as in a tag run. The tag is never moved.

Timing: the old run took 14 to 17 minutes (publish job about 5 with its Gates step, then images 8 to
12, of which the pre-publication build and scan took about 8). In a dry run of the new workflow, the
gate lookup took 15 seconds, the full CI on the release commit 10.6 minutes and the image checks at
most 6.7 minutes in parallel. Publish (about 5) and the image push, scan and tagging (about 4) follow:
about 20 minutes plus the approval. With a reusable full run (the nightly run, or the `main` run of a
code change that the tag waited for) the image checks set the pace: about 16 minutes. The approval is
requested only once the checks have passed.

## Reproducible installs

`magnus upgrade` installs a release into `versions/<X>` with the exact
`@hivemagnus` pins from the release manifest, and with the npm install scripts
that manifest lists (`magnusRelease.allowScripts`, generated from
`ALLOW_SCRIPTS` in `packages/magnus/src/templates.ts`). Keep that list in step
with the root `allowScripts` when a dependency gains or loses an install script:
an older engine that installs the new release uses the release's list, not its
own.

The privileged agent ships a reviewed standalone `npm-shrinkwrap.json`, so Hive can install
its complete dependency graph without lifecycle scripts or semver resolution. See
[the agent lock procedure](#privileged-agent-dependency-lock). The server and console ship
one too; see [server and console dependency locks](#server-and-console-dependency-locks).

## First publication

1. Complete the public-repository setup, required reviewer configuration,
   gates and dry run. Push the verified release tag. Its automatic OIDC run
   will not succeed for package names that have no trusted publisher yet;
   cancel that run before starting bootstrap if it is waiting for review.
2. Create a short-lived npm granular access token with publish access only
   to the required scope/packages: choose **Read and write (publish and stage)**
   and enable **Bypass two-factor authentication** for this noninteractive
   publication. Use the shortest practical expiration and no organization
   administration permissions. See [npm token configuration](https://docs.npmjs.com/creating-and-viewing-access-tokens/).
   Store it as `NPM_BOOTSTRAP_TOKEN` in the protected
   `npm-publish` GitHub environment. Never paste it into workflow inputs,
   source files, issues or logs.
3. Run **Publish to npm** manually from the verified release tag, set
   `dry_run=false` and `bootstrap=true`, then review and approve the GitHub
   environment deployment. The temporary credential is supplied only to the
   final publishing step; installation, builds and tests do not receive it.
   Every package is published with provenance.
4. Verify the registry versions and provenance, revoke the temporary npm
   token and delete the GitHub environment secret. Configure trusted publishers
   when the next OIDC release is ready, so their first successful publish falls
   within npm's two-day setup window. A retry that skips already published
   versions does not complete that first publish. Leave `bootstrap=false` for
   subsequent releases.

The workflow has no automatic token fallback: bootstrap must be selected
explicitly. Ordinary tag pushes and dry runs do not receive the credential.
`--provenance` cannot work from an ordinary local shell; see
[npm provenance requirements](https://docs.npmjs.com/generating-provenance-statements/).

## Adding a package

A new package name (for example `@hivemagnus/magnus` in 1.1.0) has no trusted
publisher yet, so the release that introduces it uses the bootstrap
procedure above: one bootstrap run publishes every package of that version
with the temporary token. Afterwards, configure the trusted publisher for the
new name as well. Later releases use OIDC again.

## Workspaces that are not published

Two workspaces never reach npm, so a release needs no new package name and no
bootstrap for them. `scripts/publish-packages.mjs` lists them, and requires them
to be private and on the release version.

- **`@hivemagnus/magnus-oathweave`** travels inside the tarballs of the packages
  that use it, through `bundleDependencies`. `npm pack` in a workspace omits a
  dependency hoisted to the repository root without saying so, so each consumer's
  build links the package into its own `node_modules`. `npm run check:packs` fails
  if a tarball lacks it. It declares `@hivemagnus/hive-common`, `jose` and `zod`
  as peers, which its consumers depend on directly, because npm would pack regular
  dependencies of a linked package at paths outside the tarball.
- **`@hivemagnus/magnus-fleet-gateway`** ships as the image
  `ghcr.io/cheftaco/magnus-fleet-gateway`.

## Container images

After the npm packages are published, the `images` job builds
`ghcr.io/cheftaco/magnus-server`, `magnus-fleet-gateway`, `magnus-ui` and `magnus-agent` from
`npm pack` tarballs that each Dockerfile packs from the tagged commit's source (the same
commit the npm packages were published from, not the published tarballs; the gateway is
packed but never published), for `linux/amd64` and `linux/arm64`, with provenance and
an SBOM. Each architecture is first built, run and scanned with Trivy; the pushed
multi-architecture image is then built again from the same source (every Dockerfile packs from
source, so these are new bytes) and pushed by digest only, with no tag. The job runs and scans exactly
that digest on both architectures, and only then points the release tags at it with
`docker buildx imagetools create` (the same bytes and attestations, no rebuild); a failed scan leaves
no tag on the image. It tags them `X.Y.Z`,
`X.Y` and `X`, never `latest`; a prerelease gets only its `X.Y.Z-<pre>` tag. It uses the
workflow's `GITHUB_TOKEN` (`packages: write`), with no extra secret.

- **First push:** GHCR creates the packages as private. Make each one public
  under the repository's **Packages** and link it to the repository. The
  `org.opencontainers.image.source` label links it on push.
- **Dry run:** a `dry_run` dispatch builds the images without pushing them.

### Privileged agent dependency lock

The agent tarball carries `packages/agent/npm-shrinkwrap.json`; it must match the package's
name, version and dependency declarations, and pin the complete graph with public registry URLs
and SHA-512 integrities. Regenerate and review this standalone lock for each agent release,
including the exact contracts package it consumes, then run `npm run lockfile:check`.
For a version-only release bump, the agent build refreshes the contracts entry from the locally
built contracts tarball, whose bytes the workflow publishes before the agent. This works before
the new contracts version exists on npm; commit the refreshed lock with the release. External
dependency changes require a deliberate lock regeneration and review.
Generate that graph from the agent's actual standalone manifest in a directory outside the
workspace. Do not copy root-only overrides into the temporary manifest: npm validates development
dependencies even when installing with `--omit=dev`, and those overrides do not ship with the agent.
A workspace lock with symlinks is not a substitute. Do not reuse a previous version's shrinkwrap
when bumping the release. Build and pack the agent, extract the archive into a disposable directory,
and verify `npm ci --omit=dev --ignore-scripts --registry=https://registry.npmjs.org/` there.
`npm run check:packs` automates this install using the actual agent tarball. Before publication it
redirects only the exact contracts tarball URL to loopback after checking its version and SHA-512
integrity; it preserves the package manifest and the rest of the locked graph. Both supported Node
CI jobs and the publication workflow run this gate through `npm run verify`.
Hive's controller refuses older unlocked tarballs; publish a new agent version and pin its tarball
integrity in a newly signed suite manifest. Existing published packages and images are immutable.

### Server and console dependency locks

`services/control-api/npm-shrinkwrap.json` and `apps/dashboard/npm-shrinkwrap.json` travel in
their tarballs. A published package's overrides and the workspace lock never reach a consumer,
so without them an npm install resolves every range again; in 3.1.5 that brought back the
`effect` release the server's override exists to avoid. With them, a registry install gets the
locked graph nested under the package, and the images build the same layout from the packed
tarballs with `scripts/shrinkwrap-install-lock.mjs` and `npm ci` (npm honours a dependency's
shrinkwrap only for registry installs, never for a local tarball).

- `npm run locks:generate` (network) regenerates both from the workspace lock, so they hold the
  versions CI tested, with each package's own overrides applied. Run it after any dependency or
  override change and review the diff.
- `npm run locks:refresh` (offline) is the release-bump step: it moves the package version and
  the sibling contracts and skills entries to the local packs (public registry URL, SHA-512 of
  the locally built tarball, as for the agent). Any other change makes it fail and ask for a
  regeneration.
- `npm run check:packs` runs `scripts/package-locks.mjs --check` (current, public URLs and
  integrities, every exact override honoured) and `scripts/check-packed-server.mjs`, which
  installs each packed tarball the way its image does and requires the server's installation
  report to find no difference.
- The bundled `@hivemagnus/magnus-oathweave` declares no dependencies or peers: inside a
  shrinkwrapped install npm treats a bundled package's peers as bundled and never fetches them.
- Both locks hold only the production graph: what the dependencies, optional dependencies and
  required peers reach. npm installs a dependency's whole shrinkwrap, so a development entry
  would land in every consumer's lock as `extraneous` and in its `npm audit` (3.2.0 shipped the
  console's eslint tooling that way). Generation drops them and `--check` refuses any. The agent
  lock is different: Hive runs `npm ci` at the root of the agent tarball, which needs the
  development entries too.

## Patched container runtime

Since 2.3.5 the server, fleet gateway, standalone console and container agent images run on a
pinned, maintained Node 26 runtime image (`RUNTIME_IMAGE` in each `Dockerfile`). The server carries matching PostgreSQL 18 `pg_dump` and
`pg_restore`; use that pair for recovery because older restore clients may reject
newer archive headers. Native Ardent 3 installs use packaged Node-API binaries
without lifecycle scripts or a C++ toolchain.

Every release image is built, executed as a non-root user and scanned on both supported architectures before publication, and the pushed digest is executed and scanned again before any tag points at it. HIGH/CRITICAL findings fail the gate even when no fix is available; raw reports remain attached to the workflow.
