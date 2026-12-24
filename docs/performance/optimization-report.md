# pgGasket checkout optimization

Local measurements on 24 December 2026. See the [maintainer walkthrough](optimization-walkthrough.md), [README benchmarks](readme-benchmarks.md) and [results](results/).

## Executive summary

**Ready as a base for further development.** The strongest evidence is lower release cost and reduced allocation during frequent checkouts. For one warm borrower, median release fell from 0.548 to 0.409 µs default and 0.531 to 0.389 µs with stacks disabled. Throughput rose 6.4% with stacks disabled. The 0.9% default rate change is inconclusive. Synchronous V8 stack acquisition still dominates.

A dense list for up to 16 active checkouts avoids frequent Map and WeakMap insertions and deletions. Larger pools promote once to the original indexes. A separate callback factory keeps an unused argument out of pending Promise closures. Suppressed log messages no longer get constructed. Call sites, warning behavior, timers, release ownership and public types are preserved. These changes do not bound pg's waiting queue. The default configuration still cost 27% of raw throughput in the four-caller short-read case. In particular, do not assume service-wide tail improvements.

## What was measured

The clean starting point on `perf/core-optimization` was `045868eda9f1f66e0d597e424801d219b3dc6ebb`. The TypeScript at that commit already captured stacks inline and skipped sampling when both outputs were disabled. Neither saving is credited to this work. The production builds use the same compiler and lockfile. The original source and compiled output were archived separately and made read-only. [Environment and SHA-256 hashes](results/environment.txt) identify both builds. The published records shorten machine-specific file paths. The peer dependency, exports, options, defaults and declaration file are unchanged.

The baseline proxy caches wrappers by original function and resolves the receiver at invocation. Standard queries run on the raw pool. An explicit connect samples its **caller** immediately, then attaches a fulfillment handler or wraps a callback. Only success installs a release hook, assigns a monotonically increasing ID, records a start time and starts an unreferenced timer. The original indexed each entry in a Map by ID and in a WeakMap by client. On release it removed both mappings and canceled the timer **before** delegating, since pg can deliver the client to another borrower synchronously. Separate weak keys identify reused hooks. A late timer rechecks elapsed time and defers stack formatting until a warning. Rejection observers run in the setup context, deduplicated per hook category.

### Environment and controls

- Arch Linux 7.3.8-arch1-1 x86-64, Core i5-13500H, 12 physical cores, 16 logical CPUs. 13,706 MiB RAM, 8,689 MiB available initially, load averages 2.85/2.25/1.54. No CPU quota or memory ceiling reported by the process cgroup. No cloud machine. PostgreSQL backends inherited CPUs 0,2, Node benchmarks used 4,6, and the HTTP generator used 8,10. No system settings were changed by the harness.
- Node 22.23.5, V8 12.4.254.21-node.57, stack limit 10, npm 12.2.3, TypeScript 5.9.3, pg 8.23.1 and pg-pool 3.14.0. Production CJS entry points in fresh processes, 192 MiB old-space setting for timing workers.
- PostgreSQL 18.7, private temporary cluster, Unix socket only, 12 server connections, 32 MiB shared buffers, 2 MiB work memory and 5 s statement timeout. No nondefault durability setting for transactions. Four preconnected clients, no idle eviction, 5 s acquisition timeout except in dedicated probes. Synthetic 10,000-row primary key table, deterministic parameterized lookups with both columns checked. Each phase requires an idle pool with zero waiters. Writes also verify inserted IDs and committed row counts.
- The host switched from balanced to power saver mid-investigation. All earlier timing, profile and component data, including a partial matrix stopped after 250 records, are isolated under [superseded](results/superseded/) and excluded. The early await/chain conversion in that directory was also off by 1,000 and was corrected before the rerun. **Every comparison here uses the rerun** with power-saver selected, governor powersave, energy preference power. [Thermal sampling](results/thermal.csv) continued for the [application and resource stages](results/thermal-extra.csv), [confirmation](results/thermal-confirm.csv), [V8 follow-up](results/thermal-spaces.csv) and [occupancy check](results/thermal-occupancy.csv). At five-second intervals the package sensor showed 64–69 °C. Package/core 4 throttle counters stayed at 2,832/1,812. This does not rule out brief spikes or frequency changes.
- The original audit material and testing infrastructure were in the sibling `pgGasket-audit` worktree, including untracked files. The new scripts adapt its workload, queue and resource probes. Its code at 4bc0f7d is not the baseline. No historical reports or datasets were edited.

### Timing protocol and uncertainty

One worker process at a time, no explicit GC, state readers or CPU profiles during headline trials. Each process warms up for 25% extra cycles or 50% extra SQL operations. Mock uses the repository fixture. Cycle loops yield every 256 operations. At 1, 4 and 16 callers, checkout and read latency include queueing, and release includes synchronous handoff. The transaction issues BEGIN READ ONLY, the same lookup and COMMIT. The write case uses BEGIN, the lookup, INSERT RETURNING and COMMIT. Direct queries have only total latency. The callback case times delivery inside the callback and calls done before resolving a driver promise. Mixed traffic alternates APIs. ALS enters a fresh store around each connect. Deep adds 20 synchronous frames. See [work sizes and order](../../scripts/performance/suite.cjs) and [worker](../../scripts/performance/worker.cjs).

Each round rotates or reverses implementation order. Two six-round [core](results/core1.jsonl) [campaigns](results/core2.jsonl) use different offsets, with other experiments between them. Each measures 65,536 warm cycles, 100,000 mock cycles, 16,384 reads and 4,096 transactions per process. The [extended matrix](results/matrix.jsonl) and [sampling](results/rates.jsonl) have four rounds each. Counts were chosen independently of the old audit's wall times. Reported rates and nearest-rank percentiles are medians of per-process statistics. Percent changes in headline rates compare medians. The [complete table](results/summary.tsv) also reports within-round differences. `NA` marks unavailable or inapplicable statistics. Positive throughput deltas favor the new build. CPU includes Node user and system time, excluding PostgreSQL and the external HTTP load generator. GC observations may overlap work. Loop delay includes the 1 ms sampling interval.

**A/A calibration.** Both old and new labels loaded exactly the original file for [60 trials](results/aa.jsonl). At one caller the old label acquired in 9.006 µs default or 2.716 µs off versus 1.290 raw. Its release took 0.550/0.521 versus 0.258 µs. Against the same code, the other label's checkout rate varied by +0.3 to +11.8% paired default and −14.5 to +1.5% off. Even six wins out of six happened under the null. Median rate differences were +0.4% and −3.0%. Four-caller read pairs ranged from −17.5 to +10.8% default and −6.6 to +13.8% off. This motivated longer trials and a second core campaign. Historical latency estimates cannot substitute for local controls.

For the 12-pair core comparisons, the third and tenth sorted paired percentage changes give an approximately 96.1% distribution-free interval for the median if pairs are independent and continuous. Scheduling and order effects can correlate pairs. These intervals are descriptive and unadjusted for multiple comparisons. Four-round trials expose variance and regressions to investigate. Small changes within A/A variation, especially SQL tails, are inconclusive.

## Ranked bottlenecks before implementation

1. **Recording the call site.** In the [original CPU samples](results/profile-old.jsonl) gasketConnect accounted for 3,101 of 5,565 self ticks on live default cycles and 2,139/3,655 mock. It includes the sampling guard and dispatch. The A/A default versus off acquisition gap was 6.29 µs. Standalone capture medians with 0, 4 and 20 extra synchronous calls were 4.16, 7.99 and 10.13 µs, including the test's own frames. Formatting a fresh shallow capture took 8.54 µs including capture, but ordinary releases never read the stack.
2. **Hook installation and bookkeeping.** With capture off, instrument accounted for 318/2,349 live ticks and 377/1,502 mock ticks. Isolated fresh weak-key insertion took about 300 ns, a Map insert/get/delete cycle 182 ns and the reusable-key WeakMap loop 87 ns. A fresh release hook is necessary for stale references. Deletion alone accounted for roughly 23 MB of sampled allocation over 150,000 mock cycles. This made active indexing a useful target.
3. **Timers and contexts.** The isolated create/unref/cancel loop took 175 ns, or 321 ns with an ALS scope, and bound observer invocation 187 ns. Timer creation contributed about 57 MB of sampled live-cycle allocations across **both** pg and wrapper timers. A separate referenced timer loop measured 640 ns. The loops have different optimization and warm-up histories, so subtracting them cannot price unref. The existing timer-per-checkout contract and context isolation constrain the alternatives.
4. **Dispatch and scheduling.** The isolated cached pool property read cost 129 ns, get and apply proxies around 73 and 63 ns in separate loops, descriptor inspection 63 ns, clock 73 ns, Reflect get/apply 29 ns. An additional Promise chain raised a tight await loop from 147 to 255 ns. Entry and closure creation measured 27 and 32 ns, holder allocation alone 23 ns. Tiny rest forwarding optimized to 7 ns in this fixture. These [component medians](results/components.jsonl) include loop and JIT effects, cannot be added, and do not measure individual instructions inside pg.

Inspector sampling used a 200 µs CPU interval or 8 KiB heap interval in separate runs, 20,000 warm and 150,000 measured iterations, including collected objects in heap samples. Heap estimates describe allocation volume. They cannot measure reachable bytes. The [old](results/deopt-old.txt) and [new](results/deopt-new.txt) V8 traces include feedback-related bailouts and wrong-map events around get and emit. There was no series of repeated named checkout/release deoptimizations justifying a specialized receiver or removal of guards. Linux perf was unavailable.

## Experiments and decisions

Each prototype was built and ran the original 71 repository checks. The power-saver rerun reused these frozen builds. The table shows **median paired throughput changes vs original** in four exploratory rounds each. SQL and release decisions rely on the final campaigns. The [hash record](results/experiments.txt) identifies discarded variants. Short trials do not isolate small differences between variants.

| Trial                                                               | Default live | Off live | Off mock | Decision                                                                                                                                        |
| ------------------------------------------------------------------- | -----------: | -------: | -------: | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [One map](results/registry.jsonl)                                   |        +3.6% |    +4.6% |   +10.9% | Key by client, invalidate entries and clear fields. Saved hooks can still pin the retired entry object after replacement or shutdown. Rejected. |
| [First slot plus map](results/single.jsonl)                         |        −0.6% |    +7.5% |    +9.1% | Avoid most deletes for sequential clients. Same ownership problem, two paths to manage during churn.                                            |
| [Array with overflow](results/array.jsonl)                          |        +1.1% |   +11.3% |   +15.2% | Promising allocation reduction, still exposes entry lifetime to saved closures.                                                                 |
| [Array plus separate callback factory](results/fulfill.jsonl)       |        +0.8% |    +3.1% |   +10.6% | Separating closure scopes targets pending retention. No independent speed claim.                                                                |
| [ID list and promotion](results/promote.jsonl)                      |        +2.2% |    +7.3% |    +9.6% | Keep IDs in timers and releases. Avoid dictionary churn at low occupancy. Reuse the original maps above 16.                                     |
| [Constructor holder plus split callback](results/constructor.jsonl) |        +6.3% |   +13.3% |   +12.6% | The off path never constructs the holder and moved even more. No isolated benefit. A custom formatter can observe a different prototype.        |
| [Combined candidate](results/candidate.jsonl)                       |        +2.0% |    +7.7% |   +11.7% | ID list, initialized timer field, separate callback factory and skip suppressed text construction.                                              |

**Why stop here?** A preset stack property was slower in the component trials. A null prototype risks breaking String(holder) in formatters. new Error() saved about 0.89 µs at depth 20 but consumes one useful frame, including the only caller at limit one. A stack taken when the timer fires cannot recover the original synchronous caller. Sharing stacks or capping pending holders loses attribution. No change to sampling, boundary, global formatter or stack limit was made.

Caching descriptors could miss a property frozen after first read. Replacing the function proxy can lose constructor and static behavior. Re-reading the current method on invocation can recurse under decoration. Reusing one release function across loans breaks stale-call isolation. Bypassing the thenable path changes error and nonstandard return behavior. None is justified by the measured component costs.

A single deadline queue needs per-borrower context restoration, independent cancellation, accurate early rearming and deliberate drop of expired async resources. The shared-timer experiment in [diagnostics](../../scripts/performance/diagnostics.cjs) records the actual context seen by four callbacks. The existing tests also require individual unreferenced timers. A timer replacement would require changing that contract. No shared scheduler or heap was merged.

## Two core campaigns

The same 12 paired rounds feed both tables. Off means only `sampleRate: 0`. All CPU and latency columns use µs. The raw baseline is pg except for the synthetic mock. Use [summary.tsv](results/summary.tsv) for acquire, release and total p50, p95 and p99 for every combination.

| Single warm pg borrower | Cycles/s | CPU/op | Acquire p50 / p95 / p99 | Release p50 / p95 / p99 | Total p50 / p95 / p99   |
| ----------------------- | -------: | -----: | ----------------------- | ----------------------- | ----------------------- |
| Raw                     |  448,053 |  2.580 | 1.280 / 1.777 / 3.693   | 0.252 / 0.319 / 0.427   | 1.622 / 2.188 / 4.240   |
| Original default        |   93,435 | 11.128 | 8.898 / 11.545 / 16.193 | 0.548 / 0.674 / 0.887   | 9.578 / 12.375 / 17.143 |
| Optimized default       |   94,238 | 11.075 | 8.878 / 11.691 / 16.198 | 0.409 / 0.522 / 0.660   | 9.395 / 12.361 / 16.883 |
| Original off            |  228,527 |  4.806 | 2.765 / 4.146 / 7.438   | 0.531 / 0.671 / 0.909   | 3.413 / 4.976 / 8.506   |
| Optimized off           |  243,222 |  4.536 | 2.623 / 3.910 / 7.135   | 0.389 / 0.475 / 0.611   | 3.116 / 4.564 / 7.981   |

**Release is the clearest change.** Both modes improved median release in all 12 warm pairs, all 12 mock pairs and all 12 pairs of both core SQL workloads. For warm pg, median paired savings were 0.142 µs default (third to tenth ordered savings 0.133–0.150) and 0.137 µs off (0.122–0.153). The optimized release increment over raw was 0.157/0.137 µs, inside the 0.2 µs target. Acquisition remained 7.598/1.343 µs over raw, above 5/1 µs. Actual acquisition includes Promise chaining, hook validation, sampling and pool scheduling. Dropping the 6.255 µs gap between off and default by changing the sample rate would change the diagnostic product.

| Workload                        | Raw / original / optimized ops/s | New vs raw | New vs original | Median paired change and interval | Wins / 12 |
| ------------------------------- | -------------------------------- | ---------: | --------------: | --------------------------------- | --------: |
| Mock default                    | 1,489,110 / 131,605 / 138,695    |     −90.7% |           +5.4% | +5.5% [2.5, 8.1]                  |        11 |
| Mock off                        | 1,489,110 / 385,253 / 445,043    |     −70.1% |          +15.5% | +15.5% [11.1, 19.7]               |        12 |
| Warm default                    | 448,053 / 93,435 / 94,238        |     −79.0% |           +0.9% | +0.9% [−0.4, 4.7]                 |         7 |
| Warm off                        | 448,053 / 228,527 / 243,222      |     −45.7% |           +6.4% | +8.8% [2.9, 11.3]                 |        10 |
| Read 4 default                  | 39,590 / 27,289 / 28,899         |     −27.0% |           +5.9% | +7.3% [0.2, 12.0]                 |        10 |
| Read 4 off                      | 39,590 / 36,487 / 35,767         |      −9.7% |           −2.0% | −1.9% [−6.8, 9.0]                 |         6 |
| Read-only transaction 4 default | 16,300 / 13,423 / 13,514         |     −17.1% |           +0.7% | +1.8% [−3.5, 5.3]                 |         8 |
| Read-only transaction 4 off     | 16,300 / 15,075 / 14,379         |     −11.8% |           −4.6% | −3.2% [−11.9, 5.4]                |         4 |

**Interpretation.** The warm off gain and mock gains have supporting release, CPU and allocation evidence. Warm default throughput and CPU differences are inconclusive. Default reads look promising, with 11/12 CPU wins and median Node CPU falling from 40.357 to 37.153 µs against 26.555 raw. The rate difference is within the scale of SQL noise observed on identical builds. It is not a reliable service-wide gain. Off reads were just inside the 10% raw-gap goal by point estimate. Their CPU moved from 30.035 to 30.191 µs. Neither read-only transaction configuration reached the 5% target. Off transaction CPU rose from 90.214 to 94.487 µs against 86.329 raw. Its negative throughput point estimate merits monitoring. The interval includes both losses and gains.

**Tail latency and event loop.** For four-caller reads, total p95/p99 were 139/219 raw, 182/338 to 183/314 default and 143/208 to 147/253 off. The off p99 worsened in seven pairs. Read-only transaction p99 went from 2.181 to 2.246 ms default and 2.646 to 2.941 ms off versus 2.069 ms raw. No universal tail improvement is established. Warm cycles essentially saturated the JS event loop. Loop p99 was 1.862 ms raw, 4.270 to 4.356 default and 2.655 to 2.669 off. Read utilization was 96.4% raw, 99.0% default and 97.6% optimized off. Default read loop p99 moved from 3.886 to 2.441 ms. In short runs the histogram has few samples and query scheduling varies.

**GC.** Mock off median GC events fell from 30 to 27 and total observed duration from 30.32 to 29.61 ms per 100,000 cycles. For 65,536 warm cycles, raw recorded 68 events and 12.39 ms. Default recorded 47 and about 32.2 ms on both builds. Off moved from 40 and 26.67 ms to 39 and 27.14 ms. Reduced sampled allocation did not consistently lower GC time. Peak RSS includes startup and warm-up. Warm median peak was about 80.8 MiB raw, 91.6 to 90.2 MiB default and 91.3 to 90.0 MiB off.

## Wider workloads

Read each five-number group as **raw / original default / optimized default / original off / optimized off**. Values are medians across four independent rounds. The number in the first column is concurrent callers. All use four slots except read 64, which has two. Tail latencies are whole-operation p99s including waiting. The raw mock control, where used, is the same fixture with no wrapper.

| Workload     | Operations/s                                  | p99 µs                                          |
| ------------ | --------------------------------------------- | ----------------------------------------------- |
| read 1       | 10,823 / 9,321 / 9,431 / 10,702 / 9,753       | 504.4 / 622.9 / 570.8 / 498.0 / 718.9           |
| poolQuery 1  | 12,651 / 11,918 / 11,390 / 11,190 / 11,652    | 489.9 / 531.4 / 589.0 / 626.8 / 630.1           |
| checkout 4   | 427,360 / 94,575 / 92,637 / 235,098 / 256,385 | 17.5 / 62.3 / 63.9 / 29.3 / 27.5                |
| poolQuery 4  | 33,410 / 32,579 / 33,331 / 34,151 / 31,337    | 854.8 / 818.2 / 835.4 / 810.1 / 907.5           |
| checkout 16  | 500,931 / 95,663 / 99,533 / 253,392 / 271,346 | 71.3 / 246.2 / 236.6 / 118.5 / 120.4            |
| read 16      | 35,530 / 26,695 / 24,847 / 31,820 / 31,574    | 2,956.7 / 4,049.6 / 4,024.6 / 3,543.4 / 3,158.7 |
| poolQuery 16 | 36,087 / 36,289 / 36,929 / 36,308 / 37,209    | 2,953.2 / 3,029.6 / 2,840.3 / 2,973.0 / 2,945.1 |
| callback 1   | 503,530 / 77,763 / 83,779 / 219,933 / 277,054 | 3.8 / 20.2 / 18.3 / 9.0 / 7.4                   |
| mixed 16     | 469,051 / 77,585 / 87,524 / 235,604 / 244,373 | 75.3 / 335.4 / 272.3 / 128.0 / 130.3            |
| als 1        | 244,935 / 69,074 / 70,661 / 159,417 / 165,655 | 8.4 / 23.8 / 22.1 / 11.9 / 12.0                 |
| deep 1       | 393,147 / 61,360 / 65,706 / 206,046 / 218,331 | 5.0 / 24.4 / 22.7 / 9.4 / 8.4                   |
| read 64      | 27,152 / 23,263 / 24,161 / 24,665 / 26,422    | 7,784.6 / 6,472.0 / 6,662.7 / 6,464.3 / 6,183.1 |
| write 4      | 8,576 / 8,268 / 8,450 / 9,021 / 9,064         | 3,583.7 / 3,542.6 / 3,594.7 / 3,736.6 / 3,567.5 |

**Callback and mixed.** Callback-only off improved in 4/4 pairs. Median acquisition fell from 2.255 to 2.000 µs, release from 0.487 to 0.334 and CPU from 4.978 to 4.102 µs. Default callback CPU moved from 13.514 to 12.323. Mixed default CPU moved from 14.766 to 12.503, but mixed off p99 edged up. These are exploratory comparisons. A callback can release before the Promise used by the load generator resumes. Comparing it directly with Promise delivery does not isolate the microtask cost.

**SQL and tails.** At 16 workers default reads fell 6.9% against the previous wrapper with wins in only two pairs. At 64 workers off reads rose 7.1%, still spending about 2.08 ms acquiring. A short release in isolation cannot fix a long wait queue. Direct query changes ranged from negative to positive. Even the off and default controls differ despite using the same bypass. For writes the default median was within 1.5% of raw, but the old-to-new paired range was −12.2% to +20.0%. Off apparently beating raw by 5.7% is also unresolved. Avoid attributing these differences to wrapper logic.

**Negative-result check.** Single-caller off reads were slower in 4/4 initial pairs (−8.9% comparing medians). [Eight additional pairs](results/confirm.jsonl) doubled the count to 8,192 and warm-up to 4,096. Raw, original and optimized medians were 14,929, 13,710 and 13,961/s. Optimized won 5/8 pairs with differences from −11.6 to +16.0%. The original loss did not reproduce. Neither campaign resolves a small throughput difference here.

**Depth and contexts.** With 20 extra calls, default acquisition still took 13.329 µs vs 1.527 raw and 2.857 off. ALS requests cost more even for raw pg. The optimized default ALS median throughput was 2.3% higher than the old median, but the median paired difference was −0.2%. Both examples show why an isolated best round is a poor guide.

## Sampling and warning coverage

Four rounds with 32,768 live cycles per process, single caller, pooled raw rate 393,420/s at 3.235 µs CPU per op. Each entry compares equivalent configured rates. Stack counts use **separate** batches of 4,096 real overdue synthetic borrowers per setting so timing avoids inspecting private state. These observations check sampling, not a promise of future coverage.

| Rate | Original cycles/s | Optimized cycles/s | CPU µs old / new | Observed stacks old / new |
| ---- | ----------------: | -----------------: | ---------------: | ------------------------: |
| 0    |           210,199 |            228,257 |    5.414 / 5.084 |                     0 / 0 |
| 0.01 |           213,963 |            220,124 |    5.544 / 5.271 |                   40 / 35 |
| 0.05 |           196,174 |            213,013 |    5.803 / 5.451 |                 199 / 194 |
| 0.1  |           180,342 |            187,478 |    6.334 / 6.123 |                 384 / 397 |
| 0.25 |           155,078 |            160,988 |    7.175 / 6.917 |               1,042 / 999 |
| 0.5  |           123,089 |            129,485 |    8.905 / 8.588 |             2,054 / 2,079 |
| 1    |            89,076 |             91,450 |  11.896 / 11.667 |             4,096 / 4,096 |

The large gain from requesting fewer stacks is an existing operational choice. Only differences across the same row are implementation comparisons. With 50% capture the acquisition median can move between two populations. CPU and tails make the extra work easier to see.

[Storms](results/resources.jsonl) used eight waves of 512 simultaneous borrowers per setting and a 2 ms threshold. Both implementations delivered all 36,864 expected primary events each over seven synchronous and two asynchronous configurations. Every sampled trace included the caller. Async completions reached 4,096 per configuration. Maximum recorded lateness across the waves was 11 ms original and 14 ms optimized. Sleep, GC, JIT and hook work affect this number. There is no hard real-time bound. The controlled [burst test](results/bursts.jsonl) with an injected local clock and timer, no stacks, 128 borrowers and structured output alone moved from 2.693 to 1.890 µs per complete warning and release. Enabled text went from 2.762 to 3.143 µs in that mixed sequence.

**Occupancy check.** The mixed burst sequence also showed a time increase at 17 borrowers, 1.284 to 1.749 µs, after warming on small lists. [Fresh-process follow-up](results/occupancy.jsonl) used six pairs per size and about 65,536 warm-up and 131,072 measured cycles. With real timers and immediate release, 16 borrowers took 1.662 → 1.459 µs, 17 took 1.539 → 1.545 and 64 took 1.632 → 1.656. For 128 borrowers with forced warnings and text enabled, retaining the local clock and timer, 2.865 → 2.806 µs. The large increases did not persist. A transition from hot small-pool code to indexed operation may still incur temporary JIT costs. Do not assume a gain at high occupancy.

## Profiled allocation

| Sampled bytes/operation | Raw control before / after | Original | Optimized |
| ----------------------- | -------------------------: | -------: | --------: |
| Mock default            |                  359 / 358 |    1,702 |     1,501 |
| Mock off                |                  359 / 358 |    1,439 |     1,248 |
| Warm pg default         |              1,887 / 1,864 |    3,273 |     3,088 |
| Warm pg off             |              1,887 / 1,864 |    2,938 |     2,837 |

These are estimates from one heap profile per cell, including pg and the profiling loop. A raw trial was repeated with each build. Allocation under delete is prominent in the [baseline](results/profile-old.jsonl), much smaller in the [candidate](results/profile-new.jsonl). The change is compatible with less index churn, but differences in attribution under JIT inlining and sampling error preclude claiming exact savings per object. Frequent collections, high RSS and objects still reachable after explicit GC are distinct questions.

## HTTP application

A dependency-free HTTP server on loopback borrows a client, checks a parameterized row and returns its label. A separate Node process validates every response. Each [trial](results/http.jsonl) warms 3,000 requests and measures 10,000 more. All 600,000 measured responses succeeded. Closed loop keeps eight requests outstanding. Open loop schedules arrivals independently of completions and uses a 64-socket keep-alive agent. Time starts at the **planned** arrival, so scheduling delays and the agent queue remain in latency. Throughput includes draining outstanding requests.

| Traffic          | Requests/s, raw / original default / new default / original off / new off | End-to-end p99 ms in the same order   |
| ---------------- | ------------------------------------------------------------------------- | ------------------------------------- |
| Closed           | 5,953 / 5,997 / 6,140 / 6,070 / 6,130                                     | 6.04 / 6.45 / 6.37 / 6.39 / 5.94      |
| 3,000/s offered  | 2,997 / 2,998 / 2,997 / 2,997 / 2,997                                     | 61.90 / 53.07 / 45.57 / 60.86 / 58.12 |
| 24,000/s offered | 6,621 / 6,654 / 6,649 / 6,767 / 6,267                                     | 1,089 / 1,082 / 1,083 / 1,057 / 1,175 |

Closed-loop server CPU was 116.0, 139.5, 135.2, 124.1 and 122.5 µs/request respectively. The observed rate gap stayed inside 5% in closed loop. The load generator and server shared the machine, and server utilization was 49–65%. Similar rates do not establish negligible CPU cost or maximum capacity. Median p99 dispatch lateness alone was 10–17 ms at 3,000/s and 36–45 ms in overload. The overloaded off build lost 7.4% against the previous wrapper and its p99 worsened. Only four rounds, one win, and substantial client queueing make this a negative observation worth reproducing on separate machines. Treat the tails as whole-system measurements.

## Stability and retention

[Five million-cycle runs](results/resources.jsonl) used 16 workers and four clients, one checked read every 20 operations, plus 10,000 warm-ups each. Work drained at eight checkpoints with three explicit collections separated by event-loop turns. The in-memory state reader counts both representations. All 32 wrapped checkpoints had zero active entries, the expected registration count, four idle clients and zero waiters. Pools ended with zero clients. Here are MiB measurements. The pre-GC column is the highest sampled heap, not a continuous maximum.

| Build             | Pre-GC high | Post-GC heap warm → 1M → shutdown | RSS warm → 1M |
| ----------------- | ----------: | --------------------------------- | ------------- |
| Raw               |       14.90 | 5.44 → 5.85 → 5.82                | 77.8 → 101.8  |
| Original default  |       24.25 | 5.53 → 5.16 → 5.13                | 81.4 → 117.1  |
| Optimized default |       20.32 | 5.54 → 6.05 → 6.02                | 81.7 → 104.0  |
| Original off      |       20.83 | 5.53 → 5.30 → 5.27                | 81.2 → 116.2  |
| Optimized off     |       20.24 | 5.54 → 6.06 → 6.04                | 80.7 → 103.6  |

**Why is collected heap higher?** The old builds showed a late step down. In a [separate off-mode reproduction](results/spaces.jsonl) between 500k and 750k the old heap fell by 923,472 bytes. V8 trusted space fell by 695,360 and old space by 227,344. Bytecode and metadata dropped from 700,720 to 111,600 bytes while the new build stayed at 701,688. These categories overlap. This is consistent with different bytecode flushing, without establishing the cause of every byte. Dropping the original-release weak index after shutdown in this isolated copy reduced large-object space by exactly 262,184 bytes in **both** builds. No such operation exists in production. Neither a lower RSS at one checkpoint nor a difference in collected heap establishes a permanent saving or leak.

The [longer default run](results/long.jsonl) completed three million cycles with 150,000 reads, excluding warm-up. Work took 36.89 seconds excluding explicit collections. The final two million ran between checkpoints. Live heap was 6.065 MiB at one million, 6.103 at three million and 6.074 after shutdown. RSS reached 110.39 MiB at the final workload checkpoint. No accumulated entries were observed. This is a short intensive soak, with no multi-day claim.

### Reachability and saturation

- Both builds tracked exactly 1,000 of 1,024 simultaneous clients with unreferenced timers, emitted one cap diagnostic and reused a freed slot. A child with just a 60 s timer exited in 62/64 ms. A hundred overdue borrowers generated 100 warnings. All fired timer references cleared. Zero of 2,000 weak references in each category survived collection for synthetic clients, hooks, entries, timers, holders or deleted method wrappers.
- With one live client held and 1,024 queued, default sampling retained **1,024** call sites on each build. Estimated queue growth in bytes was 1,155,048 raw, 1,758,504 → 1,750,424 default and 1,375,392 → 1,356,312 off. The small differences do not justify a general queue savings claim. With a custom Promise adapter ignoring a non-function argument, the separate callback scope reduced reachable argument objects during the wait from 1,024 to zero. Both released all after completion.
- In 24 batches per build across three fresh processes, a single holder sometimes survived right after drain (seven original batches, five optimized). Two batches on each build still had one after another GC sequence. Every batch reached zero after a raw query reused the client. One idle release function also remained until reuse, including raw. The precise transient root was not isolated. No growth across batches was observed.
- The mixed API probes verified success, queue timeout, missing database errors and shutdown with pending work. pg keeps queued work until delivery or its own timeout. At shutdown 128 sampled holders remained while 128 requests were pending. Retaining the rejected outcomes left 64 of 128 callback/Promise timeout holders or 10 of 20 missing-database holders on both builds. [Isolating the APIs](results/errors.jsonl) found 20/20 holders with retained callback errors, 0/20 with Promise errors, and zero in every case after dropping the errors with the pool still live. Raw callbacks were also reachable with retained outcomes. Do not overwrite driver stacks or drop per-call information to conceal this. Long-lived error aggregation deserves separate testing.
- Setup-bound observers still keep a setup store reachable with hooks until the pool itself is dropped. Fired timers and repeated observations of a shared unresolved result did not accumulate request stores in the tests. The shared deadline simulation saw stores 0,0,0,0 for borrowers 0,1,2,3, explaining why a simple shared timer is unsafe. The per-borrower regression verifies distinct real contexts.

## Correctness and compatibility

The baseline passed build, ESLint, type checking, formatting, 71 original tests, seven-file package dry-run and packed CJS, ESM and strict NodeNext consumer checks. The candidate passed the same checks and 77 tests, including six additions. On Linux x64, PostgreSQL 18.7, the full runtime suite passed with no skips on each of Node 18.20.8, 20.20.2, 22.23.5, 24.22.3 and 26.15.1, before and after. Builds and package smoke tests ran on Node 22. Public declaration output was byte-identical. [Caller frames](results/frames.jsonl) matched at limits 0, 1, 3, 10 and 100 on all five runtimes.

Both builds passed 37 driver and eight framework tests on each of PostgreSQL 16.15 and 17.12, including raw comparisons. pg 8.23.1 and pg-pool 3.14.0 covered callback and Promise errors, queueing, SQL, transaction failures, backend termination, stop/restart, recovery and draining. Drizzle 0.45.4 and Prisma 7.4.0 with the pg adapter warned for held transactions. Knex 3.3.0 used its external native pool. TypeORM 1.1.4 used an explicit custom driver. The fixtures checked rollback, results, releases, warnings and pool ownership. This does not verify other ORM paths, the whole pg 8 range, other operating systems, a remote database, TLS, pg-native or framework restart. The performance measurements use Node 22 only.

**Run notes.** The first campaign was interrupted for the requested power change. A summary preview rejected a still-incomplete focus pair and was rerun on the complete file. Lint initially found an HTTP harness binding shadowing the global PerformanceObserver. Aliasing that import fixed lint without changing execution. The isolated test launcher separately passed all 77 tests. No failed datapoints were removed from completed runs.

## Operating recommendations and next experiments

Wrap once at startup, outside request context. Borrow through the returned proxy, including in event listeners. Use a finite pg acquisition timeout and application admission limits. The tracking cap is independent of the wait queue. Always release in finally. pgGasket neither reclaims a checkout nor distinguishes a stuck borrower from a legitimate long transaction.

For a CPU-sensitive service, trial `sampleRate: 0` with a warning destination or structured onLeak, then increase the rate if source coverage is worth the measured cost. A small nonzero rate can help persistent issues but may miss an individual rare stack. For diagnosis, keep the full default rate and the five-second threshold unless the application has a reason to tune it. Check real logger backpressure and service budgets before deployment.

Future work should include longer fixed-arrival tests with a separate load machine, remote PostgreSQL and real telemetry, plus measurement on other V8 versions and high-occupancy services. Investigate supported capture APIs only if caller depth and custom formatters can be preserved. Static attribution or a hard queue cap would require an explicit compatibility and coverage decision. Any scheduling proposal must first preserve per-request contexts and cancellation, including early rearming and reentrant release.

## Reproduction

Use Linux with Node 22, npm, Git history including the baseline commit, util-linux taskset and PostgreSQL server tools (including initdb, pg_ctl and psql) on PATH. Run as an unprivileged account. The launcher uses an independent temporary socket-only database, an empty environment for workers, and refuses to reuse the output directory. Check the host's CPU numbering and power mode first. The variables below are the measured affinities. Choose available disjoint physical CPUs if rerunning on another host and compare only within that campaign.

```sh
npm ci --ignore-scripts
npm run build
export PG_CPUS=0,2 NODE_CPUS=4,6 LOAD_CPUS=8,10
out=$(mktemp -d)
sh scripts/performance/run.sh all "$out/full"
node scripts/performance/summary.cjs "$out/full/aa.jsonl"
node scripts/performance/summary.cjs "$out/full/core1.jsonl" "$out/full/core2.jsonl"
```

For individual studies use a fresh directory per invocation.

```sh
sh scripts/performance/run.sh aa "$out/aa"
sh scripts/performance/run.sh core "$out/core"
sh scripts/performance/run.sh matrix "$out/matrix"
sh scripts/performance/run.sh rates "$out/rates"
sh scripts/performance/run.sh http "$out/http"
sh scripts/performance/run.sh resources "$out/resources"
sh scripts/performance/run.sh profile "$out/profile"
sh scripts/performance/run.sh test "$out/tests"
npm run lint
npm run format:check
HUSKY=0 npm run test:package
HUSKY=0 npm run pack:check
```

The all command reproduces the retained comparisons. It omits discarded source variants. The recorded investigation also interposed their focus trials after core1 and reused the disposable cluster started for baseline validation. Each JSONL timing record has the sample size, warm-up, order within the file, mode, round and load average. `old` and `new` without suffix are defaults, suffix 0 means stacks disabled, and numeric suffixes in rates.jsonl encode the requested rate. Compare original and optimized within a file and round. Do not combine A/A or focus files with the headline measurements. For a quick two-build check, use the focus stage. The profiles store aggregated allocation samples and self ticks, without large binary data. Process RSS and heap fields are bytes, peakKiB is KiB, latency and CPU fields are µs, event-loop and GC durations are ms.

The ecosystem fixtures belong to the sibling audit worktree. The [verification record](results/checks.txt) identifies the files. To run against the build in this checkout without writing to the audit worktree, supply the fixture source directory as AUDIT. With a generated Prisma client and installed dependencies there, use the following commands. The fixture creates its own disposable Compose project and loopback port, restarts only that database and removes its own volumes.

```sh
AUDIT=../pgGasket-audit/test/ecosystem
fixture=$(mktemp -d)
mkdir "$fixture/test"
cp -R "$AUDIT" "$fixture/test/ecosystem"
cp -R dist "$fixture/"
AUDIT_POSTGRES=16 sh "$fixture/test/ecosystem/run.sh"
AUDIT_POSTGRES=17-alpine sh "$fixture/test/ecosystem/run.sh"
```

If starting with only the fixture sources, first run `npm ci --ignore-scripts` and `node_modules/.bin/prisma generate --schema schema.prisma` inside the fixture copy. The Node matrix runs the built files with each runtime's `node --expose-gc --test test/unit/*.test.cjs test/audit/*.test.cjs test/integration/*.test.cjs test/stress/*.test.cjs` against the isolated socket. Use npm and the development toolchain on Node 22 for builds. Set DATABASE_URL only for the disposable server. The launcher test stage wires that URL automatically.
