# Contributing to PrintBench

Thanks for taking an interest. This file covers the things that are specific to
this repository — the general advice about being nice and writing clear commit
messages applies here too, but you already know it.

## Getting set up

```bash
npm ci
cp .env.example .env
npm run db:up        # Postgres 18 on port 5433
npm run db:migrate
npm run dev          # web on :3000, worker alongside
```

`npm run dev:web` and `npm run dev:worker` start one process each, and
`npm run db:down` stops the database container (its data volume is kept).

Use Node 24 (see `.nvmrc`), the version CI tests, and Docker for the database.
The package engine declares Node 22 as the minimum, but CI currently verifies
Node 24 only. The Docker image runs Node 26 (`docker/Dockerfile`): CI's `docker`
job builds it, but the test suites do not run on it.

## Running the checks

Start and migrate the development database, then run the standard local checks:

```bash
npm run db:up
npm run db:migrate
npm run check
```

`npm run check` runs formatting, lint, typechecking, release preparation tests
and the application test suite, in that order.
You can also run each check separately:

```bash
npm run format:check
npm run lint
npm run typecheck
npm run test:release
npm test
```

CI runs release preparation tests, applies migrations, runs formatting, lint,
typechecking and the unit and integration suites, builds the web app, and runs
`verify:smoke` against the production web server and real worker. The smoke
suite includes the existing `verify:phase1` authentication checks. A separate
CI job builds the Docker image. The local `check` command does not start a server or build images.
For changes affecting builds, also run `npm run build`.

### What each test is for

Read [docs/testing.md](docs/testing.md) before adding, changing or deleting a
test. Each test stands behind a scenario in
`tests/scenarios/catalogue.json`, a bug, or a module contract, and says which at
the top of its file.

```bash
npm run test:map                            # the rules, and coverage by scenario
npm run test:guard -- --base origin/main    # what your branch loosens or removes
```

`test:map` grades each scenario by the strongest test behind it: `acceptance` (a
browser drives the running app), `integration` (real Postgres), `unit`, `mocked`
(a file that uses `vi.mock`), or none. The grade is per file, so it is an upper
bound on what is really covered. Both commands run in CI.

### Unit and integration tests

```bash
npm run test:unit          # no Postgres required
npm run test:integration   # database-backed tests only
npm test                  # both kinds of test
npm run test:watch        # both kinds, in watch mode
```

`npm test`, `npm run test:integration`, `npm run test:watch` and `npm run check`
require `DATABASE_URL`. They load `.env` when present and fail at startup with
setup instructions if the variable is missing or blank. Copy `.env.example` to
`.env`, start the development database and apply migrations first. A git
worktree does not inherit `.env` from the main checkout.

Use a disposable development/test database: integration fixtures write data,
and some tests clear shared tables. Never point these commands at production.

Database suites use Vitest's `integration` tag, including in files that also
contain pure tests. The unit command excludes that tag and the integration
command selects it. Skipped tests in these filtered runs are expected; the full
`npm test` run should execute both sets. Unit runs do not load `.env` or connect
to Postgres, even when `DATABASE_URL` is already set.

When adding a database suite, tag it explicitly:

```ts
describe('database behaviour', { tags: ['integration'] }, () => {
  // Create connections and fixtures in beforeAll, not during collection.
})
```

CI runs unit and integration tests as separate steps against its migrated
Postgres service so each result is visible.

### Browser smoke tests

After building the web app, run the browser smoke suite against an empty,
migrated test database:

```bash
npx playwright install chromium
npm run build -w @pb/web
DATABASE_URL=postgres://printbench:printbench@localhost:5433/printbench npm run verify:smoke
```

Use a disposable Postgres database. The suite refuses a database containing
users or libraries before starting the worker. Ports 3000 and 3001 must be free;
it starts and stops its own production web server and worker and uses a shared
temporary directory for library files, uploads and previews. It does not reuse
an existing app server. Both app processes use a fixed test-only auth secret.

The browser clicks the real scan and upload controls; the verifier never starts
a job queue or mints its own upload ticket. It waits for the worker to finish,
checks the model pages and thumbnail delivery, and tests permission revocation
on an already-open admin page. It also reruns the phase 1 authentication checks.
Generated account and library rows are removed in `finally`; temporary files
are removed during teardown. Force-killed runs may leave fixtures, so discard
the test database before another run.

CI installs Chromium and runs this suite after the unit/integration tests and
web build. Failure screenshots are kept as a `smoke-failures` Actions artifact
for seven days. `npm run check` does not launch the browser suite.

### Documentation screenshots

`npm run screenshots` starts the production web build and a worker, scans a copy
of `demo-library`, adds sample collections, prints and queue entries, and writes
images to `docs-screenshots/` under the paths the docs site uses. It needs the
same things as the smoke suite: an empty, migrated database, a web build, and
ports 3000 and 3001 free. Use a fresh database for every run.

```bash
npm run build -w @pb/web
DATABASE_URL=postgres://... npm run screenshots
```

Pass `-- --out <dir>` to write somewhere else. To cover another screen, add it
to `scripts/screenshots/shots.ts`, and any data it needs to `seed.ts` or
`fixtures.ts`. Two runs of the same code can differ in a
few anti-aliased pixels, which the comparison ignores.

On a pull request that touches the app, the `Screenshots` workflow captures both
the base branch and the change, and comments with the screens that differ. The
before and after images are attached to the run as `screenshot-changes`, and
every screen as the change renders it as `screenshots`. It does
not block merging. To compare two captures yourself:

```bash
npx tsx scripts/screenshots/compare.mts <before> <after> <report>
```

After a release, the `Docs screenshots` workflow captures the released code and
opens a pull request on `printbench-docs` with the images that differ from the
ones there. It can also be run by hand from the Actions tab. It needs a GitHub
App installed on `printbench-docs` only, with read and write access to contents
and pull requests: its client ID goes in the `DOCS_APP_CLIENT_ID` repository
variable and a private key in the `DOCS_APP_PRIVATE_KEY` secret. Until the
variable is set, the workflow captures and compares but opens nothing.

### The verify scripts

These drive a running dev server end to end, creating throwaway accounts and
cleaning up after themselves. The phase scripts beyond phase 1 are not part of
CI; the browser smoke suite covers selected scan, upload and permission flows.
Use the phase scripts to check changes to their individual surfaces:

```bash
npm run dev          # in another terminal, for everything past phase 1
npm run verify:phase1   # auth and role guards
npm run verify:phase2   # scan pipeline and safety guards
npm run verify:phase2:ui  # a real scan on the dev server's queue, then the pages it renders
npm run verify:phase3   # mesh parsing, rendering and serving
npm run verify:phase4   # downloads, HTTP Range and ZIP archives
npm run verify:phase5   # search, facets and the command palette
npm run verify:phase6   # uploads, editing and the restore drill
npm run verify:phase7   # print history, slicer links and a stubbed printer
npm run verify:phase8   # health, settings, schedules, sharing and prune
npm run verify:phase9   # print queue, roles and auto-linking
npx tsx scripts/verify-model-imports.mts  # a resumable upload's metadata, thumbnail, search and sidecar
```

`npm run verify:s3` checks the S3 backend against a real bucket. Start the local
one with `docker compose -f docker-compose.dev.yml --profile s3 up -d` first;
[docs/s3-storage.md](https://github.com/PrintBench/printbench/blob/main/docs/s3-storage.md#verifying-a-bucket-works) has the details.

Several phase verification scripts start their own job queue. That means it can pass while
the same flow is broken in the browser, because the web process has a queue of
its own — if you are changing anything queue-shaped, check the UI too.

## How the code is laid out

```
apps/web                   Next.js — UI, auth, thin API layer and the REST API (/api/v1)
apps/worker                Plain Node — scanning, thumbnails, uploads, ZIP streaming, backups, webhooks
apps/clipper               The browser extension, an ordinary REST API client
packages/api               REST API contracts and the generated OpenAPI document
packages/db                Drizzle schema and migrations
packages/core              Domain logic: storage, grouping, search, policy, imports, webhooks
packages/mesh              STL/3MF/OBJ/PLY parsers and the thumbnail rasteriser
packages/jobs              pg-boss wrapper
packages/auth              better-auth wrapper, roles and API tokens
packages/filament-catalog  The bundled filament catalogue (see docs/filament-catalog.md)
packages/printer-catalog   The bundled printer catalogue (see docs/printer-catalog.md)
```

Changing a REST API contract means running `npm run api:openapi` and committing
the updated `docs/api/openapi.json`. The tests in
`packages/api/src/contracts.test.ts` fail when that file is out of date, or when
it would break clients of `docs/api/openapi.baseline.json`, the document the last
release promised.

Domain logic lives in the framework-free packages so that both processes can
import it and the web shell stays replaceable. **New domain logic belongs in
`packages/`, not in a route handler.** If a rule about what a library _is_ ends
up in `apps/web`, the worker cannot enforce it.

## Things worth knowing before you change them

- **The web tier never does heavy I/O.** Large downloads bypass Node entirely
  and multi-gigabyte work happens in the worker. A change that streams a big
  file through a Next.js route is a change in the wrong direction.
- **Renders are golden-image tested.** The rasteriser is deterministic on
  purpose, so identical input gives identical bytes on Windows and Linux. If a
  golden test fails, the render genuinely changed — do not refresh the fixture
  without understanding why.
- **Migrations are generated, not hand-written.** Use `npm run db:generate`
  after editing the schema, and commit what it produces.
- **`packages/db/src/schema/auth.ts` is reconciled against better-auth itself**,
  not its CLI, which lags. After upgrading better-auth run `npm run auth:schema`.
- **Scans refuse to destroy metadata.** The 20%-missing abort and the
  all-missing prune guard exist because an unmounted NAS looks exactly like a
  mass deletion. Please do not "simplify" them away.

## Commits and pull requests

- Keep a pull request to one subject. A drive-by fix in an unrelated file is
  genuinely welcome, just not in the same PR.
- Name branches `<type>/<slug>`, where type is `feat`, `fix`, `chore`, `docs`,
  `refactor`, `test`, `ci`, `perf` or `build` and the slug is lowercase words
  joined by hyphens (`fix/scan-abort-on-empty-mount`). The `branch-name` check
  enforces this for branches in this repository; forks are not checked.
- **Documentation is part of the change.** User-facing pages live in
  [printbench-docs](https://github.com/PrintBench/printbench-docs): update the
  pages that describe what you changed, including new settings and environment
  variables, in a companion PR, and name it under "Documentation impact" in the
  PR template (or say why none is needed). A new screen also needs an entry in
  `scripts/screenshots/shots.ts`.
- Explain **why** in the commit message. The codebase's comments are written
  that way and it is the convention worth keeping.
- Behaviour someone relies on comes with a test; not every change needs one.
  See [docs/testing.md](docs/testing.md).
- Formatting is Prettier's problem, not yours or a reviewer's: `npm run format`.

## Licensing of contributions

PrintBench is licensed under the [AGPL-3.0](LICENSE). By opening a pull request you agree that your
contribution is licensed under the same terms.

## Reporting bugs and security issues

Use [SUPPORT.md](SUPPORT.md) to choose between a bug report, feature request
and setup question. Maintainers can follow [the triage guide](docs/maintaining.md).
**Security vulnerabilities do not go in the issue tracker** — see
[SECURITY.md](SECURITY.md).

## Community conduct

Follow the [Code of Conduct](CODE_OF_CONDUCT.md) in issues, pull requests and
other project spaces. Report unacceptable behaviour privately to
[support@printbench.app](mailto:support@printbench.app).

## Releasing

Follow the [release checklist](docs/releasing.md) for versioning, authored notes,
prereleases and recovery. Releases validate the tagged commit with the same CI
workflow before publishing images or a GitHub release. `npm run release:check --
v<version>` checks release metadata locally without publishing.
