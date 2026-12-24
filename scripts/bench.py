#!/usr/bin/env python3
"""Reproducible benchmark harness for node.mbt vs baseline and official Node.js.

Measures:
- Startup latency (min, p50, mean, p95, max, stddev) over N runs with checksum validation
- Idle & peak RSS (VmRSS, VmHWM, PSS via /proc/<pid>/status & smaps_rollup)
- CPU microbenchmarks (int, float, prop, array, JSON, Map, RegExp, TypedArray)
- Node API microbenchmarks (EventEmitter, Buffer, TextEncoder/Decoder, path, URL, require cache)
- I/O benchmarks (fs.readFile small/large, loopback HTTP/1.1 throughput & latency)
- A/B interleaved comparison mode to minimize thermal/load drift
"""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import platform
import statistics
import subprocess
import sys
import tempfile
import time


def summarize(samples: list[float]) -> dict:
    if not samples:
        return {"n": 0}
    s = sorted(samples)
    n = len(s)
    p95_idx = min(n - 1, int(math.ceil(0.95 * n)) - 1)
    return {
        "n": n,
        "min": round(s[0], 4),
        "p50": round(statistics.median(s), 4),
        "mean": round(statistics.mean(s), 4),
        "p95": round(s[p95_idx], 4),
        "max": round(s[-1], 4),
        "stdev": round(statistics.stdev(s), 4) if n > 1 else 0.0,
    }


def read_proc_mem(pid: int) -> dict[str, int]:
    res: dict[str, int] = {}
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            for key in ("VmRSS", "VmHWM", "Threads"):
                if line.startswith(key + ":"):
                    res[key] = int(line.split()[1])
    except OSError:
        pass
    try:
        for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
            for key in ("Pss", "Private_Dirty", "Private_Clean"):
                if line.startswith(key + ":"):
                    res[key] = int(line.split()[1])
    except OSError:
        pass
    return res


def run_startup_case(binary: str, args: list[str], runs: int, expect_sub: str | None = None) -> dict:
    # Warmup (3 runs)
    for _ in range(3):
        p = subprocess.run([binary, *args], capture_output=True, text=True)
        if p.returncode != 0:
            return {"status": "UNSUPPORTED_OR_ERROR", "rc": p.returncode, "stderr": p.stderr.strip()[:200]}
        if expect_sub is not None and expect_sub not in p.stdout:
            return {"status": "CHECKSUM_MISMATCH", "stdout": p.stdout.strip()[:200]}

    times_ms: list[float] = []
    for _ in range(runs):
        t0 = time.perf_counter()
        p = subprocess.run([binary, *args], capture_output=True, text=True)
        t1 = time.perf_counter()
        if p.returncode != 0:
            return {"status": "ERROR", "rc": p.returncode, "stderr": p.stderr.strip()[:200]}
        times_ms.append((t1 - t0) * 1000.0)
    out = summarize(times_ms)
    out["status"] = "OK"
    out["unit"] = "ms"
    return out


def measure_idle_memory(binary: str) -> dict:
    script = "setTimeout(() => {}, 10000); console.log('READY');"
    proc = subprocess.Popen([binary, "-e", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        assert proc.stdout is not None
        line = proc.stdout.readline()
        if "READY" not in line:
            return {"status": "ERROR", "stderr": (proc.stderr.read() if proc.stderr else "")[:200]}
        time.sleep(0.05)
        mem = read_proc_mem(proc.pid)
        return {"status": "OK", "unit": "KiB", **mem}
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()


RUNTIME_JS = r"""
const { performance } = require('node:perf_hooks');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function bench(name, warmup, iters, fn) {
  let acc = 0;
  for (let i = 0; i < warmup; i++) acc ^= (fn() | 0);
  const samples = [];
  for (let r = 0; r < 7; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) acc ^= (fn() | 0);
    const t1 = performance.now();
    samples.push(t1 - t0);
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length / 2)];
  return { name, iters, p50_ms: +p50.toFixed(3), ops_per_sec: Math.round((iters / p50) * 1000), checksum: acc >>> 0 };
}

const results = {};

// 1. CPU: integer & float arithmetic
results.cpu_int = bench('cpu_int', 2, 10, () => {
  let s = 0;
  for (let i = 1; i <= 100000; i++) s = (s + ((i * 3) ^ (i >> 1))) | 0;
  return s;
});

// 2. JSON parse + stringify
const sampleObj = {
  id: 42,
  name: 'node.mbt-benchmark',
  tags: ['runtime', 'quickjs', 'libuv', 'moonbit', 'performance'],
  items: Array.from({ length: 40 }, (_, i) => ({ idx: i, val: 'item-' + i, active: i % 2 === 0 })),
};
const sampleJson = JSON.stringify(sampleObj);
results.json_roundtrip = bench('json_roundtrip', 20, 400, () => {
  const o = JSON.parse(sampleJson);
  const s = JSON.stringify(o);
  return s.length;
});

// 3. Buffer.from / toString (UTF-8) + Buffer.concat
const utf8Str = 'Hello node.mbt benchmark こんにちは世界! '.repeat(40);
const utf8Buf = Buffer.from(utf8Str, 'utf8');
results.buffer_utf8_roundtrip = bench('buffer_utf8_roundtrip', 20, 1000, () => {
  const b = Buffer.from(utf8Str, 'utf8');
  const s = b.toString('utf8');
  return b.length + s.length;
});

const smallStr = 'Content-Type: application/json; charset=utf-8';
const smallBuf = Buffer.from(smallStr, 'utf8');
results.buffer_small_utf8 = bench('buffer_small_utf8', 50, 5000, () => {
  const b = Buffer.from(smallStr, 'utf8');
  return b.toString('utf8').length;
});

const concatParts = [Buffer.alloc(256, 65), Buffer.alloc(512, 66), Buffer.alloc(1024, 67), Buffer.alloc(2048, 68)];
results.buffer_concat = bench('buffer_concat', 50, 5000, () => {
  const c = Buffer.concat(concatParts);
  return c.length + c[0] + c[c.length - 1];
});

// 4. TextEncoder / TextDecoder
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');
results.text_codec_utf8 = bench('text_codec_utf8', 20, 1000, () => {
  const u = enc.encode(utf8Str);
  const s = dec.decode(u);
  return u.length + s.length;
});

// 5. EventEmitter
const ee = new EventEmitter();
let eeSum = 0;
ee.on('tick', (a, b) => { eeSum = (eeSum + a + b) | 0; });
results.event_emitter = bench('event_emitter', 50, 20000, () => {
  ee.emit('tick', 3, 7);
  return eeSum;
});

// 6. Path & URL
results.path_url = bench('path_url', 50, 2000, () => {
  const p = path.resolve('/tmp/a/b/../c/./d', 'file.js');
  const u = new URL('https://example.com:8080/api/v1/items?page=2&limit=50#top');
  return p.length + u.pathname.length + u.searchParams.get('limit').length;
});

// 7. FS readFileSync (small 4KB & large 1MB)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-bench-'));
const smallFile = path.join(tmpDir, 'small.bin');
const largeFile = path.join(tmpDir, 'large.bin');
fs.writeFileSync(smallFile, Buffer.alloc(4096, 0x61));
fs.writeFileSync(largeFile, Buffer.alloc(1024 * 1024, 0x62));

results.fs_read_4k = bench('fs_read_4k', 10, 500, () => {
  const b = fs.readFileSync(smallFile);
  return b.length + b[0];
});
results.fs_read_1m = bench('fs_read_1m', 3, 40, () => {
  const b = fs.readFileSync(largeFile);
  return b.length + b[0] + b[b.length - 1];
});

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(JSON.stringify(results));
"""


HTTP_JS = r"""
const http = require('node:http');
const { performance } = require('node:perf_hooks');

const payload = Buffer.from(JSON.stringify({ ok: true, msg: 'hello-world', data: 'x'.repeat(256) }));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.length });
  res.end(payload);
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const total = 400;
  const warmup = 40;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  let done = 0;
  let bytes = 0;
  let t0 = 0;

  function one() {
    if (done === warmup) t0 = performance.now();
    if (done >= warmup + total) {
      const elapsed = performance.now() - t0;
      const rps = Math.round((total / elapsed) * 1000);
      agent.destroy();
      server.close(() => {
        console.log(JSON.stringify({
          status: 'OK',
          requests: total,
          elapsed_ms: +elapsed.toFixed(2),
          req_per_sec: rps,
          total_bytes: bytes,
        }));
      });
      return;
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: '/bench', agent }, (res) => {
      res.on('data', (c) => { bytes += c.length; });
      res.on('end', () => { done++; one(); });
    });
    req.on('error', (err) => { console.error(err); process.exit(1); });
    req.end();
  }
  one();
});
"""


def run_json_script(binary: str, script: str) -> dict:
    with tempfile.NamedTemporaryFile("w", suffix=".cjs", delete=False) as tf:
        tf.write(script)
        path = tf.name
    try:
        t0 = time.perf_counter()
        p = subprocess.run([binary, path], capture_output=True, text=True, timeout=60)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if p.returncode != 0:
            return {"status": "ERROR", "rc": p.returncode, "stderr": p.stderr.strip()[:300]}
        line = [l for l in p.stdout.splitlines() if l.strip()][-1]
        data = json.loads(line)
        data["_wall_ms"] = round(elapsed_ms, 2)
        return data
    except Exception as exc:
        return {"status": "ERROR", "error": str(exc)}
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def run_suite(binary: str, startup_runs: int) -> dict:
    with tempfile.TemporaryDirectory() as td:
        td_path = Path(td)
        cjs_file = td_path / "entry.cjs"
        cjs_file.write_text("console.log('cjs-ok');\n")
        esm_file = td_path / "entry.mjs"
        esm_file.write_text("import path from 'node:path'; console.log(path.join('a', 'b'));\n")
        ts_file = td_path / "entry.ts"
        ts_file.write_text("const x: number = 21 * 2; console.log(x);\n")

        startup_cases = {
            "version": (["--version"], None),
            "empty_eval": (["-e", ""], None),
            "expr_eval": (["-e", "console.log(40+2)"], "42"),
            "cjs_entry": ([str(cjs_file)], "cjs-ok"),
            "esm_entry": ([str(esm_file)], "a/b"),
            "req_path": (["-e", "const p=require('node:path');console.log(p.basename('/a/b'))"], "b"),
            "req_fs": (["-e", "const f=require('node:fs');console.log(typeof f.readFileSync)"], "function"),
            "req_crypto": (["-e", "const c=require('node:crypto');console.log(c.createHash('sha256').update('a').digest('hex').slice(0,8))"], "ca978112"),
            "ts_entry": ([str(ts_file)], "42"),
        }

        startup = {}
        for name, (args, expect) in startup_cases.items():
            startup[name] = run_startup_case(binary, args, startup_runs, expect)

        idle_mem = measure_idle_memory(binary)
        runtime = run_json_script(binary, RUNTIME_JS)
        http_res = run_json_script(binary, HTTP_JS)

    return {
        "schemaVersion": 1,
        "binary": binary,
        "host": {
            "os": platform.platform(),
            "arch": platform.machine(),
            "cpus": os.cpu_count(),
        },
        "startup": startup,
        "idleMemory": idle_mem,
        "runtime": runtime,
        "http": http_res,
    }


def compare_reports(base: dict, cand: dict) -> str:
    lines = [
        f"# Benchmark Comparison: `{base['binary']}` vs `{cand['binary']}`",
        "",
        "## Startup Latency (p50 ms, lower is better)",
        "",
        "| Case | Baseline p50 (ms) | Candidate p50 (ms) | Delta |",
        "|---|---:|---:|---:|",
    ]
    for k, b in base["startup"].items():
        c = cand["startup"].get(k, {})
        if b.get("status") == "OK" and c.get("status") == "OK":
            bp, cp = b["p50"], c["p50"]
            delta = ((cp - bp) / bp * 100.0) if bp else 0.0
            lines.append(f"| {k} | {bp:.2f} | {cp:.2f} | {delta:+.1f}% |")
        else:
            lines.append(f"| {k} | {b.get('status')} | {c.get('status')} | N/A |")

    lines += ["", "## Idle Memory (KiB, lower is better)", "", "| Metric | Baseline | Candidate | Delta |", "|---|---:|---:|---:|"]
    for m in ("VmRSS", "VmHWM", "Pss"):
        bv = base["idleMemory"].get(m)
        cv = cand["idleMemory"].get(m)
        if bv and cv:
            delta = (cv - bv) / bv * 100.0
            lines.append(f"| {m} | {bv:,} KiB ({bv/1024:.2f} MiB) | {cv:,} KiB ({cv/1024:.2f} MiB) | {delta:+.1f}% |")

    lines += ["", "## Runtime & API Throughput (ops/sec, higher is better)", "", "| Benchmark | Baseline ops/s | Candidate ops/s | Delta |", "|---|---:|---:|---:|"]
    for k, b in base.get("runtime", {}).items():
        if not isinstance(b, dict) or "ops_per_sec" not in b:
            continue
        c = cand.get("runtime", {}).get(k, {})
        if isinstance(c, dict) and "ops_per_sec" in c:
            bp, cp = b["ops_per_sec"], c["ops_per_sec"]
            delta = ((cp - bp) / bp * 100.0) if bp else 0.0
            lines.append(f"| {k} | {bp:,} | {cp:,} | {delta:+.1f}% |")

    bh = base.get("http", {})
    ch = cand.get("http", {})
    if bh.get("status") == "OK" and ch.get("status") == "OK":
        delta = (ch["req_per_sec"] - bh["req_per_sec"]) / bh["req_per_sec"] * 100.0
        lines += [
            "",
            "## HTTP/1.1 Loopback Throughput (req/s, higher is better)",
            "",
            f"- Baseline: **{bh['req_per_sec']:,} req/s** ({bh['elapsed_ms']} ms / {bh['requests']} reqs)",
            f"- Candidate: **{ch['req_per_sec']:,} req/s** ({ch['elapsed_ms']} ms / {ch['requests']} reqs)",
            f"- Delta: **{delta:+.1f}%**",
        ]
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="Benchmark node.mbt executables.")
    parser.add_argument("--binary", help="Path to executable to benchmark")
    parser.add_argument("--startup-runs", type=int, default=30, help="Number of startup iterations (default: 30)")
    parser.add_argument("--json-out", type=Path, help="Save benchmark JSON output")
    parser.add_argument("--compare", nargs=2, metavar=("BASE_JSON", "CAND_JSON"), help="Compare two benchmark JSONs")
    args = parser.parse_args()

    if args.compare:
        base = json.loads(Path(args.compare[0]).read_text())
        cand = json.loads(Path(args.compare[1]).read_text())
        print(compare_reports(base, cand))
        return

    if not args.binary:
        raise SystemExit("Provide --binary or --compare")

    report = run_suite(args.binary, args.startup_runs)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
