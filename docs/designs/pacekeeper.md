# Pacekeeper: a pacer for outgoing calls (`@iebraheem/pacekeeper`)

*   **Author:** ebraheem
*   **Status:** Proposed (revised after Goldfish review)
*   **Date:** 2026-12-15

--------------------------------------------------------------------------------

## Overview

`@iebraheem/pacekeeper` is a public npm library that delays outgoing calls so a
program does not send more requests than a remote service allows. A caller
wraps each call, for example `pacer.key(host).run(() => fetch(url))`, and the
library starts it only when doing so keeps the caller inside the configured
limits. It never retries a call. A queued call ends without running only when
the caller aborts it, when it overflows a configured `maxQueueSize`, or when
`clearQueue()` or `dispose()` removes it.

The library is written from scratch. An internal class in a private service
(`live-api/src/common/structures/rate-limiter.ts`) is used only as a reference
for behaviour and known defects; that service will not use this package. The
package ships ES module and CommonJS builds with TypeScript types and has no
runtime dependencies. It supports Node 22 and later, and is written to run in
browsers, Deno and Bun; CI checks this with smoke tests.

**Terms used in this document:**

*   **Key**: a string naming one paced destination, usually an API host.
    `pacer.run()` uses the empty-string key `''`.
*   **Lane**: the library's internal state for one key: its queue, its record
    of recent starts, its running calls, its pause state and one timer. Users
    never see a lane; they see the key and a `KeyHandle`.
*   **Start limit**: at most `limit` calls may start in any `intervalMs` window.
*   **Concurrency limit**: at most `maxConcurrent` calls may be running at once.

## The Problem

Most HTTP APIs limit how many requests a client may send in a period of time,
for example "10 requests per second per API key". When a client goes over, the
server answers `429 Too Many Requests`, often with a `Retry-After` header.
Writing the pacing again in every program that calls such an API duplicates
work and repeats the same mistakes, so it belongs in a library.

The existing npm options each leave a gap for this job (versions from the npm
registry on 2026-12-15):

*   **p-queue** (10.0.0, October 2026) counts calls in fixed intervals that
    reset on a timer. A burst at the end of one interval and another at the
    start of the next can send up to twice the limit within one
    interval-length span, which can exceed a server's rolling limit.
*   **rate-limiter-flexible** (11.8.0) offers `RateLimiterQueue`, a FIFO queue
    on top of its limiters. Its documented algorithm is a fixed window that
    starts at the first request, so it has the same boundary burst. It has no
    concurrency limit, no priorities and no pause on `Retry-After`.
*   **bottleneck** (2.19.5) supports keyed groups, but has had no release
    since February 2023.
*   **p-throttle** (8.1.1, strict mode) combined with **p-limit** (7.3.3)
    gives a rolling window and a concurrency cap, but no keyed groups with
    safe clean-up of unused keys, no bounded queue and no pause on
    `Retry-After`.
*   **limiter** (4.1.0) is a token bucket, which enforces an average rate
    rather than "at most N starts in any window" (see Alternative F).

The reference class had these defects, which show where the hard parts are.
D-144 and D-145 are that service's internal defect IDs.

*   A call that started in the current window and was still running was
    counted twice, once as "started" and once as "running", so fewer calls
    started than the limit allowed (D-144).
*   Its diagnostics always reported that the longest running call had run for
    0 seconds, because start times were never recorded (D-145).
*   If the wrapped function threw synchronously, the caller's promise never
    settled, a concurrency count was lost for good, and other calls already
    taken off the queue were lost with it. With a limit of 1 the limiter
    stopped forever.
*   If the 429 callback threw, the caller's promise never settled.
*   Rate-limit detection was hard-coded to two error shapes and did not see
    `fetch` 429s at all, because `fetch` resolves on a 429 instead of
    rejecting.
*   Its wait timer could not be cancelled and kept the process alive; the
    queue had no size limit; and when two callers configured the same key with
    different limits, the first one silently won.

## Goals

Each goal is checked by an automated test unless stated otherwise.

1.  **Rolling start limit.** For each key, no more than `limit` calls start in
    any window of `intervalMs` milliseconds, measured with the client's
    monotonic clock. The window is half-open: a call that started exactly
    `intervalMs` ago no longer counts. Each call counts once, when it starts.
2.  **Concurrency limit, independent of the start limit.** No more than
    `maxConcurrent` calls per key are running at once (default `Infinity`).
    The two limits are checked separately; one never reduces the other.
3.  **Every call settles exactly once, provided every started `fn` settles.**
    Every promise returned by `run()` resolves or rejects exactly once,
    including after a synchronous throw from `fn`, a throwing hook or event
    listener, invalid arguments, an abort, a full queue, `clearQueue()` and
    `dispose()`. `run()` never throws; it always returns a promise. A throw
    from `fn`, a hook or a listener never leaves another call unsettled and
    never leaks a start or a concurrency count.
4.  **Calls are never retried or changed.** `fn` runs at most once per `run()`
    and never inside the `run()` call itself. Its result or error is passed
    back unchanged.
5.  **Keyed groups.** `pacer.key(k)` returns a handle for key `k`. Per-key
    settings come from one resolver given at construction, so two callers
    cannot configure the same key differently. A lane is removed only when
    all of these hold: nothing is queued or running, no pause is active, its
    newest start is at least `intervalMs` old, and its last activity (start
    or settle) is at least `evictIdleAfterMs` old. Removing and re-creating a
    key therefore never allows more than `limit` starts in a window.
6.  **Bounded, prioritized queue with cancellation.** Each call can pass an
    `AbortSignal`. A queued call that is aborted is removed and rejects with
    `signal.reason` without counting as a start. `maxQueueSize` (per key)
    either rejects the new call or drops the oldest call of the lowest
    priority. A higher integer `priority` starts first; equal priorities start
    in arrival order.
7.  **Pluggable detection of the server's rate limit.** A `detector` with
    `isRemoteRateLimit(outcome)` and optional `retryAfter(outcome)` looks at
    both successful results and errors. Built-in detectors for `fetch`
    responses and axios errors (configurable status list, default `[429]`)
    ship as separate entry points.
8.  **Opt-in pause on `Retry-After`.** With `pauseOnRetryAfter: true` and a
    detected rate limit carrying a valid `Retry-After`, the key starts no
    calls until that time, capped by `maxRetryAfterMs` (default 60 000 ms).
    Overlapping pauses end at the latest end time; they do not add up.
9.  **Timed manual pause per key.** `handle.pause({ forMs })` stops the key
    from starting calls until `forMs` has passed or `handle.resume()` is
    called. Every pause has a known end time.
10. **Visibility.** Typed events (`queued`, `started`, `done`,
    `remoteRateLimited`, `paused`, `resumed`, `idle`, `error`) and a
    `stats()` snapshot per key with queue length, calls in flight, starts in
    the window, pause state, the oldest wait and the longest running call.
    `onIdle()` resolves when nothing is queued or running.
11. **Clean shutdown.** `dispose()` rejects queued calls, lets running calls
    finish, resolves once they settle, and leaves no live timers. A timer
    keeps the process alive only while calls are queued and waiting for a
    known time (the start window or a pause end).
12. **Publishable package.** The packed package passes `publint` and
    `@arethetypeswrong/cli` (node16 profile), imports and requires correctly
    in ES module and CommonJS projects, and is tested in CI on Node 22, 24 and
    26, with smoke tests on Deno, Bun and an esbuild browser bundle.
13. **Documented behaviour.** The README states each guarantee above, explains
    with a timeline that the limit counts starts and not running calls, lists
    every error with its `code`, and states what the library does not promise.
    (Checked by review, not by a test.)

## Non-Goals

*   **Retries and backoff.** The caller decides whether to retry.
*   **Limits shared across processes or machines.** State lives in one
    JavaScript process. Running N processes allows N times the limit. Nothing
    is stored across restarts.
*   **Guaranteeing that a 429 never happens.** The library controls when calls
    leave this process. Network delays and the server's own counting can still
    differ.
*   **Server-side throttling** of incoming requests.
*   **A limit shared across keys.** Each key has its own limits and queue; a
    call on one key never waits for another key's capacity. A quota shared by
    several endpoints is handled by sending all of them through one key (for
    example `pacer.key("api.github.com")`). Nesting one pacer inside another
    does **not** keep either limit exact, because the outer pacer counts a
    start when the wrapper runs, not when the request leaves.
*   **Pacer-wide pause.** Pausing is per key.
*   **Untimed manual pause.** Every pause has an end time.
*   **Compatibility with the reference class.** No `describe()` format, no
    `maxRequests` option name and no migration guide: no user of that class
    will move to this package.
*   **Priority aging, `headroom`, `countFrom: 'settle'`, `limit: Infinity`,
    a built-in pause for a 429 without `Retry-After`, and learning limits from
    `RateLimit-*` headers.** Possible later additions (see Future
    Improvements).
*   **Exporting internal building blocks** (lanes, the window, the clock,
    `parseRetryAfter`) before 1.0.

## Open Questions

*   **GitHub repository URL.** Needed for `repository`, `homepage` and `bugs`
    in `package.json` and for npm provenance (commit 20). The author provides
    it before that commit.

## Critical User Journeys (CUJs)

### CUJ 1: Stay under one API's limit with `fetch`

*   **Given**: An API allows 10 requests per second. The caller creates
    `new Pacer({ limit: 10, intervalMs: 1000, detector: fetchDetector() })`.
*   **When**: The program calls `pacer.run(() => fetch(url))` 50 times at once.
*   **Then**: 10 calls start on the next microtask, and each later call starts
    as soon as the call that started 1000 ms before it leaves the window. No
    1000 ms span contains more than 10 starts. All 50 promises resolve with
    their `Response` objects, unchanged, including any 429 responses.

### CUJ 2: One pacer, many endpoints, each with its own limit

*   **Given**: One pacer with defaults and a resolver,
    `keys: (host) => host === "slow.example.com" ? { limit: 1, maxConcurrent: 1 } : undefined`.
*   **When**: It calls `pacer.key(new URL(url).host).run(() => fetch(url))`
    for URLs on many hosts.
*   **Then**: Calls to different hosts never wait for each other. Calls to
    `slow.example.com` start one at a time. A host whose lane meets the
    removal conditions in Goal 5 is removed; using it again creates a fresh
    lane with no history.

### CUJ 3: The server sends 429 with `Retry-After`

*   **Given**: A pacer with `pauseOnRetryAfter: true` and
    `detector: axiosDetector()`.
*   **When**: One call rejects with an axios error whose status is 429 and
    whose `Retry-After` header is `"30"`.
*   **Then**: `remoteRateLimited` and `paused` (with `until` = now + 30 s as
    wall-clock time) are emitted for that key, and no call for that key starts
    for 30 s. Other keys continue. The failed call rejects with the original
    axios error and is not retried. After 30 s `resumed` is emitted, whether
    or not calls are queued, and queued calls start under the normal limits.

### CUJ 4: Cancel and shut down

*   **Given**: A pacer with 100 calls queued on one key, each passed
    `{ signal }` from one `AbortController`, and 3 calls running.
*   **When**: The program calls `controller.abort()`, then
    `await pacer.dispose()`.
*   **Then**: Every queued call rejects with the abort reason and counts as no
    start; no Node warning is printed. The 3 running calls received the same
    `signal` through their `fn` argument and settle on their own; `dispose()`
    resolves after they settle. No timers remain. A later `run()` rejects
    with a `DisposedError` (`code: "ERR_DISPOSED"`).

## Technical Plan (Architecture)

### Public API

```ts
// '@iebraheem/pacekeeper'
type RunFn<T> = (ctx: { signal: AbortSignal | undefined }) => T | PromiseLike<T>;

class Pacer {
  constructor(options: PacerOptions);
  run<T>(fn: RunFn<T>, options?: RunOptions): Promise<T>; // same as key('').run
  key(key: string): KeyHandle;            // throws TypeError for a non-string,
                                          // DisposedError after dispose()
  on<E extends keyof PacerEvents>(event: E, listener: (e: PacerEvents[E]) => void): () => void;
  off<E extends keyof PacerEvents>(event: E, listener: (e: PacerEvents[E]) => void): void;
  stats(): PacerStats[];                  // one entry per live lane
  clearQueue(): void;                     // every live lane
  onIdle(): Promise<void>;                // no lane has queued or running calls
  dispose(): Promise<void>;               // idempotent: returns the same promise
  [Symbol.asyncDispose](): Promise<void>; // only defined when the runtime has the symbol
}

interface KeyHandle {      // stores the key and the pacer; looks up the lane per call
  readonly key: string;
  run<T>(fn: RunFn<T>, options?: RunOptions): Promise<T>;
  stats(): PacerStats;                    // zeros if the lane does not exist; never creates one
  onIdle(): Promise<void>;                // resolves at once if the lane does not exist
  pause(options: { forMs: number }): void; // manual pause; extends to the later end
  resume(): void;                         // ends the manual pause only
  clearPause(): void;                     // ends the Retry-After pause only
  clearQueue(): void;
}

interface KeyOptions {
  limit: number;                // integer 1..1_000_000: starts allowed per window
  intervalMs: number;           // finite > 0: window length
  maxConcurrent?: number;       // integer >= 1 or Infinity (default Infinity)
  maxQueueSize?: number;        // integer >= 0 or Infinity (default Infinity)
  overflow?: 'reject' | 'drop-oldest';   // default 'reject'
  pauseOnRetryAfter?: boolean;  // default false; requires `detector`
  maxRetryAfterMs?: number;     // finite >= 0 (default 60_000)
  detector?: Detector;          // default: none (no detection)
}

interface PacerOptions extends KeyOptions {
  keys?: (key: string) => Partial<KeyOptions> | undefined; // called once per lane creation
  evictIdleAfterMs?: number;    // finite >= 0 or Infinity (default 60_000)
}

interface RunOptions {
  signal?: AbortSignal;
  priority?: number;            // safe integer, default 0, higher starts first
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
interface Detector {
  isRemoteRateLimit(outcome: Outcome): boolean;
  // Milliseconds as a number, or the raw Retry-After header value (seconds or
  // HTTP-date) as a string. Anything else means "no delay given".
  retryAfter?(outcome: Outcome): number | string | null | undefined;
}

interface PacerStats {
  key: string;
  queued: number;
  inFlight: number;
  startsInWindow: number;
  paused: boolean;                      // a manual or Retry-After pause is active
  pauseReason: 'manual' | 'retry-after' | null; // the source with the later end
  pausedUntil: number | null;           // wall-clock epoch ms of the pause end
  oldestWaitMs: number;                 // 0 when nothing is queued
  longestRunningMs: number;             // 0 when nothing is running
}

type CallResult = 'fulfilled' | 'rejected' | 'aborted' | 'dropped' | 'cleared' | 'disposed';
interface PacerEvents {
  queued:            { key: string; priority: number; queued: number };
  started:           { key: string; waitMs: number; inFlight: number };
  done:              { key: string; result: CallResult; waitMs: number; runMs: number | null };
  remoteRateLimited: { key: string; retryAfterMs: number | null; pausedUntil: number | null };
  paused:            { key: string; reason: 'manual' | 'retry-after'; until: number };
  resumed:           { key: string };
  idle:              { key: string };
  error:             { key: string; error: unknown; source: 'detector' | 'listener' };
}

// '@iebraheem/pacekeeper/fetch' -> fetchDetector(opts?: { statuses?: number[] }): Detector
// '@iebraheem/pacekeeper/axios' -> axiosDetector(opts?: { statuses?: number[] }): Detector
```

The main entry exports `Pacer`, the error classes, `isPacekeeperError` and the
types above. Nothing else is public.

**Event rules.** Events are emitted synchronously, in this order for a call
that runs: `queued` → `started` → (`remoteRateLimited` → `paused`)? → `done`
→ `idle` (if the lane just became idle). `queued` is emitted for every call
the lane accepts, including one that starts at once. A call rejected before
it is accepted (invalid arguments, disposed pacer, already-aborted signal,
full queue with `reject`, or the new call losing a drop-oldest comparison)
emits no events; the caller gets the rejection. Every call that emitted
`queued` emits exactly one `done`. `idle` is emitted only when a lane goes
from busy to having nothing queued or running. `paused` is emitted when a
lane becomes paused and again when the end time of an active pause moves
later; `resumed` is emitted once, when the lane stops being paused. Times in
`paused.until`, `remoteRateLimited.pausedUntil` and `stats().pausedUntil` are
wall-clock epoch milliseconds (`Date.now()` scale), converted from the
monotonic clock when the event is built.

### Input validation

`new Pacer()` validates the base options. A lane validates the merged result
of the base options and `keys(k)` when it is created. `run()` reports every
problem as a rejected promise, checked in this order: (1) `fn` is not a
function, or `options` are invalid → `TypeError`/`RangeError`; (2) the pacer
is disposed → `DisposedError`; (3) creating the lane failed (the resolver
threw, or returned invalid options) → that error; (4) `signal` is already
aborted → `signal.reason`; (5) the queue is full → `QueueFullError`.

| Field | Rule | Error |
| --- | --- | --- |
| `limit` | integer, 1 ≤ limit ≤ 1 000 000 | `RangeError` |
| `intervalMs` | finite, > 0 | `RangeError` |
| `maxConcurrent` | integer ≥ 1, or `Infinity` | `RangeError` |
| `maxQueueSize` | integer ≥ 0, or `Infinity` | `RangeError` |
| `overflow` | `'reject'` or `'drop-oldest'` | `TypeError` |
| `pauseOnRetryAfter` | boolean; `true` requires `detector` | `TypeError` |
| `maxRetryAfterMs` | finite, ≥ 0 | `RangeError` |
| `detector` | object with function `isRemoteRateLimit`, optional function `retryAfter` | `TypeError` |
| `keys` | function or undefined | `TypeError` |
| `evictIdleAfterMs` | finite ≥ 0, or `Infinity` | `RangeError` |
| `fn` (run) | function | `TypeError` |
| `signal` (run) | undefined, or object with boolean `aborted` and `addEventListener` | `TypeError` |
| `priority` (run) | safe integer | `RangeError` |
| `forMs` (pause) | finite, > 0 | `RangeError` (thrown) |
| `key` (key()) | string | `TypeError` (thrown) |

Every message names the option, the key and the value received.

### Module layout

Each layer imports only from layers below it.

```text
 L4  index.ts (exports)   fetch.ts   axios.ts        <- entry points
        |                     \         /
 L3  pacer.ts (Pacer, KeyHandle, registry of lanes, eviction, internal
        |      createPacer(options, clock) factory used by tests)
 L2  lane.ts (per-key state machine: queue, gates, call lifecycle, stats)
        |         |          |          |           |           |
 L1  window.ts  queue.ts  detect.ts  emitter.ts  errors.ts  options.ts
        |                                                    types.ts
 L0  clock.ts (now, wallNow, setTimer/clearTimer, ref/unref, delay clamp)
```

`fetch.ts` and `axios.ts` import only types and helpers from `detect.ts`.
`types.ts` holds the public interfaces and imports nothing at runtime.

### Clock (L0, internal)

`Clock` has `now()` (monotonic milliseconds, `performance.now()`), `wallNow()`
(`Date.now()`), and `setTimer(fn, ms, { ref })` / `clearTimer(handle)`.
`setTimer` clamps the delay to the range 0..2 147 483 647 ms (negative and
NaN become 0). Runtimes fire longer delays after about 1 ms, and Node prints
a `TimeoutOverflowWarning`; with the clamp, a long wait simply fires early,
and the lane recomputes and re-arms. `unref()` is called only if the timer
handle has that method. The clock is internal: tests use a `ManualClock`
through the internal `createPacer(options, clock)` factory, which is not in
the package's `exports` map.

### Start window (L1, `window.ts`)

Each lane keeps a `Float64Array(limit)` ring buffer of start times.
`nextAllowedAt(now)` is `now` while fewer than `limit` starts are recorded,
otherwise `oldestStart + intervalMs`. Recording a start overwrites the oldest
slot. This gives the half-open window from Goal 1 in constant time. Memory is
`8 × limit` bytes per lane, at most 8 MB at the `limit` cap.

### Queue (L1, `queue.ts`)

One doubly linked FIFO list per priority value, plus a sorted array of the
priority values that currently have entries. `shift()` takes the oldest entry
of the highest priority; `remove(entry)` is constant time (used by abort);
`dropOldestLowest()` removes the oldest entry of the lowest priority. Enqueue
is constant time when the priority already has entries, otherwise a binary
search plus an array insert (O(P) for P distinct priorities in use).

Overflow with `drop-oldest`: when the queue is full, the new call is rejected
with `QueueFullError` only if its priority is strictly lower than every queued
entry's; otherwise the oldest entry of the lowest priority is removed and
rejects with `DroppedError`. With `maxQueueSize: 0`, a call is accepted only
if it can start immediately.

### Detection and `Retry-After` (L1, `detect.ts`)

After each call settles, the lane builds an `Outcome` and runs
`detector.isRemoteRateLimit(outcome)` inside `try/catch`. A throw emits
`error` (`source: 'detector'`) and counts as "not a rate limit". If it
returns `true`, the lane runs `detector.retryAfter?.(outcome)` the same way (a
throw emits `error` and counts as "no delay given") and converts the result:

*   a number: used as milliseconds if finite and ≥ 0, otherwise ignored;
*   a string: parsed as a `Retry-After` value, below;
*   anything else: no delay given.

`Retry-After` parsing follows RFC 9110 §10.2.3 and §5.6.7. Leading and
trailing spaces and tabs are removed first.

*   **delay-seconds**: `^[0-9]+$`; the number must be a safe integer, else
    the value is ignored. Result: seconds × 1000.
*   **HTTP-date**, all three forms, case-sensitive, matched with fixed
    patterns and converted with `Date.UTC` (never `Date.parse`):
    *   IMF-fixdate: `Sun, 06 Nov 1994 08:49:37 GMT`
    *   rfc850-date: `Sunday, 06-Nov-94 08:49:37 GMT`. A two-digit year that
        would be more than 50 years in the future is read as the most recent
        past year with the same last two digits (RFC 9110 §5.6.7).
    *   asctime-date: `Sun Nov  6 08:49:37 1994`

    Day names must be valid names but are not checked against the date.
    Ranges: hour 0-23, minute 0-59, second 0-60; the day must exist in the
    month (checked by converting with `Date.UTC` and comparing the fields
    back). Result: date − `wallNow()`, or **0 for a date in the past**. (The
    reference returned `null` for a past date; this library returns 0, which
    means "no pause".)
*   anything else: ignored.

Then the lane emits `remoteRateLimited` with `retryAfterMs` (the parsed,
uncapped value or `null`) and `pausedUntil`. If `pauseOnRetryAfter` is on and
the delay is greater than 0, the lane blocks until
`now + min(delay, maxRetryAfterMs)`. A delay of 0 or `null` causes no pause
and no `paused` event. A 429 without `Retry-After` therefore does not pause;
the README shows a detector that returns a fixed delay for that case.

`fetchDetector` reads `status` and `headers.get('retry-after')` from a
fulfilled `Response`-like value. `axiosDetector` reads `error.response.status`
and the header from `error.response.headers`, using `get()` when present
(axios `AxiosHeaders`) and property access otherwise. Both check shapes
structurally and import nothing from fetch or axios. If a header appears
twice, `Headers.get` joins the values (`"30, 30"`), which is ignored; with an
axios `validateStatus` that accepts 429, the 429 arrives as a fulfilled value
and `axiosDetector` does not see it. The README documents both.

### Events and errors (L1)

The emitter is a small typed `on`/`off` map; `on` returns an unsubscribe
function. Listeners are copied before each emit. A throwing listener's error
is emitted as `error` (`source: 'listener'`); an error thrown by an `error`
listener is dropped, so it cannot loop. Node's `EventEmitter` is not used
because it does not exist in browsers; `EventTarget` is not used because in
Node an exception in its listener is reported as an uncaught exception and
typed payloads would need `CustomEvent` wrappers. The library writes nothing
to the console.

| Class | `code` | When |
| --- | --- | --- |
| `QueueFullError` | `ERR_QUEUE_FULL` | the queue is full and the new call is rejected |
| `DroppedError` | `ERR_DROPPED` | a queued call is removed by `drop-oldest` |
| `ClearedError` | `ERR_CLEARED` | a queued call is removed by `clearQueue()` |
| `DisposedError` | `ERR_DISPOSED` | the pacer is or becomes disposed |

All extend `PacekeeperError`, which has a readonly `code` and a brand
property under `Symbol.for('pacekeeper.error')`. Because an app can load both
the ES module and CommonJS copies, `instanceof` is not reliable;
`isPacekeeperError(err, code?)` checks the brand. Aborts reject with
`signal.reason` unchanged.

### Lane state machine (L2, `lane.ts`)

A lane is created with
`new Lane({ key, options, clock, emit, onEvictable, evictIdleAfterMs, evictable })`,
where `emit` sends events through the pacer's emitter, `onEvictable(lane)`
asks the pacer to remove it, and `evictable` is `false` for the default lane.

State: the queue; the start window; `inFlight`; a map of running calls to
their start times; `manualUntil` and `blockedUntil` (pause end times on the
monotonic clock, 0 when none); `lastActivity`; a map from each `AbortSignal`
to the set of its queued entries; a `disposed` flag; and one re-armable timer.

`pump()` runs after every event that can let a call start (enqueue, a call
settling, the timer firing, `resume`, `clearPause`):

```text
pump():
  if disposed: return
  loop while queue not empty:
    pauseEnd = max(manualUntil, blockedUntil)
    if pauseEnd > now:               break                 // paused
    if inFlight >= maxConcurrent:    break                 // a settle pumps again
    if window.nextAllowedAt(now) > now: break              // window full
    start(queue.shift(), now)
  updatePauseState(now)      // emits resumed if a pause just ended
  if queue empty and inFlight == 0 and was busy: emit idle, resolve onIdle waiters
  reschedule(now)
```

`reschedule(now)` sets the single timer to the earliest useful wake time:

*   **ref'd** (keeps the process alive) at
    `max(pauseEnd, window.nextAllowedAt(now))` when calls are queued and the
    lane is not blocked only by `maxConcurrent`;
*   otherwise **unref'd** at the earliest of: the pause end (so `resumed` is
    emitted even with an empty queue), and, when the lane is idle and
    evictable, `max(newestStart + intervalMs, lastActivity + evictIdleAfterMs, pauseEnd)`;
*   no timer if none applies.

When the timer fires for eviction and every condition in Goal 5 holds, the
lane calls `onEvictable(this)`; otherwise `reschedule` re-arms it.

`start(entry, now)`: records the start in the window, increments `inFlight`,
records the running start time, sets `lastActivity`, detaches the entry from
its signal's set, emits `started`, then runs
`Promise.resolve().then(() => fn({ signal }))`. That defers `fn` to a
microtask (so it never runs inside `run()`) and turns a synchronous throw
into a rejection. When the call settles: run detection, apply any pause,
settle the caller's promise, then decrement `inFlight`, set `lastActivity`,
emit `done` and `pump()`. Detection runs before the caller is settled, so a
retry the caller makes straight away finds the key already paused.

Abort listeners: the lane adds at most one `abort` listener per distinct
signal, `{ once: true }`, and removes it when that signal's set becomes empty.
100 calls sharing one signal therefore add one listener, not 100. (A signal
shared by more than 10 keys still adds one listener per key; see Risks.)

Call lifecycle (each call settles once, enforced by a `settled` flag on the
entry):

| From | Trigger | Start / `inFlight` | Caller gets | `done.result` |
| --- | --- | --- | --- | --- |
| before queueing | invalid arguments | none | `TypeError`/`RangeError` | (no events) |
| before queueing | pacer disposed | none | `DisposedError` | (no events) |
| before queueing | lane creation failed | none | that error | (no events) |
| before queueing | signal already aborted | none | `signal.reason` | (no events) |
| before queueing | queue full and new call rejected | none | `QueueFullError` | (no events) |
| queued | signal aborts | none | `signal.reason` | `aborted` |
| queued | removed by `drop-oldest` | none | `DroppedError` | `dropped` |
| queued | `clearQueue()` | none | `ClearedError` | `cleared` |
| queued | `dispose()` | none | `DisposedError` | `disposed` |
| queued | `pump()` starts it | start recorded, `inFlight + 1` | see below | |
| running | `fn` fulfils or rejects | `inFlight − 1` (start stays in window) | value or error unchanged | `fulfilled` / `rejected` |
| running | signal aborts | counts kept until `fn` settles | whatever `fn` settles with | `fulfilled` / `rejected` |

Pauses: `pause({ forMs })` sets `manualUntil = max(manualUntil, now + forMs)`.
A Retry-After pause sets `blockedUntil = max(blockedUntil, now + capped delay)`.
Both use the same rule: an overlapping pause ends at the later end time.
`resume()` sets `manualUntil = 0`; `clearPause()` sets `blockedUntil = 0`.
The lane is paused while `max(manualUntil, blockedUntil) > now`.

`dispose()` on a lane: rejects queued calls (`DisposedError`), clears the
timer, removes abort listeners, sets `disposed`, and resolves once running
calls have settled.

### Pacer and keys (L3, `pacer.ts`)

The pacer keeps a `Map<string, Lane>` and one emitter. `key(k)` returns a
`KeyHandle` that stores only `k` and the pacer. `run` and `pause` look up the
lane and create it if missing; `stats` and `onIdle` never create one. Lane
options are the pacer's options merged with `keys(k)`, computed once when the
lane is created, so all callers of a key share one configuration. The resolver
is called for every key, including `''`. The `''` lane is never evicted.

After `dispose()`: `key()` throws `DisposedError`; on an existing handle,
`run()` rejects with `DisposedError`, `pause`/`resume`/`clearPause`/`clearQueue`
do nothing, `stats()` returns zeros, `onIdle()` resolves. `dispose()` returns
the same promise every time. `pacer.onIdle()` resolves when no lane has queued
or running calls, and checks again whenever a lane becomes idle or is created.
`[Symbol.asyncDispose]` is assigned in the constructor only when
`Symbol.asyncDispose` exists, so no property named `"undefined"` is created.

### Packaging

The package files, build settings and CI are specified once, in the Detailed
Implementation Plan (commits 2, 3, 19, 20 and 21).

## Alternatives Considered

"Rejected by author" marks a decision the author made, or accepted from a
review recommendation, during design on 2026-12-15. "Not chosen" marks an
option the design rejects for the technical reason given.

### Alternative A: Use p-queue

*   **Pros**: Maintained (10.0.0, October 2026); has concurrency, priorities,
    abort and `onIdle()`.
*   **Cons**: Counts calls in fixed intervals, so up to `2 × intervalCap` calls
    can start within one interval-length span. No keyed groups.
*   **Reason for Rejection**: Rejected by author: a fixed-interval count can
    exceed the server's rolling limit, which is the failure this library
    exists to prevent.

### Alternative B: Use bottleneck

*   **Pros**: Keyed groups, reservoirs, Redis clustering.
*   **Cons**: No release since 2.19.5 (February 2023).
*   **Reason for Rejection**: Rejected by author: an unmaintained dependency
    for request pacing is a long-term risk.

### Alternative C: Use rate-limiter-flexible's `RateLimiterQueue`

*   **Pros**: Maintained (11.8.0); FIFO queue with a size limit; per-key
    limiting; optional multi-server stores.
*   **Cons**: Its documented algorithm is a fixed window started by the first
    request, with the same boundary burst as p-queue. No concurrency limit,
    priorities, abort or `Retry-After` pause.
*   **Reason for Rejection**: Not chosen: no rolling-window guarantee, and the
    missing features would have to be built around it.

### Alternative D: Combine p-throttle (strict mode) and p-limit

*   **Pros**: Rolling window plus concurrency cap from two maintained packages;
    p-throttle supports `AbortSignal`.
*   **Cons**: No keyed groups with safe eviction, no bounded queue or overflow
    policy, no priorities, no `Retry-After` pause, and no settle-once guarantee
    across the two layers.
*   **Reason for Rejection**: Not chosen: a user would still have to build,
    per key, the combination this package provides.

### Alternative E: Keep the package minimal

*   **Pros**: Smaller surface, fewer states to test, faster to 1.0.
*   **Cons**: Users who need keyed groups, bounded queues or `Retry-After`
    pauses would still build them.
*   **Reason for Rejection**: Rejected by author: all planned features are
    kept. The larger state space is contained by one-way module layers and by
    keeping all state inside a lane; no state is shared across keys.

### Alternative F: Fixed-window or token-bucket algorithm (e.g. `limiter`)

*   **Pros**: Constant memory regardless of `limit`; a token bucket allows a
    controlled burst.
*   **Cons**: A fixed window allows up to twice the limit across a boundary. A
    token bucket enforces an average rate, so its burst can break a server's
    rolling limit.
*   **Reason for Rejection**: Not chosen: only a log of start times gives the
    exact rolling-window guarantee; the ring buffer bounds its memory by
    configuration.

### Alternative G: Count a call until it finishes (old combined cap)

*   **Pros**: Slow calls slow down new starts automatically.
*   **Cons**: Mixes two limits into one number; a running call that started in
    the window is counted twice (D-144).
*   **Reason for Rejection**: Rejected by author: each call counts once, at
    start; concurrency is the separate `maxConcurrent` limit.

### Alternative H: A limit shared across keys (global limit, or shared windows)

*   **Pros**: Models a provider-wide quota with tighter per-endpoint limits.
*   **Cons**: Keys compete for one budget. That needs an ordering rule between
    keys (arrival, round-robin or priority, each with a starvation or fairness
    cost), wakes every waiting key when one shared start frees up, couples
    eviction across keys, and makes `stats()` report which window blocks.
*   **Reason for Rejection**: Rejected by author: keys go to different
    endpoints and run independently; a shared quota uses one key.

### Alternative I: Pause on `Retry-After` by default

*   **Pros**: Fewer options for users who want it.
*   **Cons**: Changes call timing based on server responses without being
    asked, and stacks on top of any backoff the caller already does.
*   **Reason for Rejection**: Rejected by author: timing changes only when the
    user opts in with `pauseOnRetryAfter`.

### Alternative J: Guess the response shape for 429 detection by default

*   **Pros**: Events and pauses work with no configuration.
*   **Cons**: Any value or error with a `status` of 429 would count as a rate
    limit, including application objects that happen to have that field.
*   **Reason for Rejection**: Rejected by author: detection is off until a
    detector is passed; the fetch and axios detectors are one import away.

### Alternative K: Node `EventEmitter` or `EventTarget` for events

*   **Pros**: Familiar APIs.
*   **Cons**: `EventEmitter` does not exist in browsers. In Node, an exception
    in an `EventTarget` listener is reported as uncaught and can crash the
    host; typed payloads need `CustomEvent` wrappers.
*   **Reason for Rejection**: Not chosen: a small typed emitter works in every
    target runtime and never throws into the pacer.

### Alternative L: Per-call key options (`key(k, options)`)

*   **Pros**: Configuration sits next to the call.
*   **Cons**: Two callers can pass different options for one key, which brings
    back the reference's "first configuration wins" defect.
*   **Reason for Rejection**: Not chosen: per-key options come from one `keys`
    resolver given at construction.

### Alternative M: One timer per pacer instead of one per lane

*   **Pros**: A constant number of timers however many keys are waiting.
*   **Cons**: Needs a heap of wake times across lanes and couples the lanes
    through a shared scheduler.
*   **Reason for Rejection**: Rejected by author: keys are expected to be
    endpoints (tens to hundreds), so one timer per lane is simpler. The
    key-count risk is listed under Risks.

### Alternative N: Untimed manual pause, with or without an exit check

*   **Pros**: Callers can hold a key with no end time.
*   **Cons**: With no end time there is no timer, so a process can exit with
    queued calls that never settle; settling them at exit needs a global
    `beforeExit` listener, Node-only behaviour, a console warning and an extra
    error type, and it still fails on `process.exit()` and in browsers.
    Keeping the process alive instead hangs it when `resume()` is forgotten.
*   **Reason for Rejection**: Rejected by author after review: every pause is
    timed (`pause({ forMs })`), so Goal 3 holds on every runtime without
    global state. Callers who need a longer hold call `pause` again.

### Alternative O: Pacer-wide pause

*   **Pros**: One call stops every key.
*   **Cons**: Keys created later would need to inherit it, and it keeps every
    lane from being evicted while active.
*   **Reason for Rejection**: Rejected by author after review: pausing is per
    key; no user journey needs a pacer-wide pause.

### Alternative P: Accept only the IMF-fixdate form of HTTP-date

*   **Pros**: One parser instead of three.
*   **Cons**: Breaks RFC 9110 §5.6.7 ("A recipient … MUST accept all three
    HTTP-date formats"); a server sending an older form gets no pause.
*   **Reason for Rejection**: Rejected by author after review: all three forms
    are parsed with fixed patterns.

### Alternative Q: Build with tsup

*   **Pros**: Widely used; the original plan.
*   **Cons**: tsup's README (9.0.0) states it is not actively maintained and
    points to tsdown.
*   **Reason for Rejection**: Rejected by author after review: the build uses
    tsdown, for the same maintenance reason bottleneck was rejected.

### Alternative R: Engines `>=20` or `>=26`

*   **Pros**: `>=20` reaches more installs; `>=26` matches the newest LTS.
*   **Cons**: Node 20 reached end of life on 2026-04-30 and would not be
    tested. `>=26` would warn or fail installs on Node 22 and 24, which are
    still supported, while the code needs nothing newer than Node 22.
*   **Reason for Rejection**: Rejected by author: engines is `>=22`, matching
    the CI matrix.

### Alternative S: Publish unscoped as `pacekeeper`, or under another scope

*   **Pros**: A shorter install name.
*   **Cons**: Unscoped names are first come, first served and show no owner;
    `@pacekeeper` belongs to someone else.
*   **Reason for Rejection**: Rejected by author: all of the author's packages
    publish under the author's npm user scope, `@iebraheem`.

## Risks & Mitigations

| Risk | Impact | Mitigation | Residual |
| --- | --- | --- | --- |
| Keys derived from untrusted input (e.g. user-supplied hosts) | One lane, ring buffer and timer per key; memory grows | Idle lanes are evicted after `evictIdleAfterMs`; README tells users to derive keys from a bounded set | With `evictIdleAfterMs: Infinity` or a burst of distinct keys, memory grows until eviction |
| Large `limit` (hourly or daily quotas) | `8 × limit` bytes per lane at creation | `limit` capped at 1 000 000 (8 MB); README states the cost | Many keys with large limits still use much memory |
| A running `fn` never settles | Its caller, `onIdle()` and `dispose()` never resolve; with `maxConcurrent`, queued calls behind it wait forever | Goal 3 is stated as conditional; `fn` receives the caller's `signal`; README says to use timeouts in `fn` | Accepted |
| A server sends `Retry-After` on every response | The key stays paused | `maxRetryAfterMs` caps each pause (default 60 s); `clearPause()` ends it | Throughput drops to one call per cap period while it lasts |
| Detector or listener errors with no `error` listener | Errors are dropped silently | Errors never affect calls; README recommends an `error` listener | Accepted |
| One `AbortSignal` shared by more than 10 keys | Node prints `MaxListenersExceededWarning` | One listener per signal per lane; README documents the limit | Accepted |
| Browser background tabs throttle timers | Calls start later than allowed | README documents it | Calls are late, never early, so limits still hold |
| Client and server clocks or network delay differ | The server may count more requests per window than the client started | Non-goal: no guarantee against 429; README suggests a margin below the server's limit | Accepted |
| Both ESM and CJS copies loaded | Two independent pacer implementations; `instanceof` fails across them | Errors carry a brand checked by `isPacekeeperError` | Pacers from different copies do not share state, as with any two pacers |
| npm account or CI compromise | Malicious release under the author's scope | 2FA on the npm account; publishing only from CI with provenance and npm trusted publishing | Accepted |

## Non-Functional Requirements

*   **Performance**: Deciding whether a call can start is constant time.
    Enqueue is constant time for an existing priority, O(P) otherwise. Nothing
    polls: a lane sleeps until the earliest time it can act.
*   **Memory**: See Risks for per-lane and per-key costs.
*   **Rollout**: First release `0.1.0`, containing everything in this design.
    Breaking changes are allowed in 0.x minor versions and are listed in the
    CHANGELOG. When to release 1.0 is a separate decision.

## Additional Resources

*   [`pacekeeper-brief.md`](./pacekeeper-brief.md): the brainstorm brief this
    design is built from. This design supersedes it where they differ: it
    drops the global limit (brief decision 9), drops the migration note (brief
    decision 2), allows only timed pauses, and ships everything in 0.1.0
    rather than in staged releases.
*   Reference implementation and tests (private, read-only, not part of this
    repository): `live-api/src/common/structures/rate-limiter.ts` and
    `live-api/test/unit/common/structures/rate-limiter{,.edge,.known-bugs}.spec.ts`.
*   [RFC 9110 §10.2.3 Retry-After](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)
    and [§5.6.7 Date/Time Formats](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.7).

## Future Improvements

*   Priority aging, so low priorities cannot wait forever.
*   `headroom`: a safety margin below `limit`.
*   `countFrom: 'settle'`, for servers that count completed requests.
*   `limit: Infinity`, for concurrency-only use.
*   A built-in fallback pause for a 429 without `Retry-After`.
*   Learning tighter limits from `RateLimit-*` headers.
*   Shared windows across keys, if users need nested quotas.
*   One scheduler per pacer, if pacers with thousands of waiting keys appear.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Ground rules

*   **Branch**: commit directly to `main`. The repository is empty and has one
    author; there is nothing to merge.
*   **Commits**: 23 commits, in the order below. Each commit has one
    Conventional Commits message (`feat:`, `test:`, `build:`, `ci:`, `docs:`,
    `chore:`) and ends with the attribution trailer the author's tooling adds.
    Numbered **items** inside a commit are files.
*   **Checks**: from commit 2 on, every commit passes `npm run format:check`,
    `npm run lint`, `npm run typecheck` and `npm test`. From commit 3 on, it
    also passes `npm run build` and `npm run check:package`. Commit 1 is
    documentation only.
*   **Tests**: unit tests use `ManualClock` (item 16) through the internal
    `createPacer` factory or by constructing L0-L2 modules directly; they never
    fake global timers. `test/clock.test.ts` and `test/examples.test.ts` use
    the real clock.
*   **Versions**: dev dependencies are added with these ranges (registry
    versions on 2026-12-15) and fixed by `package-lock.json`:
    `typescript` `~6.0.3` (typescript-eslint 8.x supports TypeScript
    `<6.1.0`), `typescript-eslint` ^8, `eslint` ^10, `@eslint/js` ^10,
    `prettier` ^3, `vitest` ^5, `@vitest/coverage-v8` ^5, `@types/node` ^24,
    `tsdown` ^0.23, `publint` ^0.3, `@arethetypeswrong/cli` ^0.18,
    `fast-check` ^4, `esbuild` ^0.28, `axios` ^1.
*   **Local files never committed**: the design review's working files live
    in `review/` (brief draft, design draft, stage reports, reference copies)
    and are listed in `.gitignore`, `.prettierignore` and the ESLint ignores.

### Target Files to Create/Modify

#### Commit 1: `docs: add pacekeeper design`

##### 1. `docs/designs/pacekeeper.md`, `docs/designs/pacekeeper-brief.md` (Create)

*   **Type / Scope**: Design documents.
*   **Proposed Changes**: This design and the brief it supersedes in part.

#### Commit 2: `chore: scaffold package`

##### 2. `package.json` (Create)

*   **Type / Scope**: Package manifest.
*   **Proposed Changes**: `name: "@iebraheem/pacekeeper"`, `version: "0.0.0"`,
    `description`, `license: "MIT"`, `author: "ebraheem"`, `type: "module"`,
    `sideEffects: false`, `engines.node: ">=22"`, `files: ["dist"]`,
    `publishConfig: { "access": "public", "provenance": true }`, `keywords`.
    Scripts:
    *   `"typecheck": "tsc -p tsconfig.json && tsc -p tsconfig.test.json"`
    *   `"lint": "eslint ."`
    *   `"format": "prettier --write ."`, `"format:check": "prettier --check ."`
    *   `"test": "vitest run"`, `"test:coverage": "vitest run --coverage"`

    Dev dependencies: `typescript`, `typescript-eslint`, `eslint`,
    `@eslint/js`, `prettier`, `vitest`, `@vitest/coverage-v8`, `@types/node`.

##### 3. `package-lock.json` (Create)

*   **Type / Scope**: Lockfile, generated by `npm install`.
*   **Proposed Changes**: npm is the package manager; CI uses `npm ci`.

##### 4. `tsconfig.base.json` (Create)

*   **Type / Scope**: Shared TypeScript settings.
*   **Proposed Changes**: `strict`, `noUncheckedIndexedAccess`,
    `exactOptionalPropertyTypes`, `target: "ES2022"`,
    `lib: ["ES2022", "DOM", "ESNext.Disposable"]`, `module` and
    `moduleResolution` `"NodeNext"`, `verbatimModuleSyntax`,
    `isolatedModules`, `skipLibCheck`, `noEmit`.

##### 5. `tsconfig.json` (Create)

*   **Type / Scope**: Source type check (also used by tsdown for declarations).
*   **Proposed Changes**: Extends the base; `include: ["src"]`; `types: []`
    so `src` cannot use Node-only globals.

##### 6. `tsconfig.test.json` (Create)

*   **Type / Scope**: Test, example, script and config type check.
*   **Proposed Changes**: Extends the base; `types: ["node"]`; includes
    `test`, `examples`, `scripts/**/*.ts` and `*.config.ts`; excludes
    `scripts/smoke/deno.ts` (checked by Deno in CI). `paths` maps
    `@iebraheem/pacekeeper`, `/fetch` and `/axios` to `src/index.ts`,
    `src/fetch.ts` and `src/axios.ts`.

##### 7. `eslint.config.js` (Create)

*   **Type / Scope**: ESLint flat config.
*   **Proposed Changes**: `ignores: ["dist", "coverage", "review", "scripts/smoke/deno.ts"]`;
    `@eslint/js` recommended; `typescript-eslint` `strictTypeChecked` with
    `parserOptions.projectService: { allowDefaultProject: ["*.js", "*.mjs", "*.cjs", "scripts/*.mjs", "scripts/smoke/*.mjs", "scripts/smoke/*.cjs"] }`;
    `tseslint.configs.disableTypeChecked` for `**/*.{js,mjs,cjs}`;
    `no-restricted-imports` forbids `node:*` inside `src/**`.

##### 8. `.prettierrc.json`, `.prettierignore` (Create)

*   **Type / Scope**: Formatter configuration.
*   **Proposed Changes**: `singleQuote: true`, `trailingComma: "all"`,
    `printWidth: 100`. Ignore `dist`, `coverage`, `package-lock.json`,
    `docs/`, `review/`.

##### 9. `vitest.config.ts` (Create)

*   **Type / Scope**: Test runner configuration.
*   **Proposed Changes**: `include: ["test/**/*.test.ts"]`;
    `passWithNoTests: true` (commits 2 and 3 have no tests); coverage with v8
    over `src/**`, thresholds 95% lines and functions, 90% branches;
    `resolve.alias` maps `@iebraheem/pacekeeper`, `/fetch` and `/axios` to the
    `src` files, matching item 6.

##### 10. `.gitignore`, `.editorconfig`, `LICENSE` (Create)

*   **Type / Scope**: Repository files.
*   **Proposed Changes**: `.gitignore`: `node_modules`, `dist`, `coverage`,
    `*.tgz`, `review/`. `.editorconfig`: two-space indent, LF. `LICENSE`: MIT,
    `Copyright (c) 2026 ebraheem`.

##### 11. `src/index.ts` (Create)

*   **Type / Scope**: Entry point placeholder.
*   **Proposed Changes**: `export {};`. Replaced in commit 16.

#### Commit 3: `build: dual ESM/CJS build and package checks`

##### 12. `tsdown.config.ts` (Create)

*   **Type / Scope**: Build configuration.
*   **Proposed Changes**: Entries `src/index.ts`, `src/fetch.ts`,
    `src/axios.ts`; formats `esm` and `cjs`; declarations on;
    `platform: "neutral"`; `target: "es2022"`; `sourcemap: true`; clean
    output. Output extensions are set so the files are exactly
    `dist/<entry>.js`, `dist/<entry>.cjs`, `dist/<entry>.d.ts` and
    `dist/<entry>.d.cts`.

##### 13. `package.json`, `package-lock.json` (Modify)

*   **Type / Scope**: Manifest and lockfile.
*   **Proposed Changes**: Add dev dependencies `tsdown`, `publint`,
    `@arethetypeswrong/cli`. Add:

    ```json
    "exports": {
      ".":       { "import": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
                   "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" } },
      "./fetch": { "import": { "types": "./dist/fetch.d.ts", "default": "./dist/fetch.js" },
                   "require": { "types": "./dist/fetch.d.cts", "default": "./dist/fetch.cjs" } },
      "./axios": { "import": { "types": "./dist/axios.d.ts", "default": "./dist/axios.js" },
                   "require": { "types": "./dist/axios.d.cts", "default": "./dist/axios.cjs" } },
      "./package.json": "./package.json"
    },
    "main": "./dist/index.cjs",
    "module": "./dist/index.js",
    "types": "./dist/index.d.cts"
    ```

    Scripts: `"build": "tsdown"`,
    `"check:package": "publint --strict && attw --pack . --profile node16"`
    (node16 profile: Node 10 resolution of subpaths is out of scope because
    engines is `>=22`), `"prepublishOnly": "npm run build && npm run check:package"`.

##### 14. `src/fetch.ts`, `src/axios.ts` (Create)

*   **Type / Scope**: Entry point placeholders.
*   **Proposed Changes**: `export {};`. Filled in commit 17.

#### Commit 4: `feat: add clock`

##### 15. `src/clock.ts` (Create)

*   **Type / Scope**: Internal module (L0).
*   **Proposed Changes**: `type TimerHandle = unknown`;
    `interface Clock { now(): number; wallNow(): number; setTimer(fn: () => void, ms: number, opts: { ref: boolean }): TimerHandle; clearTimer(h: TimerHandle): void }`;
    `MAX_TIMER_MS = 2_147_483_647`; `systemClock` as in the Technical Plan,
    clamping delays to `0..MAX_TIMER_MS`.

##### 16. `test/helpers/manual-clock.ts` (Create)

*   **Type / Scope**: Test helper.
*   **Proposed Changes**: `ManualClock implements Clock`. Constructor takes
    `{ now = 0, wallNow = Date.UTC(2026, 0, 1) }`; `now()` and `wallNow()`
    advance together. `async advance(ms)` moves time step by step to each due
    timer in time order, runs it, then awaits `flush()`. `pendingTimers()` and
    `refTimers()` return counts used to assert "no timers after dispose" and
    the ref rule. Delays are clamped like `systemClock`.

##### 17. `test/helpers/deferred.ts` (Create)

*   **Type / Scope**: Test helper.
*   **Proposed Changes**: `deferred<T>()` returns `{ promise, resolve, reject }`.
    `flush()` awaits one `setImmediate` through a promise, so every pending
    microtask has run when it resolves.

##### 18. `test/clock.test.ts` (Create)

*   **Type / Scope**: Unit test (real clock).
*   **Proposed Changes**: `now()` increases; a timer runs; a cleared timer does
    not run; a handle without `unref` does not throw; a delay above
    `MAX_TIMER_MS` is clamped (checked with a stubbed `setTimeout` that
    records its argument, so no warning is printed).

#### Commit 5: `feat: add error classes`

##### 19. `src/errors.ts` (Create)

*   **Type / Scope**: Module (L1).
*   **Proposed Changes**: `PacekeeperError extends Error` with
    `constructor(code, message)`, readonly `code`, and
    `[Symbol.for('pacekeeper.error')]: true`. Subclasses:
    *   `QueueFullError(key, size)`: `Queue for key "<key>" is full (<size> entries)`
    *   `DroppedError(key)`: `Call dropped from the full queue for key "<key>"`
    *   `ClearedError(key)`: `Queue cleared for key "<key>"`
    *   `DisposedError()`: `Pacer is disposed`

    `isPacekeeperError(value, code?)` checks the brand and the optional code.

##### 20. `test/errors.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: codes, names, exact messages; the guard accepts a
    plain object carrying the brand (another module copy) and rejects
    look-alikes without it.

#### Commit 6: `feat: add typed event emitter`

##### 21. `src/emitter.ts` (Create)

*   **Type / Scope**: Module (L1).
*   **Proposed Changes**: `Emitter<Events>` with `on` (returns unsubscribe),
    `off`, and `emit`; listeners copied before emitting; throws handled as in
    the Technical Plan and reported through an `onListenerError(error, event)`
    callback given at construction.

##### 22. `test/emitter.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: subscribe, unsubscribe, order, unsubscribe during
    emit, a throwing listener does not stop the others and is reported, a
    throwing `error` listener does not loop.

#### Commit 7: `feat: add rolling start window`

##### 23. `src/window.ts` (Create)

*   **Type / Scope**: Module (L1).
*   **Proposed Changes**: `StartWindow(limit, intervalMs)` with
    `nextAllowedAt(now)`, `record(now)`, `startsInWindow(now)`,
    `newestStart()` (`-Infinity` when empty).

##### 24. `test/window.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: `limit` starts allowed at once; the next is allowed
    exactly `intervalMs` after the oldest (a start at `t` no longer counts at
    `t + intervalMs`); correct after wrap-around; `limit: 1`; a recorded start
    counts once however long its call runs.

#### Commit 8: `feat: add priority queue`

##### 25. `src/queue.ts` (Create)

*   **Type / Scope**: Module (L1).
*   **Proposed Changes**: `PriorityQueue<T>` storing `Entry<T>` objects:
    `push(value, priority): Entry<T>`, `shift(): Entry<T> | undefined`,
    `remove(entry)`, `dropOldestLowest(): Entry<T> | undefined`,
    `lowestPriority(): number | undefined`, `size`, `clear(): Entry<T>[]`.

##### 26. `test/queue.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: higher priority first, FIFO within a priority,
    negative priorities, removal from the middle, removing the last entry of a
    priority drops it from the sorted array, `dropOldestLowest`, `clear`.

#### Commit 9: `feat: add Retry-After parsing and detection types`

##### 27. `src/detect.ts` (Create)

*   **Type / Scope**: Module (L1).
*   **Proposed Changes**: `Outcome` and `Detector` types;
    `parseRetryAfter(value: string, wallNow: number): number | null` with the
    grammar in the Technical Plan; `resolveRetryAfterMs(raw, wallNow)` for the
    number/string/other rules; `readHeader(headers, name)`, used by both
    detectors (`get()` if present, else case-insensitive property access).

##### 28. `test/detect.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**:
    *   Ported from `rate-limiter.spec.ts:168-217`: seconds (`"30"` → 30 000),
        an IMF-fixdate in the future, a missing header (`null`), and a past
        date, which now returns **0** (the reference returned `null`).
    *   rfc850 and asctime forms, including the two-digit-year rule.
    *   Ignored: `-5`, `1.5`, `0x10`, `1e3`, empty, a 400-digit number,
        lowercase month, 31 November, hour 24.
    *   Accepted: `" 30 "` (spaces trimmed).
    *   `resolveRetryAfterMs`: `NaN`, `-1` and `Infinity` ignored; `1500` used.

#### Commit 10: `feat: add lane with start limit, settle-once calls and core events`

##### 29. `src/types.ts` (Create)

*   **Type / Scope**: Public types.
*   **Proposed Changes**: `KeyOptions`, `PacerOptions`, `RunOptions`,
    `RunFn`, `PacerStats`, `CallResult`, `PacerEvents`, `KeyHandle`, exactly
    as written in the Technical Plan's Public API block.

##### 30. `src/options.ts` (Create)

*   **Type / Scope**: Module (L1).
*   **Proposed Changes**: defaults and `resolveKeyOptions(base, override, key)`
    applying every rule in the Input validation table;
    `validateRunArgs(fn, options)`; `validateForMs(forMs)`.

##### 31. `src/lane.ts` (Create)

*   **Type / Scope**: Module (L2).
*   **Proposed Changes**: the constructor from the Technical Plan; queue,
    window, `inFlight`, timer, `pump()` and `reschedule()` with only the
    window gate; `run()` returning a promise that settles through one
    `settle()` path; `start()` using `Promise.resolve().then(() => fn(ctx))`;
    events `queued`, `started`, `done` (`fulfilled`/`rejected`) and `idle`
    (busy-to-idle only).

##### 32. `test/options.test.ts`, `test/lane.start-limit.test.ts` (Create)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**:
    *   Every row of the Input validation table, with the message content.
    *   Ported from `rate-limiter.spec.ts`: FIFO pacing (`:61-83`), an empty
        window starts at once (`:85-97`), `fn` called once and never retried
        with errors passed through unchanged (`:129-153`).
    *   D-144 regression (from `rate-limiter.known-bugs.spec.ts:33-74`): with
        `limit: 2` the second call starts in the same window; with `limit: 4`
        four slow calls start in the first window.
    *   A synchronous throw rejects its caller, leaves `inFlight` at 0 after
        settling, and the other queued calls still run.
    *   `fn` has not run when `run()` returns, and has run after `flush()`.
    *   Event order `queued`, `started`, `done`, `idle` for one call; `idle`
        is not repeated by a second `pump()`.

#### Commit 11: `feat: add maxConcurrent gate`

##### 33. `src/lane.ts` (Modify)

*   **Type / Scope**: Module.
*   **Proposed Changes**: the `inFlight >= maxConcurrent` gate in `pump()`,
    and the "blocked only by concurrency" case in `reschedule()` (no ref'd
    timer).

##### 34. `test/lane.concurrency.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: `inFlight` never exceeds `maxConcurrent`; the two
    limits apply independently; `maxConcurrent: 1, limit: 1` gives "one at a
    time, at least `intervalMs` apart"; a lane blocked only by concurrency has
    no ref'd timer.

#### Commit 12: `feat: add abort, bounded queue and priorities`

##### 35. `src/lane.ts` (Modify)

*   **Type / Scope**: Module.
*   **Proposed Changes**: `priority`; abort before queueing and while queued,
    with one listener per signal per lane (`Map<AbortSignal, Set<Entry>>`);
    `maxQueueSize` with `reject` and `drop-oldest` and the strict tie rule;
    `done` results `aborted` and `dropped`.

##### 36. `test/lane.queue.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: every lifecycle row involving abort, overflow or
    priority; 10 000 queued calls on one signal leave exactly one listener
    (`getEventListeners(signal, 'abort')` from `node:events`, test-only) and
    zero after they settle; aborting a running call keeps its counts until
    `fn` settles and `fn` received the signal; with `maxQueueSize: 0` only a
    call that can start at once is accepted.

#### Commit 13: `feat: add pause, clear, dispose and idle handling`

##### 37. `src/lane.ts` (Modify)

*   **Type / Scope**: Module.
*   **Proposed Changes**: `pause({ forMs })`, `resume()`, `clearPause()`,
    `blockUntil(t)` (used in commit 15), `clearQueue()`, `onIdle()`,
    `dispose()`; the pause check and `updatePauseState()` in `pump()`;
    `paused`/`resumed` events; the unref'd pause-end timer; `done` results
    `cleared` and `disposed`.

##### 38. `test/lane.lifecycle.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**:
    *   A manual pause stops starts, arms a ref'd timer while calls are queued
        and an unref'd one when the queue is empty, and resumes by itself with
        one `resumed`.
    *   A longer `pause()` extends the end and emits `paused` again; a shorter
        one changes nothing.
    *   `resume()` does not end a Retry-After block; `clearPause()` does.
    *   `clearQueue()` and `dispose()` rejections and `done` results.
    *   `dispose()` resolves after running calls settle and leaves
        `pendingTimers() === 0`; a second `dispose()` returns the same promise;
        `run()` afterwards rejects with `DisposedError`.
    *   `onIdle()` resolves when empty.

#### Commit 14: `feat: add stats`

##### 39. `src/lane.ts` (Modify)

*   **Type / Scope**: Module.
*   **Proposed Changes**: `stats()` returning `PacerStats` as typed, with
    wall-clock `pausedUntil`.

##### 40. `test/lane.stats.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: D-145 regression (`longestRunningMs` is 7400 after
    7.4 s of running, from `rate-limiter.known-bugs.spec.ts:78-90`);
    oldest-wait port (`oldestWaitMs` is 12 400 after 12.4 s queued, from
    `rate-limiter.spec.ts:221-234`); zeros on an empty lane; `pauseReason`
    is the source with the later end.

#### Commit 15: `feat: add rate-limit detection and pause on Retry-After`

##### 41. `src/lane.ts` (Modify)

*   **Type / Scope**: Module.
*   **Proposed Changes**: detection after settle as in the Technical Plan;
    `remoteRateLimited` and `error` (`source: 'detector'`) events; with
    `pauseOnRetryAfter`, `blockUntil(now + min(delay, maxRetryAfterMs))` when
    the delay is greater than 0, before settling the caller.

##### 42. `test/lane.detection.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: fulfilled and rejected outcomes both reach the
    detector; a throwing `isRemoteRateLimit` or `retryAfter` still settles the
    caller and emits `error`; a delay of 0 or `null` causes no pause and no
    `paused`; the cap applies; a pause is applied only when enabled; a retry
    made straight away by the caller waits for the pause.

#### Commit 16: `feat: add Pacer with keyed lanes and eviction`

##### 43. `src/pacer.ts` (Create)

*   **Type / Scope**: Module (L3).
*   **Proposed Changes**: `Pacer`, `KeyHandle`, the lane map, the `''` default
    lane (not evictable), `keys` resolver applied once per lane creation with
    errors turned into rejected `run()` promises, eviction through
    `onEvictable`, `onIdle()` across lanes, idempotent `dispose()`, the
    conditional `Symbol.asyncDispose`, and the internal
    `createPacer(options, clock)` factory.

##### 44. `src/index.ts` (Modify)

*   **Type / Scope**: Public entry point (L4).
*   **Proposed Changes**: export `Pacer`, `PacekeeperError`, the four error
    classes, `isPacekeeperError`, and the public types from `types.ts`. It
    does not export `createPacer`, `Clock` or `parseRetryAfter`.

##### 45. `test/pacer.test.ts`, `test/eviction.test.ts` (Create)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**: keys are independent; resolver overrides apply and
    are validated; a resolver that throws makes `run()` reject and does not
    throw; `pacer.run` uses key `''`; `stats()`/`onIdle()` on an unknown key
    create no lane; a handle keeps working after its lane was evicted;
    eviction never happens while the window, a pause, the queue or a running
    call is active; re-creating an evicted key cannot exceed `limit` in any
    window; behaviour of `key()` and handles after `dispose()`.

#### Commit 17: `feat: add fetch and axios detectors`

##### 46. `src/fetch.ts`, `src/axios.ts` (Modify)

*   **Type / Scope**: Entry points.
*   **Proposed Changes**: `fetchDetector` and `axiosDetector` as in the
    Technical Plan, using `readHeader` from `detect.ts`.

##### 47. `test/fetch.test.ts`, `test/axios.test.ts` (Create)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**: detect 429; ignore 200 and other errors; 503 only
    when listed in `statuses`; the header read through `get()` and through
    plain properties; shapes that do not match return `false`.

#### Commit 18: `test: add property-based invariant tests`

##### 48. `package.json`, `package-lock.json` (Modify)

*   **Type / Scope**: Manifest and lockfile.
*   **Proposed Changes**: add dev dependency `fast-check`.

##### 49. `test/properties.test.ts` (Create)

*   **Type / Scope**: Property tests against `Pacer` through `createPacer` and
    `ManualClock`.
*   **Proposed Changes**: Random programs of up to 60 steps over 1-3 keys:
    run (random duration, priority, sync throw, outcome), abort, pause,
    resume, clearPause, Retry-After outcomes, clock advances, and a final
    dispose. `numRuns: 200`; the seed comes from `FC_SEED` when set, and
    fast-check prints it on failure. Invariants, checked from an event log and
    `stats()` after every step:
    *   every promise settles exactly once, each with its own call's outcome;
    *   no window of `intervalMs` holds more than `limit` starts per key;
    *   `inFlight` never exceeds `maxConcurrent` and is 0 when idle;
    *   no call starts before it was submitted;
    *   within one key and one priority, calls start in submission order;
    *   no idle gap (the reference model): after each step, every key with
        queued calls that is not paused and below `maxConcurrent` has
        `startsInWindow === limit`;
    *   after dispose, `pendingTimers() === 0`.

#### Commit 19: `test: add package and runtime smoke tests`

##### 50. `package.json`, `package-lock.json` (Modify)

*   **Type / Scope**: Manifest and lockfile.
*   **Proposed Changes**: dev dependency `esbuild`; scripts
    `"smoke": "npm run build && node scripts/smoke/run.mjs"` and
    `"check:browser": "npm run build && node scripts/check-browser.mjs"`.

##### 51. `scripts/smoke/esm.mjs`, `scripts/smoke/cjs.cjs` (Create)

*   **Type / Scope**: Smoke scripts.
*   **Proposed Changes**: import or require `@iebraheem/pacekeeper`, `/fetch`
    and `/axios`; run three calls through a pacer with `limit: 2,
    intervalMs: 50`; check the results and that the third started at least
    45 ms after the first; exit 0.

##### 52. `scripts/smoke/run.mjs` (Create)

*   **Type / Scope**: Smoke runner.
*   **Proposed Changes**: `npm pack` into a temporary directory, create a temp
    project, `npm install` the tarball there, run both smoke scripts, delete
    the temp directory.

##### 53. `scripts/smoke/deno.ts`, `scripts/smoke/bun.mjs` (Create)

*   **Type / Scope**: Runtime smoke scripts.
*   **Proposed Changes**: import `../../dist/index.js` and run the same
    three-call check.

##### 54. `scripts/check-browser.mjs` (Create)

*   **Type / Scope**: Bundle check.
*   **Proposed Changes**: bundle `dist/index.js`, `dist/fetch.js` and
    `dist/axios.js` with esbuild (`platform: "browser"`, `metafile: true`).
    Fail if the metafile lists any import starting with `node:` or naming a
    Node built-in, or if the output contains the identifier `process` or
    `Buffer`.

#### Commit 20: `chore: add repository metadata`

##### 55. `package.json` (Modify)

*   **Type / Scope**: Manifest.
*   **Proposed Changes**:
    `repository: { "type": "git", "url": "git+https://github.com/<owner>/<repo>.git" }`,
    `homepage` and `bugs`, using the URL from Open Questions. npm checks
    provenance against `repository.url`.

#### Commit 21: `ci: add CI and release workflows`

##### 56. `.github/workflows/ci.yml` (Create)

*   **Type / Scope**: GitHub Actions.
*   **Proposed Changes**: on push and pull request.
    *   Job `test`, matrix Node `22`, `24`, `26` (`actions/setup-node@v4`,
        npm cache): `npm ci`, `npm run format:check`, `npm run lint`,
        `npm run typecheck`, `npm run test:coverage`, `npm run build`,
        `npm run check:package`, `npm run smoke`, `npm run check:browser`.
        The Node 24 run uploads `dist/` as artifact `dist`.
    *   Job `deno` (needs `test`): download `dist`; `denoland/setup-deno@v2`
        with `deno-version: v2.x`; `deno run scripts/smoke/deno.ts`.
    *   Job `bun` (needs `test`): download `dist`; `oven-sh/setup-bun@v2`
        with `bun-version: latest`; `bun scripts/smoke/bun.mjs`.

##### 57. `.github/workflows/release.yml` (Create)

*   **Type / Scope**: GitHub Actions.
*   **Proposed Changes**: on tags `v*`;
    `permissions: { contents: read, id-token: write }`; Node 24 with
    `registry-url: https://registry.npmjs.org`; `npm install -g npm@^11.5.1`
    (trusted publishing needs npm 11.5.1 or later); fail unless
    `v$(node -p "require('./package.json').version")` equals
    `$GITHUB_REF_NAME`; `npm ci`, the same checks as CI; `npm publish`.

#### Commit 22: `docs: add README, changelog and examples`

##### 58. `README.md` (Create)

*   **Type / Scope**: Documentation.
*   **Proposed Changes**: install; quick start (CUJ 1); "How counting works"
    timeline (`limit: 2`, `intervalMs: 1000`, three calls); the limit counts
    starts, not running calls, and `maxConcurrent`; keys, the `''` key and
    eviction; abort, queue size, overflow tie rule and priorities; detection
    with fetch and axios, including the duplicate-header and `validateStatus`
    notes and a recipe for a fixed pause on a 429 without `Retry-After`;
    `retryAfter` numbers are milliseconds; pause on `Retry-After` and timed
    manual pauses; events, their order and `stats()`; shutdown and timers;
    the error table; guarantees, including the condition on Goal 3, and
    non-guarantees; the Risks table in user terms (key count, `8 × limit`
    memory, unbounded default queue, shared signals, background tabs, margin
    below the server's limit); runtime support; comparison with the
    alternatives in The Problem.

##### 59. `CHANGELOG.md` (Create)

*   **Type / Scope**: Documentation.
*   **Proposed Changes**: Keep a Changelog format; `Unreleased` lists the
    0.1.0 features.

##### 60. `examples/fetch.ts`, `examples/axios.ts` (Create)

*   **Type / Scope**: Examples written as user code.
*   **Proposed Changes**: each exports `async function main(baseUrl: string)`
    that imports from `@iebraheem/pacekeeper` (resolved to `src` by the alias
    in items 6 and 9), creates a pacer keyed per host with `limit: 5,
    intervalMs: 200, pauseOnRetryAfter: true`, sends 20 requests, and returns
    the client start times and results.

##### 61. `test/examples.test.ts` (Create)

*   **Type / Scope**: Integration test (real clock).
*   **Proposed Changes**: starts a `node:http` server on port 0 that answers
    200, except the 7th request, which gets 429 with `Retry-After: 1`. Runs
    each example's `main()`. Asserts from the returned client start times
    that no 200 ms window holds more than 5 starts (exact, measured on the
    client) and that no call started between the 429 and 950 ms after it
    (50 ms tolerance for timer delay). Test timeout 10 s.

##### 62. `package.json`, `package-lock.json` (Modify)

*   **Type / Scope**: Manifest and lockfile.
*   **Proposed Changes**: dev dependency `axios`.

#### Commit 23: `chore: release 0.1.0`

##### 63. `package.json`, `CHANGELOG.md` (Modify)

*   **Type / Scope**: Release.
*   **Proposed Changes**: version `0.1.0`; move `Unreleased` under `0.1.0`.

### Publishing (done by the author, not part of the commits)

1.  Enable 2FA on the `iebraheem` npm account (`auth-and-writes`).
2.  Create the GitHub repository from Open Questions and push `main`.
3.  First publish: npm trusted publishing is configured per package, so the
    first release is published by hand:
    `npm run build && npm publish --provenance=false` (provenance needs CI).
4.  On npmjs.com, add the GitHub repository and `release.yml` as the
    package's trusted publisher.
5.  Later releases: bump the version and push a `vX.Y.Z` tag; `release.yml`
    publishes with provenance.

These npm behaviours (trusted publishing per package, npm ≥ 11.5.1,
provenance checked against `repository.url`) were not verified from files
during review; check them against npm's documentation before step 3.

### Verification Plan

*   **Build**: `npm run typecheck`, `npm run build`.
*   **Unit tests**: `npm test` after every commit from commit 2.
*   **Static analysis**: `npm run lint`, `npm run format:check`.
*   **Coverage**: 95% lines and functions, 90% branches over `src`
    (`npm run test:coverage`).
*   **Package checks**: `npm run check:package`, `npm run smoke`,
    `npm run check:browser`.
*   **Integration**: `test/examples.test.ts` against a local server.
*   **Runtimes**: Node 24 locally; Node 22 and 26, Deno and Bun in CI.

--------------------------------------------------------------------------------

*Drafted with EGM*
