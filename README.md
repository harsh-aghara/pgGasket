# pg-gasket

<p align="left">
  <strong>Catch forgotten <code>client.release()</code> calls before your PostgreSQL pool runs out of breath.</strong>
</p>

<p align="left">
  <a href="https://github.com/harsh-aghara/pgGasket/actions/workflows/ci.yml">
  <img src="https://github.com/harsh-aghara/pgGasket/actions/workflows/ci.yml/badge.svg" alt="CI"/>
  </a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg" alt="Node >= 18" />
  <img src="https://img.shields.io/badge/TypeScript-Ready-blue.svg" alt="TypeScript Ready" />
  <img src="https://img.shields.io/badge/dependencies-0-success.svg" alt="Zero Dependencies" />
</p>

---

## The Problem

When using [`node-postgres`](https://github.com/brianc/node-postgres), acquiring a client from the connection pool requires returning it when done:

```js
const client = await pool.connect();
try {
	await client.query('SELECT 1');
} finally {
	client.release(); // Forgetting this line starves the pool!
}
```

A missing `finally` block or an early `return` can quietly keep a connection checked out indefinitely. Under load, connection pools exhaust their capacity, new queries hang forever, and debugging across hundreds of endpoints to find _which_ request leaked the client is notoriously painful.

## The Solution

Wrap your `pg.Pool` once at application startup. Use the returned pool throughout your application. Each explicit checkout held past the threshold can produce one warning, including a sampled call stack when V8 supplies one. A long checkout may be intentional. Your application remains responsible for releasing it.

---

## Features

- **Lazy stack formatting.** Each tracked checkout has a release hook and a timer. Stack capture also costs time and memory. V8 formats the stack only for a warning. Set `sampleRate: 0` to skip capture. pg-gasket also skips capture when `logger: false` and no `onLeak` callback is configured.
- **Fail-open instrumentation.** A failed hook or warning output does not evict clients or close sockets. Upstream connection and release errors propagate.
- **Query exclusion.** The standard `pool.query()` path manages its own checkouts and bypasses tracking.
- **Structured events.** Use `onLeak` to send durations, pool counts and sampled stacks to your monitoring system.
- **Process exit.** An unreferenced leak timer alone cannot keep Node running. A database socket or work started by your hooks can.
- **Zero runtime dependencies.** CommonJS and ES module imports share one implementation.

---

## Installation

```sh
# npm
npm install pg-gasket

# pnpm
pnpm add pg-gasket

# yarn
yarn add pg-gasket

# bun
bun add pg-gasket
```

_(Note: `pg` is an optional peer dependency; `pg-gasket` works with `pg` `^8.0.0`.)_

---

## Quick Start

### ES Modules / TypeScript

```ts
import { Pool } from 'pg';
import { wrapPool } from 'pg-gasket';

const pool = wrapPool(new Pool(), {
	threshold: 5000 // warn if a checkout is held > 5 seconds
});

const client = await pool.connect();
try {
	await client.query('SELECT 1');
} finally {
	client.release();
}
```

### CommonJS

```js
const { Pool } = require('pg');
const { wrapPool } = require('pg-gasket');

const pool = wrapPool(new Pool(), {
	threshold: 5000
});
```

---

## What a Warning Looks Like

When a connection checkout exceeds the configured threshold, `pg-gasket` outputs a structured warning:

```
pg-gasket: possible connection leak
checkout: 1
held: 5012ms
threshold: 5000ms
stack:
    at checkoutConnection (/app/services/billing.js:42:24)
    at processInvoice (/app/routes/invoices.js:18:9)
    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)
pool: total=10, idle=0, waiting=3
```

Each count in `info.pool` is a non-negative safe integer or `null`. If a count is missing, invalid, or throws when read, the warning shows `unavailable` for that field. Other counts keep their values, including zero.

```text
pool: total=10, idle=0, waiting=unavailable
```

After a leak warning, pg-gasket logs one follow-up when `client.release()` or `done()` returns normally with `undefined`, as in `pg`. It skips the note if the call throws or returns a custom value such as a promise.

```
pg-gasket: checkout 1 released after 5230ms
```

The duration covers the entire checkout, including time between queries and time spent in application code. pg-gasket uses a monotonic clock and reports whole milliseconds, so system clock adjustments do not change the reported duration.

---

## Configuration Options

Pass an options object as the second argument to `wrapPool(pool, options)`:

| Option       | Type                              | Default        | Description                                                                                                                                          |
| :----------- | :-------------------------------- | :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threshold`  | `number`                          | `5000`         | Milliseconds a connection checkout may be held before triggering a warning.                                                                          |
| `sampleRate` | `number`                          | `1`            | Fraction of checkouts to capture stack traces for (`0` to `1`). Set to `0` to disable stack capture while still tracking durations and pool metrics. |
| `logger`     | `Function` \| `Object` \| `false` | `console.warn` | Custom logger function `(msg) => void`, logger object with a `.warn(msg)` method (e.g. Pino, Winston), or `false` to suppress text warnings.         |
| `onLeak`     | `(info: LeakInfo) => void`        | `undefined`    | Callback invoked with structured data when a connection leak is detected. Ideal for APM and metrics systems.                                         |

---

## Observability & APM Integration

Use the `onLeak` callback to forward structured leak events to your metrics or APM provider:

```ts
import { wrapPool, type LeakInfo } from 'pg-gasket';
import { Pool } from 'pg';

const pool = wrapPool(new Pool(), {
	threshold: 5000,
	logger: false, // disable console.warn if using structured logging
	onLeak(info: LeakInfo) {
		// Increment Prometheus / OpenTelemetry counter
		const { waiting } = info.pool;
		connectionLeakCounter.add(
			1,
			waiting === null ? {} : { pool_waiting: waiting }
		);

		// Send structured event to Datadog or Pino
		return logger.warn(
			{
				event: 'database.connection_leak',
				checkoutId: info.id,
				heldDurationMs: info.held,
				thresholdMs: info.threshold,
				poolStats: info.pool,
				stack: info.stack
			},
			'PostgreSQL connection held beyond threshold'
		);
	}
});
```

### Async callbacks

`onLeak`, a logger function, and a logger object's `warn` method can all return promises. pg-gasket calls each hook synchronously and handles rejected promises without waiting for them to settle. A pending `onLeak` promise leaves the text warning and client release free to proceed.

Return the promise from your hook or `await` it inside an async hook. For example, use `onLeak: (info) => sendToMonitoring(info)`. If you start background work without returning or awaiting it, your code must handle any rejection. pg-gasket reports the first failure per category (`onLeak callback` or `warning output`) through `console.warn`.

---

## How It Works

The proxy captures the call site when you call `connect()`. The timer starts when pg delivers the client, so waiting in the pool queue does not count. pg-gasket checks elapsed time before warning. A busy event loop can delay a warning, and releasing the client before the timer runs cancels it.

The returned client is the original pg client. Either `client.release()` or the callback's `done()` clears tracking and delegates to pg. Calling `pool.end()` cancels monitoring, including pending acquisitions that complete during shutdown. pg still waits for checked-out clients to be released.

### Operational limits

- Each pool tracks up to 1,000 simultaneous checkouts. Further checkouts pass through untracked until capacity returns. Queued acquisitions can retain sampled stacks outside this limit.
- A fixed, non-writable own `connect` method or a release method that cannot be replaced prevents tracking. pg-gasket reports a diagnostic and leaves the connection usable.
- Calling the raw pool directly bypasses the proxy. Rewrapping the same pool reuses the initial configuration.
- Promise rejection handlers use the async context in which you wrapped the pool. Create long-lived pools outside request handlers. A shared pending promise gets one observer per hook category.

For in-depth architectural details, see [docs/architecture.md](docs/architecture.md).

---

## Benchmarks

On a warm local pool, default monitoring added **7.60 µs** to median acquisition time compared with raw pg. With `sampleRate: 0`, the difference was **1.34 µs**. This setting keeps overdue warnings and pool statistics but omits the checkout stack.

| Workload                               |  Raw pg | Default monitoring | `sampleRate: 0` |
| -------------------------------------- | ------: | -----------------: | --------------: |
| Warm acquisition, one caller           | 1.28 µs |            8.88 µs |         2.62 µs |
| Release, one caller                    | 0.25 µs |            0.41 µs |         0.39 µs |
| Explicit indexed reads/s, four callers |  39,590 |             28,899 |          35,767 |
| Read-only transactions/s, four callers |  16,300 |             13,514 |          14,379 |

These are medians over 12 local rounds with four warm connections. Each indexed read checks out a client, selects one row by ID and releases the client. Transactions wrap that read in `BEGIN READ ONLY` and `COMMIT`. Standard `pool.query()` bypasses checkout tracking.

![Default monitoring retained 73.0% of raw pg read throughput and 82.9% of transaction throughput. With stacks disabled, it retained 90.3% and 88.2%.](docs/performance/sql-throughput.svg)

### How stack sampling affects CPU time

The default captures the call site on every explicit checkout and formats the stack only for a warning. In a separate four-round test, one caller repeatedly borrowed and released a warm client without running SQL. At `sampleRate: 0.1`, Node used 6.12 µs of CPU per cycle, compared with 11.67 µs at the default rate.

![CPU time per checkout and release rose from 5.08 µs with stacks disabled to 11.67 µs at full sampling. Raw pg used 3.24 µs.](docs/performance/sampling-cpu.svg)

**Local setup** — Core i5-13500H in power-saver mode, Node 22.23.5, pg 8.23.1 and PostgreSQL 18.7 over a Unix socket. Timings exclude warning output. Stack depth, network latency, SQL and contention can change the results substantially.

[Full results and limitations](docs/performance/optimization-report.md) · [Reproduction commands](docs/performance/optimization-report.md#reproduction) · [Measurement table](docs/performance/results/summary.tsv)

---

## Contributing

Contributions, bug reports, and suggestions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for local development setup and guidelines.

---

## License

[MIT](LICENSE) © 2026 harsh-aghara
