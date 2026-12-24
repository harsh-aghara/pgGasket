# pg-gasket

Find the line that checked out a PostgreSQL client and see how many requests are waiting for a connection.

<p align="left">
  <a href="https://github.com/harsh-aghara/pgGasket/actions/workflows/ci.yml">
  <img src="https://github.com/harsh-aghara/pgGasket/actions/workflows/ci.yml/badge.svg" alt="CI"/>
  </a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg" alt="Node >= 18" />
  <img src="https://img.shields.io/badge/TypeScript-Ready-blue.svg" alt="TypeScript Ready" />
  <img src="https://img.shields.io/badge/dependencies-0-success.svg" alt="Zero Dependencies" />
</p>

[Quick start](#quick-start) · [Coverage](#what-gets-tracked) · [Benchmarks](#benchmarks) · [Configuration](#configuration) · [Limits](#operational-limits)

## When the pool fills up

In this run, one request held the only client for 250 ms. A second query had to wait. The [same script](scripts/checkout-demo.cjs) ran twice against PostgreSQL 18.7, first with raw `pg`, then with a 100 ms warning threshold.

```text
Raw pg
Second query queued
Second query completed

With pg-gasket
Second query queued
pg-gasket: possible connection leak
checkout: 1
held: 102ms
threshold: 100ms
stack:
    at run (scripts/checkout-demo.cjs:11:29)
    at scripts/checkout-demo.cjs:28:23
    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
pool: total=1, idle=0, waiting=1
pg-gasket: checkout 1 released after 251ms
Second query completed
```

The script prints the headings and query status. pg-gasket supplies the warning and release message. The paths above are relative to the repository root.

Start at `checkout-demo.cjs:11`. The stack points to the code **holding the client**. The waiting query completed once that code released it. A slow transaction can produce the same warning as a forgotten release.

## Quick start

Requires Node.js 18+ and `pg` 8.x. To try this checkout before publication, run these commands from the repository root with a development database configured through the usual `PG*` environment variables.

```sh
npm ci --ignore-scripts
npm run build
node scripts/checkout-demo.cjs
```

To install this build in another project, run `npm pack --ignore-scripts` after building, then install the resulting archive alongside `pg` in your application.

```sh
npm install pg@8 /path/to/pg-gasket-1.0.0.tgz
```

Wrap the pool once at startup and use the returned pool throughout your application.

```ts
import { Pool } from 'pg';
import { wrapPool } from 'pg-gasket';

export const pool = wrapPool(new Pool(), { threshold: 5000 });
```

For CommonJS, use `const { wrapPool } = require('pg-gasket')`. The package includes TypeScript declarations and has no runtime dependencies.

## What gets tracked?

| Call                                              | Monitoring                              |
| ------------------------------------------------- | --------------------------------------- |
| `await pool.connect()`                            | Until `client.release()`                |
| `pool.connect((err, client, done) => …)`          | Until `done()` or `client.release()`    |
| Standard `pool.query()`                           | Skipped. pg handles release internally. |
| Original unwrapped pool or standalone `pg.Client` | Skipped                                 |

If you only use standard `pool.query()`, pg-gasket won't report slow queries. For explicit checkouts, keep releasing clients in `finally`. pg-gasket never reclaims them.

```js
const client = await pool.connect();
try {
	await client.query('SELECT 1');
} finally {
	client.release();
}
```

## How it works

![The timer starts when pg hands over a client. Early release cancels it. An overdue checkout triggers one warning and a later release can produce a follow-up.](docs/checkout.svg)

The proxy captures the call site when you call `connect()`. The timer starts when pg delivers the client, so waiting in the pool queue does not count. pg-gasket checks elapsed time before warning. A busy event loop can delay a warning, and releasing the client before the timer runs cancels it.

The returned client is the original pg client. Either `client.release()` or the callback's `done()` clears tracking and delegates to pg. Calling `pool.end()` cancels monitoring, including pending acquisitions that complete during shutdown. pg still waits for checked-out clients to be released.

Each checkout can trigger one warning. The hold time includes application work between queries. A normal release returning `undefined` produces a follow-up after a text warning. A thrown release or a custom return value skips that message. Errors from pg propagate to the caller.

## Benchmarks

On four warm local connections, default stack capture added **7.60 µs** to median checkout time. With `sampleRate: 0`, monitoring added **1.34 µs** and still emitted overdue warnings.

| Median across 12 rounds                |  Raw pg |         Default | `sampleRate: 0` |
| -------------------------------------- | ------: | --------------: | --------------: |
| Checkout, one caller                   | 1.28 µs |         8.88 µs |         2.62 µs |
| Release, one caller                    | 0.25 µs |         0.41 µs |         0.39 µs |
| Indexed reads/s, four callers          |  39,590 | 28,899 (−27.0%) |  35,767 (−9.7%) |
| Read-only transactions/s, four callers |  16,300 | 13,514 (−17.1%) | 14,379 (−11.8%) |

These short queries used explicit checkouts over a local Unix socket. In a separate four-round test, standard `pool.query()` handled 33,410 reads/s with raw pg and 33,331 with the default wrapper at four callers. Results varied with concurrency.

### Choosing a sampling rate

Sampling affects which warnings include a stack. At `sampleRate: 0.1`, about one checkout in ten gets a stack. Node used 6.12 µs of CPU per checkout and release at that rate, down from 11.67 µs at full sampling. This test used one caller without SQL or warning output.

![CPU per checkout and release at different sampling rates, from 5.08 µs at 0% to 11.67 µs at 100%.](docs/performance/sampling-cpu.svg)

[SQL throughput chart, tail latency, saturation, memory and warning tests](docs/performance/README.md) · [Reproduce the main tables](docs/performance/README.md#reproduce-the-results)

## Configuration

Pass an options object as the second argument to `wrapPool(pool, options)`:

| Option       | Type                              | Default        | Description                                                                                                                                          |
| :----------- | :-------------------------------- | :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threshold`  | `number`                          | `5000`         | Milliseconds a connection checkout may be held before triggering a warning.                                                                          |
| `sampleRate` | `number`                          | `1`            | Fraction of checkouts to capture stack traces for (`0` to `1`). Set to `0` to disable stack capture while still tracking durations and pool metrics. |
| `logger`     | `Function` \| `Object` \| `false` | `console.warn` | Custom logger function `(msg) => void`, logger object with a `.warn(msg)` method (e.g. Pino, Winston), or `false` to suppress text warnings.         |
| `onLeak`     | `(info: LeakInfo) => void`        | `undefined`    | Callback invoked with structured data when a connection leak is detected. Ideal for APM and metrics systems.                                         |

Pool counts in `info.pool` are non-negative safe integers or `null`. Missing, invalid or throwing fields display as `unavailable` in text warnings.

## Structured logging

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

## Operational limits

- Monitoring timers are unreferenced. Database sockets and work started by hooks can still keep Node running.
- Each pool tracks up to 1,000 simultaneous checkouts. Further checkouts pass through untracked until capacity returns. Queued acquisitions can retain sampled stacks outside this limit.
- A fixed, non-writable own `connect` method or a release method that cannot be replaced prevents tracking. pg-gasket reports a diagnostic and leaves the connection usable.
- Calling the raw pool directly bypasses the proxy. Rewrapping the same pool reuses the initial configuration.
- Promise rejection handlers use the async context in which you wrapped the pool. Create long-lived pools outside request handlers. A shared pending promise gets one observer per hook category.

For in-depth architectural details, see [docs/architecture.md](docs/architecture.md).

## Testing

The [CI workflow](.github/workflows/ci.yml) covers unit tests, PostgreSQL integration and package installation. See the [test instructions](CONTRIBUTING.md) to run checks locally.

## Contributing

Contributions, bug reports, and suggestions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for local development setup and guidelines.

---

## License

[MIT](LICENSE) © 2026 harsh-aghara
