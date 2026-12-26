=== src/types.ts
title: The public vocabulary
summary: Every shape a user of the library can see: options, events, stats and handles. It has no code that runs, so it is the safest place to start reading.
@ import type
# Borrow two types and pass them on
`Detector` and `Outcome` live in `detect.ts`. This file imports them and exports them again, so users find all public types in one place.
learn: `import type` brings in a type only. It disappears when TypeScript is turned into JavaScript.
@ * The function a caller wants paced
# The function you want paced
`RunFn` is what a caller hands to `run()`. It receives an object with a `signal`, and returns a value or a promise.
> PromiseLike :: The function may be async or not. Both work.
learn: An `AbortSignal` is the standard way to tell running work "please stop". The work must listen to it.
@ /** Limits and behaviour
# The limits of one key
A **key** is a name for one destination, usually an API host. These options say how fast calls to it may start and how many may run together.
> limit: number :: Only `limit` and `intervalMs` are required.
> maxConcurrent :: Separate from `limit`. One counts starts, this one counts calls still running.
> overflow :: When the waiting line is full: refuse the new call, or throw out an old one.
@ /** Pause the key when the detector
# How to react when the server says stop
These options turn on automatic pauses. They need a `detector`, the part that recognises a "too many requests" answer.
> maxRetryAfterMs :: A safety cap. A wrong header cannot stop a key for hours.
> fallbackPauseMs :: Used when the server says "slow down" but not for how long.
> pauseOnQuotaExhausted :: Pauses before the server refuses, when a response says nothing is left.
@ export interface PacerOptions
# Options for the whole pacer
Everything a key can have, plus two settings that belong to the pacer itself.
> keys?: :: A function that is asked for the settings of each key.
> evictIdleAfterMs :: Forget a key that nobody used for this long, to save memory.
learn: `extends` means "all of `KeyOptions`, and also these fields".
@ export interface RunOptions
# Options for one call
Each `run()` can carry its own way to cancel, its own priority and its own time limit.
> timeoutMs?: :: Counted from the start of the call, not from when it joined the queue.
@ * Options for `wrap()`
# Options for wrap()
`wrap()` returns a paced copy of a function. It takes the same options except `timeoutMs`.
why: A wrapped function never receives the signal, so a timeout would have nothing to abort.
learn: `Omit<A, 'x'>` is type `A` without the field `x`.
@ export interface DisposeOptions
# Options for shutting down
`abortRunning` also asks the calls that are already running to stop.
@ /** A function whose every call
# What wrap() gives back
Same arguments as your function, but always a promise, because the call may have to wait.
learn: `<A extends unknown[], T>` are type parameters. They remember your function's exact arguments and result.
@ export interface PacerStats
# A snapshot of one key
What `stats()` returns: how many calls wait, how many run, and whether the key is paused.
> pausedUntil :: A real date and time, so it can be shown to a person.
@ * Why a key is paused
# Two short lists of words
Why a key is paused, and all the ways a call can end.
learn: `'manual' | 'retry-after'` is a union: the value must be one of these exact words. A typo is an error before the program runs.
@ export interface PacerEvents
# The events
One line per event, with the data it carries. `pacer.on('started', ...)` uses this table to know the type of its argument.
> runMs: number | null :: `null` means the call never ran.
> error: { key :: Your listener or detector threw. The pacer catches it and reports it here.
@ /** Handle for one key
# The handle for one key
What `pacer.key('api.github.com')` returns. It has the same `run` and `wrap` as the pacer, plus controls for this key only.
> stats(): PacerStats :: Asking for stats never creates anything.
why: The handle looks its key up on every call. It keeps working even after the key's state was removed and made again.
? A call waits 5 seconds in the queue and has `timeoutMs: 2000`. When does it time out?
* 2 seconds after it starts
- 2 seconds after `run()` was called
- Before it starts
because: `timeoutMs` counts from the start of the call. Waiting time is not included.

=== src/errors.ts
title: Errors with a name tag
summary: The five errors the library can create, each with a short code, and one function to recognise them safely.
@ const BRAND
# A secret mark
Every error of this library carries this mark, so it can be recognised later.
learn: `Symbol.for('x')` returns the same symbol everywhere in the program, even from two separate copies of this file.
@ export type PacekeeperErrorCode
# The list of codes
Codes are for programs, messages are for people. Your code should check the code.
@ /** Base class
# The parent of all errors
It stores the code and the mark. The other classes below only fill in their own code and message.
> new.target.name :: `new.target` is the class that was really created, so a `QueueFullError` gets its own name without repeating it.
@ /** The queue is full
# Refused, dropped, cleared
Three ways a call can fail without ever starting. The message names the key, which helps when many APIs are in use.
@ /** The pacer is, or became
# Shut down and timed out
`TimeoutError` is a little special. It is not thrown by the pacer. It is the **reason** given to the signal your function received.
@ * True when `value`
# The safe way to check
Use this instead of `instanceof`. It looks for the mark, and for the code if you give one.
> value is PacekeeperError :: After this check, TypeScript knows the value is one of our errors.
why: A program can load both the `import` and the `require` version of this package. Those are two different classes with the same name, and `instanceof` fails between them.
? Why does `isPacekeeperError` look for a mark instead of using `instanceof`?
* The program may contain two copies of the class
- `instanceof` is slow
- Errors do not support `instanceof`
because: The ES module and CommonJS builds each define their own class. The shared symbol is the same in both.

=== src/clock.ts
title: The only place that knows the time
summary: A small wrapper around the computer's clocks and timers. Everything else asks this file for the time, so tests can replace it with a clock they move by hand.
@ /** Opaque handle
# A ticket for a timer
Setting a timer gives you something back that you can use to cancel it. Its real type differs between Node and browsers, so it is `unknown` here.
@ export interface TimerOptions
# Should this timer keep the program alive?
Node does not exit while a normal timer is waiting. `ref: false` marks a timer that should not hold the program open.
@ /** Time source
# What a clock must offer
Four functions. The real clock and the test clock both fit this shape.
> now(): number :: Time since the program began. It never jumps, so it is right for measuring waits.
> wallNow(): number :: The time on the wall. It can jump when the computer corrects its clock, so it is only used for dates.
@ /** Largest delay
# A trap in setTimeout
JavaScript timers cannot wait longer than about 24.8 days. A longer delay fires **at once**, which would be a disaster here.
> !(ms > 0) :: Also true for `NaN`, because every comparison with `NaN` is false.
why: A shortened wait is harmless. The lane wakes up, sees it is too early, and sets the timer again.
@ interface Unrefable
# Can this timer be marked?
In Node a timer is an object with an `unref()` function. In a browser it is just a number. This checks before calling.
@ /** Let a timer
# Mark it, wherever we are
Try the Node way first, then the way of older Deno versions. In a browser there is nothing to do.
> globalThis as :: Looks for `Deno` without failing when it does not exist.
@ export const systemClock
# The real clock
This object is used in production. The tests build another object with the same four functions.
watch: Never call `Date.now()` or `setTimeout` anywhere else in `src`. The tests would lose control of time.
? Why does the pacer measure waits with `now()` and not `wallNow()`?
* The wall clock can jump
- `now()` is more exact for dates
- `wallNow()` does not exist in browsers
because: If the computer corrects its clock during a wait, a wall-clock wait would be too long or too short.

=== src/window.ts
title: The rule at the heart of it all
summary: Remembers when the last calls started and answers one question: when may the next one start? This is the promise "never more than 10 per second", in 54 lines.
@ * Rolling log
# What it remembers
Only the last `limit` start times. With a limit of 10, it stores 10 numbers and nothing more.
**Half-open** means: a start at second 0 counts until just before second 1. At exactly 1 it is free again.
@ export class StartWindow
# A ring of numbers
The numbers sit in a fixed array used as a circle. When it is full, the newest number replaces the oldest.
> #head = 0 :: Where the oldest number is.
> #count = 0 :: How many places are filled so far.
learn: `Float64Array` is an array of plain numbers with a fixed size. `#name` is private: only this class can touch it.
@ /** Earliest time
# When may the next call start?
If the ring still has an empty place, the answer is "now". Otherwise look at the oldest start: its place is free one interval later.
> Math.max(now :: Never answer with a time in the past.
why: There is no need to look at all the numbers. If the start from `limit` calls ago has left the window, the limit is respected.
@ /** Record a start
# Write down a start
Fill an empty place, or replace the oldest and move the head one step.
> % this.limit :: The remainder makes the index go round: after the last place comes the first.
@ /** Number of recorded starts
# Count what is still inside
Used for statistics. It walks from the newest back to the oldest and stops at the first one that is too old.
@ /** Time of the most recent
# The newest start
Used to decide when a key can be forgotten. `-Infinity` means "there was never a start", and it makes later comparisons work without a special case.
? Limit 2, window 1000 ms. Calls started at 0 and 300. When may the third start?
* At 1000
- At 1300
- At 600
because: The start at 0 leaves the window at 1000. Then only the one at 300 is inside, so there is room for one more.

=== src/queue.ts
title: A waiting line with priorities
summary: Holds the calls that cannot start yet. Urgent calls go first, and calls with the same priority keep the order they came in.
@ export interface Entry
# One place in the line
Each entry knows the one before it and the one after it. That is a **linked list**.
why: When a waiting call is cancelled, it can be taken out of the middle at once, without moving all the others.
@ interface Bucket
# One line per priority
A bucket is the line for one priority value. It only stores its first and last entry.
@ * One FIFO
# The whole queue
A map from priority to bucket, plus a sorted list of the priorities in use.
@ get size()
# How many are waiting
A read-only property. The number is kept up to date, so nobody has to count.
@ push(value
# Join the line
Find the bucket for this priority, or make one, then add the entry at its end.
> splice(this.#insertIndex :: Insert the new priority at the right place, so the list stays sorted.
> entry.prev = bucket.tail :: The old last one and the new one now point at each other.
@ /** Oldest entry of the highest
# Look at the front
The list is sorted from low to high, so the highest priority is the last item. `peek` looks, `shift` looks and removes.
@ /** Remove and return the oldest entry of the lowest
# Who must leave when it is full?
The opposite end: the oldest call of the lowest priority. Used by the `drop-oldest` setting.
@ /** Remove `entry`
# Leave the line
Connect the neighbours to each other and forget this entry. If the bucket is now empty, remove it too.
> if (!entry.queued) return false :: Removing the same entry twice is harmless.
> if (entry.prev === undefined) :: No one before it, so the next one becomes the first.
@ /** Remove every entry
# Empty the line
Takes entries out one at a time and returns them, so the caller can reject each one.
@ /** Index of the first
# Find the place quickly
A **binary search**: look at the middle, then keep only the half that can contain the answer.
> >>> 1 :: Divides by two and drops the fraction.
? Calls arrive in this order: A (priority 0), B (priority 5), C (priority 0). Who starts first?
* B, then A, then C
- A, then B, then C
- B, then C, then A
because: Higher priority first. A and C are equal, so A keeps its place before C.

=== src/emitter.ts
title: Announcements to listeners
summary: Lets other code say "tell me when a call starts". The important part is what happens when a listener has a bug: nothing bad.
@ export type Listener
# A listener
A function that takes the event's data. Its result is ignored.
@ * Small typed
# The promise it makes
One bad listener never stops the others and never breaks the pacer. The error is handed to `onListenerError`.
> #reporting = false :: A guard, explained below.
@ on<E
# Subscribe
Store the function in a set for this event. The returned function unsubscribes again.
> listener: Listener<Events[E]> :: TypeScript knows which data belongs to which event name.
learn: A `Set` holds each value once. Adding the same function twice has no effect.
@ off<E
# Unsubscribe
Removes the function, and the whole set when it is empty. `has` tells whether anyone is listening.
@ emit<E
# Announce
Calls every listener, one after another, before returning.
> [...set] :: A copy. A listener may unsubscribe while we are still going through the list.
@ #report
# When a listener throws
Report it once. If the report itself causes another error, drop that one.
why: Imagine an `error` listener that throws. Reporting it would call the same listener again, forever. The `#reporting` flag breaks that circle.

=== src/detect.ts
title: Reading what the server says
summary: Turns HTTP headers into one simple answer: how many milliseconds should we wait? Servers write this in many ways, and this file understands them strictly.
@ /** How a call ended
# How a call ended
Either it worked and has a value, or it failed and has an error.
learn: This is a **tagged union**. After you check `outcome.ok`, TypeScript knows which of the two you have.
@ /** Decides whether
# What a detector does
Three questions about a finished call. Only the first is required, so you can write a detector for any client.
> isRemoteRateLimit :: Did the server say "too many requests"?
> retryAfter?( :: How long did it ask us to wait?
> quotaExhaustedFor?( :: Is nothing left, and until when?
@ const DAY_SHORT
# Building blocks for dates
Small text patterns that are put together below.
@ // RFC 9110
# Three date styles
The HTTP standard allows three ways to write a date, two of them old. A receiver must understand all of them.
> DELAY_SECONDS :: The usual case: just a number of seconds.
learn: A regular expression describes the shape of a text. `^` and `$` mean "from the first to the last letter", so nothing extra is allowed.
@ interface DateFields
# The pieces of a date
The year is already a number, because old dates need extra work on it. The rest is still text.
@ /** Epoch ms for
# Check the date and turn it into a number
JavaScript accepts 31 November and quietly makes it 1 December. So this builds the date and checks that it is still the same day.
> second > 60 :: 60 is allowed, because of leap seconds.
@ /** Year for an rfc850
# Two-digit years
"77" could be 1977 or 2077. The standard's rule: more than 50 years in the future means the past century.
@ function parseHttpDate
# Try the three styles
The first pattern that fits wins. If none fits, the answer is `null`.
> = '' :: Default values, because TypeScript cannot know that every group matched.
@ * Parse a `Retry-After`
# Read a Retry-After header
Either seconds or a date. A date in the past means "no need to wait", which is 0. Anything unclear is `null`.
> isSafeInteger :: Huge numbers lose exactness in JavaScript, so they are refused.
why: `0` and `null` are different. `0` means the server asked for no wait. `null` means it did not say.
@ /** Turn a detector's
# Accept what a detector returns
A number is already milliseconds. A text is a header that still has to be read. Everything else is "not given".
@ * Read a header from
# Read one header, from any client
`fetch` and axios keep headers in objects with a `get()` function. Others use a plain object, where the upper and lower case can differ.
> .call(headers, name) :: Calls `get` as if it were `headers.get(name)`, so it finds its own data.
> Array.isArray(value) :: Some clients give a list when a header came twice.
@ const INTEGER
# Two number shapes and one border
> EPOCH_SECONDS_FROM :: Some servers send "seconds to wait", others the date as seconds since 1970. A number this big must be a date.
@ * Time until the quota resets, from
# The modern header
Reads `"default";r=0;t=30`. Here `r` is how many requests remain, and `t` is seconds until reset. If several policies are used up, the longest wait counts.
@ * Read rate-limit headers
# Any quota header
Tries the modern header first, then two older families. It returns a wait only when **nothing** is left.
> n >= EPOCH_SECONDS_FROM :: Decide between a date and a delay.
> ms > 0 ? ms : null :: A reset in the past means there is nothing to wait for.
@ export interface DetectorOptions
# Which statuses count
Normally only 429. Some services also use 503.
@ /** Validate detector
# Check the options early
A wrong option name is an error right away. Otherwise a typo would silently do nothing.
@ /** An object with
# Read a status carefully
The value can be anything the caller's function returned, so check each step before using it.
? The server answers `Retry-After: soon`. What does `parseRetryAfter` return?
* null
- 0
- An error is thrown
because: It is neither a number nor a valid date, so nothing useful was said. `null` lets `fallbackPauseMs` take over.

=== src/options.ts
title: The strict doorman
summary: Checks every setting before it is used, fills in the defaults, and explains mistakes clearly. After this file, the rest of the code can trust its input.
@ import type
# Settings after checking
In `KeyOptions` most fields may be missing. In `ResolvedKeyOptions` they are all there, so later code needs no "what if it is missing".
@ export const MAX_LIMIT
# Three numbers worth a name
> MAX_LIMIT :: The window stores one number per allowed start. This caps it at 8 MB per key.
@ const KEY_FIELDS
# The names we know
Used to find typos such as `maxConcurent`.
> as const satisfies :: If a name here does not exist in `KeyOptions`, TypeScript complains.
@ const PACER_FIELDS
# Known names for the pacer and for run()
The pacer accepts all key options and two more.
@ function show
# Describe a wrong value
Turns the value into short text for an error message, without printing a whole object.
@ /** The first own
# Find a typo
Return the first name we do not know, and a list of the right ones to show next to it.
@ function where
# Build the error message
Every message has the same form: which option, where, what was expected, what came. One function writes them all.
> never :: This function never returns. It always throws.
@ const isNum
# Small checks
`isDetector` checks that the needed functions are there. It does not care which class made the object.
@ /** Merge base options
# Mix the general and the special settings
First check that the `keys` function returned an object with known names. Then, for each field, the key's own value wins over the general one.
> fromOverride !== undefined :: `undefined` means "not given", so the general value stays.
@ const { limit
# Check the numbers
Each rule names what is allowed. `Infinity` means "no limit".
> ?? Infinity :: `??` uses the right side only when the left is missing. A `0` is kept.
@ const overflow
# Check the words and the detector
The value must be one of two words. The detector must look like a detector.
@ const pauseOnRetryAfter
# Settings that need each other
Turning on a pause without a detector would do nothing, so it is an error instead of a silent surprise.
@ const maxRetry
# The pause lengths
`fallbackPauseMs` makes sense only when pausing is on.
@ return {
# The clean result
Everything is checked and complete.
@ export interface ResolvedPacerOptions
# Settings of the whole pacer
> base: Partial<KeyOptions> :: A copy. If you change your options object later, the pacer does not notice.
@ /** Validate the options given
# Check what new Pacer() received
Unknown names first, then the base settings, then the two that belong to the pacer.
> resolveKeyOptions(base, undefined, undefined) :: Called only for its checks. A mistake is found when the pacer is made, not at the first call.
@ export interface ValidRunArgs
# What a call needs
The checked arguments of one `run()`.
@ /** Validate `run(fn
# Check one call, part one
The function must be a function. With no options, return the defaults quickly.
> method === 'wrap' :: `wrap()` cannot support `timeoutMs`, and the message says why.
@ const { signal, priority
# Check one call, part two
The signal is checked by its shape, because it may come from a different library or window.
> isSafeInteger(priority) :: Priorities are whole numbers, so sorting them is exact.
@ /** Validate `pause(
# Check a pause
It needs a real, positive length.
@ /** Validate `dispose
# Check the shutdown options
Same pattern: an object, known names, right type.
? What happens with `new Pacer({ limit: 5, intervalMs: 1000, maxConcurent: 2 })`?
* A TypeError that names the unknown option
- It works and ignores the typo
- It fails at the first call
because: `findUnknown` runs in the constructor. The typo is reported together with the list of known names.
