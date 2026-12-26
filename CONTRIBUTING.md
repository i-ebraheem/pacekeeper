# Contributing to pacekeeper

Thanks for helping. This file covers setup, the day-to-day workflow, the
rules a change must follow, and how releases work. For how the code works,
read [docs/internals.md](docs/internals.md) first. New to the project? Open
`docs/onboarding/index.html` in a browser: it explains the code line by line.

## Requirements

- Node.js 22 or later (CI tests 22, 24 and 26). Development uses Node 24.
- npm (the repository uses `package-lock.json`; do not add other lockfiles).
- Optional: [Deno](https://deno.com) 2 and [Bun](https://bun.sh) to run their
  smoke tests locally. CI runs them for you.

## Setup

```sh
git clone https://github.com/i-ebraheem/pacekeeper.git
cd pacekeeper
npm ci
npm test
```

## Scripts

| Command                           | What it does                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `npm test`                        | Run every Vitest test once                                                                                     |
| `npm run test:coverage`           | Tests with coverage; fails below 95% lines/functions or 90% branches over `src`                                |
| `npm run typecheck`               | `tsc` on `src` (no Node types) and on tests, examples, scripts and configs                                     |
| `npm run lint`                    | ESLint (`typescript-eslint` strict, type-checked)                                                              |
| `npm run format` / `format:check` | Prettier write / check                                                                                         |
| `npm run build`                   | Build `dist/` with tsdown (ESM, CJS, declarations)                                                             |
| `npm run check:package`           | `publint --strict` and `attw` on the packed package                                                            |
| `npm run smoke`                   | Build, pack, install the tarball in a temp project, run ESM and CJS smoke scripts, typecheck a strict consumer |
| `npm run check:browser`           | Build, bundle for the browser, fail on Node-only code                                                          |

Before you push, run the same steps as CI:

```sh
npm run format:check && npm run lint && npm run typecheck && \
npm run test:coverage && npm run build && npm run check:package && \
npm run smoke && npm run check:browser
```

Useful while working:

```sh
npx vitest test/lane.queue.test.ts          # watch one file
npx vitest run -t "drop-oldest"             # run tests whose name matches
FC_SEED=1234 npx vitest run test/properties.test.ts   # replay a property failure
deno run scripts/smoke/deno.ts              # after npm run build
bun scripts/smoke/bun.mjs                   # after npm run build
```

## Project layout

```text
src/        library source; see docs/internals.md for each module
test/       unit, property and integration tests; test/helpers holds the harnesses
examples/   user-style examples, exercised by test/examples.test.ts
scripts/    smoke tests and the browser check
docs/       internals guide, the design document and the newcomer guide
```

## Rules for changes

### Behaviour

- **Keep the guarantees** in the README's "Guarantees" section and the
  invariants in [docs/internals.md §6](docs/internals.md#6-invariants). If a
  change needs to weaken one, discuss it in an issue first.
- **No runtime dependencies.** The package must stay dependency-free.
- **`src/` must run everywhere.** No `node:*` imports (ESLint blocks them), no
  `process`, `Buffer` or `console` (the browser check and `types: []` block
  them).
- **All time and timers go through the `Clock`** passed to the lane. Never
  call `Date.now()`, `performance.now()` or `setTimeout` directly in `src/`
  outside `clock.ts`.
- **Validation lives in `options.ts`.** New options and arguments get a rule
  and a message there, in the existing format.
- **Public API** is whatever `src/index.ts`, `src/fetch.ts` and
  `src/axios.ts` export, plus `src/types.ts`. Do not export internals; once
  exported they are API.

### Code style

- TypeScript strict mode, `exactOptionalPropertyTypes` and
  `noUncheckedIndexedAccess` are on. Handle `undefined` explicitly; avoid
  `!` and `as` unless there is no better way.
- Class state uses `#private` fields.
- Imports inside `src` use `.js` extensions (`import { Lane } from
'./lane.js'`).
- Prettier formats everything (single quotes, trailing commas, width 100). Do
  not hand-format.
- Comments explain **why**, not what. Public functions and options have a
  short doc comment.
- When disabling a lint rule is right, disable it for one line and give the
  reason in a comment.

### Tests

Every change needs tests. Tests use a `ManualClock`, not fake global timers:

```ts
import { makeLane, recorder } from './helpers/lane.js';

it('starts the second call one window later', async () => {
  const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
  const { starts, task } = recorder(clock);
  void lane.run(task('a'), undefined, 0);
  void lane.run(task('b'), undefined, 0);
  await clock.advance(1000);
  expect(starts).toEqual([
    { label: 'a', at: 0 },
    { label: 'b', at: 1000 },
  ]);
});
```

- Test lane behaviour with `makeLane` and pacer behaviour with `makePacer`
  (both in `test/helpers/`). Both record every event.
- Use `deferred()` to keep a call running and `flush()` to let microtasks
  finish without moving time.
- **Do not put `expect` inside a pacer event listener.** The pacer catches
  listener errors and emits them as `error` events, so the test would pass.
  Record what you see and assert afterwards.
- If you change scheduling (`#pump`, `#reschedule`, pauses, eviction), run
  the property tests with several seeds:

  ```sh
  for s in $(seq 1 20); do FC_SEED=$s npx vitest run test/properties.test.ts; done
  ```

  When you add an invariant, check it can fail by breaking the code on
  purpose.

- Bug fixes start with a test that fails without the fix.

### Documentation

- User-visible changes update the [README](README.md) and add a line under
  `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) (Added / Changed / Fixed /
  Removed).
- Changes to internals update [docs/internals.md](docs/internals.md) in the
  same pull request.
- Changes to code the newcomer guide explains update its notes in the same pull
  request; see [docs/onboarding](docs/onboarding/README.md).
- Error messages are tested word for word; changing one is a visible change.

## Commits and pull requests

- One logical change per commit, in an order where every commit builds and
  passes its tests.
- Messages follow [Conventional Commits](https://www.conventionalcommits.org):
  `feat:`, `fix:`, `test:`, `docs:`, `build:`, `ci:`, `chore:`, `refactor:`.
  Example: `fix: emit resumed before evicting a lane whose pause just ended`.
  Explain in the body why the change is needed when it isn't obvious.
- Open pull requests against `main`. CI must pass on Node 22, 24 and 26, plus
  the Deno and Bun smoke jobs.
- Describe what changed, why, and how you tested it. Link the issue if there
  is one.

## Versioning

The package follows [Semantic Versioning](https://semver.org). Before 1.0,
breaking changes go in minor versions and are listed in the CHANGELOG under
**Changed** or **Removed**. Behaviour covered by the README's guarantees,
option names and defaults, event names and payloads, error classes, codes
and messages all count as public.

## Releasing (maintainers)

Releases are staged from CI with npm trusted publishing and provenance, and
a maintainer approves them with 2FA. The trusted publisher on npmjs.com
(this repository, `release.yml`) is allowed to stage only, never to publish
directly.

1. Make sure `main` is green.
2. Move the `## [Unreleased]` entries in `CHANGELOG.md` under a new
   `## [x.y.z] - YYYY-MM-DD` heading and update the links at the bottom.
3. Bump the version without tagging: `npm version x.y.z --no-git-tag-version`.
4. Commit: `chore: release x.y.z`.
5. Tag and push: `git tag vx.y.z && git push origin main vx.y.z`.
6. `.github/workflows/release.yml` checks that the tag matches
   `package.json`, runs every check, and runs `npm stage publish`. If the
   version is already on npm (a re-run, or a moved tag), it skips that step
   and still passes.
7. Approve the staged version on npmjs.com (**Staged Packages** tab →
   **Approve**) or with `npm stage approve <stage-id>` (find the id with
   `npm stage list @iebraheem/pacekeeper`). Approval asks for 2FA. The
   version is public only after approval.

The first release of a new package name must be published by hand
(`npm publish --provenance=false`), because a trusted publisher can only be
configured for a package that already exists on npm. After that, add this
repository and `release.yml` as the package's trusted publisher on npmjs.com,
with only "npm stage publish" allowed. A new trusted publisher configuration
expires unless a release from CI succeeds within 2 days.

## Reporting bugs

Open an issue with the pacekeeper and runtime versions, the options you
used, a minimal script that shows the problem, and what you expected. For
timing bugs, the output of `stats()` and the events (`pacer.on(...)`) around
the problem helps most.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
