# Maintaining the faster checkout path

Start with a concrete sequence. A borrows a client, B waits, A releases, and pg immediately lends the same JavaScript object to B. A stale reference to A's release can still be called. The driver decides whether to throw. The monitor must never clear B's timer. That is why [the implementation](../../src/index.ts) still uses a fresh hook with a distinct ID on every new loan.

## 1. Avoid two index updates per checkout in small pools

The starting code kept two associations for every borrower. These shortened excerpts omit the surrounding failure boundaries.

```ts
// Before, register
state.entries.set(id, entry);
state.clients.set(client, id);

// Before, clearEntry
const entry = state.entries.get(id);
if (!entry) return;
state.entries.delete(id);
if (state.clients.get(entry.client) === id) state.clients.delete(entry.client);
```

A Map is a good fit for a large set of IDs. With four clients borrowed and returned thousands of times, however, the implementation continually inserts and deletes keys. Expected constant-time access says nothing about allocation on deletion or rebuilding internal storage. The baseline mock allocation profile attributed 23,456,944 sampled bytes to delete over 150,000 cycles with sampling disabled. Removing deletion work offered a way to improve both CPU and allocation without touching diagnostic coverage.

**The new representation follows actual occupancy.** A pool starts with a dense list. Lookup by client compares object identity. Removal scans at most 16 IDs. The final element replaces the removed one, and pop removes the last reference. No slot number escapes, so moving a borrower cannot change its identity.

```ts
// After, track
if (state.small) {
	if (state.small.length < SMALL_LIMIT) {
		state.small.push(entry);
		return;
	}
	for (const active of state.small) {
		state.entries.set(active.id, active);
		state.clients.set(active.client, active.id);
	}
	state.small = undefined;
}
state.entries.set(entry.id, entry);
state.clients.set(entry.client, entry.id);

// After, clearEntry, once the matching ID was found
entry = list[i];
list[i] = list[list.length - 1];
list.pop();
```

A dense array permits indexed access without holes. Assigning the last element to itself when removing the tail is harmless. The code also initializes timer to undefined in the entry literal, so scheduling fills an existing slot. That shape change was evaluated with the registry changes. It has no separately established speedup.

The seventeenth **simultaneous** registration moves the same objects into the original indexes before scheduling. Timers retain IDs and resolve them against the current representation at firing. The transfer keeps the original monotonic start, phase, timer, holder and ID, including for an entry already reporting. After promotion the pool stays indexed, even if it later drains. This bounds worst-case scan length and avoids repeated conversions. Sixteen is an engineering choice covering small pools, not an empirically universal crossover. Keep SMALL_LIMIT below the 1,000-entry cap. A pool that once exceeded 16 can see little benefit from this part of the change.

**Ownership rules to preserve**

- The list and maps never hold separate copies of an active checkout. A successful insertion precedes timer creation. Failed scheduling calls the same clear operation as release and restores the original release where possible.
- Retain only an ID in the release and timeout paths. An early candidate captured the entry. Invalidating its client, holder and timer still left an entry object reachable from a saved hook. The final representation avoids that extra reference.
- Clear before calling the original release. Keep the original receiver, arguments, return value and errors. The weak release-to-original association still prevents nesting for adapters that keep their release method.
- Shutdown sets ended first, snapshots the short list so reentrant removals cannot skip cancellation, clears tracking and lets pg drain. Cleanup, client lookup, release, reporting and resource probes must all understand both representations. Checking the Map alone would falsely report zero active entries in a small pool.

**Evidence.** In the [promotion-only experiment](results/promote.jsonl), live stack-disabled median release went from 0.518 to 0.405 µs and full-stack from 0.550 to 0.412 µs. Median paired throughput changes were +7.3% and +2.2% respectively. The [combined experiment](results/candidate.jsonl) gave 0.533 to 0.393 µs off and 0.546 to 0.404 µs default. These are four-round exploratory measurements. See the [full report](optimization-report.md) for the repeated application workloads.

An [ordered burst test](results/bursts.jsonl) saw a slowdown when first exercising 17 active clients. Longer [fresh-process controls](results/occupancy.jsonl) with real timers moved from 1.662 to 1.459 µs per cycle at 16 borrowers, 1.539 to 1.545 at 17 and 1.632 to 1.656 at 64. The latter two changes are unresolved. Tests at one borrower alone would have missed this distinction.

**Checks.** [Lifecycle](../../test/audit/lifecycle.test.cjs) uses 300 seeded operations, forced stale timer invocations, duplicate firing, client replacement, release out of order, simultaneous ALS contexts and promotion inside onLeak. The cap test still exercises 1,002 acquisitions. [Reachability](../../test/audit/retention.test.cjs) deliberately saves release functions past shutdown with four and 32 synthetic clients. [Live handoff](../../test/audit/postgres.test.cjs) exercises stale releases on real pg. [Fail-open](../../test/unit/fail-open.test.cjs) covers a failed clock, a throwing unref and release restoration.

## 2. Separate callback and Promise closure lifetimes

The two acquisition styles previously created closures inside the same function. V8 can put variables referenced by sibling closures into the same context. A callback-only variable can then survive through the Promise path. This is particularly wasteful when a custom adapter accepts a large non-function argument that it can otherwise discard immediately.

```ts
// Before, inside acquire
const callback = args[0];
if (typeof callback === 'function') {
	args[0] = function gasketCallback(this: unknown, ...values: unknown[]) {
		// Instrument success, replace done if supplied.
		return Reflect.apply(callback, this, values);
	};
}
// The Promise fulfillment closure was also created in acquire.
```

```ts
// After, inside acquire
const callback = args[0];
if (isCallable(callback)) {
	args[0] = wrapCallback(callback, state, holder);
	return Reflect.apply(original, state.pool, args);
}
```

The callback factory owns the consumer function. It still forwards the original callback receiver and entire argument list. Direct indices read error and client from the rest array. Only an existing third argument is replaced and only on successful instrumentation. No extra client.release read is safe here, because the property can be an accessor. The Promise path still reads then once, forwards inspection errors as diagnostics, returns unusual results unchanged and uses the original thenable receiver. Every pending acquisition keeps its own sampled source.

In the [resource experiment](results/resources.jsonl), a synthetic adapter returned an unresolved Promise while ignoring object arguments. Of 1,024 argument objects, the baseline retained 1,024 during the wait and the new build retained zero. Both reached zero after fulfillment and release. Ordinary sampled pg waiters still kept all 1,024 call sites while queued. The mixed traffic and callback-only numbers include the registry change. They cannot establish a separate callback-factory throughput gain. In particular, holding callback errors can still retain the call site on both builds, as the [error probe](results/errors.jsonl) demonstrates.

The [pending argument test](../../test/audit/retention.test.cjs) forces collections after event-loop turns while the Promise is still unresolved. [Proxy tests](../../test/audit/proxy.test.cjs) and the mixed live workloads protect callback receiver, arity and done semantics. Moving the callback back inline could reverse the retention improvement even if all functional tests passed.

## 3. Skip construction of suppressed warning strings

Previously the monitor constructed a multiline warning before safeWarn checked for a disabled logger. Each late release also interpolated a note that could never be printed. This was visible by inspection of the structured-only warning path. It cannot affect ordinary pre-threshold releases.

```ts
// Before
safeWarn(lines.join('\n'), logger);

// After, with construction itself inside the guard
if (logger !== false) safeWarn([/* warning fields */].join('\n'), logger);
```

The release-note helper also returns immediately for false. An undefined logger still selects console.warn. The structured callback, pool count reads, stack formatting, phase transition and reentrant ordering all remain outside this optimization. In particular, returning from reportLeak before marking the entry warned would be wrong. The change has no effect on the sampling decision. Keeping configuration immutable makes these guards predictable.

The [local-clock burst experiment](results/bursts.jsonl) forced every borrower overdue in batches of 128 with stacks disabled. Structured-only median cost per checkout, warning and release fell from 2.693 to 1.890 µs across four trials. The enabled-text control rose from 2.762 to 3.143 µs in the mixed sequence but moved from 2.865 to 2.806 µs in the separate warmed control. There is no evidence of a general logging speedup. These measurements exclude transport and disk I/O.

The [unit suite](../../test/unit/wrap-pool.test.cjs) checks structured warnings, late notes and thrown loggers. [Retention tests](../../test/audit/retention.test.cjs) verify that deferred monitoring promises get one observer per category and that a fired timer releases its request store. The [storm probe](../../scripts/performance/diagnostics.cjs) checks counts, unique IDs, stacks and async callback completions.

## What remains expensive

A lazy stack postpones formatting. It still requires walking the original synchronous call chain. With four added frames the isolated capture took about 8 µs. A timer can only see a later call chain. Keep the gasketConnect boundary and plain holder, and never turn an unsampled stack into an unmonitored checkout. The proxy's descriptor check, stable weak function caches, receiver resolution, release validation, unreferenced timers and setup-bound rejection observer all remain deliberate. Rerun the comparative and reachability studies whenever changing ownership or the async boundary.
