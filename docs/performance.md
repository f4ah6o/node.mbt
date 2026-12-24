# Performance Engineering & Measured Results

This document records the measured performance characteristics of `node.mbt` across startup latency, memory footprint, JavaScript and Node.js API throughput, I/O throughput, and build time on the same Linux x86_64 host.

## 1. Test Environment

- **Host OS / Kernel**: Linux x86_64 (`Linux-6.12.105+-x86_64-with-glibc2.36`), 2 vCPUs, 7.8 GiB RAM
- **Toolchain**: `gcc 12.2.0`, `ld 2.40`, `moon 0.1.20261207`, `python3 3.11.2`, `make 4.3`
- **Baseline**: commit `a68b7a4` (PR #21 stacked on PR #22 `76acc83` and `main` `7ac906b`), default `make all` (`-O2 -g`, unstripped, plaintext embedded JS, no `--gc-sections`)
- **Optimized (`PROFILE=full`)**: zero feature loss (QuickJS + libuv + Wasmtime + Amaro + SQLite + OpenSSL + ICU + Brotli + compat-zlib + nghttp2 + Node-API 155 exports)

## 2. Executive Comparison (`PROFILE=full`, Same Machine)

### Startup Latency (p50 over 30 runs, lower is better)

| Workload | Baseline p50 (ms) | Optimized `full` p50 (ms) | Delta |
|---|---:|---:|---:|
| `node-mbt -v` (`version`) | 441.60 | 43.85 | **-90.1%** |
| `node-mbt -e ""` (`empty_eval`) | 436.14 | 43.98 | **-89.9%** |
| `node-mbt -e "1+1"` (`expr_eval`) | 449.87 | 45.35 | **-89.9%** |
| CommonJS entry (`cjs_entry`) | 446.51 | 44.72 | **-90.0%** |
| ESM entry (`esm_entry`) | 441.09 | 45.77 | **-89.6%** |
| `require('node:path')` (`req_path`) | 450.64 | 46.03 | **-89.8%** |
| `require('node:fs')` (`req_fs`) | 450.86 | 46.23 | **-89.7%** |
| `require('node:crypto')` (`req_crypto`) | 450.90 | 46.17 | **-89.8%** |
| TypeScript strip (`ts_entry`, Amaro) | 3536.45 | 3088.54 | **-12.7%** |

### Idle Memory Footprint (`/proc/<pid>/status` & `smaps_rollup`, lower is better)

| Metric | Baseline | Optimized `full` | Delta |
|---|---:|---:|---:|
| `VmRSS` | 26,688 KiB (26.06 MiB) | 14,036 KiB (13.71 MiB) | **-47.4%** |
| `VmHWM` (Peak RSS) | 32,028 KiB (31.28 MiB) | 14,044 KiB (13.71 MiB) | **-56.2%** |
| `Pss` | 26,680 KiB (26.05 MiB) | 14,028 KiB (13.70 MiB) | **-47.4%** |

### Runtime, Buffer, FS & HTTP Throughput (higher is better)

| Benchmark | Baseline | Optimized `full` | Delta |
|---|---:|---:|---:|
| `cpu_int` (ops/s) | 392 | 378 | -3.6% |
| `json_roundtrip` (ops/s) | 19,534 | 20,541 | **+5.2%** |
| `buffer_utf8_roundtrip` (1,920 B, ops/s) | 904 | 90,243 | **+9,882.6%** |
| `buffer_small_utf8` (45 B, ops/s) | 29,016 | 29,801 | **+2.7%** |
| `buffer_concat` (3,840 B, ops/s) | 194,515 | 204,140 | **+4.9%** |
| `text_codec_utf8` (1,920 B, ops/s) | 928 | 86,470 | **+9,217.9%** |
| `event_emitter` (ops/s) | 1,718,073 | 1,615,532 | -6.0% |
| `path_url` (ops/s) | 4,394 | 4,276 | -2.7% |
| `fs_read_4k` (ops/s) | 39,510 | 43,235 | **+9.4%** |
| `fs_read_1m` (ops/s) | 4,299 | 6,755 | **+57.1%** |
| HTTP/1.1 loopback (`http`, req/s) | 512 | 531 | **+3.7%** |

### Build Performance (`-j2`, `.deps/` populated)

| Build Type | Baseline | Optimized `full` | Delta |
|---|---:|---:|---:|
| Clean build (`make -j2 all`) | 59.0 s | 41.6 s | **-29.5%** |
| No-op incremental build | ~0.2 s | 0.14 s | — |

## 3. Root Causes & Key Optimizations

1. **Precompiled QuickJS Bytecode (`native/qjs_compile.c`)**:
   - Previously, every invocation parsed 3.30 MiB of embedded `bootstrap.js` from source (~400 ms parse + compile overhead and ~18 MiB transient AST/parser peak RSS).
   - Precompiling `bootstrap.js` with `JS_SetStripInfo(rt, JS_STRIP_SOURCE)` (preserving filenames and `pc2line` stack traces) and loading via `JS_ReadObject` eliminated ~397 ms of startup latency (-90%) and cut `VmHWM` by 56.2%.
   - Bootstrap bytecode is zlib-compressed in `.rodata` (`build/bootstrap.bc.z`) and inflated once per process via `uv_once` so worker threads reuse the cached buffer without re-inflating.
2. **UTF-8 Buffer & TextDecoder Fast Path (`native/buffer.c`, `lib/buffer.js`)**:
   - Replaced unconditional 2× allocation + ICU `ucnv_convertEx` pass in `utf8_chunk` with an inline word-at-a-time ASCII fast path and RFC 3629 UTF-8 validator, falling back to ICU only for invalid sequences requiring replacement characters.
   - Lowered the native `H.utf8Chunk` threshold in `lib/buffer.js` from 4096 bytes to 64 bytes and wired `TextDecoder('utf-8')` to the native path.
   - Result: ~90–100× speedup on 1,920 B mixed ASCII/CJK UTF-8 `Buffer` and `TextDecoder` workloads (with exact 4,096 B workloads `buffer_utf8_4k` and `text_codec_utf8_4k` also included in `scripts/bench.py` reporting both `ops/s` and `MiB/s`).
3. **Zero-Copy Read Ownership Transfer (`native/fs.c`, `native/net.c`)**:
   - Eliminated `JS_NewArrayBufferCopy` + `free` double-copy in `UV_FS_READ` (`fs_uint8_take`) and TCP `on_read` (`net_free_buf`, shrinking oversized read buffers via `realloc` when `n < buf->len / 2`).
   - Result: `fs_read_1m` improved by **+57.1%** (4,299 -> 6,755 ops/s).
4. **Hot-Path Compiler Tiering & Runtime Micro-Optimizations**:
   - QuickJS (`qjs-*.o`) stays at `-O2` without `-ffunction-sections` (avoiding GCC 12 `-O3` I-cache bloat in `JS_CallInternal`, which was measured to regress `cpu_int` by -12.5%).
   - Hot native adapters (`host.o`, `fs.o`, `net.o`, `buffer.o`) compile with `-O2`; cold adapters and SQLite compile with `-Os -ffunction-sections -fdata-sections`.
   - `nm_invoke` caches interned `JSAtom` keys per context and dispatches via `JS_Invoke`, avoiding per-tick string/atom allocation while keeping dynamic hooks (`monitorEventLoopDelay`, `async_hooks`) immediately visible.
   - `Scheduler::count_immediates` in `src/runtime/scheduler.mbt` tracks `immediate_refs` in O(1) instead of scanning all tasks.
   - `Parser::advance` in `src/http/parser.mbt` scans HTTP header lines in bulk via `bytes_to_latin1` and fast-paths `\r\n` pairs.

## 4. Reproducing Benchmarks

```bash
make bench
# Or compare two binaries directly:
python3 scripts/bench.py --binary build/bench/baseline/node-mbt --startup-runs 30 --json-out base.json
python3 scripts/bench.py --binary dist/node-mbt --startup-runs 30 --json-out cand.json
python3 scripts/bench.py --compare base.json cand.json
```
