=== test/helpers/deferred.ts
title: Promises on a leash
summary: Two small helpers for tests. One makes a promise that finishes when the test says so. The other waits until everything pending has run.
@ export interface Deferred
# A promise you control
Normally the code inside a promise decides when it finishes. Here the test holds the two switches. That way it can keep a call "running" as long as it wants.
@ /** Resolves after
# Let everything settle
> setImmediate :: Runs after all waiting microtasks, so every pending `then` is done.

=== test/helpers/manual-clock.ts
title: A clock you move by hand
summary: Implements the same `Clock` as the real one, but time stands still until a test calls `advance`. A test about one hour takes no time at all.
@ import {
# A stored timer
It remembers when to ring, what to call, and whether it would keep Node alive.
@ /** A clock that only
# Starting state
The stopwatch begins at 0 and the calendar at 1 January 2026, so every run is identical.
@ now(): number
# The four clock functions
The same shape as `src/clock.ts`. Timers go into a map instead of the real system.
@ /** Move time forward
# Move time
Find the next timer that is due, jump to its time, run it, let everything settle, and repeat.
why: Running timers one by one in time order copies what really happens. Jumping straight to the end would hide bugs.
@ * Move time forward without
# Pretend the program is busy
Time passes, but nothing runs. This is what happens when some code works for a long time without a break.
@ pendingTimers
# Questions for tests
Used to prove that nothing is left behind, and that an idle pacer would not keep a program alive.

=== test/helpers/lane.ts
title: A lane in a test bench
summary: Builds one lane with a manual clock and writes down every event with its time.
@ import {
# What the test gets back
The lane, its clock, the list of events, and whether it asked to be removed.
@ export function makeLane
# Build it
Uses the real options check, so tests start from the same settings as production.
> onEvent?.(logged, lane) :: Some tests use this to call back into the lane in the middle of its work.
@ /** Start times
# Write down when functions ran
Gives you functions that note their own start time. Most pacing tests compare that list.

=== test/helpers/pacer.ts
title: A pacer in a test bench
summary: The same idea one level up: a complete pacer on a manual clock with every event recorded.
@ import {
# Build and record
It subscribes to all eight events. If you add an event, add it here too.

=== test/window.test.ts
title: Tests: the start window
summary: The smallest and clearest tests. Read these first to see the half-open rule and the ring in action.
tests: auto
=== test/queue.test.ts
title: Tests: the waiting line
summary: Order, removal from every position, and the sorted list of priorities.
tests: auto
=== test/emitter.test.ts
title: Tests: announcements
summary: Mostly about listeners that throw, because that is where an emitter can hurt the rest of the program.
tests: auto
=== test/errors.test.ts
title: Tests: errors
summary: Checks codes, names and messages, and that an error from a second copy of the module is still recognised.
tests: auto
=== test/clock.test.ts
title: Tests: the real clock
summary: One of the few files that uses real time. It also pretends to be a browser and an old Deno.
tests: auto
=== test/detect.test.ts
title: Tests: reading headers
summary: A long list of good and bad header values. When you wonder what the parser accepts, look here.
tests: auto
=== test/options.test.ts
title: Tests: the doorman
summary: One case for every rule in `options.ts`, including the exact words in the messages.
tests: auto
=== test/lane.start-limit.test.ts
title: Tests: pacing
summary: The main promise of the library. "Regression" marks a bug that happened once in an older implementation and must not come back.
tests: auto
=== test/lane.reentrancy.test.ts
title: Tests: listeners that call back
summary: A listener can do anything in the middle of the lane's work: cancel, clear, pause, close. Most of these tests were real bugs once.
tests: auto
=== test/lane.concurrency.test.ts
title: Tests: running together
summary: Shows that the start limit and the running limit work side by side.
tests: auto
=== test/lane.queue.test.ts
title: Tests: cancel, overflow, priority
summary: What happens to calls while they wait.
tests: auto
=== test/lane.detection.test.ts
title: Tests: pauses from the server
summary: Retry-After, quota, fallback and caps, and detectors that are broken.
tests: auto
=== test/lane.lifecycle.test.ts
title: Tests: pause, clear, close
summary: Everything a person can do to a lane by hand.
tests: auto
=== test/lane.timeout.test.ts
title: Tests: timeouts
summary: A timeout asks a call to stop. These tests show that the call may ignore it.
tests: auto
=== test/lane.stats.test.ts
title: Tests: the snapshot
summary: One check for each number in `stats()`.
tests: auto
=== test/eviction.test.ts
title: Tests: forgetting keys
summary: Proves that a removed and recreated key can never be used to break the limit.
tests: auto
=== test/pacer.test.ts
title: Tests: the whole pacer
summary: Many keys, wrapped functions, shutdown and bad input, seen from the outside like a user would.
tests: auto
=== test/fetch.test.ts
title: Tests: the fetch detector
summary: Uses real `Response` objects.
tests: auto
=== test/axios.test.ts
title: Tests: the axios detector
summary: Uses real axios errors and headers.
tests: auto
=== test/examples.test.ts
title: Tests: the examples
summary: Starts a small web server that answers 429 once, and runs both example files against it in real time.
tests: auto
=== test/properties.test.ts
title: The robot tester
summary: The strongest test. It invents 400 random programs of calls, cancels and pauses, and checks the promises of the library after every step. Half of them also have listeners that misbehave. Read it last.
@ import fc
# The moves
A random program is a list of steps: start a call, cancel, pause, clear, or let time pass.
> blockMs: number :: The caller keeps the program busy after `run()`, so nothing else can happen for a while.
@ /** What a listener
# Listeners that interfere
A reaction says: when event number 7 arrives, do this. It can be any move, even closing the pacer.
why: Listeners run in the middle of the lane's work. Many bugs hide there, and nobody would think of all the combinations by hand.
@ const keyArb
# How to invent a call
An "arbitrary" tells fast-check how to make random values.
> ending: :: Calls can succeed, fail, throw or be refused by the server.
@ const actionArbs
# How to invent the other moves
A higher `weight` means it is chosen more often. Calls are chosen most.
@ const configArb
# How to invent settings
Small numbers on purpose. Limits are reached more often, so bugs show up sooner.
@ interface Limited
# A pretend server
A result with `limited: true` plays the role of a 429.
@ interface Submitted
# What we remember about each call
Enough to check later that it ran at most once and got its own answer.
@ async function runProgram
# Set up one program
A pacer on a manual clock, and room to write down everything that happens.
> const violations :: The pacer catches errors inside listeners. A failed check there would vanish, so problems are collected and checked at the end.
@ pacer.on('paused'
# Watch for broken promises
Too many running, a start during a pause, a start after closing, `idle` too early: each one is written down.
@ const act =
# Play a call
Each call notes when it really began, then ends the way the step says.
@ promise.then(
# Play the other moves
After a signal is used up it is replaced, because it can be aborted only once.
@ // Registered last
# Let listeners interfere
Count the events and do what the reactions say.
@ const checkAfterStep
# After every step
Not too many running or waiting, and **no idle gap**: if calls wait although nothing blocks them, the window must be full.
@ for (const step of steps)
# Check the big promises
Close the pacer at the end. Every call was answered exactly once, with its own result, and no timer is left.
@ // No window of
# Check the limit itself
For every start, count the starts in the window that begins there. Then check that equal priorities kept their order.
@ const seed
# Run it 400 times
When a program fails, fast-check makes it as short as possible and prints a seed. Set `FC_SEED` to that number to replay it.
? Why are failed checks inside listeners collected in a list?
* The pacer catches errors from listeners
- Lists are faster
- Vitest does not support listeners
because: The emitter protects the pacer from bad listeners, and so it would also hide a failed check.

=== examples/fetch.ts
title: Example with fetch
summary: Twenty requests, at most five per 200 ms, with a pause when the server asks. A good file to copy from.
@ // Pace 20
# What it returns
The result has the times and statuses, so a test can check them.
@ export async function main
# Set up and listen
Settings, a detector, and two listeners that note what happened.
@ const host
# Send the requests
All twenty are created at once. The pacer decides when each one really starts.
> fetch(`${baseUrl} :: The function returns the Response itself, so the detector can see its status.
> signal: signal ?? null :: Passing the signal on makes cancelling and timeouts work.
@ await pacer.dispose()
# Close
Wait for everything to end, then return the notes.

=== examples/axios.ts
title: Example with axios
summary: The same program with axios. Compare the two files to see the only real difference: how a 429 arrives.
@ // The same as
# Set up
Same settings, other detector.
@ const host
# Send the requests
> (error: unknown) => :: axios throws on a 429, so the status is read from the error.

=== package.json
title: The identity card
summary: Name, version, what is published, and the commands you will use every day.
@ {
# Who it is
> "version" :: The release tag must match this number.
@ "type": "module"
# Which file for whom
Users can load the package with `import` or with `require`. Each gets its own build and its own types.
> "sideEffects": false :: Tells bundlers they may leave out parts that are not used.
> "./fetch" :: A second front door: `@iebraheem/pacekeeper/fetch`.
@ "main"
# What gets published
> "files": [ :: Only the built `dist` folder goes to npm.
> "provenance": true :: npm shows which GitHub build made the package.
@ "scripts"
# Your daily commands
`npm test`, `npm run lint`, `npm run typecheck` and `npm run build` are the ones you need most.
@ "devDependencies"
# Tools for us, not for users
There is no `dependencies` section. Installing this package brings nothing else with it.

=== tsconfig.base.json
title: Strictness for everyone
summary: Shared TypeScript settings. They are strict on purpose, so mistakes are found before the program runs.
@ {
# The switches
> noUncheckedIndexedAccess :: Reading `list[5]` may give `undefined`, and TypeScript makes you handle it.
> verbatimModuleSyntax :: Types must be imported with `import type`.
> "noEmit": true :: TypeScript only checks. Another tool builds.

=== tsconfig.json
title: Rules for src
summary: Covers only the library itself.
@ {
# No Node allowed
> "types": [] :: Node's own names are unknown here, so using one is an error. The library must also run in browsers.

=== tsconfig.test.json
title: Rules for everything else
summary: Covers tests, examples and scripts, where Node is allowed.
@ {
# Pretend to be a user
> "paths" :: Examples import the package by its real name, but get the local source.

=== tsdown.config.ts
title: The build
summary: Turns the TypeScript in `src` into the JavaScript in `dist`, once for `import` and once for `require`.
@ import {
# What to build
> entry: :: One output per front door.
> dts: true :: Also write the type files.
@ outExtensions
# File names and one fix
`.cjs` for `require`, `.js` for `import`. The `banner` adds a line that some TypeScript users need. The comment explains which ones.

=== vitest.config.ts
title: The test runner
summary: Tells Vitest where the tests are and how much of the code they must reach.
@ import {
# Names and thresholds
> alias: :: The package name points at `src`, as in the TypeScript settings.
> thresholds: :: The coverage run fails below these percentages.

=== eslint.config.js
title: The style police
summary: Finds suspicious code. It runs the strictest rules that use type information.
@ import js
# The basic rules
The strict set, with help from TypeScript's knowledge of types. JavaScript files have no types, so the rules that need types are off for them.
> strictTypeChecked :: The strictest ready-made set.
@ // Plain JS scripts
# Exceptions and one important ban
Scripts may use a few names that exist in every runtime, such as `console`.
> no-restricted-imports :: Nothing in `src` may import from Node.

=== scripts/smoke/check.mjs
title: One tiny real test
summary: Three calls, two allowed per 50 ms. Used by all the scripts in this folder.
@ // Shared smoke
# Run and compare
The third call must be late. If it is not, something is wrong with the built package.

=== scripts/smoke/run.mjs
title: Try it like a stranger
summary: Packs the package, installs it in an empty folder, and uses it there. It finds mistakes in packaging that normal tests cannot see.
@ // Pack the
# A clean folder
`mkdtempSync` makes a new temporary folder with a random name.
@ try {
# Pack, install, run
Exactly what a user does, with both `import` and `require`.
@ // Typecheck
# Check the types too
Compiles a small program with very strict settings against the installed package.
> finally :: The folder is deleted even when something failed.

=== scripts/smoke/esm.mjs
title: Loaded with import
summary: Loads the installed package the modern way.
@ import {
# Load and check
All three front doors must open.

=== scripts/smoke/cjs.cjs
title: Loaded with require
summary: Loads the installed package the older way.
@ const {
# Load and check
> import('./check.mjs') :: An old-style file can still load a modern one like this.

=== scripts/smoke/consumer.ts
title: A user's code, only checked
summary: This program never runs. It must only compile, which proves the published types are right.
@ // Typechecked
# Options that may be undefined
Checks that optional settings accept `undefined`.
@ export async function consumer
# Use the whole API once
Touches `run`, `wrap`, `dispose` and the error check.

=== scripts/smoke/deno.ts
title: The same in Deno
summary: Runs the check in Deno, another JavaScript program like Node.
@ // Run with
# Load and check
It uses the local `dist` folder.

=== scripts/smoke/bun.mjs
title: The same in Bun
summary: Runs the check in Bun, a third one.
@ // Run with
# Load and check
It uses the local `dist` folder.

=== scripts/check-browser.mjs
title: Does it fit in a browser?
summary: Bundles the built files for a browser and searches the result for anything that only Node has.
@ // Bundle the
# Bundle in memory
> write: false :: The result is only inspected, not saved.
> minify: true :: Removes comments, so a word in a comment is not a false alarm.
@ const problems
# Search and report
Looks for Node imports and for the names `process` and `Buffer`.
@ // Minifying shortens
# Do the errors keep their names?
Bundle the error classes the way a website would, run the result, and compare the names.
learn: A `data:` address holds the whole file inside the address itself, so nothing has to be saved.

=== .github/workflows/ci.yml
title: The robot that checks every push
summary: GitHub runs this file for every push to `main` and every pull request.
@ name: CI
# When and with what rights
> contents: read :: It may read the code but change nothing.
@ jobs:
# All checks, on three Node versions
The same commands you can run yourself. The built files are saved for the next jobs.
@ deno:
# Deno and Bun
They test the exact files that the first job built.
> needs: test :: Waits until the first job has passed.

=== .github/workflows/release.yml
title: From tag to npm
summary: Runs when a version tag such as `v0.3.0` is pushed. It repeats every check and then hands the package to npm.
@ name: Release
# Started by a tag
> id-token: write :: Lets npm verify that this really is our GitHub project. No password is stored.
@ jobs:
# Prepare and compare versions
Stops if the tag and `package.json` disagree.
@ - run: npm ci
# Check everything again
A release never skips the checks.
@ # Re-running
# Publish, but only once
If this version is already on npm, skip the last step. Otherwise it is **staged**: a person still has to approve it on npm.

=== .gitignore
title: What Git must not keep
summary: Folders that can be created again, and private files.
@ # dependencies
# The list
> .env :: Often holds passwords, so it must never be committed.

=== .editorconfig
title: Same spaces for everyone
summary: Most editors read this file and set themselves up.
@ root = true
# The rules
Two spaces, and a line break at the end of each file.

=== .prettierrc.json
title: Automatic formatting
summary: Settings for Prettier, which formats the code so nobody has to discuss it.
@ {
# Three choices
Single quotes, a comma after the last item, and lines up to 100 characters.

=== .prettierignore
title: What not to format
summary: Files that are generated or written for reading.
@ dist
# The list
Prettier leaves these alone.
