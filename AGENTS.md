# Instructions for coding agents

Read [CLAUDE.md](CLAUDE.md) first: it is the project guide for every agent, not
only Claude. Next.js work also needs `apps/web/AGENTS.md`, if it is present.

**Before adding, changing or deleting a test, read
[docs/testing.md](docs/testing.md).** In short:

- Name the scenario, bug or module contract the test stands behind. If there is
  none, ask, or write no test.
- Never skip, delete or weaken a test, or edit the test rules, to get your change
  through. Never add the `test-policy` label.

**User-facing changes include their docs.** Add new screens to
`scripts/screenshots/shots.ts`, update the written pages in `printbench-docs`,
and fill in "Documentation impact" on the PR. See "Documentation and
screenshots" in CLAUDE.md.

**Branch names are `<type>/<slug>`** (`fix/...`, `feat/...`, `chore/...`, `docs/...`,
`refactor/...`, `test/...`, `ci/...`, `perf/...`, `build/...`), lowercase and
hyphenated. Rename a branch you were started on before pushing it.

**Don't run tests after every small edit.** Implement a whole unit of work (a
screen, a feature slice) first, then test it in a loop: run the tests for what
changed, fix every failure, re-run only the failing files. Run whole suites
(`npm test`, `npm run check`) once, at the end. See "Test cadence" in CLAUDE.md.
