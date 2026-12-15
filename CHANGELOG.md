# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project follows [Semantic Versioning](https://semver.org/). Before 1.0, minor
versions may contain breaking changes; they are listed here.

## [Unreleased]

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

[Unreleased]: https://github.com/i-ebraheem/pacekeeper/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/i-ebraheem/pacekeeper/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/i-ebraheem/pacekeeper/releases/tag/v0.1.0
