# Releasing PrintBench

Pushing a version tag is the action that publishes a release. Merging to `main`
does not publish anything. Prepare and finish one release at a time.

## Release command

Run `/printbench-release` in clients with skill slash commands or
`$printbench-release` in Codex. The [release skill](../.agents/skills/printbench-release/SKILL.md)
merges eligible `approved` PRs, skipping `do not merge` and `changes needed`,
then prepares the release from everything new on `main`. It also works when
you already merged the PRs. Append `already merged` to skip all merging or
`audit only` for a read-only report.

Stable releases include website news and a community draft for manual posting
to Discord `#announcements`. The agent never logs into Discord or sends the post.
Tagging requires separate authorization for the version and commit.

## Before tagging

1. On `main`, update the root `package.json` version and the matching root
   version in `package-lock.json`. `npm version <version> --no-git-tag-version`
   updates both without creating a tag. Then run `npm run api:openapi -- --release`:
   it stamps the version into `docs/api/openapi.json` and makes that document the
   baseline later changes are checked against. It refuses if anything since the
   last baseline would break an API client.
2. Write `docs/releases/v<version>.md`. Include highlights and a nonempty
   `## Upgrade notes` section covering migrations, backup/restore implications,
   environment changes and compatibility. Say explicitly if no action is needed.
3. Refresh the bundled filament catalogue with `npm run filaments:update` and
   land the result through a PR (see `docs/filament-catalog.md`). Paste the
   printed added/removed table into the PR, and mention the dataset version in
   the release note. `release:check` warns when the snapshot is over 30 days
   old; releasing with older data is allowed, for example when upstream is down.
   `npm run printers:update` does the same for the printer catalogue
   (`docs/printer-catalog.md`). It has no age check.
4. Update the companion documentation for changed behaviour, including migrations,
   backup/restore guidance and environment-variable reference changes. The app
   repository owns release notes, contributor setup/checks, invariants, security
   policy and this checklist; do not edit their generated docs-site copies.
   In a sibling `printbench-docs` checkout, run `npm ci`, `npm run docs:sync --
--source ../printbench` and `npm run docs:check -- --source ../printbench`.
   Review and commit the generated notes, navigation and shared guidance along
   with any handwritten page changes. Land app changes first, then the docs
   update: documentation CI compares against the app repository's `main`.
   The app release note is also the source for the GitHub release body.
5. With a migrated development/test database, run `npm run check`. Run relevant
   verification scripts and `npm run build` for changes affecting builds.
6. Run `npm run release:check -- v<version>`. This validates the version and notes,
   checks the bundled filament catalogue, and prints the primary GHCR tags
   without publishing. On a fork, set `GITHUB_REPOSITORY=owner/repository` to
   inspect that image name.
7. Commit the version, lockfile and notes together, land them on `main`, and wait
   for CI to pass. Review the release note as operator-facing documentation.

For example, once the prepared version is `0.7.0`:

```bash
git tag -a v0.7.0 -m "PrintBench v0.7.0"
git push origin v0.7.0
```

The tag must name the prepared commit. Do not move or reuse a published tag.

## What the workflow does

1. **Prepare:** validate the tag, matching package version and authored notes.
   Versions must be SemVer without build metadata (`+build`), which cannot be
   used directly as container tags.
2. **Verify:** call the same CI workflow as pull requests, from the tagged
   commit. This runs release-preparation tests, formatting, lint, typechecking,
   unit and integration tests, the web build, browser/worker smoke tests (including authentication checks)
   and the Docker build. Preparation and verification have read-only repository
   permissions.
3. **Publish** the application and nginx images to GHCR and Docker Hub. Each
   image is built once for Linux `amd64` and `arm64`, with BuildKit provenance
   and SBOM attestations. The workflow also signs provenance for the primary
   GHCR images. Before creating the GitHub release, it checks that every tag in
   both registries resolves to the expected build digest and that each image
   includes both architectures. The release's `compose.yaml` pins the GHCR images
   to the exact version.
4. **Sync both Docker Hub listings** after a stable release. Each listing uses
   the tagged README. The app's short description comes from the GitHub repository
   description, and the nginx listing uses the proxy image's description.
5. **Refresh the Bruno collection** in parallel with the listing jobs after
   stable publication. See [Bruno collection](#bruno-collection).

Keep both images public in both registries for anonymous pulls. GHCR uses the
repository's GitHub Actions token. Docker Hub uses the Actions secrets
`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` for both the push and listing sync.
The Docker Hub repositories default to `<username>/printbench` and
`<username>/printbench-nginx`. For an organization, set the Actions variable
`DOCKERHUB_NAMESPACE` to the organization name. The listing action requires a
personal access token with read, write and delete permissions and repository
admin access for organization repositories. See the
[listing action's inputs](https://github.com/peter-evans/dockerhub-description#action-inputs).

| Release                  | Container tags                | GitHub release           |
| ------------------------ | ----------------------------- | ------------------------ |
| Stable `v0.7.0`          | `0.7.0`, `0.7`, `0`, `latest` | Marked latest            |
| Prerelease `v0.7.0-rc.1` | `0.7.0-rc.1` only             | Prerelease; never latest |

Prereleases need a matching package version and their own note file. They do not
update stable rolling tags. Ship stable versions in increasing version order;
the workflow serialises release runs but does not compare against the previous
published version.

## Browser clipper release assets

`npm run build:clipper` creates the Chrome/Edge ZIP and unsigned Firefox package
in `apps/clipper/dist/`. Test the unpacked builds by loading `dist/chromium` in
Chrome or Edge and temporarily loading `dist/firefox/manifest.json` through
Firefox’s `about:debugging`. Firefox signing is only needed for distribution.

Tagged releases attach the Chrome/Edge ZIP. For stable tags the release workflow
also signs and attaches the Firefox XPI when `AMO_JWT_ISSUER` and
`AMO_JWT_SECRET` are configured as GitHub Actions secrets. Use a Mozilla Add-ons
maintainer account with access to the unlisted `clipper@printbench.app` add-on.
The first submission may require account or add-on setup in the Mozilla developer
hub. Provide the clipper privacy documentation and a way for reviewers to test
the extension. Prerelease builds use the base manifest version and can be loaded
temporarily in Firefox.

If signing credentials were unavailable during the run, build the exact stable
tag, submit `printbench-clipper-firefox-unsigned.zip` to Mozilla for unlisted
signing, download the signed XPI, then attach it to that GitHub release as
`printbench-clipper-firefox.xpi`. Keep a copy of the signed XPI if retrying a
partially published release. Mozilla accepts each add-on version only once.
See [Mozilla’s signing and distribution guide](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/).

## After publication

- After a stable release, verify the public Bruno collection. See
  [Bruno collection](#bruno-collection).
- Check that the workflow completed, the GitHub body matches the authored notes,
  and prerelease status is correct.
- Check both container architectures and record the published digests from the
  workflow output. Verify provenance with `gh attestation verify
oci://ghcr.io/printbench/printbench:<version> --repo PrintBench/printbench` and
  repeat for `printbench-nginx`.
- Smoke-test the released `compose.yaml` on a disposable instance with a fresh
  Docker configuration so the test exercises anonymous pulls. Follow the normal
  backup and upgrade guidance for real deployments.
- Review the `printbench-docs` pull request that the `Docs screenshots` workflow
  opens after a successful release with the screenshots that changed. If none
  appears, check that run: without the `DOCS_APP_CLIENT_ID` variable it captures
  and compares but opens nothing (see `docs/maintaining.md`, "Automation").

## Bruno collection

[printbench-bruno](https://github.com/PrintBench/printbench-bruno) is a public
[Bruno](https://www.usebruno.com) collection for the REST API. `scripts/bruno.mts`
generates it from `docs/api/openapi.json`, which comes from the route contracts
in `packages/api/src/contracts`. Descriptions and example bodies (`bodyExample`)
are changed there, not in the collection.

The **Refresh the Bruno collection** job runs after the GitHub release is
published and skips prereleases. It generates from the tagged commit, checks
`info.version` against the tag and pushes changes to `printbench-bruno` on
`main`, where Bruno users fetch them. It skips unchanged output and refuses to
push if the tag is no longer the latest stable release.

For setup or rotation, generate a dedicated Ed25519 SSH key pair without a
passphrase. Add the public key as a deploy key with write access on
`PrintBench/printbench-bruno` and store the private key as the
`BRUNO_DEPLOY_KEY` Actions secret on `PrintBench/printbench`.

Check the resulting commit against the release's API changes and confirm
`info.version` in `opencollection.yml` on `main`. To reproduce the update
manually, check out the latest published stable tag, run `npm ci` and
`npm run api:bruno -- --out ../printbench-bruno` with a clean sibling checkout
of the collection's current `main`. In that checkout, run `git add -A` and
review `git diff --cached` before committing and pushing any changes. The
generator replaces request folders, `opencollection.yml` and the example
environment, preserving the README and licence.

## Recovering from a failed run

- **Preparation or verification failed:** no image or GitHub release was
  published by that run. For a transient failure, rerun failed jobs. If source,
  version or notes need changing, commit a fix and use a fresh version/tag;
  rerunning a workflow uses the original tagged commit.
- **Image push, attestation or manifest verification failed:** publication can
  be partial. Inspect both registries and the logs before retrying. Rerun failed
  jobs for the same commit only before a newer stable release ships, because a
  retry can overwrite rolling tags and rebuild the pinned image with a different
  digest.
- **GitHub release creation failed after attestation succeeded:** the images are
  already published. If the release is absent, rerun the failed job from the same
  tag before publishing any newer stable release. If the release exists, check
  that its notes and pinned `compose.yaml` asset match the tag.
- **Bruno refresh failed:** the release is already public. Check the deploy key,
  the OpenAPI version and any concurrent changes on the collection branch.
  Rerun only the Bruno job while the tag is still the latest stable release.
  Use the manual steps above if the tagged generator needs a correction.
- **Docker Hub listing sync failed:** the images and GitHub release are already
  published. After correcting the listing credentials or permissions, rerun only
  the failed listing jobs while this is still the current stable release.
- **A completed release is faulty:** publish a new fixed version. Do not move the
  original tag or rerun an older completed release. Migrations are forward-only;
  operator rollback requires the appropriate database backup.

Workflow syntax can be checked locally with `actionlint
.github/workflows/ci.yml .github/workflows/release.yml`. The release preparation
tests run with `npm run test:release` and do not require a database or network.
