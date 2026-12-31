# @iebraheem/pacekeeper

Pace outgoing calls so your program stays under a remote service's rate limit.

Wrap each call in `run()`. The pacer starts it only when that keeps you inside
your limits: at most `limit` starts in any rolling `intervalMs` window, and at
most `maxConcurrent` calls running at once. Each key (usually an API host) has
its own limits and queue. The pacer can also pause a key when the server
answers `429` with a `Retry-After` header.

It never retries a call and never changes its result. It has no runtime
dependencies, ships ES module and CommonJS builds with TypeScript types, and
runs on Node 22+, Deno, Bun and in browsers.

```sh
npm install @iebraheem/pacekeeper
```

## Quick start

```ts
import { Pacer } from '@iebraheem/pacekeeper';
import { fetchDetector } from '@iebraheem/pacekeeper/fetch';

// The API allows 10 requests per second.
const pacer = new Pacer({ limit: 10, intervalMs: 1000, detector: fetchDetector() });

const responses = await Promise.all(urls.map((url) => pacer.run(() => fetch(url))));
```

With 50 URLs, 10 requests start at once. Each later request starts as soon as
the request that started 1000 ms before it leaves the window. No 1000 ms span
contains more than 10 starts. Every promise resolves with its own `Response`,
unchanged, including 429 responses.

To pace a function you call in many places, wrap it once:

```ts
const getUser = pacer.key('api.example.com').wrap((id: string) => fetch(`/users/${id}`));
await getUser('42'); // same as api.run(() => fetch('/users/42'))
```

A wrapped function receives only its own arguments, not the call's
`signal`, so `wrap()` accepts `signal` and `priority` but not `timeoutMs`;
use `run()` when `fn` needs the signal.

## How counting works

The limit counts **starts**, not running calls. Each call counts once, from the
moment its `fn` begins, and stays in the window for `intervalMs`. The window is
half-open: a call that started exactly `intervalMs` ago no longer counts.

With `limit: 2, intervalMs: 1000` and three calls submitted at 0 ms:

```text
time (ms)   0         500        1000       1500
call A      start ──────── (still running) ─────▶
call B      start ── done
call C      waits ....................  start
                                        ▲ A's start left the window
```

C starts at 1000 ms even though A is still running: A's start no longer
counts. To limit how many calls run at the same time, set `maxConcurrent`. The
two limits are checked independently; neither reduces the other.

```ts
// At most 5 starts per second, and at most 2 running at once.
new Pacer({ limit: 5, intervalMs: 1000, maxConcurrent: 2 });
```

## Keys

Calls on different keys never wait for each other. `pacer.run()` uses the
key `''`.

```ts
const pacer = new Pacer({
  limit: 10,
  intervalMs: 1000,
  // Per-key overrides, resolved once when a key is first used.
  keys: (host) => (host === 'slow.example.com' ? { limit: 1, maxConcurrent: 1 } : undefined),
});

const api = pacer.key(new URL(url).host);
await api.run(() => fetch(url));
```

Per-key settings come only from the `keys` resolver given to the constructor,
so two parts of a program cannot configure one key differently. The resolver
may return only per-key options; `keys` and `evictIdleAfterMs` apply to the
whole pacer.

`keys` is a function, not a table of keys. Keys are never declared in advance:
any string works, and the resolver is asked for that key's settings when its
state is created. For a fixed list, look the key up in an object:

```ts
import { Pacer, type KeyOptions } from '@iebraheem/pacekeeper';

const limits: Record<string, Partial<KeyOptions>> = {
  'api.github.com': { limit: 80, intervalMs: 60_000 },
  'slow.example.com': { limit: 1, maxConcurrent: 1 },
};
const pacer = new Pacer({ limit: 10, intervalMs: 1000, keys: (k) => limits[k] });
```

When several endpoints share one quota, send them all through one key, for
example `pacer.key('api.github.com')`. Nesting one pacer inside another does
not keep either limit exact.

### Key lifecycle

Four separate things are involved:

| Piece       | What it is                                                                                   | How long it lives                                                    |
| ----------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Pacer       | The object from `new Pacer()`: options, the `keys` resolver, listeners and a table of states | Until `dispose()` or the end of the process                          |
| Key         | A string such as `'api.github.com'`; only a name                                             | Any string can be used at any time                                   |
| Key state   | The bookkeeping for one key, stored in the pacer's table under its name                      | Created on first use, removed when unused, created again on next use |
| `KeyHandle` | What `pacer.key(k)` returns; it remembers the pacer and the name, nothing else               | As long as you keep it                                               |

A key's state holds its queue, the log of its last `limit` start times, the
number of running calls, its pauses (manual, `Retry-After`, quota), its
resolved options, and one timer.

**Created.** The first `run()` (or `pause()`) on a key with no state creates
it: the pacer calls `keys(k)`, merges the result into the base options and
stores the state. `stats()`, `onIdle()`, `resume()`, `clearPause()`,
`clearQueue()` and `pacer.key(k)` itself never create state; `stats()` returns
zeros instead.

**Removed.** A key's state is removed once all of these are true:

- nothing is queued or running on it,
- no pause is active,
- its newest start is at least `intervalMs` old,
- nothing has started or finished on it for `evictIdleAfterMs` (default
  60 000 ms).

Using the key before then pushes removal back. With `limit: 2, intervalMs:
1000` and a last call that finishes at 5 s, the state is removed at 65 s.

**Created again.** The next `run()` on that key creates fresh state, calling
`keys(k)` again, so settings that come from changing config are picked up then.
Your code does nothing special: there is no need to check whether a key exists
or to register it again.

Removal never changes how calls are paced. By then the queue is empty, no
pause is active (a `Retry-After` is never forgotten), and every recorded start
is older than `intervalMs`, so none still counts against the limit. A fresh
state makes the same decisions the old one would have. What disappears is the
key's entry in `pacer.stats()`; the pacer keeps no lifetime totals either way,
so count calls or 429s from events if you need them.

A `KeyHandle` looks its key up on every call, so one created at startup keeps
working across removals:

```ts
const github = pacer.key('api.github.com'); // once, at startup

await github.run(() => fetch(a)); // creates the state
// ... unused for a while: the state is removed ...
await github.run(() => fetch(b)); // creates it again; same handle, same settings
```

Exceptions: the `''` key (used by `pacer.run()`) is never removed;
`evictIdleAfterMs: Infinity` keeps every key's state until `dispose()`, which
only suits a small, fixed set of keys; and `dispose()` removes everything for
good.

Derive keys from a bounded set (hosts you call), not from untrusted input: each
key holds a queue, a start log and a timer.

## Cancelling, queue size and priority

```ts
const controller = new AbortController();
const result = pacer.run(({ signal }) => fetch(url, { signal }), {
  signal: controller.signal,
  priority: 1, // higher starts first; equal priorities start in arrival order
});
controller.abort();
```

- Aborting a **queued** call removes it; it rejects with `signal.reason` and
  counts as no start. Aborting a **running** call does not stop it: the
  signal `fn` receives aborts with the same reason, and `fn` decides what to
  do. `fn` always receives a signal, even when you pass none; it is the
  pacer's own, which follows yours.
- `timeoutMs` aborts the signal `fn` receives that many milliseconds after the
  call **starts** (queue time does not count), with a `TimeoutError` as the
  reason. `fetch` and axios then reject with that error. A `fn` that ignores
  its signal keeps running, and its result is passed back unchanged.

  ```ts
  await pacer.run(({ signal }) => fetch(url, { signal }), { timeoutMs: 10_000 });
  ```

- `maxQueueSize` (default `Infinity`, per key) bounds the queue. When it is
  full, `overflow: 'reject'` (default) rejects the new call with
  `QueueFullError`. `overflow: 'drop-oldest'` removes the oldest call of the
  lowest priority (it rejects with `DroppedError`), unless the new call's
  priority is lower than every queued call's, in which case the new call is
  rejected. With `maxQueueSize: 0`, a call is accepted only if it can start at
  once.
- The default queue is unbounded: a producer that is faster than the limit
  will grow it without end. Set `maxQueueSize` if that can happen.

## Detecting the server's rate limit

Detection is off until you pass a `detector`. Two are built in:

```ts
import { fetchDetector } from '@iebraheem/pacekeeper/fetch';
import { axiosDetector } from '@iebraheem/pacekeeper/axios';

fetchDetector(); // a fulfilled Response with status 429
axiosDetector({ statuses: [429, 503] }); // a rejected axios error with one of these statuses
```

- `fetch` **resolves** on a 429, so `fetchDetector` inspects the value `fn`
  resolves with. Return the `Response` itself from `fn`, not something derived
  from it.
- axios **rejects** on a 429, so `axiosDetector` inspects the error. If your
  `validateStatus` accepts 429, the 429 arrives as a fulfilled value and
  `axiosDetector` does not see it.
- If a response carries `Retry-After` twice, `Headers.get` joins the values
  (`"30, 30"`); that is not a valid value and is ignored.

A detector is any object with `isRemoteRateLimit(outcome)` and an optional
`retryAfter(outcome)`. `outcome` is `{ ok: true, value }` or
`{ ok: false, error }`. `retryAfter` returns a delay in **milliseconds** as a
number, or a raw `Retry-After` header string (seconds or an HTTP date).

```js
// A client that throws { status, headers } errors.
const detector = {
  isRemoteRateLimit: (o) => !o.ok && o.error?.status === 429,
  retryAfter: (o) => o.error?.headers?.['retry-after'],
};
```

A detector that throws never affects the call; the error is reported through
the `error` event.

### Pausing on `Retry-After`

```ts
new Pacer({ limit: 10, intervalMs: 1000, detector: fetchDetector(), pauseOnRetryAfter: true });
```

With `pauseOnRetryAfter: true`, a detected rate limit that carries a valid
`Retry-After` stops the key from starting calls until that time. Each pause is
capped by `maxRetryAfterMs` (default 60 000 ms). Overlapping pauses end at the
latest end time; they do not add up. Other keys continue. The failed call
itself is passed back to you unchanged and is not retried. Detection runs
before your promise settles, so a retry you make straight away waits for the
pause.

A 429 without a valid `Retry-After` causes no pause unless you set
`fallbackPauseMs`; then the key pauses for that long (also capped by
`maxRetryAfterMs`). A `Retry-After` of 0 or a date in the past means the
server asked for no wait, so it never pauses. All three HTTP-date formats from
RFC 9110 are accepted.

```ts
// Pause 5 s on a 429 that does not say how long to wait.
new Pacer({
  limit: 10,
  intervalMs: 1000,
  detector: fetchDetector(),
  pauseOnRetryAfter: true,
  fallbackPauseMs: 5000,
});
```

### Pausing when the quota runs out

Many APIs report how many requests you have left, in headers such as
`X-RateLimit-Remaining` and `X-RateLimit-Reset`. With
`pauseOnQuotaExhausted: true`, the key pauses as soon as a response says
nothing is left, until the quota resets, so the next call does not earn a 429.

```ts
new Pacer({
  limit: 10,
  intervalMs: 1000,
  detector: fetchDetector(),
  pauseOnQuotaExhausted: true,
  maxRetryAfterMs: 3_600_000, // quotas often reset hourly; allow pauses that long
});
```

- Every response is checked, not only 429s. `fetchDetector` reads fulfilled
  `Response`s; `axiosDetector` reads fulfilled responses and the response
  inside an error.
- Understood headers; the first that says how many requests are left decides:
  - `RateLimit`, in every form the IETF draft has had: `"default";a=0;w=30`,
    `"default";r=0;t=30` and `limit=10, remaining=0, reset=30`;
  - `RateLimit-Remaining` with `RateLimit-Reset`;
  - `X-RateLimit-Remaining` with `X-RateLimit-Reset-After` (seconds) or
    `X-RateLimit-Reset`.

  A `-Reset` value of at least 1 000 000 000 is read as epoch seconds (as
  GitHub and GitLab send it), smaller values as seconds to wait.

- The pause is capped by `maxRetryAfterMs` (default 60 s), so a wrong header
  cannot stop a key for hours. Raise it if your API's quota resets less often.
- The pause reason is `'quota'`; `clearPause()` ends it.
- A custom detector adds this with `quotaExhaustedFor(outcome, wallNow)`,
  returning the milliseconds until the quota resets, or `null`.

### Manual pauses

```ts
const api = pacer.key('api.example.com');
api.pause({ forMs: 30_000 }); // start nothing on this key for 30 s
api.resume(); // end the manual pause now
api.clearPause(); // end a Retry-After or quota pause now
```

Every pause has an end time. A longer `pause()` extends an active one; a
shorter one changes nothing.

## Events and stats

```ts
const off = pacer.on('remoteRateLimited', ({ key, retryAfterMs, pausedUntil }) => {
  console.warn(`${key} rate-limited us; paused until ${new Date(pausedUntil ?? 0).toISOString()}`);
});
pacer.on('error', ({ key, error, source }) => console.error(key, source, error));
off(); // unsubscribe
```

| Event               | Payload                          | When                                                                                                                               |
| ------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `queued`            | `key, priority, queued`          | a call is accepted (also when it starts at once)                                                                                   |
| `started`           | `key, waitMs, inFlight`          | a call starts                                                                                                                      |
| `done`              | `key, result, waitMs, runMs`     | a call ends; `result` is `fulfilled`, `rejected`, `aborted`, `dropped`, `cleared` or `disposed`; `runMs` is `null` if it never ran |
| `remoteRateLimited` | `key, retryAfterMs, pausedUntil` | the detector reported a rate limit                                                                                                 |
| `paused`            | `key, reason, until`             | a key becomes paused, or its pause end moves later; `reason` is `manual`, `retry-after` or `quota`                                 |
| `resumed`           | `key`                            | a key stops being paused                                                                                                           |
| `idle`              | `key`                            | a key goes from busy to nothing queued or running                                                                                  |
| `error`             | `key, error, source`             | a detector or a listener threw                                                                                                     |

For a call that runs, events come in this order: `queued`, `started`,
(`remoteRateLimited`, `paused`), `done`, then `idle` if the key became idle. A
call rejected before it is accepted (bad arguments, disposed pacer, aborted
signal, full queue) emits no events. Times in `until` and `pausedUntil` are
wall-clock epoch milliseconds (`Date.now()` scale).

A listener that throws never affects calls or other listeners; its error is
emitted as `error`. An error thrown by an `error` listener is dropped. With no
`error` listener, these errors are dropped silently, so add one. The library
never writes to the console.

`pacer.key(k).stats()` (and `pacer.stats()` for every key) returns `key`,
`queued`, `inFlight`, `startsInWindow`, `paused`, `pauseReason`,
`pausedUntil`, `oldestWaitMs` and `longestRunningMs`. `onIdle()` resolves
when nothing is queued or running.

## Shutting down

```ts
await pacer.dispose(); // or: await using pacer = new Pacer(...)
```

`dispose()` rejects queued calls with `DisposedError`, lets running calls
finish, resolves once they settle, and leaves no timers. Calling it again
returns the same promise. Afterwards `run()` rejects with `DisposedError` and
`key()` throws it.

To make shutdown take a bounded time, ask running calls to stop:

```ts
await pacer.dispose({ abortRunning: true });
```

This aborts the signal of every running call with a `DisposedError` as the
reason; `fetch` and axios then reject. `dispose()` still waits for the calls
to settle, so a `fn` that ignores its signal still delays it. You can pass
`abortRunning: true` on a later call too, for example after a plain
`dispose()` has waited too long.

A timer keeps a Node process alive only while calls are queued and waiting for
a known time (the start window or a pause end). An idle pacer never keeps the
process alive.

## Errors

| Class            | `code`           | When                                                                        |
| ---------------- | ---------------- | --------------------------------------------------------------------------- |
| `QueueFullError` | `ERR_QUEUE_FULL` | the queue is full and the new call is rejected                              |
| `DroppedError`   | `ERR_DROPPED`    | a queued call is removed by `drop-oldest`                                   |
| `ClearedError`   | `ERR_CLEARED`    | a queued call is removed by `clearQueue()`                                  |
| `DisposedError`  | `ERR_DISPOSED`   | the pacer is or becomes disposed; also the abort reason with `abortRunning` |
| `TimeoutError`   | `ERR_TIMEOUT`    | the abort reason when `timeoutMs` runs out                                  |

All extend `PacekeeperError`. Use `isPacekeeperError(err, 'ERR_QUEUE_FULL')`
rather than `instanceof`: an app can load both the ES module and CommonJS
copies of this package, and `instanceof` fails across them. Aborts reject with
`signal.reason`. Invalid arguments to `run()` reject with `TypeError` or
`RangeError`; invalid options throw from the constructor. Option names are
checked too: an unknown name (usually a typo, such as `maxConcurent`) is a
`TypeError` instead of being silently ignored. This applies to the
constructor, the `keys` resolver's result, `run()` options and detector
options.

## Guarantees

- No more than `limit` calls start per key in any `intervalMs` window, by the
  client's monotonic clock, even if other code blocks the event loop.
- No more than `maxConcurrent` calls per key run at once.
- Every promise returned by `run()` settles exactly once, **provided every
  started `fn` settles**. `run()` never throws. A throw from `fn`, a detector
  or a listener never leaves another call unsettled and never leaks a start or
  a concurrency count.
- `fn` runs at most once per `run()`, never inside the `run()` call itself,
  and its result or error is passed back unchanged.

## What it does not promise

- **That a 429 never happens.** The pacer controls when calls leave this
  process. Network delay and the server's own counting can still differ. Stay
  a little below the server's documented limit.
- **Limits across processes or machines.** State lives in one JavaScript
  process; N processes allow N times the limit. Nothing is stored across
  restarts.
- **Retries or backoff.** You decide whether to retry.
- **Progress if `fn` never settles.** Its caller, `onIdle()` and `dispose()`
  wait forever, and with `maxConcurrent` the calls behind it do too. Pass
  `timeoutMs` and let `fn` honour its `signal` (as `fetch` and axios do).

## Costs and limits

- **Memory.** Each key keeps a log of the start times still in its window, 8
  bytes each. The log grows as needed, up to `8 × limit` bytes. `limit` is
  capped at 1 000 000 (8 MB per key).
- **Shared signals.** One `AbortSignal` adds one listener per key it is
  queued on. A signal shared by more than 10 keys makes Node print
  `MaxListenersExceededWarning`.
- **Background tabs.** Browsers throttle timers in background tabs, so calls
  may start later than allowed. They are late, never early.

## Comparison

- **p-queue** counts in fixed intervals by default, so a burst at the end of
  one interval and another at the start of the next can send up to twice the
  limit in one interval-length span; its `strict` option switches to a
  sliding window. One queue has one set of limits: there are no keyed groups
  and no `Retry-After` pause.
- **rate-limiter-flexible**'s `RateLimiterQueue` uses a fixed window started by
  the first request, with no concurrency limit, priorities, abort or
  `Retry-After` pause.
- **bottleneck** has keyed groups but no release since August 2019.
- **p-throttle** (strict) with **p-limit** gives a rolling window and a
  concurrency cap, but no keyed groups with safe clean-up, bounded queue,
  priorities or `Retry-After` pause.
- **limiter** is a token bucket: it enforces an average rate, and its bursts
  can break a server's rolling limit.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, workflow and release steps,
and [docs/internals.md](docs/internals.md) for how the code works.

## License

MIT
