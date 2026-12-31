# Pacekeeper internals

This document explains how the code works, module by module, for people
changing it. For how to set up, test and submit changes, see
[CONTRIBUTING.md](../CONTRIBUTING.md). For the public behaviour, see the
[README](../README.md). For why the library is shaped this way and which
alternatives were rejected, see the [design](designs/pacekeeper.md). Where
the design and the code disagree, the code and this document are current.

## Contents

1. [Vocabulary](#1-vocabulary)
2. [Repository map](#2-repository-map)
3. [Module layers](#3-module-layers)
4. [Life of a call](#4-life-of-a-call)
5. [Modules](#5-modules)
   - [clock.ts](#51-clockts-l0)
   - [errors.ts](#52-errorsts-l1)
   - [emitter.ts](#53-emitterts-l1)
   - [window.ts](#54-windowts-l1)
   - [queue.ts](#55-queuets-l1)
   - [detect.ts](#56-detectts-l1)
   - [options.ts](#57-optionsts-l1)
   - [types.ts](#58-typests-l1)
   - [lane.ts](#59-lanets-l2)
   - [pacer.ts](#510-pacerts-l3)
   - [index.ts, fetch.ts, axios.ts](#511-indexts-fetchts-axiosts-l4)
6. [Invariants](#6-invariants)
7. [Timers and process lifetime](#7-timers-and-process-lifetime)
8. [Build and packaging](#8-build-and-packaging)
9. [Tests](#9-tests)
10. [Pitfalls](#10-pitfalls)
11. [Recipes for common changes](#11-recipes-for-common-changes)

---

## 1. Vocabulary

| Term | Meaning |
| --- | --- |
| **key** | A string naming one paced destination, usually an API host. `pacer.run()` uses `''`. |
| **lane** | The internal state for one key (`Lane` in `lane.ts`): queue, start window, running calls, pauses, one timer. Users never see lanes. |
| **call** | One `run(fn)` invocation. Internally a `Call` record in `lane.ts`. |
| **start** | A lane *releases* a call (`#start`), and one microtask later its `fn` *begins* (`#begin`). The slot is taken on release and counts for `intervalMs` from the beginning. |
| **settle** | Resolving or rejecting the promise returned by `run()`. Happens exactly once per call. |
| **start window** | The starts of a lane that still count against `limit` (`StartWindow`). |
| **manual pause** | `pause({ forMs })`, stored as `manualUntil`. |
| **block** | A `Retry-After` pause, stored as `blockedUntil`. |
| **quota pause** | A pause until an exhausted quota resets, stored as `quotaUntil`. |
| **pump** | `Lane.#pump()`: start every call the limits allow, then arm the timer. |
| **eviction** | Removing an unused lane from the pacer's map. |
| **monotonic time** | `clock.now()` (`performance.now()`). Used for every scheduling decision. |
| **wall time** | `clock.wallNow()` (`Date.now()`). Used only to parse HTTP dates and to report pause ends to users. |

## 2. Repository map

```text
src/                     library source (no Node-only APIs allowed)
  clock.ts               time source and timers (L0)
  errors.ts              error classes and isPacekeeperError (L1)
  emitter.ts             typed event emitter (L1)
  window.ts              rolling start window, ring buffer (L1)
  queue.ts               priority queue of linked lists (L1)
  detect.ts              Outcome/Detector types, Retry-After parsing, header helpers (L1)
  options.ts             defaults and validation of every option and argument (L1)
  types.ts               public interfaces, no runtime code (L1)
  lane.ts                per-key state machine (L2)
  pacer.ts               Pacer, KeyHandle, lane registry, createPacer (L3)
  index.ts               main entry point (L4)
  fetch.ts               '@iebraheem/pacekeeper/fetch' entry point (L4)
  axios.ts               '@iebraheem/pacekeeper/axios' entry point (L4)
test/                    Vitest unit, property and integration tests
  helpers/               ManualClock, deferred/flush, lane and pacer harnesses
examples/                user-style examples, run by test/examples.test.ts
scripts/
  smoke/                 install-the-tarball and runtime smoke tests
  check-browser.mjs      browser bundle check
docs/
  designs/               the design document and the brief it came from
  internals.md           this file
.github/workflows/       ci.yml and release.yml
review/                  local design-review files; git-ignored, not part of the project
```

## 3. Module layers

Each layer imports only from layers below it. Keep it that way: it is what
lets each module be tested on its own.

```text
 L4  index.ts            fetch.ts   axios.ts
        |                    \         /
 L3  pacer.ts                 \       /
        |                      \     /
 L2  lane.ts                    \   /
        |                        \ /
 L1  window  queue  emitter  errors  options  types  detect
        |
 L0  clock.ts
```

- `types.ts` imports only types (from `detect.ts`).
- `fetch.ts` and `axios.ts` import only from `detect.ts`. They do not import
  the pacer, so importing a detector does not pull in the whole library.
- Nothing in `src/` may import `node:*` (enforced by ESLint), use `process`,
  `Buffer` or `console` (checked by `scripts/check-browser.mjs` and by
  `tsconfig.json`'s `types: []`).

## 4. Life of a call

`pacer.key('api').run(fn, { signal, priority })`:

1. **`Pacer.#run`** (`pacer.ts`) validates `fn` and options
   (`validateRunArgs`), checks the pacer is not disposed, and gets or creates
   the lane (`#laneFor`, which may call the user's `keys` resolver). Any
   failure becomes a rejected promise; `run()` never throws.
2. **`Lane.run`** (`lane.ts`) checks, in order: lane disposed →
   `DisposedError`; signal already aborted → `signal.reason`; no room →
   `QueueFullError` (or it drops another call to make room). None of these
   emit events.
3. The call is pushed on the priority queue, recorded in `#waiting`, attached
   to its signal, and `queued` is emitted. Then `#pump()` runs.
4. **`#pump`** starts calls from the front of the queue while: no pause is
   active, `inFlight < maxConcurrent`, and the start window has room.
5. **`#start`** reserves a slot in the window, adds the call to `#running`,
   emits `started`, and schedules **`#begin`** on a microtask. `#begin` turns
   the reserved slot into a start at the current time and calls
   `fn({ signal })`. `fn` therefore never runs inside `run()`, and a
   synchronous throw becomes a rejection.
6. When `fn` settles, **`#finish`** runs the detector (`#detect`), which may
   emit `remoteRateLimited` and set a block (emitting `paused`); then settles
   the caller's promise; then takes the call out of `#running`, emits `done`, resolves a
   pending `dispose()` if this was the last running call, and pumps again.
7. If the pump finds nothing queued and nothing running, it emits `idle` and
   resolves `onIdle()` waiters. Then **`#reschedule`** arms the lane's timer for
   the next useful moment (window slot, pause end, or eviction).

A queued call can also leave without running: abort, `drop-oldest`,
`clearQueue()` or `dispose()`. All four go through `#withdraw`, which rejects
the calls, and then `#reportWithdrawn`, which emits `done` with `runMs: null`.

## 5. Modules

### 5.1 `clock.ts` (L0)

```ts
interface Clock {
  now(): number;       // monotonic ms
  wallNow(): number;   // epoch ms
  setTimer(fn, ms, { ref }): TimerHandle;
  clearTimer(handle): void;
}
```

- `systemClock` uses `performance.now()`, `Date.now()` and `setTimeout`.
- **`clampDelay`** keeps delays in `0..MAX_TIMER_MS` (2³¹−1). Larger delays
  make runtimes fire at once (and Node prints `TimeoutOverflowWarning`).
  Clamping means a very long wait fires early; the lane then recomputes and
  re-arms, so the only cost is one extra wake-up every ~24.8 days. Negative
  values and `NaN` become 0.
- `{ ref: false }` calls `unref()` on the handle **only if it has one**
  (Node, Bun, recent Deno). For a numeric handle it calls `Deno.unrefTimer`
  when that exists (older Deno 2 releases); browsers return numbers and have
  nothing to unref.
- The clock is internal. Tests replace it through `createPacer(options,
  clock)` (see [pacer.ts](#510-pacerts-l3)).

**Rule:** all time reads and timers in `src/` go through the clock. Never call
`Date.now()`, `performance.now()` or `setTimeout` directly in L1–L3, or
`ManualClock` tests stop controlling time.

### 5.2 `errors.ts` (L1)

- `PacekeeperError extends Error` with a readonly `code` and a brand property
  under `Symbol.for('pacekeeper.error')`. Each subclass sets `name` to a fixed
  string, because bundlers shorten class names when they minify
  (`scripts/check-browser.mjs` checks this). The base class sets it from
  `new.target.name`, for classes that users derive from it.
- Subclasses: `QueueFullError(key, size)`, `DroppedError(key)`,
  `ClearedError(key)`, `DisposedError()`, `TimeoutError(key, timeoutMs)`.
  `TimeoutError` is never a rejection the pacer creates; it is the abort
  reason of a timed-out call's signal. Their messages are fixed and tested
  word for word in `test/errors.test.ts`. Changing a message is a visible
  change; note it in the CHANGELOG.
- **`isPacekeeperError(value, code?)`** checks the brand, not `instanceof`.
  An app can load both `dist/index.js` and `dist/index.cjs` (the dual package
  hazard); each has its own classes, but `Symbol.for` returns the same symbol
  everywhere.

### 5.3 `emitter.ts` (L1)

A small typed emitter. `on` returns an unsubscribe function; `off` removes;
`emit` delivers synchronously.

- Listeners are copied before each `emit`, so subscribing or unsubscribing
  inside a listener affects only later emits.
- A listener that throws is caught. Its error goes to the `onListenerError`
  callback passed to the constructor. While that callback runs, the
  `#reporting` flag is set, and any further listener error is dropped. This
  is what stops an `error` listener that throws from looping.
- The pacer's callback re-emits the error as an `error` event with
  `source: 'listener'`, and ignores errors that came from `error` listeners.
- Node's `EventEmitter` is not used (absent in browsers). `EventTarget` is
  not used (in Node a throwing listener becomes an uncaught exception, and
  typed payloads would need `CustomEvent`).

### 5.4 `window.ts` (L1)

`StartWindow(limit, intervalMs)` keeps the start times that are still in the
window in a `Float64Array` ring buffer.

| Field | Meaning |
| --- | --- |
| `#times` | ring buffer of start times |
| `#head` | index of the oldest recorded start |
| `#count` | number of recorded starts |
| `#reserved` | slots taken by released calls whose `fn` has not begun |

A slot is taken in two steps:

- **`reserve()`** when the lane releases a call. A reserved slot always counts.
- **`commit(now)`** when the call's `fn` begins; the start counts for
  `intervalMs` from there.

One step is not enough. Between the two, the caller may block the event loop:
with a start time taken on release, those starts would leave the window before
their functions had even begun, and more than `limit` functions would then
begin together.

- **`nextAllowedAt(now)`**: `now` while `#count + #reserved < limit`; otherwise
  `oldest + intervalMs`, or `Infinity` when every slot is reserved. Then
  `#begin` reschedules, because only it knows the time.
- **`startsInWindow(now)`**: `#count + #reserved`. Used by `stats()`.
- **`newestStart()`**: `-Infinity` when empty. Used by eviction.

Both methods that take `now` first drop starts that have left the window
(`#forget`). Every start is added and dropped once, so the cost per start is
constant.

**Half-open window:** a start at `t` counts while `now < t + intervalMs`. At
exactly `t + intervalMs` the slot is free. `test/window.test.ts` pins this.

The buffer starts with 16 slots and doubles when it is full, up to `limit`
(`#grow` copies the starts in order, so the ring starts at index 0 again). A
key that never uses its whole limit stays small. The worst case is `8 × limit`
bytes, which is why `limit` is capped at 1 000 000 in `options.ts`.

### 5.5 `queue.ts` (L1)

`PriorityQueue<T>` holds `Entry<T>` objects. An entry stores the value, its
priority, `prev`/`next` links and a `queued` flag.

- One doubly linked list (a "bucket") per priority value, in a
  `Map<number, Bucket>`.
- `#priorities`: the priorities that currently have entries, sorted
  **ascending**. The highest priority is the last element.
- **`push`**: O(1) if the bucket exists; otherwise a binary search
  (`#insertIndex`) and an array insert, O(P) for P distinct priorities.
- **`peek` / `shift`**: oldest entry of the highest priority.
- **`remove(entry)`**: O(1) unlink. Returns `false` if the entry is no longer
  queued (the `queued` flag). Removing the last entry of a bucket deletes the
  bucket and its priority.
- **`dropOldestLowest`**: oldest entry of the lowest priority (used by
  `overflow: 'drop-oldest'`).
- **`clear`**: removes everything and returns the entries, highest priority
  first.

The lane keeps each call's `Entry` (`call.entry`) so abort can remove it in
O(1).

### 5.6 `detect.ts` (L1)

Types:

```ts
type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
interface Detector {
  isRemoteRateLimit(outcome: Outcome): boolean;
  retryAfter?(outcome: Outcome): number | string | null | undefined;
}
```

**`parseRetryAfter(value, wallNow)`** implements RFC 9110 §10.2.3 and §5.6.7:

1. Trim spaces and tabs (only those two characters).
2. **delay-seconds** `^[0-9]+$`. The number must be a safe integer, else the
   value is ignored. Returns seconds × 1000.
3. **HTTP-date**, three fixed, case-sensitive regular expressions:
   - IMF-fixdate `Sun, 06 Nov 1994 08:49:37 GMT`
   - rfc850-date `Sunday, 06-Nov-94 08:49:37 GMT`: the two-digit year is
     expanded by `expandTwoDigitYear`. A year more than 50 years after the
     current year (from `wallNow`) becomes the same two digits one century
     earlier.
   - asctime-date `Sun Nov  6 08:49:37 1994` (day is `" 6"` or `"16"`).
4. `toEpoch` checks hour ≤ 23, minute ≤ 59, second ≤ 60, then builds the
   date with `setUTCFullYear` (so years below 100 are not shifted to 19xx)
   and compares year, month and day back. A day that does not exist (31
   November, 29 February in a non-leap year) is rejected. Day names are
   checked for spelling only, not against the date.
5. The result is `date − wallNow`, or **0 for a past date**. The old
   reference implementation returned `null` for past dates; 0 here means "no
   pause".

`Date.parse` is never used: it accepts many non-HTTP formats and differs
between engines.

**`resolveRetryAfterMs(raw, wallNow)`** turns a detector's `retryAfter`
result into milliseconds: finite non-negative numbers are used as they are,
strings are parsed, anything else is `null`.

**`readHeader(headers, name)`** reads one header from a `Headers`-like
object (anything with `get()`, called with the object as `this`, which covers
fetch `Headers` and axios `AxiosHeaders`) or from a plain object
(case-insensitive key match). It normalizes numbers and arrays to strings.

**`statusSet` / `statusOf`** are shared by the two detectors: option
validation for `statuses`, and reading a numeric `status` from an unknown
value.

### 5.7 `options.ts` (L1)

All validation lives here, so every rule and message is in one place.

- **Unknown names.** Every options object is checked against a list of
  known names before any value is validated: `PACER_FIELDS` for the
  constructor, `KEY_FIELDS` for a `keys()` result, `RUN_FIELDS` for `run()`
  options, and `statuses` for detector options (in `detect.ts`, so the
  `/fetch` and `/axios` entry points don't pull in `options.ts`). Only own
  enumerable string keys count (`Object.keys`), so symbols and inherited
  properties are ignored. The message names the unknown option and lists
  the known ones. Checking names first means a typo such as `limt` reports
  the typo, not a missing `limit`.
- **`resolveKeyOptions(base, override, key)`** merges the pacer's options
  with a key's override **field by field** over `KEY_FIELDS`. An `undefined`
  value in the override means "not set". Pacer-only fields (`keys`,
  `evictIdleAfterMs`) are not in `KEY_FIELDS`, so a resolver that returns
  them gets an unknown-option error. Then it validates every field and returns a `ResolvedKeyOptions` with
  all defaults filled in. `key` is `undefined` when validating the
  constructor's options; it only changes the wording of messages
  (`in Pacer options` vs `for key "api"`).
- **`resolvePacerOptions(options)`** validates the constructor argument: the
  key fields (through `resolveKeyOptions`), `keys` and `evictIdleAfterMs`.
  It copies the key fields into a new `base` object, so changing the
  caller's options object after construction affects no lane created later.
- **`validateRunArgs(fn, options, key, method)`** checks `fn`, the options object,
  `signal` (must have boolean `aborted`, `addEventListener` and
  `removeEventListener`), `priority` (safe integer) and `timeoutMs`. It runs
  on every call, so it builds message text only when it throws.
- **`validateForMs(options, key)`** for `pause()`.

Message format: `Invalid option "<field>" for key "<key>": expected <rule>,
received <value>`. `show()` prints numbers and booleans as they are, strings
JSON-quoted, and other values as their type. Numeric fields throw
`RangeError` for any bad value, including the wrong type; non-numeric fields
throw `TypeError`.

Defaults: `maxConcurrent` and `maxQueueSize` `Infinity`, `overflow`
`'reject'`, `pauseOnRetryAfter` `false`, `maxRetryAfterMs` 60 000,
`evictIdleAfterMs` 60 000, `fallbackPauseMs` none. `pauseOnRetryAfter: true`
requires a `detector`; `fallbackPauseMs` requires `pauseOnRetryAfter: true`.

### 5.8 `types.ts` (L1)

The public interfaces: `RunFn`, `KeyOptions`, `PacerOptions`, `RunOptions`,
`PacerStats`, `CallResult`, `PacerEvents`, `KeyHandle`, plus re-exports of
`Outcome` and `Detector`. It has no runtime code. Everything here is public
API: a change is a visible change and belongs in the CHANGELOG.

Every optional option property is typed `?: T | undefined`, because the
runtime treats `undefined` as "not given". Without `| undefined`, consumers
who enable `exactOptionalPropertyTypes` could not pass a possibly-undefined
value such as `{ signal: options.signal }`.

### 5.9 `lane.ts` (L2)

The core. One `Lane` per key. All fields are `#private`.

#### State

| Field | Purpose |
| --- | --- |
| `#queue` | `PriorityQueue<Call>` of waiting calls |
| `#waiting` | `Set<Call>` of waiting calls in arrival order; its first element is the oldest (for `oldestWaitMs`) |
| `#signals` | `Map<AbortSignal, { calls, onAbort }>`: one abort listener per distinct signal |
| `#window` | `StartWindow` |
| `#running` | `Set<Call>` of running calls in start order; its size is `inFlight`, the first is the longest running |
| `#lastActivity` | time of the last start or settle (or creation) |
| `#busy` | true from the first accepted call until `idle` is emitted |
| `#unreported` | withdrawn calls whose `done` is still to come; `idle` waits for them |
| `#idleWaiters` | resolvers for `onIdle()` |
| `#manualUntil`, `#blockedUntil`, `#quotaUntil` | pause end times (monotonic; 0 = none) |
| `#reportedPause` | the pause state last announced through events |
| `#disposed`, `#disposePromise`, `#resolveDispose` | shutdown |
| `#timer` | `{ handle, at, ref } \| undefined`: the single timer, when it fires and whether it is ref'd |
| `#pumping`, `#pumpAgain` | re-entrancy guard for `#pump` |

A `Call` holds `fn`, `signal`, `priority`, `timeoutMs`, the promise's
`resolve`/`reject`, `queuedAt`, `startedAt`, its queue `entry` (set while it
waits) and its `controller` (set while it runs).

#### Accepting a call: `run` and `#refuse`

`#refuse(signal, priority, now)` returns why a call cannot be accepted:

- lane disposed → `DisposedError`; signal aborted → its reason;
- `#hasRoom(now)`: room left (`size < maxQueueSize`), or an empty queue (only
  possible with `maxQueueSize: 0`) and `#canStart(now)`, meaning the call
  would start at once → accept;
- `#dropFor(priority)` finds nothing to drop, because of `overflow: 'reject'`
  or because the new priority is **strictly lower** than the lowest queued
  one → `QueueFullError`;
- otherwise it drops the oldest call of the lowest priority (`DroppedError`),
  so a tie goes to the newcomer, **and checks everything again**. A listener
  of that `done` event may have disposed the lane, aborted the signal or
  taken the free place. It drops at most one call.

#### Starting calls: `#pump`

```text
#pump():
  if disposed: checkIdle(); return
  if already pumping: set #pumpAgain; return        // re-entrancy
  do:
    #pumpAgain = false
    now = clock.now()
    updatePauseState(now)                            // `resumed` before the starts it allows
    while not #pumpAgain and canStart(now) and queue not empty:
      start(queue.shift(), now)
    if #pumpAgain: continue
    checkIdle()
    reschedule(now)
  while #pumpAgain
```

`#canStart(now)` is the three rules: no pause, `inFlight < maxConcurrent`, and
room in the window.

Events are synchronous, so a listener can call back into the lane (for
example `run()` from a `started` listener). The `#pumping` flag turns such a
nested pump into one more round of the outer pump instead of recursion. The
new round begins **at once**, before anything else starts: the listener may
have paused or resumed the key, and that has to be reported first. The code
reads the flag through the small function `calledBack()`, because TypeScript
would otherwise narrow the field to `false` and not see the listener's change.

#### Running and settling: `#start`, `#begin`, `#finish`

- `#start` gives the call its controller, moves it to `#running`, reserves a
  slot, emits `started`, then defers `#begin`.
- `#begin` commits the slot at the current time. If calls are waiting it
  reschedules, because the next free slot may depend on this time. Then it
  arms the `timeoutMs` timer and calls `fn`.
- **The signal `fn` receives.** Every running call has its
  own `AbortController` (`call.controller`), so the lane can abort a running
  call whatever the caller passed. It exists before `started` is emitted, so
  an abort inside that listener reaches it. It is aborted by the caller's signal
  (forwarded by `#onAbort`), by `timeoutMs` through an **unref'd** clock timer
  (reason `TimeoutError`; queue time does not count), or by `abortRunning()`
  (reason `DisposedError`). `#finish` clears the timer and detaches the call
  from its caller signal.
- `#finish` runs in this order: **detect → settle caller → leave
  `#running` → emit `done` → `#checkDisposed` → `#pump`**. Detection comes
  first so a caller that retries as soon as its promise rejects already finds
  the key blocked.

#### Removing queued calls: `#withdraw`, then `#reportWithdrawn`

Used by abort, drop, clear and dispose. `#withdraw(calls, reason)` takes all
the calls out of the queue and `#waiting`, detaches their signals and rejects
them. It emits nothing. `#reportWithdrawn(calls, result)` then emits one
`done` with `runMs: null` for each. The two are separate so that every call
has left the lane before the first listener can call back: a listener that
clears the queue or aborts a signal must not find a call that is already
being removed, or it would end twice. Neither pumps; callers pump afterwards
(or, during `run`, the pump that follows the push handles it).

#### Abort handling

`#attachSignal` adds the call to its signal's set, adding one
`{ once: true }` listener the first time a signal is seen. A call stays in
the set while it is queued **and** while it runs; `#detachSignal` (from
`#withdraw` or `#finish`) removes it, and removes the listener when the set
becomes empty. `#onAbort` withdraws the signal's queued calls (they reject
with `signal.reason`), aborts the `controller` of its running ones with the
same reason so `fn` sees it, and only then reports `done` and pumps. 10 000 calls on one signal,
queued or running, add exactly one listener (tested with
`getEventListeners`).

#### Pauses

- `pause(forMs)`: `manualUntil = max(manualUntil, now + forMs)`, then pump.
- `blockUntil(until)`: `blockedUntil = max(blockedUntil, until)`, then
  `#updatePauseState`. It does not pump; `#detect` calls it in the middle of
  `#finish`, which pumps at the end. (The `#detect` code sets `#blockedUntil`
  directly, with the same rule.)
- `resume()` sets `manualUntil = 0`. `clearPause()` sets `blockedUntil` and
  `quotaUntil` to 0 (both come from the server). Neither touches the other's
  source.
- The lane is paused while `max(manualUntil, blockedUntil, quotaUntil) > now`.
  The reason reported is the source with the latest end; ties go to
  `manual`, then `retry-after`, then `quota`.

`#updatePauseState(now)` compares the current state with `#reportedPause`:

- paused, and either not reported yet or the end moved **later** → emit
  `paused` with the wall-clock end;
- paused, end moved earlier → record the new end silently;
- not paused but reported as paused → emit `resumed`.

It runs at the start of every pump, in `blockUntil`, in `#detect`, and in
`#onTimer` **before** the eviction check. That last call matters: a lane
whose pause ends at the same moment it becomes evictable must emit `resumed`
before it disappears (a bug the property tests found).

`#toWall(t)` converts a monotonic time to wall time as
`t − clock.now() + clock.wallNow()`.

#### Detection: `#detect`

1. No detector → return.
2. `isRemoteRateLimit(outcome)` inside `try`. A throw emits `error`
   (`source: 'detector'`) and counts as "not a rate limit". Only a literal
   `true` counts.
3. `retryAfter(outcome)` inside `try`, resolved by `resolveRetryAfterMs`. A
   throw emits `error` and counts as "no delay".
4. The requested pause is the delay, or `fallbackPauseMs` when there is no
   valid delay (`null`). A valid delay of 0 stays 0: the server said "no
   wait". If `pauseOnRetryAfter`, the lane is not disposed, and
   `min(requested, maxRetryAfterMs) > 0`: extend `blockedUntil`.
5. Emit `remoteRateLimited` with the uncapped `retryAfterMs` and the
   wall-clock pause end (or `null`), then `#updatePauseState` (emits
   `paused`).
6. Separately, and for **every** settled call (not only rate limits): if
   `pauseOnQuotaExhausted` and the lane is not disposed, call
   `quotaExhaustedFor(outcome, clock.wallNow())` inside `try` (a throw emits
   `error`). A finite number above 0, capped by `maxRetryAfterMs`, extends
   `quotaUntil`; then `#updatePauseState` emits `paused` with reason
   `quota`. No `remoteRateLimited` is emitted: the call was not rate-limited.

`quotaResetMs(headers, wallNow)` in `detect.ts` is what the built-in
detectors use. It reads, in order, the `RateLimit` field,
`RateLimit-Remaining`/`RateLimit-Reset`, and `X-RateLimit-Remaining` with
`X-RateLimit-Reset-After` (delay seconds) or `X-RateLimit-Reset`. A `-Reset`
value of at least 1e9 is read as epoch seconds (GitHub, GitLab), smaller
values as a delay. The first family that says how many requests are left
decides; remaining must be exactly `0`.

`fromRateLimitField` reads the three forms the IETF draft has had: a
dictionary (draft 07: `limit=10, remaining=0, reset=30`) and a list of
policies whose parameters are `r`/`t` (drafts 08 to 11) or `a`/`w` (draft 12).
Among the policies with nothing left, the longest reset wins.

#### Idle, clear, dispose

- `#checkIdle` emits `idle` only on the busy → idle transition and resolves
  `onIdle()` waiters.
- `clearQueue()` removes every queued call with `ClearedError`, then pumps.
- `abortRunning()` aborts every running call's `controller` with
  `DisposedError`. `dispose(abortRunning)` calls it every time it is
  asked, so `dispose({ abortRunning: true })` works on a dispose that is
  already waiting.
- `close()` sets `#disposed` and clears the timer; nothing starts after it.
- `dispose()` is idempotent (returns `#disposePromise`). It closes the lane,
  creates a promise that `#checkDisposed` resolves once nothing runs, and
  withdraws queued calls with `DisposedError`, all before the first event.
  After dispose, `pump` only runs `#checkIdle`, `#reschedule` arms nothing,
  `#updatePauseState` reports nothing, and
  `pause`/`resume`/`clearPause`/`blockUntil` do nothing.

#### Scheduling: `#reschedule`

The lane has at most one timer. `#nextWake(now)` says when the lane has to
look again; `#reschedule` keeps the timer it has when neither that time nor
`ref` changed, and replaces it otherwise.

| Situation | Wake at | Ref'd? |
| --- | --- | --- |
| queued, paused | `pauseEnd` (so `resumed` is emitted on time) | yes |
| queued, not paused, `inFlight < maxConcurrent` | `window.nextAllowedAt(now)` | yes |
| queued, blocked only by `maxConcurrent` | no timer (a settle pumps) | – |
| nothing queued, paused | `pauseEnd` (so `resumed` is emitted) | no |
| idle, evictable, `evictIdleAfterMs` finite | `#evictAt()` | no |
| otherwise / disposed | no timer | – |

The timer callback checks `this.#timer === timer` before acting, so a timer
that was replaced but still fires (a `ManualClock` edge case) is ignored.

#### Eviction

`#evictAt() = max(newestStart + intervalMs, lastActivity + evictIdleAfterMs,
pauseEnd)`. `#isEvictable(now)` also requires: evictable (not the `''` lane),
not disposed, nothing queued, nothing running. When the timer fires and the
lane is evictable, it calls `onEvictable(this)`; the pacer removes it from
the map. Requiring `newestStart + intervalMs` means a re-created lane can
never allow more than `limit` starts in a window.

#### `stats()`

Built from current state: `startsInWindow` from the window, pause fields
from `#pauseEnd`, `oldestWaitMs` from the first element of `#waiting`,
`longestRunningMs` from the first element of `#running`. Sets keep insertion
order, and calls start in time order, so the first element is always the
oldest.

### 5.10 `pacer.ts` (L3)

`Pacer` owns a `Map<string, Lane>`, one `Emitter<PacerEvents>`, the resolved
options and the clock.

- **Clock injection.** The public constructor takes only options. The
  internal `createPacer(options, clock)` sets the module variable
  `injectedClock`, constructs, and clears it in `finally`. This keeps the
  clock out of the public `.d.ts`. `createPacer` is not exported from
  `index.ts`.
- **`Symbol.asyncDispose`** is declared with `declare readonly`, so the class
  body creates no computed property. It is assigned in the constructor only
  when the runtime has the symbol, so no property named `"undefined"` can be
  created. Because the `.d.ts` mentions `Symbol.asyncDispose`,
  `tsdown.config.ts` adds `/// <reference lib="esnext.disposable" />` to
  `index.d.ts` and `index.d.cts` through `banner` (the bundler drops
  triple-slash directives written in `src`). Without it, a consumer whose
  `lib` predates ESNext gets errors inside our declarations.
- **`wrap(fn, options)`** (on the pacer and on handles) validates `fn` and
  the options once, with `wrap()` in messages, and rejects `timeoutMs`
  because the wrapped function never receives the signal. Each call of the
  returned function goes through `#run` with `() => fn(...args)`, so calls
  after `dispose()` reject instead of throwing.
- **`key(k)`** returns a new handle object each time (handles are cheap and
  hold nothing). Every handle method looks the lane up by key on each call,
  so a handle keeps working after its lane was evicted. `stats`, `onIdle`,
  `resume`, `clearPause` and `clearQueue` never create a lane; `run` and
  `pause` do.
- **`#run`** applies the documented precedence: arguments → disposed → lane
  creation → (inside the lane) aborted → queue full. Everything before the
  lane is wrapped in `try` and returned as a rejected promise.
- **`#laneFor(key)`** calls the user's `keys(key)` resolver once per lane
  creation (also for `''`), merges and validates through
  `resolveKeyOptions`, and creates the lane. If the resolver throws or
  returns invalid options, no lane is created and `run()` rejects (or
  `pause()` throws).
- **Lane callbacks.** `emit` forwards to the emitter and, on `idle`,
  re-checks the pacer's `onIdle()` waiters. `onEvictable` deletes the lane
  only if the map still holds that same lane object.
- **`dispose()`** stores its promise and closes every lane first, because
  disposing emits events and a listener may call back into any key. Then it
  disposes every lane, waits for all of them, clears the
  map and resolves pending `onIdle()` waiters. After dispose, `key()` throws
  `DisposedError`, handle mutators do nothing, `stats()` returns zeros or
  `[]`, and `onIdle()` returns the dispose promise.

### 5.11 `index.ts`, `fetch.ts`, `axios.ts` (L4)

- `index.ts` exports `Pacer`, the error classes, `isPacekeeperError`,
  `PacekeeperErrorCode` and the public types. Do not export internals
  (`createPacer`, `Clock`, `Lane`, `parseRetryAfter`): once exported they are
  API.
- `fetchDetector` looks only at **fulfilled** outcomes (fetch resolves on a
  429) and reads `value.status` and `value.headers`.
- `axiosDetector` looks only at **rejected** outcomes and reads
  `error.response.status` and `error.response.headers`.
- Both match shapes structurally and import nothing from fetch or axios.

## 6. Invariants

These are the guarantees the code must keep. Most are checked by
`test/properties.test.ts` after every step of random programs.

1. Per key, no `intervalMs` window holds more than `limit` starts, measured
   when each `fn` really begins.
2. Per key, `inFlight ≤ maxConcurrent`, and `inFlight` is 0 when idle.
3. Every `run()` promise settles exactly once, with its own call's outcome,
   provided every started `fn` settles.
4. `fn` runs at most once, never synchronously inside `run()`, and never
   before it was submitted.
5. Within one key and one priority, calls start in submission order.
6. Nothing starts while its key is paused.
7. **No idle gap:** if a key has queued calls, is not paused and is below
   `maxConcurrent`, its window is full. In other words, the lane never waits
   when it could start something.
8. After `dispose()` and all running calls settling, no timers remain.
9. Every call that emitted `queued` emits exactly one `done`, and `idle` comes
   after all of them. Calls rejected before being accepted emit nothing.
10. Event order for a call that runs: `queued` → `started` →
    (`remoteRateLimited` → `paused`)? → `done` → `idle`?

## 7. Timers and process lifetime

- A **ref'd** timer (keeps Node alive) exists only while calls are queued and
  waiting for a known time (window slot or pause end).
- Pause-end and eviction timers are **unref'd**: an idle pacer never keeps a
  process alive.
- Calls waiting only for `maxConcurrent` have no timer: the settle of a
  running call pumps again. While `fn` is running, its own I/O keeps the
  process alive.
- `ManualClock.refTimers()` and `pendingTimers()` let tests assert these
  rules.

## 8. Build and packaging

- **tsdown** (`tsdown.config.ts`) builds `src/index.ts`, `src/fetch.ts` and
  `src/axios.ts` to ESM and CJS with declarations, `platform: 'neutral'`,
  `target: 'es2022'`. It emits no source maps: the output is not minified,
  so stack traces stay readable, and maps with embedded sources would
  double the package size. `outExtensions` forces the file
  names `dist/<entry>.js`, `.cjs`, `.d.ts` and `.d.cts`. Code shared by
  several entries (from `detect.ts`) goes into a hashed chunk
  (`dist/detect-<hash>.js`).
- **`package.json` `exports`** maps `.`, `./fetch` and `./axios` with nested
  `import`/`require` conditions, each with its own `types` first. `main`,
  `module` and `types` point at the CJS/ESM index for old tools.
  `sideEffects: false` allows tree shaking.
- **`npm run check:package`** runs `publint --strict` and
  `attw --pack . --profile node16`. The `node16` profile skips Node 10-style
  resolution, which cannot see subpath exports; engines is `>=22`, so it
  doesn't apply.
- **TypeScript configs:** `tsconfig.base.json` holds the shared strict
  settings (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `verbatimModuleSyntax`, NodeNext). `tsconfig.json` covers only `src` with
  `types: []`, so Node globals cannot be used there. `tsconfig.test.json`
  adds Node types and covers tests, examples, scripts and configs. Its
  `paths` map `@iebraheem/pacekeeper*` to `src`, the same as the Vitest
  `resolve.alias`.
- **ESLint** type-checks all `.ts` files through `tsconfig.test.json`, uses
  `strictTypeChecked`, turns type-checked rules off for `.js/.mjs/.cjs`, and
  forbids `node:*` imports in `src`.
- **Imports inside `src`** use `.js` extensions (`'./lane.js'`), as NodeNext
  requires.

## 9. Tests

All tests are under `test/` and run with `npm test` (Vitest).

### Helpers

- **`ManualClock`** (`test/helpers/manual-clock.ts`) implements `Clock`.
  `clock.block(ms)` moves time without running anything, like synchronous code
  that blocks the event loop. Otherwise time moves only through
  `await clock.advance(ms)`, which runs due timers one
  at a time in time order, setting `now` to each timer's time and awaiting
  `flush()` after each, then sets `now` to the end. `wallNow()` moves with
  `now()` (default wall start: 2026-01-01T00:00:00Z). It clamps delays like
  the real clock. `pendingTimers()` and `refTimers()` count timers.
- **`flush()`** (`deferred.ts`) awaits one `setImmediate`, so every pending
  microtask has run. **`deferred()`** gives a promise with external
  `resolve`/`reject`, to hold `fn` open.
- **`makeLane(options, extra)`** builds a `Lane` on a `ManualClock` and
  records every event (with its time) in `events`; `extra.onEvent` acts as a
  listener that may call back into the lane. **`recorder(clock)`**
  records the clock time at which each `fn` actually ran.
- **`makePacer(options)`** builds a `Pacer` through `createPacer` on a
  `ManualClock` and records every event.

Unit tests never fake global timers. Only `clock.test.ts`, `pacer.test.ts`
(one test), `fetch.test.ts` (one test) and `examples.test.ts` use real time.

### Test files

| File | Covers |
| --- | --- |
| `clock.test.ts` | real clock, clamping, missing `unref` |
| `errors.test.ts` | codes, names, exact messages, the brand |
| `emitter.test.ts` | order, unsubscribe, throwing listeners, no loops |
| `window.test.ts` | half-open window, wrap-around, reserved slots, growing, D-144 |
| `queue.test.ts` | priority order, removal, `dropOldestLowest` |
| `detect.test.ts` | the whole `Retry-After` grammar, `readHeader` |
| `options.test.ts` | every validation rule and message |
| `lane.start-limit.test.ts` | pacing, sync throws, event order, a blocked event loop |
| `lane.concurrency.test.ts` | `maxConcurrent`, independence from the window |
| `lane.queue.test.ts` | abort, listener count, overflow, priorities |
| `lane.lifecycle.test.ts` | pauses, `clearQueue`, `dispose`, `onIdle` |
| `lane.reentrancy.test.ts` | listeners that call back into the lane |
| `lane.timeout.test.ts` | `timeoutMs` and the signal `fn` receives |
| `lane.stats.test.ts` | every `stats()` field, D-145 |
| `lane.detection.test.ts` | detector paths, caps, throwing detectors |
| `pacer.test.ts` | keys, resolver, precedence, post-dispose behaviour |
| `eviction.test.ts` | eviction conditions, re-creation safety |
| `fetch.test.ts`, `axios.test.ts` | the detectors |
| `properties.test.ts` | the invariants in section 6 on random programs |
| `examples.test.ts` | both examples against a local HTTP server |

D-144 and D-145 are defect IDs from the reference implementation this library
replaced; their tests are regressions that must keep passing.

### Property tests

`test/properties.test.ts` generates a configuration and up to 60 steps (run,
abort, pause, resume, clearPause, clearQueue, advance) over three keys, then
disposes and checks the invariants. A `run` step may block the event loop
afterwards. A second property adds listeners that do any of these things, or
dispose the pacer, when the nth event arrives. Each runs 200 programs; set `FC_SEED=<n>` to replay a
failure (fast-check prints the seed and the shrunk counterexample).

**Assertions inside event listeners do not fail a test:** the pacer catches
listener errors and turns them into `error` events. The property test
collects violations in an array (and records every `error` event) and
asserts on it at the end. Follow the same pattern in new tests.

To check that a new invariant can fail, break the code on purpose and run the
test; it should fail within a few programs.

### Integration, smoke and browser checks

- `examples.test.ts` starts a `node:http` server on port 0 that answers 429
  with `Retry-After: 1` to the first request. It checks the window (with 1 ms
  tolerance, because the `started` listener reads the clock a few
  microseconds after the pacer does) and that nothing starts within 950 ms
  after the 429.
- `npm run smoke` packs the package, installs the tarball into a temporary
  project and runs `scripts/smoke/esm.mjs` and `cjs.cjs` there. It then
  typechecks `scripts/smoke/consumer.ts` (as `.ts` and `.mts`, so both the
  CommonJS and ES module declarations) against the installed package with
  strict settings, `exactOptionalPropertyTypes`, `lib: ES2022 + DOM`, no
  `@types/node` and no `skipLibCheck`.
  `scripts/smoke/deno.ts` and `bun.mjs` run in CI against `dist/`.
- `npm run check:browser` bundles `dist` for the browser with esbuild and
  fails on any Node built-in import or `process`/`Buffer` reference
  (comments are stripped first by minifying), or if minifying changes an
  error's `name`.

## 10. Pitfalls

- **Never call `fn` synchronously.** `new Promise((r) => r(fn()))` runs `fn`
  inside the executor, synchronously. Keep
  `Promise.resolve().then(() => fn(...))`.
- **Never read time or set timers outside the clock** (see 5.1).
- **Never emit while state is half-updated.** Listeners run synchronously
  and may call back into the lane. Update fields first, emit last, as
  `#start` and `#finish` do. After an `#emit`, do not trust anything you read
  before it.
- **Every call must emit exactly one `done`.** Adding a new way to remove
  calls? Use `#withdraw` for all of them, then `#reportWithdrawn`.
- **Never count a start from `#start`.** The caller can block the event loop
  before `fn` begins; only `#begin` knows the time (see 5.4).
- **Detach from the signal whenever a call leaves the queue**, or listeners
  leak on long-lived signals.
- **Pump after any change that can allow a start** (settle, resume,
  clearPause, abort, clear, timer). Forgetting it causes an idle gap, which
  invariant 7 catches.
- **Keep `resumed` before the starts it allows**; `#updatePauseState` runs at
  the top of `#pump` for this.
- **Do not add `console`, `process`, `Buffer` or `node:*` to `src`.**
- **Strict lint rules apply.** Prefer fixing the code over disabling a rule;
  when a disable is right (for example, rejecting with `signal.reason`), put
  the reason in a comment next to it.

## 11. Recipes for common changes

### Add a per-key option

1. Add the field with a doc comment to `KeyOptions` in `types.ts`, typed
   `?: T | undefined`.
2. Add it to `KEY_FIELDS` and `ResolvedKeyOptions` in `options.ts`, with a
   default and a validation rule that uses `fail(...)`.
3. Use `this.options.<field>` in `lane.ts`.
4. Add tests: a validation row in `options.test.ts` and behaviour in the
   matching `lane.*.test.ts`. If it affects scheduling, add it to the
   property test's `configArb`.
5. Document it in the README and add a CHANGELOG entry.

### Add an event

1. Add the payload type to `PacerEvents` in `types.ts`.
2. Emit it from the lane with `this.#emit(...)` after the state change.
3. Add it to the event list in `test/helpers/pacer.ts`, test its order, and
   update the README event table and order rules.

### Add a detector entry point

1. Create `src/<name>.ts` that imports only from `detect.ts`.
2. Add it to `entry` in `tsdown.config.ts`, to `exports` in `package.json`
   (same shape as `./fetch`), to `paths` in `tsconfig.test.json` and to
   `resolve.alias` in `vitest.config.ts`.
3. Import it in `scripts/smoke/*` and `scripts/check-browser.mjs`.
4. Run `npm run check:package` and `npm run smoke`.

### Change scheduling logic

Run the property tests with several seeds before and after:

```sh
for s in $(seq 1 20); do FC_SEED=$s npx vitest run test/properties.test.ts; done
```
