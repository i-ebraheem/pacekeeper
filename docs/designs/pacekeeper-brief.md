# Pacekeeper: Client-Side Pacer for Outgoing Calls (`@iebraheem/pacekeeper`)

* **Author:** ebraheem
* **Date:** 2026-12-15

## Overview

`@iebraheem/pacekeeper` is a scoped, public, MIT-licensed npm package. It paces outgoing calls so a caller stays under a remote endpoint's rate limit. It ships as dual ESM and CJS with TypeScript types and has no runtime dependencies. It targets Node (engines `>=22`, CI on Node 22, 24 and 26), and should also run in browsers, Deno and Bun.

It is a from-scratch re-implementation of an internal class, `/home/ebraheem/zeustra/live-api/src/common/structures/rate-limiter.ts`, which uses a sliding log of start timestamps plus an in-flight counter. The package is independent of the original service, and that service will not consume it. The re-implementation fixes the known defects by design and adds the following, all of which the author wants kept:

* keyed groups
* abort
* bounded and prioritized queues
* pluggable rate-limit detection
* opt-in pause-on-Retry-After
* events
* stats
* lifecycle control

This brief combines seven review lenses run in BRAINSTORM mode. Each lens read the reference source, its tests, or the consumer at `step-orchestrator.ts:236-300`. All source paths below are relative to `/home/ebraheem/zeustra/live-api/`.

## Analysis

### Reviewer status

| Lens | Role | Status |
| --- | --- | --- |
| `egm-design` | Skeptical Architect Brainstormer | completed |
| `egm-codebase-details` | Source Fidelity Brainstormer | completed |
| `egm-zoom-out` | Scope & Simplicity Brainstormer | completed |
| `egm-comprehension` | Naive Adopter Brainstormer | completed |
| `egm-implementation-readiness` | Implementation Readiness Brainstormer | completed |
| `egm-structural` | Structural Brainstormer | completed |
| `egm-inventive-catalyst` | Inventive Catalyst Brainstormer | completed |

### Verification of the known defects against the source

The codebase-details lens traced each defect by reading the code, not by running it.

* **D-144 (confirmed):** `rate-limiter.ts:93-94`. With `maxRequests=2`, the first call leaves zero free slots, and the drain loop sleeps for the whole window (`:100`). Calls that finish during that sleep cannot wake it, because `:84` returns early while `draining` is true.
* **D-145 (confirmed):** the `running` map (`:22`) is only read, at `:52`. Nothing ever writes to it.
* **Synchronous throw from `fn` (confirmed, and worse than stated):** `item.fn()` at `:120` throws before `.then` is attached.
  * The start timestamp and the `inFlight` increment are never undone.
  * The throw exits the `for` loop at `:105`, so every other item already spliced off the queue is lost and never settles.
  * With `maxRequests=1`, the limiter stalls permanently.
* **Throwing `onRateLimited` (partly corrected):** a synchronous throw at `:126` skips `item.reject` at `:129`, so the caller hangs. An async callback that rejects does not block `reject`; it produces an unhandled rejection instead. The consumer passes an async callback (`step-orchestrator.ts:259`).
* **Other confirmed defects:**
  * `extractRetryAfter` is private but documented as overridable (`:142-144`).
  * `sleep` cannot be cancelled and is not unref'd (`:185-187`).
  * The queue is unbounded (`:74`).
  * Clocks are mixed: `Date.now` at `:51,74` and `performance.now` at `:117,169,181`.
  * In the consumer, the first config for a key wins (`step-orchestrator.ts:248-266`), and the static map is never pruned.

### Defects and behaviours the concept omitted

* **Retry-After parsing is too loose (`:155-165`):** `Number()` accepts `"-5"`, `"1.5"`, `"0x10"` and `"1e3"`, and turns whitespace into 0. HTTP-dates are read with `Date.parse`, whose results differ between engines. Very large values are not capped.
* **Error shapes the parser misses:**
  * ky-style `Headers` objects under `err.response.headers`
  * got's `statusCode`
  * a status given as the string `"429"`
  * a 503 response carrying Retry-After, which is ignored and pinned by `rate-limiter.spec.ts:199-200`
* **`fn` starts synchronously inside `run()`:** this is why every source test needs `flush()`. The new library must choose between synchronous start and microtask start, because the choice affects event ordering, abort checks and re-entrancy.
* **The long-wait warning would be lost:** the consumer warns after 9 minutes of waiting and prints `describe()` (`step-orchestrator.ts:279-286`). The `started` event and `stats()` must carry `waitMs`, oldest-wait and longest-run per key so this signal survives.
* **The window boundary is half-open:** `pruneWindow` uses `<= cutoff` (`:170`), and `rate-limiter.spec.ts:74-78` pins that. Keep it as specified behaviour.

### Inventive contradictions and resolutions

1. **Counting each call once vs. the old combined cap.** The old formula also capped concurrency at `maxRequests`. The consumer's default (`maxRequests: 1, delayInMsec: 1000`) really meant "one at a time, at least 1 s apart".
   * Fixing D-144 removes that implicit concurrency cap. A slow call no longer blocks the next start, so slow calls can pile up without limit.
   * **Resolution:** treat the start window and `maxConcurrent` as two independent gates, checked separately rather than as one subtraction.
   * The open question is the default for `maxConcurrent`. Design recommends `Infinity`, documented prominently; codebase-details warns that this lets slow calls accumulate.
   * The CHANGELOG and README need a migration note on the change in throughput.
2. **Client-measured window vs. server-counted arrivals.** Network jitter can compress starts on the wire, and clock skew is a fixed limit that cannot be removed.
   * **Resolution:** promise only the client-side invariant.
   * Offer a `headroom` option (a fraction of `limit`, or extra milliseconds on the interval). Optionally offer `countFrom: 'settle'`.
   * Recommend a safety margin in the README.
3. **Idle eviction vs. keeping the rate limit.** Evicting a key while its starts are still inside the window, or while a Retry-After pause is active, recreates the key empty. That allows up to 2x `limit` in one interval, which is the p-queue failure the author rejected.
   * **Resolution:** evict a key only when all of these hold:
     * its queue is empty
     * nothing is in flight
     * it is not paused
     * its last start plus `interval` (and `idleMs`) is in the past
   * Check this lazily from the scheduler. A separate sweep timer is not needed.
   * Make key handles thin: each handle stores the key and looks up the lane on every call, so a held handle can never become a stale copy with its own state.
4. **Priorities vs. starvation and drop-oldest.**
   * **Resolution:** use one FIFO queue per integer priority level, with optional aging (effective priority rises with wait time divided by `agingMs`).
   * Define drop-oldest as "the oldest item among the lowest priority". Define what happens when the incoming item is itself the lowest priority.
   * Decide whether `maxQueueSize` applies per key or across the whole group.
5. **Pause-on-429 is useful but can surprise.** The library never retries, but the caller's own retry lands in a paused queue, so the caller's backoff and the pause add together.
   * **Resolution:** extract a per-key primitive (`blockUntil(t)` / `penalize(ms)`). Opt-in pause-on-Retry-After becomes a thin policy on top of it.
   * Cap the pause with `maxRetryAfterMs`. Ignore negative or NaN values.
   * When pauses overlap, extend to the latest end time; do not add them.
   * Emit `paused` and `resumed` events that carry the source and the end time.
   * Keep the manual pause and the Retry-After pause as separate flags.
6. **Timers that do not hold the process open vs. promises that must settle.** Lenses disagree on unref:
   * zoom-out wants unref'd timers;
   * design wants timers kept ref'd, with unref opt-in;
   * inventive-catalyst wants the timer ref'd only while real work is queued, with housekeeping unref'd.

   If a timer is unref'd while calls are queued, Node can exit with promises that never settle and give no warning. Recommended resolution: keep the timer ref'd while calls are queued, unref it for housekeeping, and detect unref support with `t?.unref?.()`. Use one re-armable timer per limiter, never one per call.
7. **Many features vs. a small, reviewable core.** All the features are kept, but they multiply the state space.
   * **Resolution:** a layered core with composable gates (rate window, concurrency, pause).
   * Keyed groups are written as a wrapper over the core.
   * The fetch and axios helpers live in subpath exports that can be tree-shaken away.
8. **User hooks vs. caller safety.**
   * **Resolution:** wrap `fn` so a synchronous throw becomes a rejection, using `new Promise(r => r(fn(signal)))` rather than `Promise.try`, which may be missing on the minimum Node version.
   * Run hooks and event listeners inside try/catch. Their errors go to an `error` event and never affect the caller's promise or the counters.
   * The library never logs on its own.
9. **Sliding-log precision vs. memory.**
   * **Resolution:** allocate a `Float64Array(limit)` ring buffer per key. When it is full, the next start is allowed at `ring[head] + interval`. That check is O(1) and needs no `shift()`.
   * An opt-in bucketed log for very large limits is possible later.

### Suggested patterns

* **Layered modules with one-way dependencies:**
  * L0 `clock`: injectable `now()` and `setTimer`, and the only module that touches real time.
  * L1 pure `policy` (ring buffer, admission check, `nextEligibleAt`), stable priority `queue` (`removeById`, `evictOldest`), and leaf modules `errors` and `detect`.
  * L2 `lane`: the state machine for one key.
  * L3 `registry`: key-to-lane map, override resolution, eviction.
  * L4 public facade.
* **Call lifecycle table:**
  * Normal path: `queued -> started -> fulfilled | rejected`.
  * A queued call can instead end as `aborted`, `dropped`, `cleared` or `disposed`.
  * Each row gives the trigger, the effect on the window and concurrency counts, the event emitted, and the error the caller receives.
  * Settle-once behaviour is built into the lane, not added as scattered checks.
* **Key state** is two independent flags (occupancy active or idle; paused or not), with `evicted` and `disposed` as terminal states.
* **Abort rules:**
  * aborted before enqueue: reject immediately, use no slot;
  * aborted while queued: remove from the queue, reject with `signal.reason`, use no slot;
  * aborted while running: pass `signal` to `fn`, and keep the window and concurrency slots held until `fn` settles.
* **Per-key configuration** comes from a construction-time resolver, `keyOptions(key) => Partial<Options>` (or a `keys` record). This replaces the old first-config-wins behaviour. If `key(k, opts)` is kept, conflicting options must throw.
* **Hooks classify outcomes, not only errors:** `{ ok: true, value } | { ok: false, error }`. `fetch` resolves on a 429, so a hook that only sees errors never sees fetch 429s.
* **Errors carry a stable `name` and `code`** (for example `ERR_QUEUE_FULL`, `ERR_DROPPED`, `ERR_CLEARED`, `ERR_DISPOSED`), plus `isPacekeeperError()` guards. `instanceof` fails across the dual ESM/CJS copies.
* **Events use a small typed `on`/`off` emitter** that returns an unsubscribe function, or `EventTarget`. Node's `EventEmitter` is not available in every target runtime. Every payload includes `key`, queue depth and timings.
* **Optional later addition:** learn tighter limits from `RateLimit-Remaining`/`RateLimit-Reset` or the IETF `RateLimit`/`RateLimit-Policy` headers. These may only tighten the configured limit, never loosen it. Opt-in.

### Secondary trade-offs

* A ring buffer costs 8 x `limit` bytes per key from creation. Memory is bounded by configuration, not by traffic.
* Aging makes start order less predictable and weakens what a high priority guarantees.
* Hook failures only become visible if someone listens to the `error` event.
* Extra subpath exports mean more entries in the exports map to maintain and verify.
* A strict eviction rule holds each key's memory for at least one `interval` after its last call.
* `headroom` and `countFrom` lower throughput a little and add concepts for users to learn.

### Prior art (zoom-out)

Rejecting p-queue and bottleneck is reasonable. The comparison leaves out:

* `p-throttle`, which has a `strict` rolling mode and AbortSignal support;
* `p-throttle` combined with `p-limit`;
* `limiter`, a token bucket;
* `rate-limiter-flexible`'s `RateLimiterQueue`.

Check their current state before the README claims a gap. The case for building this package is the combination: rolling window, concurrency, keyed groups with safe eviction, bounded queues, Retry-After pause, settle-once guarantees, and zero dependencies. "Fixed windows" alone is not enough of a reason.

### What the README must promise

* **Promise:**
  * The exact invariant: no more than `limit` starts in any half-open window of length `interval`, measured on the client's monotonic clock.
  * No more than `maxConcurrent` calls in flight at once.
  * `fn` runs at most once and is never retried. Errors from `fn` pass through unchanged.
  * Every `run()` promise settles exactly once, including on a synchronous throw, a throwing hook, abort, clear and dispose.
  * `dispose()` leaves no live timers.
  * Calls run FIFO within a priority.
  * Abort behaves differently for queued and running calls (see the abort rules above).
  * The pause applies per key, is capped, and is opt-in.
  * Eviction is safe, and the README says when it happens.
* **Document:**
  * the error table (class, `code`, cause);
  * a "How counting works" timeline, for example `limit: 2`, `interval: 1000`, three calls;
  * separate paragraphs for fetch and axios detection;
  * browser timer throttling in background tabs;
  * a migration table from `describe()`, `maxRequests` and the old D-144 semantics.
* **Do not promise:**
  * distributed or multi-process limiting (N processes get N x `limit`);
  * that 429s cannot happen;
  * retries or backoff;
  * fairness across keys;
  * persistence across restarts;
  * server-side throttling.

### Ideal Final Result

A caller writes `await pacer.key(host).run(() => fetch(url), { signal })` and gets three guarantees:

* no more than `limit` starts in any rolling `interval`, minus any headroom chosen;
* no more than `maxConcurrent` calls in flight;
* every promise settles.

The limiter does this with one timer that sleeps until the exact next eligible time, with memory bounded by configuration, and with no polling, retries or background sweeps. After `dispose()` nothing remains. Keyed groups and HTTP helpers are thin layers that could be removed without changing the core.

## Goals vs. Non-Goals

### In-Scope Goals

* A rolling-window start limit (`limit` per `intervalMs`) and an independent optional `maxConcurrent` (default `Infinity`). Each call counts once, at start.
* An optional global limit across all keys (`global: { limit, intervalMs }`).
* Keyed groups (`limiter.key(k).run(fn)`), per-key overrides through a construction-time resolver, and safe idle-key eviction.
* A per-call `AbortSignal`, `maxQueueSize` with reject or drop-oldest overflow, and priorities that are FIFO within a level.
* Pluggable `isRemoteRateLimit` and `retryAfter` hooks that see outcomes (value or error), with built-in fetch and axios helpers that use structural typing only.
* Opt-in, capped pause-on-Retry-After scoped to one key. The library never retries.
* Events (`queued`, `started`, `done`, `remoteRateLimited`, `paused`, `resumed`, `idle`, `error`); a `stats()` snapshot including `longestRunningMs` and `waitMs`; `onIdle()`; and `pause`, `resume`, `clearPause`, `clearQueue`, `dispose`.
* A fix for every listed defect, plus the omitted ones: strict Retry-After parsing, synchronous-throw queue loss, and an injected monotonic clock.
* Dual ESM and CJS with per-condition types, zero runtime dependencies, and Node, browser, Deno and Bun compatibility.
* Fake-clock tests for every defect, property-based invariant tests, a README, a CHANGELOG, CI, and small commits ordered by code dependency.

### Out-of-Scope Non-Goals

* Retrying calls or applying backoff.
* Distributed or multi-process coordination, and persisting state across restarts.
* Server-side (inbound) request throttling.
* Fairness across keys.
* `headroom` and `countFrom` options (possible later additions, not in 1.0).
* Being consumed by the original live-api service, or keeping its option names and `describe()` format.
* Exporting internal lanes or policies publicly before 1.0.

## Alternatives Weighed

* **Publishing unscoped `pacekeeper`.** Rejected by author: chose the `@iebraheem` scope for its ownership signal and to avoid a race for the name.
* **Engines `>=` latest LTS (Node 26).** Rejected by author: nothing newer is needed and Node 22 and 24 remain supported.
* **Engines `>=20`.** Rejected by author after review: Node 20 reached end-of-life on 2026-04-30 and CI would never test it. Engines is `>=22`, matching the CI matrix.
* **Keeping the package minimal.** Rejected by author: all planned features are kept. The lenses recommend staging them in layers rather than cutting any.
* **Adopting p-queue.** Not chosen: its fixed-interval windows allow up to 2N calls across a window boundary, and it has no keyed groups.
* **Adopting bottleneck.** Not chosen: it has keyed groups, but its last release was in February 2023 and it is effectively unmaintained.
* **Composing `p-throttle` (strict mode) with `p-limit`.** Raised by zoom-out and not yet evaluated by the author. It gives rolling windows plus concurrency, but no keyed eviction, Retry-After pause or bounded-queue policies.
* **Pause-on-429 on by default.** Not chosen: opt-in is the default. No lens disagreed; design and comprehension explicitly agree.
* **Node `EventEmitter` for events.** Not recommended: it is not available in browsers or Deno without Node compatibility, so a typed emitter or `EventTarget` is preferred.
* **Fixed-window or token-bucket algorithms.** Not recommended: they do not match the rolling-window invariant. A sliding log in a ring buffer is preferred.
* **Per-call `key(k, opts)` overrides that silently merge.** Not recommended: this brings back the first-config-wins defect. Use a resolver, or throw on conflict.

## Key Decisions & Staging for Next Steps

### Decided

* Scoped public package `@iebraheem/pacekeeper` (`publishConfig.access: "public"`), MIT license, engines `>=22`, CI on Node 22, 24 and 26.
* Dual ESM and CJS, TypeScript types, zero runtime dependencies.
* All planned features are kept. Not p-queue, not bottleneck.
* Each call counts once per window, at start.

Decided after the Goldfish review (author accepted all recommendations, 2026-12-15):

1. **Engines:** `>=22`. Avoid `Promise.try`; feature-detect `AbortSignal.any`.
2. **`maxConcurrent`:** defaults to `Infinity`. The README has a section "the limit counts starts, not running calls" with a migration note for users of the old combined cap.
3. **Start of `fn`:** on a microtask, wrapped so a synchronous throw becomes a rejection and releases the slot.
4. **Timers:** ref'd while calls are queued or a pause is active, unref'd for idle housekeeping (feature-detected), so queued promises cannot be orphaned at process exit.
5. **Abort and lifecycle:** an aborted queued call rejects with `signal.reason`; abort after start does not cancel `fn` (the caller passes the signal to `fn` itself). `dispose()` rejects queued calls with `DisposedError` and lets running calls finish; `run()` after dispose rejects with `DisposedError`; `key()` after dispose throws.
6. **Priority:** a higher number runs first; ties keep arrival order; no aging. Drop-oldest removes the oldest call at the lowest priority. `maxQueueSize` applies per key.
7. **Pause:** opt-in `pauseOnRetryAfter`. `resume()` does not cancel a Retry-After pause; `clearPause()` does. `maxRetryAfterMs` caps the pause (default 60000). Only 429 counts by default; 503 is opt-in.
8. **Events and naming:** a small typed emitter with no Node dependency. Names: `isRemoteRateLimit`, `remoteRateLimited` event, `clearQueue()`, `intervalMs`.
9. **Global limit:** optional `global: { limit, intervalMs }` shared by all keys, checked in addition to each key's own limit.
10. **`headroom` and `countFrom`:** not in 1.0; listed as possible additions.

### Staging

Commits are ordered by code dependency. Each step ends with lint, typecheck and tests passing.

1. **Scaffold:**
   * `package.json` with `"type": "module"`, `sideEffects: false`, a `files` allowlist, `packageManager` and a lockfile;
   * tsup or tsdown emitting `.js`, `.cjs`, `.d.ts` and `.d.cts`;
   * Vitest with a canary test asserting that the faked `performance.now()` advances;
   * the CI matrix.

   Gate: `publint` and `@arethetypeswrong/cli` pass.
2. **Clock and timer module** (injectable, single re-armable timer, feature-detected unref).
3. **Error classes with `code`, and the typed emitter.**
4. **Pure policy:** ring buffer and admission check. Port the D-144 test from `rate-limiter.known-bugs.spec.ts` as a passing regression test. Add a property test that no window contains more than `limit` starts.
5. **`maxConcurrent` as an independent gate.**
6. **Stable priority queue,** `maxQueueSize` and both overflow policies.
7. **Lane state machine:** abort, `pause`/`resume`/`clear`/`dispose`, `onIdle`, settle-once. Gate: zero pending timers after `dispose`, and a synchronous throw releases its slot and does not lose queued items.
8. **`stats()` and events.** Port the D-145 test against `longestRunningMs`. Add `waitMs`.
9. **Detection:** strict `parseRetryAfter`, outcome-based hooks, and the `/fetch` and `/axios` subpaths. Then the opt-in pause using `blockUntil`. Gate: a throwing hook still settles the caller's call.
10. **Keyed registry:** resolver-based overrides, thin handles, safe eviction. Gate: a test showing that eviction cannot cause a burst over the limit.
11. **Cross-runtime checks:** Deno and Bun smoke jobs, an ESM and CJS `require`/`import` smoke test, and a browser bundle check.
12. **Property-based tests** (fast-check as a dev dependency) over random sequences of run, abort, pause, resume, Retry-After, evict and dispose. Invariants:
    * every promise settles exactly once;
    * no window contains more than `limit` starts;
    * in-flight calls never exceed `maxConcurrent` and return to 0 once idle.
13. **Release:** two runnable examples as integration tests (a fetch client and an axios client keyed per host), the README with the sections listed above, a CHANGELOG with migration notes, and publishing through GitHub Actions trusted publishing with provenance.
    * Before publishing, confirm the npm account owns the `@iebraheem` scope and has 2FA enabled.
    * Start at `0.1.0`.
    * Optionally ship releases in this order: core in 0.1, queue in 0.2, keys in 0.3, detection in 0.4, and 1.0 only after the API has been used for a while.

### Tests to port from the source

* **Port as behaviour specs:**
  * constructor validation (`rate-limiter.spec.ts:33-45`, with new messages);
  * FIFO pacing (`:61-83`);
  * empty window (`:85-97`);
  * call once, never retry (`:129-153`);
  * the Retry-After cases (`:168-217`, rewritten for `retryAfter()`);
  * the property tests in `rate-limiter.edge.spec.ts:72-120`.
* **Do not port:**
  * tests that tie concurrency to the limit (`rate-limiter.spec.ts:99`, `rate-limiter.edge.spec.ts:100`); keep them only as a `maxConcurrent` property;
  * the `describe()` string formats;
  * the `maxRequests=1`-only comment;
  * the Jest-specific `itKnownBug` helper.
* **Add:** a "starts as many calls as allowed" property, which the source left out on purpose (`rate-limiter.edge.spec.ts:8-10`).
