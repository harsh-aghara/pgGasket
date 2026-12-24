## Benchmarks

On a warm local pool, default monitoring added **7.60 µs** to median acquisition time compared with raw pg. With `sampleRate: 0`, the difference was **1.34 µs**. This setting keeps overdue warnings and pool statistics but omits the checkout stack.

| Workload                               |  Raw pg | Default monitoring | `sampleRate: 0` |
| -------------------------------------- | ------: | -----------------: | --------------: |
| Warm acquisition, one caller           | 1.28 µs |            8.88 µs |         2.62 µs |
| Release, one caller                    | 0.25 µs |            0.41 µs |         0.39 µs |
| Explicit indexed reads/s, four callers |  39,590 |             28,899 |          35,767 |
| Read-only transactions/s, four callers |  16,300 |             13,514 |          14,379 |

These are medians over 12 local rounds with four warm connections. Each indexed read checks out a client, selects one row by ID and releases the client. Transactions wrap that read in `BEGIN READ ONLY` and `COMMIT`. Standard `pool.query()` bypasses checkout tracking.

![Default monitoring retained 73.0% of raw pg read throughput and 82.9% of transaction throughput. With stacks disabled, it retained 90.3% and 88.2%.](sql-throughput.svg)

### How stack sampling affects CPU time

The default captures the call site on every explicit checkout and formats the stack only for a warning. In a separate four-round test, one caller repeatedly borrowed and released a warm client without running SQL. At `sampleRate: 0.1`, Node used 6.12 µs of CPU per cycle, compared with 11.67 µs at the default rate.

![CPU time per checkout and release rose from 5.08 µs with stacks disabled to 11.67 µs at full sampling. Raw pg used 3.24 µs.](sampling-cpu.svg)

**Local setup** — Core i5-13500H in power-saver mode, Node 22.23.5, pg 8.23.1 and PostgreSQL 18.7 over a Unix socket. Timings exclude warning output. Stack depth, network latency, SQL and contention can change the results substantially.

[Full results and limitations](optimization-report.md) · [Reproduction commands](optimization-report.md#reproduction) · [Measurement table](results/summary.tsv)
