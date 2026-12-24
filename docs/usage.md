# Using pg-gasket

## Install from source

The package runs on Node.js 18+ with `pg` 8.x. To build it, use Node.js 22 and npm from the repository root.

```sh
npm ci --ignore-scripts
npm run build
npm pack --ignore-scripts
```

In your application directory, install the generated archive alongside `pg` 8.x. Replace the path with the location of your archive.

```sh
npm install pg@8 /path/to/pg-gasket-1.0.0.tgz
```

For CommonJS, use `const { wrapPool } = require('pg-gasket')`. The package includes TypeScript declarations and has no runtime dependencies.

## Run the demo

After building, configure the usual `PG*` environment variables for a development database. Run `node scripts/checkout-demo.cjs` from the repository root. The [script](../scripts/checkout-demo.cjs) runs the same query twice using a pool of one. Only the second run enables pg-gasket.

## What gets tracked?

| Call                                              | Monitoring                              |
| ------------------------------------------------- | --------------------------------------- |
| `await pool.connect()`                            | Until `client.release()`                |
| `pool.connect((err, client, done) => …)`          | Until `done()` or `client.release()`    |
| Standard `pool.query()`                           | Skipped. pg handles release internally. |
| Original unwrapped pool or standalone `pg.Client` | Skipped                                 |

The proxy captures the call site when you call `connect()`. The timer starts when pg delivers the client, so waiting in the pool queue does not count. pg-gasket checks elapsed time before warning. A busy event loop can delay a warning, and releasing the client before the timer runs cancels it.

The returned client is the original pg client. Either `client.release()` or the callback's `done()` clears tracking and delegates to pg. Calling `pool.end()` cancels monitoring, including pending acquisitions that complete during shutdown. pg still waits for checked-out clients to be released.

Each checkout can trigger one warning. The hold time includes application work between queries. A normal release returning `undefined` produces a follow-up after a text warning. A thrown release or a custom return value skips that message. Errors from pg propagate to the caller.

## Configuration

Pass options as the second argument to `wrapPool(pool, options)`.

| Option       | Type                              | Default        | Description                                                                                                                                          |
| :----------- | :-------------------------------- | :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threshold`  | `number`                          | `5000`         | Milliseconds a connection checkout may be held before triggering a warning.                                                                          |
| `sampleRate` | `number`                          | `1`            | Fraction of checkouts to capture stack traces for (`0` to `1`). Set to `0` to disable stack capture while still tracking durations and pool metrics. |
| `logger`     | `Function` \| `Object` \| `false` | `console.warn` | Custom logger function `(msg) => void`, logger object with a `.warn(msg)` method (e.g. Pino, Winston), or `false` to suppress text warnings.         |
| `onLeak`     | `(info: LeakInfo) => void`        | `undefined`    | Receives a structured event when a checkout exceeds the threshold.                                                                                   |

Pool counts in `info.pool` are non-negative safe integers or `null`. Missing, invalid or throwing fields display as `unavailable` in text warnings.

## Structured logging

Use `onLeak` to send each overdue checkout to your logger. Set `logger: false` to disable the built-in text warning and release message.

```js
const pool = wrapPool(new Pool(), {
	logger: false,
	onLeak(info) {
		console.warn(JSON.stringify(info));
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

For in-depth architectural details, see [architecture.md](architecture.md).
