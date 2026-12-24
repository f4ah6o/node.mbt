#!/usr/bin/env python3
"""Reproducible benchmark harness for node.mbt vs baseline and official Node.js.

Measures:
- Startup latency (min, p50, mean, p95, max, stddev) over N runs with checksum validation
- Idle & peak RSS (VmRSS, VmHWM, PSS via /proc/<pid>/status & smaps_rollup)
- CPU microbenchmarks (int, JSON)
- Node API microbenchmarks (EventEmitter, Buffer UTF-8 1920 B & 4096 B, TextEncoder/Decoder 1920 B & 4096 B, path, URL)
- I/O benchmarks (fs.readFile small/large, loopback HTTP/1.1 throughput & latency)
- A/B interleaved comparison mode (--compare-binaries) to minimize thermal/load drift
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


def read_proc_mem(pid: int) -> dict:
    res: dict = {"smapsAvailable": False}
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            for key in ("VmRSS", "VmHWM", "Threads"):
                if line.startswith(key + ":"):
                    res[key] = int(line.split()[1])
    except OSError:
        pass
    try:
        text = Path(f"/proc/{pid}/smaps_rollup").read_text()
        found_pss = False
        for line in text.splitlines():
            for key in ("Pss", "Private_Dirty", "Private_Clean"):
                if line.startswith(key + ":"):
                    res[key] = int(line.split()[1])
                    if key == "Pss":
                        found_pss = True
        res["smapsAvailable"] = found_pss
    except OSError:
        res["smapsAvailable"] = False
    return res


def run_startup_case(binary: str, args: list[str], runs: int, expect_sub: str | None = None) -> dict:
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
const assert = require('node:assert');
const { performance } = require('node:perf_hooks');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function mixHash(acc, val) {
  return Math.imul((acc ^ (val | 0)) >>> 0, 16777619) >>> 0;
}

function summarizeMs(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const n = s.length;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const p50 = n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  const p95 = s[Math.min(n - 1, Math.ceil(0.95 * n) - 1)];
  const variance = n > 1 ? s.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1) : 0;
  return {
    n,
    min_ms: +s[0].toFixed(3),
    p50_ms: +p50.toFixed(3),
    mean_ms: +mean.toFixed(3),
    p95_ms: +p95.toFixed(3),
    max_ms: +s[n - 1].toFixed(3),
    stdev_ms: +Math.sqrt(variance).toFixed(3),
  };
}

function bench(name, warmup, iters, fn, opts = {}) {
  let acc = 2166136261 >>> 0;
  for (let i = 0; i < warmup; i++) acc = mixHash(acc, fn());
  const samples = [];
  for (let r = 0; r < 7; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) acc = mixHash(acc, fn());
    const t1 = performance.now();
    samples.push(t1 - t0);
  }
  const st = summarizeMs(samples);
  const ops_per_sec = Math.round((iters / st.p50_ms) * 1000);
  const out = { name, iters, ...st, ops_per_sec, checksum: acc >>> 0 };
  if (typeof opts.bytes_per_op === 'number' && opts.bytes_per_op > 0) {
    out.bytes_per_op = opts.bytes_per_op;
    out.mib_per_sec = +((ops_per_sec * opts.bytes_per_op) / (1024 * 1024)).toFixed(2);
  }
  return out;
}

const results = {};

// 1. CPU: integer arithmetic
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
assert.strictEqual(JSON.stringify(JSON.parse(sampleJson)), sampleJson);
results.json_roundtrip = bench('json_roundtrip', 20, 400, () => {
  const o = JSON.parse(sampleJson);
  const s = JSON.stringify(o);
  return s.length;
}, { bytes_per_op: Buffer.byteLength(sampleJson, 'utf8') });

// 3. Buffer.from / toString (UTF-8): both 1,920 B (legacy continuity) and exact 4,096 B
const utf8Str1920 = 'Hello node.mbt benchmark こんにちは世界! '.repeat(40);
const utf8Buf1920 = Buffer.from(utf8Str1920, 'utf8');
assert.strictEqual(utf8Buf1920.length, 1920);
assert.strictEqual(utf8Buf1920.toString('utf8'), utf8Str1920);

results.buffer_utf8_roundtrip = bench('buffer_utf8_roundtrip', 20, 1000, () => {
  const b = Buffer.from(utf8Str1920, 'utf8');
  const s = b.toString('utf8');
  return b.length + s.length + b[0] + b[b.length - 1];
}, { bytes_per_op: utf8Buf1920.length });

// Exact 4,096 B UTF-8 payload (85 * 48 B = 4080 B + 16 ASCII B = 4096 B)
const utf8Str4096 = 'Hello node.mbt benchmark こんにちは世界! '.repeat(85) + '0123456789abcdef';
const utf8Buf4096 = Buffer.from(utf8Str4096, 'utf8');
assert.strictEqual(utf8Buf4096.length, 4096);
assert.strictEqual(utf8Buf4096.toString('utf8'), utf8Str4096);

results.buffer_utf8_4k = bench('buffer_utf8_4k', 20, 1000, () => {
  const b = Buffer.from(utf8Str4096, 'utf8');
  const s = b.toString('utf8');
  return b.length + s.length + b[0] + b[b.length - 1];
}, { bytes_per_op: utf8Buf4096.length });

const smallStr = 'Content-Type: application/json; charset=utf-8';
const smallBuf = Buffer.from(smallStr, 'utf8');
assert.strictEqual(smallBuf.toString('utf8'), smallStr);
results.buffer_small_utf8 = bench('buffer_small_utf8', 50, 5000, () => {
  const b = Buffer.from(smallStr, 'utf8');
  return b.toString('utf8').length;
}, { bytes_per_op: smallBuf.length });

const concatParts = [Buffer.alloc(256, 65), Buffer.alloc(512, 66), Buffer.alloc(1024, 67), Buffer.alloc(2048, 68)];
results.buffer_concat = bench('buffer_concat', 50, 5000, () => {
  const c = Buffer.concat(concatParts);
  return c.length + c[0] + c[c.length - 1];
}, { bytes_per_op: 256 + 512 + 1024 + 2048 });

// 4. TextEncoder / TextDecoder (1,920 B and exact 4,096 B)
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');
assert.strictEqual(dec.decode(enc.encode(utf8Str1920)), utf8Str1920);
assert.strictEqual(dec.decode(enc.encode(utf8Str4096)), utf8Str4096);

results.text_codec_utf8 = bench('text_codec_utf8', 20, 1000, () => {
  const u = enc.encode(utf8Str1920);
  const s = dec.decode(u);
  return u.length + s.length + u[0] + u[u.length - 1];
}, { bytes_per_op: utf8Buf1920.length });

results.text_codec_utf8_4k = bench('text_codec_utf8_4k', 20, 1000, () => {
  const u = enc.encode(utf8Str4096);
  const s = dec.decode(u);
  return u.length + s.length + u[0] + u[u.length - 1];
}, { bytes_per_op: utf8Buf4096.length });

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
}, { bytes_per_op: 4096 });
results.fs_read_1m = bench('fs_read_1m', 3, 40, () => {
  const b = fs.readFileSync(largeFile);
  return b.length + b[0] + b[b.length - 1];
}, { bytes_per_op: 1024 * 1024 });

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


def build_startup_cases(td_path: Path) -> dict[str, tuple[list[str], str | None]]:
    cjs_file = td_path / "entry.cjs"
    cjs_file.write_text("console.log('cjs-ok');\n")
    esm_file = td_path / "entry.mjs"
    esm_file.write_text("import path from 'node:path'; console.log(path.join('a', 'b'));\n")
    ts_file = td_path / "entry.ts"
    ts_file.write_text("const x: number = 21 * 2; console.log(x);\n")
    return {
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


def run_suite(binary: str, startup_runs: int) -> dict:
    with tempfile.TemporaryDirectory() as td:
        startup_cases = build_startup_cases(Path(td))
        startup = {}
        for name, (args, expect) in startup_cases.items():
            startup[name] = run_startup_case(binary, args, startup_runs, expect)

        idle_mem = measure_idle_memory(binary)
        runtime = run_json_script(binary, RUNTIME_JS)
        http_res = run_json_script(binary, HTTP_JS)

    return {
        "schemaVersion": 2,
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


def run_interleaved_ab(base_bin: str, cand_bin: str, startup_runs: int) -> tuple[dict, dict]:
    """Run startup cases in alternating ABBA order to minimize thermal/load drift."""
    with tempfile.TemporaryDirectory() as td:
        startup_cases = build_startup_cases(Path(td))
        base_startup: dict = {}
        cand_startup: dict = {}

        for name, (args, expect) in startup_cases.items():
            # Warmup both (3 runs each, matching run_startup_case)
            b_ok = run_startup_case(base_bin, args, 3, expect)
            c_ok = run_startup_case(cand_bin, args, 3, expect)
            if b_ok.get("status") != "OK" or c_ok.get("status") != "OK":
                base_startup[name] = b_ok
                cand_startup[name] = c_ok
                continue
            b_times: list[float] = []
            c_times: list[float] = []
            b_err: dict | None = None
            c_err: dict | None = None
            for i in range(startup_runs):
                order = [("base", base_bin, b_times), ("cand", cand_bin, c_times)]
                if i % 2 == 1:
                    order.reverse()
                for label, binary, bucket in order:
                    t0 = time.perf_counter()
                    p = subprocess.run([binary, *args], capture_output=True, text=True)
                    t1 = time.perf_counter()
                    if p.returncode != 0:
                        err = {"status": "ERROR", "rc": p.returncode, "stderr": p.stderr.strip()[:200]}
                        if label == "base":
                            b_err = err
                        else:
                            c_err = err
                        break
                    bucket.append((t1 - t0) * 1000.0)
                if b_err or c_err:
                    break
            base_startup[name] = b_err if b_err else ({**summarize(b_times), "status": "OK", "unit": "ms"} if b_times else {"status": "ERROR"})
            cand_startup[name] = c_err if c_err else ({**summarize(c_times), "status": "OK", "unit": "ms"} if c_times else {"status": "ERROR"})

        base_idle = measure_idle_memory(base_bin)
        cand_idle = measure_idle_memory(cand_bin)
        base_rt = run_json_script(base_bin, RUNTIME_JS)
        cand_rt = run_json_script(cand_bin, RUNTIME_JS)
        base_http = run_json_script(base_bin, HTTP_JS)
        cand_http = run_json_script(cand_bin, HTTP_JS)

    host = {"os": platform.platform(), "arch": platform.machine(), "cpus": os.cpu_count()}
    base_report = {
        "schemaVersion": 2,
        "interleaved": True,
        "binary": base_bin,
        "host": host,
        "startup": base_startup,
        "idleMemory": base_idle,
        "runtime": base_rt,
        "http": base_http,
    }
    cand_report = {
        "schemaVersion": 2,
        "interleaved": True,
        "binary": cand_bin,
        "host": host,
        "startup": cand_startup,
        "idleMemory": cand_idle,
        "runtime": cand_rt,
        "http": cand_http,
    }
    return base_report, cand_report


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

    lines += [
        "",
        "## Runtime & API Throughput (ops/sec & MiB/sec, higher is better)",
        "",
        "| Benchmark | Payload (B) | Baseline ops/s | Candidate ops/s | Cand MiB/s | Delta |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for k, b in base.get("runtime", {}).items():
        if not isinstance(b, dict) or "ops_per_sec" not in b:
            continue
        c = cand.get("runtime", {}).get(k, {})
        if isinstance(c, dict) and "ops_per_sec" in c:
            bp, cp = b["ops_per_sec"], c["ops_per_sec"]
            delta = ((cp - bp) / bp * 100.0) if bp else 0.0
            bop = c.get("bytes_per_op", b.get("bytes_per_op", "—"))
            mib = f"{c['mib_per_sec']:.2f}" if "mib_per_sec" in c else "—"
            chk_mismatch = (
                "checksum" in b and "checksum" in c and b["checksum"] != c["checksum"]
            )
            delta_str = "CHECKSUM_MISMATCH" if chk_mismatch else f"{delta:+.1f}%"
            lines.append(f"| {k} | {bop} | {bp:,} | {cp:,} | {mib} | {delta_str} |")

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
    parser.add_argument("--compare-binaries", nargs=2, metavar=("BASE_BIN", "CAND_BIN"), help="Interleaved ABBA comparison of two binaries")
    args = parser.parse_args()

    if args.compare:
        base = json.loads(Path(args.compare[0]).read_text())
        cand = json.loads(Path(args.compare[1]).read_text())
        print(compare_reports(base, cand))
        return

    if args.compare_binaries:
        base_rep, cand_rep = run_interleaved_ab(args.compare_binaries[0], args.compare_binaries[1], args.startup_runs)
        if args.json_out:
            args.json_out.parent.mkdir(parents=True, exist_ok=True)
            args.json_out.write_text(json.dumps({"baseline": base_rep, "candidate": cand_rep}, indent=2) + "\n")
        print(compare_reports(base_rep, cand_rep))
        return

    if not args.binary:
        raise SystemExit("Provide --binary, --compare, or --compare-binaries")

    report = run_suite(args.binary, args.startup_runs)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
