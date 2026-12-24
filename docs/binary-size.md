# Binary Size Forensics & Reduction Breakdown

This document details the ELF section and component-level size composition of `node.mbt` before and after optimization, separating symbol stripping, lossless efficiency gains, and optional feature profile selection.

## 1. Baseline Binary Anatomy (`a68b7a4`, 48.02 MiB)

Before optimization, the default `dist/node-mbt` binary was **50,356,600 bytes (48.02 MiB)** raw and **16,593,145 bytes (15.82 MiB)** gzip-6 compressed.

### ELF Section Breakdown (Baseline vs Optimized `full`)

| Section Category | Baseline Raw (MiB) | Optimized `full` (MiB) | Delta (MiB) |
|---|---:|---:|---:|
| `.text` | 21.43 | 13.29 | -8.14 |
| `.rodata` | 7.72 | 3.05 | -4.67 |
| `.data` | 0.03 | 0.03 | 0.00 |
| `.bss` (NOBITS, runtime only) | 0.20 | 0.20 | 0.00 |
| `.eh_frame` + `.gcc_except_table` | 2.17 | 1.38 | -0.79 |
| Relocations + `.data.rel.ro` | 1.16 | 0.67 | -0.49 |
| `.debug_*` | 9.75 | 0.00 | -9.75 |
| `.symtab` + `.strtab` | 5.70 | 0.00 | -5.70 |
| **Total File Size** | **48.02** | **18.49** | **-29.53 (-61.5%)** |
| **Single-Binary `gzip -6`** | **15.82** | **8.41** | **-7.41 (-46.8%)** |

### Component Breakdown via Linker Map (`build/node-mbt.map`, Non-Debug / Non-BSS)

| Component | Baseline (MiB) | Optimized `full` (MiB) | Delta (MiB) | Mechanism |
|---|---:|---:|---:|---|
| Wasmtime (`libwasmtime.a`) | 22.09 | 13.17 | -8.92 | `-Wl,--gc-sections` dead-code elimination |
| Embedded JS & Amaro | 6.18 | 2.14 | -4.04 | QuickJS bytecode (`JS_STRIP_SOURCE`) + zlib-9 compression |
| SQLite (`sqlite3.o`) | 1.53 | 0.96 | -0.57 | `-Os -ffunction-sections -fdata-sections` + `--gc-sections` |
| QuickJS (`qjs-*.o`) | 0.88 | 0.88 | 0.00 | Preserved at `-O2` for interpreter speed |
| Native host & adapters | 0.34 | 0.29 | -0.05 | `-Os` on cold adapters, `-O2` on hot I/O |
| MoonBit runtime & generated | 0.27 | 0.26 | -0.01 | `--gc-sections` |
| `compat-zlib` | 0.06 | 0.04 | -0.02 | `-Os -ffunction-sections -fdata-sections` |
| Other (CRT, unwind, glue) | 1.03 | 0.63 | -0.40 | `--gc-sections`, `--as-needed` |

## 2. Attribution: Stripping vs. Efficiency vs. Profile Selection

To avoid conflating debug stripping with true code/data efficiency or feature removal, savings are attributed into three distinct buckets:

| Category | Change | Raw Size Impact | Stripped Size Impact | Feature Loss |
|---|---|---:|---:|---|
| **A. Stripping & Debug Removal** | Omit `-g` by default + `strip --strip-unneeded` (opt-in `DEBUG=1` or `SEPARATE_DEBUG=1`) | -15.44 MiB | 0.00 MiB | None |
| **B1. Linker Dead-Code Elimination** | `-Wl,--gc-sections,--as-needed` + `-ffunction-sections -fdata-sections` (with `--dynamic-list=native/exports.list` preserving all 155 `napi_*` exports) | -12.49 MiB (raw) | -9.42 MiB | None |
| **B2. Asset Bytecode + Compression** | `bootstrap.js` (3.30 MiB) -> `bootstrap.bc.z` (1.06 MiB); `amaro/wasm.js` (2.87 MiB) -> `wasm.js.z` (1.07 MiB) | -4.04 MiB | -4.04 MiB | None |
| **B3. Mixed `-Os`/`-O2` Compilation** | `-Os` for SQLite, compat-zlib, and cold adapters; `-O2` for QuickJS and hot I/O | -0.63 MiB | -0.63 MiB | None |
| **Subtotal (`full`, Lossless)** | **48.02 MiB -> 18.49 MiB** | **-29.53 MiB (-61.5%)** | **-14.09 MiB (-43.2%)** | **None** |
| **C1. Profile `standard`** | Disable Wasmtime + Amaro (`NM_FEAT_WASM=0 NM_FEAT_AMARO=0`) | 18.49 -> 3.69 MiB | -14.80 MiB | WebAssembly, TS stripping |
| **C2. Profile `dsh`** | Also disable SQLite + HTTP/2 (keeps Zlib/Zstd, TLS, Intl, Node-API) | 3.69 -> 2.61 MiB | -1.08 MiB | + SQLite, HTTP/2 |
| **C3. Profile `minimal`** | Disable all optional native subsystems (5 dynamic deps) | 2.61 -> 2.34 MiB | -0.27 MiB | + Crypto/TLS, Zlib, Intl, Addon |

> Note: Dynamic dependencies for `full` remain identical to baseline (14 shared libraries); no functionality was moved to external shared libraries to claim size savings.

## 3. Generating a Size Report

```bash
make size-report
# Or with JSON/Markdown output:
python3 scripts/size_report.py dist/node-mbt --map build/node-mbt.map --json-out size.json --md-out size.md
```
