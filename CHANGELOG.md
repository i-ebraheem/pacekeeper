# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project follows [Semantic Versioning](https://semver.org/). Before 1.0, minor
versions may contain breaking changes; they are listed here.

## [Unreleased]

## [0.3.0] - 2026-12-15

### Added

- `dispose({ abortRunning: true })`: aborts the signal of every running call
  with a `DisposedError`, so shutdown can take a bounded time. It also works
  on a `dispose()` already in progress. Exported type `DisposeOptions`.

### Changed

- `fn` always receives a signal, even when `run()` was given none. It is no
  longer the caller's signal object itself but the pacer's own, which aborts
  when the caller's signal does (with the same reason), on `timeoutMs`, and
  on `dispose({ abortRunning: true })`.
- A caller signal shared by many running calls now adds one listener per key,
  not one per call with `timeoutMs`.

## [0.2.0] - 2026-12-15

### Added

- `fallbackPauseMs`: with `pauseOnRetryAfter`, pause a key for a fixed time
  when a detected rate limit has no valid `Retry-After`.
- `pauseOnQuotaExhausted`: pause a key when a response shows no requests left
  in the server's quota, until the quota resets. Detectors gain an optional
  `quotaExhaustedFor(outcome, wallNow)`; `fetchDetector` and `axiosDetector`
  read the `RateLimit` field, `RateLimit-Remaining`/`RateLimit-Reset` and
  `X-RateLimit-*` headers.
- `timeoutMs` in `run()` options: aborts the signal passed to `fn` that long
  after the call starts, with the new `TimeoutError` (`ERR_TIMEOUT`).
- `pacer.wrap(fn)` and `key(k).wrap(fn)`: a function whose calls all go
  through `run()`.
- Exported types `PauseReason`, `WrapOptions` and `WrappedFn`.

### Changed

- `PauseReason` (`stats().pauseReason`, the `paused` event's `reason`) can now
  be `'quota'`, and `PacekeeperErrorCode` can be `'ERR_TIMEOUT'`. Code that
  switches over every value of these types needs a new case.
- `clearPause()` ends quota pauses as well as `Retry-After` pauses.

## [0.1.1] - 2026-12-15

### Fixed

- Repository, homepage and issue links point to
  `github.com/i-ebraheem/pacekeeper`, the repository's new address.

## [0.1.0] - 2026-12-15

### Added

- `Pacer` with a rolling start window (`limit` per `intervalMs`) and an
  independent `maxConcurrent` limit, per key.
- Keyed groups through `pacer.key(k)`, per-key options from a `keys`
  resolver, and safe removal of unused keys (`evictIdleAfterMs`).
- `AbortSignal` support, a bounded queue (`maxQueueSize`, `overflow:
'reject' | 'drop-oldest'`) and integer priorities.
- Pluggable rate-limit detection, with `fetchDetector` (`/fetch`) and
  `axiosDetector` (`/axios`) entry points.
- Opt-in pause on `Retry-After` (`pauseOnRetryAfter`, capped by
  `maxRetryAfterMs`), parsing delay-seconds and all three RFC 9110 HTTP-date
  formats.
- Timed manual pauses per key: `pause({ forMs })`, `resume()`, `clearPause()`.
- Typed events, `stats()`, `onIdle()`, `clearQueue()` and `dispose()` (also
  `Symbol.asyncDispose`).
- Error classes with stable `code`s and `isPacekeeperError()`.
- Unknown option names (in the constructor, `keys` resolver results, `run()`
  options and detector options) are rejected with a `TypeError`.

[Unreleased]: https://github.com/i-ebraheem/pacekeeper/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/i-ebraheem/pacekeeper/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/i-ebraheem/pacekeeper/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/i-ebraheem/pacekeeper/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/i-ebraheem/pacekeeper/releases/tag/v0.1.0
