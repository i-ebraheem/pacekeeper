=== src/lane.ts
title: The engine room
summary: One lane is everything about one key: its queue, its start window, its running calls, its pauses and one timer. If you understand `#pump`, you understand the project. Take your time here.
@ import type
# The parts it uses
The lane puts together all the small files you have read.
@ export type Emit
# What a lane needs to be born
The pacer passes in the clock and two functions to call back. The lane never imports the pacer.
why: Depending on functions instead of the pacer lets tests build a lane alone.
> onEvictable :: The lane says "you can forget me". The pacer does the forgetting.
@ interface Call
# One call, from birth to end
The record that travels through the queue. It holds your function, the promise to answer, and some times.
> resolve: (value :: Calling this finishes the promise your code is waiting for.
> controller: :: Exists only while the call runs. That is how the code tells running from waiting.
> settled: boolean :: Makes sure the promise is answered only once.
@ /** Per-key state machine
# Who I am
The fixed settings, given once and never changed.
@ #queue = new
# What is waiting and what is running
Two sets keep the calls in order of arrival and of start. The first item is always the oldest, which `stats()` needs.
> #signals = new Map :: Many calls can share one signal. It gets a single listener for all of them.
> #busy = false :: Remembers whether work was going on, so `idle` is announced only once.
@ /** Pause end times
# Three reasons to pause
You paused it, the server said wait, or the quota is used up. Each has its own end time, and the latest one counts.
> #reportedPause :: What we last told the listeners, so we do not repeat ourselves.
@ #disposed = false
# Shutdown, timer and pump flags
> #timer: :: One timer per lane, no matter how many calls are waiting.
> #pumping = false :: Is the pump working right now? See `#pump`.
@ constructor(init
# Set it up
Copy the settings and create the window with this key's limit.
@ get inFlight()
# Read-only numbers
Others may look at these but not change them.
learn: "In flight" means started but not finished yet.
@ // -----
# A call arrives: reasons to say no
`run` returns a promise at once. Before the call may join the queue there are three checks: is the lane closed, is the call already cancelled, is there room?
> reject(signal.reason) :: Passes on exactly the reason the caller gave.
@ const call: Call
# A call arrives: join the queue
Make the record, put it in the queue, listen to its signal, announce it, and pump.
> this.#pump() :: Perhaps it can start right now. The pump decides.
why: Even a call that can start at once goes through the queue. There is only one way to start, so there is only one place for the rules.
@ * Make room for
# Is there room?
Usually yes. When the queue is full, either refuse the new call or drop the oldest, least important one.
> if (this.#queue.size === 0) :: Happens with `maxQueueSize: 0`. The call is fine if it does not need to wait.
> priority < lowest :: Never drop a more important call for a less important one.
@ #canStart
# The three gates
A call may start only if nothing is paused, not too many are running, **and** the window has room.
@ /** Reject a call that has not
# Leave without running
Cancelled, dropped, cleared or closed: they all come through here, so no step can be forgotten.
> runMs: null :: Tells listeners it never ran.
@ #start(call
# Start: write it down first
Record the start in the window, count it as running, then tell the listeners.
watch: Change the state first, announce last. Listeners run immediately and may call back into this lane.
@ const signal = this.#runSignal
# Start: then run your function
Your function runs a moment later, never inside `run()`. Its result or its error goes to `#finish`.
> Promise.resolve() :: Starts a chain. What follows runs after the current code is done.
> .then(() => call.fn :: If your function throws at once, the chain turns it into a normal failure.
learn: The code after `Promise.resolve().then` runs in a **microtask**: very soon, but not now.
@ * The signal `fn` receives
# A private signal for each call
Your function gets the pacer's own signal. Three things can abort it: your signal, the timeout, or a shutdown.
> { ref: false } :: This timer does not keep the program alive. The network request does that.
@ /** Remove the timer
# Clean up after a run
Stop the timeout and stop listening. Without this, a signal that lives for hours would collect dead listeners.
@ #finish(call
# The call is over
The order matters. Ask the detector, answer the caller, free the place, announce it, and pump again.
> // Detect before settling :: If you retry immediately, the pause is already in place.
> this.#pump(); :: A place is free, so the next call may start.
@ /** Run the detector
# Ask the detector
Two separate questions: were we refused, and is the quota used up?
@ #detectRateLimit
# Were we refused?
Your detector may contain bugs, so each question is asked inside `try`. A mistake is reported but never breaks the call.
> hit !== true :: Only a real `true` counts, not a value that merely looks true.
@ let pausedUntil
# Pause because the server said so
Use the server's delay, or the fallback, but never more than the cap.
> retryAfterMs ?? fallbackPauseMs ?? 0 :: A real `0` from the server is kept, so there is no pause.
> Math.max(this.#blockedUntil :: Two pauses at once do not add up. The later end wins.
@ /** Pause until the quota
# Pause because nothing is left
Same idea, checked after every call, also after successful ones.
@ #settle(call
# Answer the caller, once
The only place that finishes your promise.
@ /** Snapshot of this
# Take a snapshot
Collects the numbers for `stats()`. It changes nothing.
> .values().next() :: The first item of a set, which is the oldest.
@ // -----
# Listen to a signal
If this signal is new, add one listener. Then remember that this call belongs to it.
why: A thousand calls with the same signal need one listener, not a thousand.
@ #detachSignal
# Stop listening
When the last call of a signal is gone, remove the listener too.
@ #onAbort
# Someone cancelled
A running call gets the message through its own signal. A waiting call simply leaves.
> this.#pump(); :: The cancelled call may have been at the front.
@ // -----
# Pause and continue by hand
Each function changes an end time and pumps. The pump works out what that means.
> Math.max(this.#manualUntil :: A second, shorter pause never shortens the first.
@ /** End the Retry-After
# End or extend the server's pauses
`resume()` ends only your own pause. Ending a pause the server asked for needs `clearPause()`, so it cannot happen by accident.
@ #pauseEnd
# Which pause counts?
The latest end wins. If two end together, "manual" is named first.
@ /** Convert a monotonic
# From stopwatch to calendar
The lane measures with a stopwatch, but people want a real time.
@ /** Emit `paused` when
# Tell listeners about pauses
Compare what is true now with what was last announced. Speak only when it changed.
> end > reported.until :: The pause got longer, so announce the new end.
@ // -----
# Clear the queue and wait for quiet
`clearQueue` rejects everything that waits. `onIdle` gives a promise that finishes when nothing is left.
@ /** Abort the signal of every
# Shut down
Refuse new calls, reject waiting ones, stop the timer, and wait for the running ones.
> if (this.#disposePromise !== undefined) :: Calling it twice is fine. Both callers get the same promise.
@ #checkDisposed
# Is the shutdown finished?
Checked after every call that ends. When none is running, finish the promise.
@ #checkIdle
# Is everything quiet?
Announces `idle` once, and wakes everyone who waited for it.
@ // -----
# The pump: may I run?
**This is the heart.** Whenever anything changes, the pump is called. It starts everything that is allowed to start.
> if (this.#pumping) :: A listener can call back in while the pump is working. Then we only note "go round again".
@ do {
# The pump: the loop
Look at the first call in the queue. If all three gates are open, start it and look at the next. Stop at the first closed gate.
> // paused :: Gate 1.
> // a settle pumps again :: Gate 2.
> // window full :: Gate 3.
> this.#reschedule(now); :: Nothing more can start now, so set the alarm for later.
why: The lane never checks "is it time yet?" again and again. It reacts to changes and sets one alarm.
@ #clearTimer
# Switch off the alarm
There is at most one.
@ * One timer per lane
# When to wake up next
Work out the next moment when something can happen, and set one timer for it.
> ref = true :: Calls are waiting, so the program must stay alive for them.
> // Blocked only by maxConcurrent :: No alarm needed. The next call that finishes will pump.
> this.#evictAt(); :: Nothing to do at all, so plan to be forgotten.
@ if (at !== Infinity)
# Set the alarm
> if (this.#timer === timer) :: An old alarm that fires late is ignored.
@ #evictAt
# When may this lane be forgotten?
After the window is empty, the key was unused long enough, and no pause is active.
why: A fresh lane then behaves exactly like the old one, so forgetting it cannot break the limit.
@ #onTimer
# The alarm rings
Report a pause that just ended. Then either say goodbye or pump.
? Ten calls wait because of `maxConcurrent`. What wakes the lane?
* A running call that finishes
- A timer
- A loop that checks all the time
because: `#finish` calls `#pump`. No time is known in advance, so a timer would not help.
? Why is the detector asked before the caller gets the answer?
* So that an immediate retry already finds the pause
- Because it is faster
- Because the caller needs the detector's result
because: If the caller were answered first, its retry could start before the pause was set.
? Where does the code decide that a call may start?
* Only in the pump
- In `run`, when the queue is empty
- In the timer
because: Everything goes through the queue and the pump, so the rules exist in one place.

=== src/pacer.ts
title: The front desk
summary: The class you create with `new Pacer()`. It checks the input, finds the right lane for a key, and leaves the hard work to the lane.
@ import {
# Everything comes together
The pacer uses the lane, the emitter and the checks from `options.ts`.
@ /** Key used by
# The nameless key
`pacer.run()` without a key uses the empty text `''`. For a key without a lane, stats are all zero.
@ // Set by createPacer
# A back door for tests
Explained at the bottom of the file, where it is used.
@ * Paces outgoing
# What a pacer holds
Mainly a map from key to lane.
@ constructor(options
# Create a pacer
Check the options, pick the clock, and set up the announcements.
> if (event === 'error') return :: An error listener that throws is not reported to itself.
> Symbol.asyncDispose :: Makes `await using pacer = new Pacer(...)` work where the language supports it.
@ /** Run `fn` on
# The two main functions
Both are short, because the work is shared with the key handles below.
@ /** A handle for
# Get a handle for one key
The handle stores only the key and looks the lane up each time. That is why it never goes stale.
> ?? emptyStats(key) :: No lane yet, so everything is zero. Asking does not create one.
> this.#laneFor(key).pause(forMs) :: Pausing does create a lane, because the pause must be remembered.
@ /** Subscribe to an event
# Events and stats
Passed straight on to the emitter, or collected from every lane.
@ /** Reject queued calls on every
# Clear all, wait for all
> [...this.#lanes.values()] :: A copy, because clearing may change the map.
@ * Reject every queued call with DisposedError
# Close everything
Close each lane, wait for all of them, then empty the map. A second call can still add `abortRunning`.
@ #run<T>
# Check, find the lane, go
Every problem becomes a rejected promise.
why: `run()` never throws. Callers need to handle errors in only one way.
@ #wrap<A
# A paced copy of a function
Mistakes in the options throw immediately, when you wrap. Each later call goes through `#run`.
@ /** The lane for
# Find or create a lane
The first call for a key asks your `keys` function for its settings and creates the lane.
> if (this.#lanes.get(evicted.key) === evicted) :: Remove it only if it is still the same lane.
@ #allIdle
# Is every lane quiet?
Used by `pacer.onIdle()`.
@ /** Internal: build a pacer
# The back door
Creates a pacer with a test clock. It is not exported from the package.
> finally :: Puts things back even when the options are wrong and the constructor throws.
? What does `pacer.key('github')` create?
* Only a small handle
- A lane with a queue
- A timer
because: The lane is created at the first `run()` or `pause()`.

=== src/index.ts
title: The front door
summary: Lists exactly what users of the package may import. Anything not listed here is private and can change freely.
@ export { Pacer }
# The things that run
One class, the errors and the error check.
@ export type {
# The types
For TypeScript users only.
watch: Adding a name here is a promise to keep it. Internal helpers such as `Lane` stay out.

=== src/fetch.ts
title: Understanding fetch
summary: A ready-made detector for `fetch`. It has its own import path, so you load it only if you need it.
@ import {
# Tools from detect.ts
It imports nothing from the pacer, so it stays tiny.
@ * Detects rate limits in `fetch`
# The detector
`fetch` does **not** fail on a 429. It gives you a normal response with that status. So this looks at calls that worked.
> if (!outcome.ok) return false :: A failed `fetch` means the network broke, not a rate limit.
? Your function returns `await response.json()`. Can the detector see a 429?
* No, it needs the Response itself
- Yes, always
- Only with axios
because: The detector looks at what your function returned. Plain JSON has no status and no headers.

=== src/axios.ts
title: Understanding axios
summary: The same detector for axios. The difference is that axios throws an error on a 429, so the response is hidden inside the error.
@ import {
# Tools from detect.ts
The package axios itself is never imported.
why: Users of `fetch` should not have to install axios.
@ function responseOf
# Open the error carefully
The error can be anything, so check before looking inside.
@ * Detects rate limits in axios
# The detector
The mirror image of the fetch one: it looks at calls that **failed**.
> outcome.ok ? outcome.value : :: Quota headers are useful on every response, so both cases are read.
