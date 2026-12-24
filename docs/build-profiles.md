# Build Profiles & Feature Flags

`node.mbt` supports four curated build profiles via `make PROFILE=<name>` plus granular `NM_FEAT_*` feature flags. Every build emits a reproducible capability manifest at `dist/node-mbt.manifest.json`.

## 1. Profile Matrix

| Profile | Command | Raw Size | `gzip -6` | Dyn Deps | Startup p50 (`-v`) | Idle RSS | Enabled Features |
|---|---|---:|---:|---:|---:|---:|---|
| **`full`** (default) | `make PROFILE=full` | 18.49 MiB | 8.41 MiB | 14 | 43.85 ms | 13.71 MiB | `wasm`, `amaro`, `sqlite`, `http2`, `zlib`, `tls`, `intl`, `addon` |
| **`standard`** | `make PROFILE=standard` | 3.69 MiB | 2.36 MiB | 14 | 43.64 ms | 12.67 MiB | `sqlite`, `http2`, `zlib`, `tls`, `intl`, `addon` |
| **`dsh`** | `make PROFILE=dsh` | 2.61 MiB | 1.74 MiB | 13 | 41.54 ms | 11.97 MiB | `zlib` (incl. Zstd), `tls`, `intl`, `addon` (Node-API) |
| **`minimal`** | `make PROFILE=minimal` | 2.34 MiB | 1.59 MiB | 5 | 35.93 ms | 10.48 MiB | Core JS, `fs`, `path`, `buffer`, `events`, `stream`, `net`, `http`, `dns`, `dgram`, `worker_threads`, `vm`, `child_process` |

## 2. Granular Feature Flags

All profile defaults can be overridden individually on the `make` command line:

| Flag | Default (`full`) | Controls |
|---|---|---|
| `NM_FEAT_WASM` | `1` | Wasmtime C API (`libwasmtime.a`), `WebAssembly` global |
| `NM_FEAT_AMARO` | `1` | Embedded Amaro TypeScript type-stripping (requires `NM_FEAT_WASM=1`) |
| `NM_FEAT_SQLITE` | `1` | `node:sqlite` (`sqlite3.o`) |
| `NM_FEAT_HTTP2` | `1` | `node:http2` (`libnghttp2`) |
| `NM_FEAT_ZLIB` | `1` | `node:zlib` (`compat-zlib`, Brotli, Zstd) |
| `NM_FEAT_TLS` | `1` | `node:crypto`, `node:tls`, `node:https` (OpenSSL) |
| `NM_FEAT_INTL` | `1` | `Intl` full ICU bindings (`libicui18n`, `libicuuc`) |
| `NM_FEAT_ADDON` | `1` | Node-API native addon loader (`napi_*` dynamic exports) |

### Build & Debug Controls

| Flag | Default | Description |
|---|---|---|
| `STRIP` | `1` (`0` when `DEBUG=1` or `NM_DUMP_LEAKS=1`) | Strip non-dynamic symbols with `strip --strip-unneeded` |
| `DEBUG` | `0` | Compile with `-g` and skip stripping |
| `SEPARATE_DEBUG` | `0` | Compile with `-g`, split debug info into `dist/node-mbt.debug`, and attach `.gnu_debuglink` |
| `NM_BOOTSTRAP_BYTECODE` | `1` | Precompile `bootstrap.js` to QuickJS bytecode (`JS_STRIP_SOURCE`) |
| `NM_COMPRESS_ASSETS` | `1` | Compress embedded bootstrap and Amaro assets with zlib level 9 |
| `NM_GC_SECTIONS` | `1` | Enable `-ffunction-sections -fdata-sections` and `-Wl,--gc-sections,--as-needed` |

## 3. Disabled-Feature Diagnostics

When a feature is excluded from a profile, accessing its module or global fails fast with an explicit, structured Node-style error rather than crashing or failing silently:

- `wasm` / `typescript`: throws `Error` with `code = 'ERR_WEBASSEMBLY_NOT_SUPPORTED'`
- `sqlite`, `http2`, `zlib`, `crypto`, `tls`, `https`, `intl`, `addon`: throws `Error` with `code = 'ERR_NOT_IMPLEMENTED'`

## 4. Cache Safety & Capability Manifest

- `build/flags.stamp` records the active profile, feature flags, and compiler flags at Make parse time. Switching `PROFILE` or any `NM_FEAT_*` flag automatically rebuilds affected object files, `build/link.flags`, and `build/bootstrap.js`.
- `dist/node-mbt.manifest.json` records binary SHA-256, file size, profile name, enabled/disabled features, dynamic shared library dependencies, and embedded JS module inventory.
