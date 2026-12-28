# PrintBench

Self-hosted web app for managing and finding 3D print files (STL, 3MF, OBJ, PLY). Postgres is the only
external dependency. npm-workspaces monorepo, TypeScript (strict), ESM, Node 24 (`.nvmrc`; engines says >=22).

Prefer explaining **why** in commit messages and comments; that is the repo convention.
Full contributor guide: `CONTRIBUTING.md`. Maintainer/branch policy: `docs/maintaining.md`.

## Architecture map

```
apps/web        Next.js (@pb/web) - UI, auth, thin API layer. app/ has (app), (auth), api, share routes;
                the public REST API is app/api/v1
apps/worker     Plain Node (@pb/worker) - scanning, thumbnails, uploads, ZIP streaming, backups, watcher,
                webhook delivery, Bambu Cloud monitor
apps/clipper    Browser extension (@pb/clipper) for Chrome/Edge/Firefox; an ordinary REST API client
packages/api    Public REST API contracts (zod), OpenAPI generation and breaking-change diff (@pb/api)
packages/db     Drizzle schema (src/schema/*) and generated migrations (@pb/db)
packages/core   Framework-free domain logic: storage, library, scan, search, policy, sidecar, import,
                webhooks, backup...
packages/mesh   STL/3MF/OBJ/PLY parsers and deterministic thumbnail rasteriser
packages/jobs   pg-boss queue wrapper
packages/auth   better-auth wrapper, roles and API tokens
packages/filament-catalog  Bundled Open Filament Database snapshot + normaliser (worker-only)
packages/printer-catalog   Bundled printer makes and models + normaliser
scripts/        verify-phase*.mts end-to-end checks, smoke (Playwright), screenshots, test-map, agent-guards,
                backup, release metadata, filament-catalog refresh
docs/           Contributor/operator notes, release notes (docs/releases), OpenAPI spec (docs/api)
docker/         Dockerfile, nginx, entrypoints (compose files live at the repo root)
reference/      AGPL material, gitignored: NEVER lint, import, build or ship it
```

Two processes (web + worker) share one Postgres. Domain rules live in `packages/` so both can enforce them.

## Commands

```bash
npm ci && cp .env.example .env     # first-time setup (set BETTER_AUTH_SECRET, see .env.example)
npm run db:up                      # dev Postgres 18 on :5433 (docker-compose.dev.yml)
npm run db:migrate                 # apply migrations
npm run dev                        # web on :3000 + worker, concurrently

npm run test:unit                  # no Postgres needed - the fast whole-suite checkpoint (see Test cadence)
npm test                           # unit + integration; needs DATABASE_URL and a migrated DB
npm run test:integration           # database-backed tests only
npm run test:map                   # test rules, and which real-world scenarios have a test behind them
npm run test:guard -- --base origin/main  # what this branch loosens, removes or lowers
npm run check                      # format:check, lint, typecheck, test:release, test (CI-equivalent minus build/smoke)
npm run build                      # run too when touching build-affecting code
npm run format                     # Prettier (no semicolons, single quotes, width 100)
npm run db:generate                # regenerate migration after editing the Drizzle schema
npm run api:openapi                # refresh docs/api/openapi.json after changing an API contract
npm run api:bruno -- --out <dir>   # write the Bruno collection (printbench-bruno repo) from that document
npm run build:clipper              # browser extension packages in apps/clipper/dist
npm run screenshots                # docs screenshots; needs a web build and an empty DB (CONTRIBUTING.md)
```

- `npm test`, `test:integration`, `test:watch` and `check` fail at startup without `DATABASE_URL`. A git
  worktree does **not** inherit `.env`; copy it in.
- Integration tests write to and clear shared tables: use a disposable dev DB, never production.
- Single test file: `npx vitest run path/to/file.test.ts` (add `--mode unit` to skip the DB requirement).
- Browser smoke: `npx playwright install chromium && npm run build -w @pb/web && npm run verify:smoke`
  against an empty migrated DB; needs ports 3000 and 3001 free. Not part of `npm run check`.
- `npm run verify:phaseN` scripts drive a running `npm run dev`; they are not in CI beyond phase 1.
  A passing script can still hide a broken UI flow because it runs its own job queue.

## Code standards

- **Before adding, changing or deleting a test, read `docs/testing.md`.** A test stands behind a scenario
  in `tests/scenarios/catalogue.json`, a bug or a listed module contract, and "no new test" is a valid
  answer. Never skip, delete or weaken a test, edit the test rules, or add the `test-policy` label to get
  a change through.
- Tests: Vitest, co-located `*.test.ts`, annotated at the top (`// @covers`, `// @bug`, `// @contract`).
  Any suite touching Postgres must be tagged:
  `describe('...', { tags: ['integration'] }, () => {...})`, with fixtures created in `beforeAll`.
- Unused bindings that are intentional are prefixed `_` (ESLint). Lint is deliberately not type-aware;
  `npm run typecheck` is the real compiler gate.
- Web alias `@/` points at `apps/web`.
- **New domain logic goes in `packages/`, not in a route handler.** If a rule about what a library _is_
  lives in `apps/web`, the worker cannot enforce it.
- **Next.js here is not the version you know.** Before writing web code, read the relevant guide in
  `node_modules/next/dist/docs/` (see `apps/web/AGENTS.md`, which Next writes on `npm run dev` or a
  build and git ignores).

## Invariants - do not "simplify" these away

- The web tier never does heavy I/O. Large downloads bypass Node (nginx X-Accel / S3 presigned URLs); multi-GB
  work belongs in the worker. Never stream a big file through a Next.js route.
- Renders are golden-image tested and deterministic on purpose. If a golden test fails the render really
  changed: understand why before refreshing the fixture.
- Migrations are generated (`npm run db:generate`), never hand-written; commit the output.
- `packages/db/src/schema/auth.ts` is reconciled against better-auth itself: run `npm run auth:schema` after
  upgrading better-auth.
- Scans refuse to destroy metadata (20%-missing abort, all-missing prune guard) because an unmounted NAS
  looks like a mass deletion. Existing libraries are mounted read-only by default.
- Search has two known traps (single-token filenames, trigram operator direction): read
  `docs/search-notes.md` before changing search.

## Documentation and screenshots

Part of any change to what a user sees or does, not a follow-up:

- **A new screen, dialog or state the docs will show needs an entry in `scripts/screenshots/shots.ts`**,
  with its sample data in `seed.ts` or `fixtures.ts`. A screen that is not listed is never captured, so
  nothing notices when its screenshot is missing or out of date.
- If you rename or move something a shot clicks or waits for, update the shot in the same change.
- **Written docs live in the `printbench-docs` repository** and nothing checks them against the app. Find
  the pages that describe what you changed, including new settings and environment variables, and update
  them in a companion PR. Name it, or say why none is needed, under "Documentation impact" in the PR.
- Changing `CONTRIBUTING.md` or another file the docs site copies means running `npm run docs:sync` there.

How to run the capture is in `CONTRIBUTING.md`.

## Test cadence - implement in batches, then test in a loop

Running tests after every small edit turns a multi-hour change into a much longer one. For any change
with more than one step:

1. **Plan the units first.** A unit is one coherent slice: a whole screen, one feature slice, one planned
   step. Write the list down before editing.
2. **Implement the whole unit without running tests.** Don't run tests between edits within it, not even
   `test:unit`. Typecheck or lint only if you are genuinely unsure an API call compiles.
3. **Then test that unit in a loop**: run the tests for what you changed
   (`npx vitest run --mode unit <files>` or `npx vitest related --run --mode unit <changed sources>`),
   fix _every_ failure that run showed, then re-run only the failing files. Repeat until green.
4. **Whole-suite checkpoint** once the units are done (or before committing / reporting back): prefix it
   with `PB_CHECKPOINT=1`, e.g. `PB_CHECKPOINT=1 npm run check`.

A small single fix is one unit: make it, test it, checkpoint. A hook (`scripts/agent-guards/bash-guard.mts`)
holds back whole-suite commands (`npm test`, `npm run check`, `test:*`, `verify:*`, bare `vitest` or
`playwright test`) without that prefix; it also enforces the branch names below. Use the prefix only at a
real checkpoint, not to get past the hook.

## Workflow

- `main` is protected: all changes go through a PR; required CI checks are `verify` and `docker`. Keep PRs to
  one subject, and keep CI job names stable (branch protection depends on them).
- **Branch names are `<type>/<slug>`**: type is `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`,
  `perf` or `build`; slug is lowercase words joined by hyphens, 60 characters at most in all
  (`fix/scan-abort-on-empty-mount`, `chore/bump-drizzle`). If your session starts on a branch named
  otherwise (`claude/...`, `codex/...`), rename it with `git branch -m` before the first push. The
  `branch-name` CI check applies the same rule to every PR from this repository.
- Releases follow `docs/releasing.md`; `npm run release:check -- v<version>` validates metadata locally.
- Never commit secrets or `.env`. Security issues are reported privately per `SECURITY.md`, not as issues.

## More detail

`docs/deployment.md`, `docs/s3-storage.md`, `docs/model-imports.md`, `docs/model-packages.md`,
`docs/worker-memory.md`, `docs/filament-catalog.md` (bundled offline filament data; refreshed per release),
`docs/printer-catalog.md` (bundled printer makes and models),
`docs/testing.md`, `docs/search-notes.md`. `docs/plans/public-rest-api.md` is the design record for the
REST API; the contract itself is `docs/api/openapi.json`, checked against `openapi.baseline.json`.
User-facing docs live at https://docs.printbench.app (the `printbench-docs` repo).
