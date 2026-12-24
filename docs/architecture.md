# Architecture & Design Internals

`pg-gasket` provides lightweight, fail-open connection leak warnings for applications using `node-postgres` (`pg`). This document details the architectural decisions, runtime invariants, and design tradeoffs underlying the library.

---

## 1. High-Level Design

Connection leaks in relational databases typically occur when an application checks out a client from a connection pool via `pool.connect()` but fails to call `client.release()` (for instance, due to an unhandled exception or missing `finally` block). Over time, the pool exhausts its available connections and incoming queries hang indefinitely.

`pg-gasket` wraps an existing `pg.Pool` instance using a JavaScript `Proxy`. It intercepts connection checkouts, schedules an unreferenced timeout for each checkout, and emits a warning with the origin stack trace if the connection is not returned to the pool within the configured threshold.

```
+-------------------------------------------------------------+
|                          Consumer                           |
+-------------------------------------------------------------+
         |                                           ^
         | pool.connect()                            | client
         v                                           |
+-------------------------------------------------------------+
|                     pg-gasket Proxy                         |
|  - Samples checkout stack via Error.captureStackTrace        |
|  - Starts unref'd timer (default 5000ms)                    |
|  - Hooks client.release()                                   |
+-------------------------------------------------------------+
         |                                           ^
         | rawPool.connect()                         | rawClient
         v                                           |
+-------------------------------------------------------------+
|                      node-postgres                          |
+-------------------------------------------------------------+
```

---

## 2. Proxy Receiver Semantics (`pool.query` Exclusion)

Both package entry points share one implementation. A weak registry maps the raw pool and its proxy to the same state. This avoids putting markers on the pool or synthesizing properties that violate proxy invariants.

Property reads capture the function currently installed on the pool. Separate weak caches for `connect`, `end` and ordinary methods keep repeated reads stable. A decorator can save a method, replace it and call the saved function without recursively looking up the replacement. The proxy returns pg's constructors and fixed own data properties unchanged.

Calls through the proxy use the raw pool as the receiver. This keeps `pool.query()`'s internal `this.connect()` outside instrumentation. Detached calls default to their original pool. Explicit receiver overrides are respected. Fluent methods returning the underlying pool return its proxy to the caller.

---

## 3. Connection Instrumentation & Release Hooking

The promise path chains the upstream fulfillment handler. The callback path forwards the original receiver and arguments with `Reflect.apply`. On success, it substitutes the release hook for pg's `done` argument. Both paths return the original client.

The pool stores up to 16 active checkouts in a dense array. Release finds an entry by its unique ID and moves the last entry into the vacated slot. A seventeenth simultaneous checkout moves all active entries into a Map keyed by ID and a WeakMap keyed by client. The pool keeps those indexes for the rest of its lifetime. Hooks and timers use IDs, so moving an entry never changes which checkout they address.

A release hook clears its checkout ID before calling pg, so a synchronous handoff to a waiting borrower cannot clear the new checkout. A stale release still reaches pg's double-release check. pg assigns a fresh release function per acquisition. For adapters that reuse the method, a weak mapping lets the next hook delegate directly to the original.

If release returns `undefined` after a warning, pg-gasket logs the duration. Errors and custom return values pass through without a note. A release during `onLeak` or warning output takes effect immediately. Only its follow-up message waits for the warning to finish.

---

## 4. Stack Trace Capture & V8 Optimization

At the requested sample rate, `Error.captureStackTrace` records the caller with `gasketConnect` as the stack boundary. The timer reads and formats frames only when reporting. A zero stack limit, custom formatter, unavailable V8 API or unsampled checkout can yield no stack. Timing and pool counts remain available.

---

## 5. Fail-open behavior

- Validation reads option values and the logger method once. Throwing accessors fall back to defaults. Upstream calls remain outside instrumentation error handlers.
- A nonconfigurable, non-writable own `connect` must pass through unchanged. Setup emits a configuration diagnostic for this case. If installing the release hook fails, pg-gasket reports a runtime diagnostic and skips tracking. If registration fails after installation, it attempts to restore the prior release function.
- Count getters are isolated. Invalid or unavailable readings produce `null` in structured data and `unavailable` in the warning.
- Hooks run synchronously. A failure in one hook does not suppress the other. Runtime diagnostics go to `console.warn` once per category, including when text warnings are disabled.
- `AsyncResource.bind` creates a rejection observer in the pool setup context. Hook calls retain their normal context. Two weak sets deduplicate pending results separately for `onLeak` and warning output. Settlement removes the result, and monitoring never awaits it.

## 6. Resource bounds and shutdown

- Each pool tracks up to 1,000 active checkouts. Excess acquisitions bypass monitoring until a slot becomes free. This cap does not limit pg's own wait queue.
- Each tracked checkout starts an unreferenced timer. The callback drops the timeout reference to release its async context, checks the monotonic elapsed time and reschedules if early. After reporting, it also drops the captured stack.
- `end()` marks the pool closed to tracking before delegating to pg. It cancels active timers and clears entries. Acquisitions delivered during draining still reach their consumers without registering new timers.

## 7. Verification

`npm run test:all` runs the unit, integration, stress and package suites. Set `DATABASE_URL` for live tests. The audit regressions exercise decorators, shutdown races, real pg callbacks, natural child process exit and forced GC with `WeakRef` controls. The 100,000-cycle stress test checks lifecycle behavior. The separate retention tests measure reachability after release.
