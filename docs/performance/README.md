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

## Latency and contention

These measurements come from the [archived run](https://github.com/harsh-aghara/pgGasket/blob/3bc3c00/docs/performance/optimization-report.md) on 24 December 2026. The [recorded build hash](https://github.com/harsh-aghara/pgGasket/blob/3bc3c00/docs/performance/results/environment.txt) matches the CommonJS build at `d5f59e1`. In the [measurement table](https://github.com/harsh-aghara/pgGasket/blob/3bc3c00/docs/performance/results/summary.tsv), compare `raw`, `new` and `new0`.

With four callers and four connections, these are the median per-round **p95 / p99** times across 12 rounds. They include the full operation from acquisition through release.

| Workload                   |      Raw pg |     Default | `sampleRate: 0` |
| -------------------------- | ----------: | ----------: | --------------: |
| Indexed read (µs)          |   139 / 219 |   183 / 314 |       147 / 253 |
| Read-only transaction (µs) | 334 / 2,069 | 414 / 2,246 |     395 / 2,941 |

Disabling stack capture increased median throughput here, but transaction p99 was highest with stacks disabled.

### More callers than connections

In a separate four-round experiment, the same indexed lookup ran through either standard `pool.query()` or explicit checkout and release. Each cell shows **reads/s**. Waiting for a free connection counts toward the measured time.

| Call              | Callers | Connections | Raw pg | Default | `sampleRate: 0` |
| ----------------- | ------: | ----------: | -----: | ------: | --------------: |
| `pool.query()`    |       1 |           4 | 12,651 |  11,390 |          11,652 |
| `pool.query()`    |       4 |           4 | 33,410 |  33,331 |          31,337 |
| `pool.query()`    |      16 |           4 | 36,087 |  36,929 |          37,209 |
| Explicit checkout |      16 |           4 | 35,530 |  24,847 |          31,574 |
| Explicit checkout |      64 |           2 | 27,152 |  24,161 |          26,422 |

Standard queries bypass tracking in both wrapper configurations. Their results varied in both directions across caller counts. Four rounds are too few to establish a consistent difference.

### Memory and simultaneous warnings

- The [default monitoring run](https://github.com/harsh-aghara/pgGasket/blob/3bc3c00/docs/performance/results/long.jsonl) completed three million checkout cycles, including 150,000 reads. After forced garbage collection, live heap measured 6.065 MiB at one million cycles and 6.103 MiB at three million. Zero tracking entries remained at the final checkpoint. This short run cannot establish long-term memory stability.
- The [synthetic warning test](https://github.com/harsh-aghara/pgGasket/blob/3bc3c00/docs/performance/results/resources.jsonl) used eight waves of 512 concurrent checkouts for each of nine hook and sampling configurations. All 36,864 expected primary events arrived. The latest warning ran 14 ms past the 2 ms threshold.

## Reproduce the results

The published run used a Core i5-13500H in power-saver mode, Node.js 22.23.5, pg 8.23.1 and PostgreSQL 18.7 over a local Unix socket. Results vary with stack depth, query cost and network latency. The commands below cover the checkout, SQL and CPU sampling tables. See the [original commands](https://github.com/harsh-aghara/pgGasket/blob/3bc3c00/docs/performance/optimization-report.md#reproduction) for the additional experiments.

On Linux, put Node.js, npm, `taskset` and PostgreSQL tools (`initdb`, `pg_ctl`, `postgres`, `psql`) on `PATH`. Run from the repository root as a non-root user.

```sh
npm ci --ignore-scripts
sh scripts/performance/run.sh
```

The [benchmark scripts](../../scripts/performance/) build the package, start a temporary PostgreSQL instance with 10,000 rows and remove it on exit. The runner prints both tables and saves them to `results.md` in the directory shown at startup.
