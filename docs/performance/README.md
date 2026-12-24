# pg-gasket benchmarks

pg-gasket captures a stack on every explicit `pool.connect()` by default. Setting `sampleRate: 0` disables stack capture and keeps overdue warnings enabled. Standard `pool.query()` bypasses tracking.

## Checkout and SQL performance

The table shows medians across 12 rounds with four warm connections. One caller measured checkout and release without SQL. Four concurrent callers measured SQL throughput.

| Metric                   | Raw pg | Default | `sampleRate: 0` |
| ------------------------ | -----: | ------: | --------------: |
| Acquisition p50 (µs)     |   1.28 |    8.88 |            2.62 |
| Release p50 (µs)         |   0.25 |    0.41 |            0.39 |
| Indexed reads/s          | 39,590 |  28,899 |          35,767 |
| Read-only transactions/s | 16,300 |  13,514 |          14,379 |

Each read checked out a client, selected one row by primary key and released the client. Transactions wrapped the same read in `BEGIN READ ONLY` and `COMMIT`.

![Default monitoring retained 73% of raw pg throughput for indexed reads and 83% for read-only transactions. With stacks disabled, it retained 90% and 88%.](sql-throughput.svg)

## Stack sampling

At `sampleRate: 0.1`, pg-gasket samples about one in ten checkouts. Node used **6.12 µs** of CPU per checkout and release, down from **11.67 µs** at the default rate.

The chart shows medians across four rounds with one caller and no SQL. Timings exclude warning output.

![Node CPU per checkout and release rose from 5.08 µs at 0% sampling to 11.67 µs at 100%. Raw pg used 3.24 µs.](sampling-cpu.svg)

<details>
<summary>CPU time at each sampling rate</summary>

| Stack sampling | Node CPU per cycle (µs) |
| -------------- | ----------------------: |
| Raw pg         |                    3.24 |
| 0%             |                    5.08 |
| 1%             |                    5.27 |
| 5%             |                    5.45 |
| 10%            |                    6.12 |
| 25%            |                    6.92 |
| 50%            |                    8.59 |
| 100%           |                   11.67 |

</details>

## Reproduce the results

The published run used Node.js 22, pg 8.23 and PostgreSQL 18 over a local Unix socket. Results vary with stack depth, query cost and network latency.

On Linux, put Node.js, npm, `taskset` and PostgreSQL tools (`initdb`, `pg_ctl`, `postgres`, `psql`) on `PATH`. Run from the repository root as a non-root user.

```sh
npm ci --ignore-scripts
sh scripts/performance/run.sh
```

The [benchmark scripts](../../scripts/performance/) build the package, start a temporary PostgreSQL instance with 10,000 rows and remove it on exit. The runner prints both tables and saves them to `results.md` in the directory shown at startup.
