# pg-gasket

When a request forgets to call `client.release()`, it keeps a PostgreSQL connection to itself. If all connections are taken, new queries have to wait.

**pg-gasket warns you when a client stays checked out too long** and shows where your code called `pool.connect()`. The default threshold is 5 seconds.

## What you'll see

In this [demo](scripts/checkout-demo.cjs), one request held the only client while another query waited. We set the threshold to 100 ms.

![The client was acquired at 0 ms. pg-gasket warned at 102 ms. The app released the client at 251 ms.](docs/checkout.svg)

```text
pg-gasket: possible connection leak
checkout: 1
held: 102ms
threshold: 100ms
stack:
    at run (scripts/checkout-demo.cjs:11:29)
    …
pool: total=1, idle=0, waiting=1
```

The stack points to [the checkout on line 11](scripts/checkout-demo.cjs#L11). Check that every path from there releases the client.

A slow operation can trigger the same warning as a leak. Here the app eventually released the client, and pg-gasket logged the total hold time.

```text
pg-gasket: checkout 1 released after 251ms
```

## How to use it

[Install from source](docs/usage.md#install-from-source). In your Node.js app (18+ with `pg` 8.x), wrap the pool once at startup.

```js
import { Pool } from 'pg';
import { wrapPool } from 'pg-gasket';

const pool = wrapPool(new Pool());

const client = await pool.connect();
try {
	await client.query('SELECT 1');
} finally {
	client.release();
}
```

pg-gasket never releases clients for you. Keep `client.release()` in `finally`. Standard `pool.query()` handles release internally and skips monitoring.

## Benchmarks

These local tests used four warm connections. The table shows the change in throughput. The chart below uses raw pg as 100%.

| Median across 12 rounds                |  Raw pg |         Default | `sampleRate: 0` |
| -------------------------------------- | ------: | --------------: | --------------: |
| Checkout, one caller                   | 1.28 µs |         8.88 µs |         2.62 µs |
| Release, one caller                    | 0.25 µs |         0.41 µs |         0.39 µs |
| Indexed reads/s, four callers          |  39,590 | 28,899 (−27.0%) |  35,767 (−9.7%) |
| Read-only transactions/s, four callers |  16,300 | 13,514 (−17.1%) | 14,379 (−11.8%) |

![Default monitoring reached 73.0% of raw pg throughput for indexed reads and 82.9% for transactions. With stacks disabled, it reached 90.3% and 88.2%.](docs/performance/sql-throughput.svg)

Set `sampleRate: 0` to keep warnings without stack traces. The CPU chart measures one caller checking out and releasing a client without running SQL.

![Node CPU time per checkout and release rose from 5.08 µs at 0% stack sampling to 11.67 µs at 100%. Raw pg used 3.24 µs.](docs/performance/sampling-cpu.svg)

[Full results and methodology](docs/performance/README.md)

[Configuration and logging](docs/usage.md#configuration) · [Run the demo](docs/usage.md#run-the-demo) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)
