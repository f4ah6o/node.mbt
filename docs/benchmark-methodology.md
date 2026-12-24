# Benchmark Methodology

This document defines the measurement protocol used by `scripts/bench.py` and `scripts/size_report.py` so every performance and binary-size claim is reproducible and directly comparable.

## 1. Core Principles

1. **Same-Machine Comparison**: Baseline (`build/bench/baseline/node-mbt`) and candidate binaries (`build/bench/candidates/<profile>/node-mbt` or `dist/node-mbt`) are always measured on the same machine, OS, kernel, and shared library versions. Historical CI artifact sizes from different runners are never mixed into local before/after deltas.
2. **Explicit Separation of Size Attribution**:
   - Raw ELF size (`stat`)
   - Stripped ELF size (`strip --strip-unneeded`)
   - Single-binary compressed size (`gzip -6` on raw and stripped binaries)
   - Linker-map component breakdown (`build/node-mbt.map`, excluding `.debug_*` and `NOBITS` `.bss`)
3. **Zero Fabricated Metrics**: Every figure is emitted directly by `scripts/size_report.py` or `scripts/bench.py` into versioned JSON (`schemaVersion: 1`).

## 2. Startup Latency Protocol

- **Tool**: `scripts/bench.py`
- **Warmup**: 3 unmeasured runs per workload to warm filesystem page cache before timed samples.
- **Samples**: `N = 30` runs for primary comparisons (`--startup-runs 30`), reporting `min`, `p50`, `mean`, `p95`, `max`, and `stdev` in milliseconds (`time.perf_counter()`).
- **Workloads**:
  - `version`: `-v`
  - `empty_eval`: `-e ""`
  - `expr_eval`: `-e "1+1"`
  - `cjs_entry`: temporary `.cjs` file
  - `esm_entry`: temporary `.mjs` file
  - `req_path`, `req_fs`, `req_crypto`: `-e "require('node:...')"`
  - `ts_entry`: temporary `.ts` file exercising lazy Amaro type-stripping

## 3. Memory Protocol

- **Idle Memory**: Launches `node-mbt -e "setTimeout(() => {}, 2000)"`, waits 300 ms for bootstrap completion, and reads `/proc/<pid>/status` (`VmRSS`, `VmHWM`, `Threads`) and `/proc/<pid>/smaps_rollup` (`Pss`, `Private_Clean`, `Private_Dirty`) in KiB before terminating cleanly.
- **Note on `.bss`**: ELF `.bss` is `NOBITS` (0 bytes on disk) and is reported separately from on-disk binary size.

## 4. Runtime, API & I/O Throughput Protocol

- **In-Process Microbenchmarks**: Each benchmark executes warmup iterations followed by timed trials inside a single process, computing checksums to prevent dead-code elimination and reporting median (`p50_ms`) and `ops_per_sec`:
  - `cpu_int`: integer arithmetic loop
  - `json_roundtrip`: `JSON.stringify` + `JSON.parse` on structured objects
  - `buffer_utf8_roundtrip`: 4 KiB UTF-8 `Buffer.from` + `.toString('utf8')`
  - `buffer_small_utf8`: short ASCII/UTF-8 `Buffer` roundtrip
  - `buffer_concat`: `Buffer.concat` on multi-chunk arrays
  - `text_codec_utf8`: `TextEncoder` + `TextDecoder('utf-8')` on 4 KiB text
  - `event_emitter`: `EventEmitter.emit` dispatch rate
  - `path_url`: `path.resolve` + `new URL()` parsing
  - `fs_read_4k` / `fs_read_1m`: synchronous & asynchronous `node:fs` reads
- **HTTP/1.1 Loopback**: Starts an in-process `node:http` server on `127.0.0.1:0` and issues 400 sequential keep-alive requests via `http.Agent({ keepAlive: true })`, reporting total elapsed time, `req_per_sec`, and verified byte count.

## 5. Reproducing Locally

```bash
# 1. Size report
python3 scripts/size_report.py dist/node-mbt --map build/node-mbt.map \
  --json-out build/bench/results/size.json --md-out build/bench/results/size.md

# 2. Performance benchmark
python3 scripts/bench.py --binary dist/node-mbt --startup-runs 30 \
  --json-out build/bench/results/bench.json

# 3. Compare two runs
python3 scripts/bench.py --compare build/bench/results/baseline_bench.json build/bench/results/bench.json
```
