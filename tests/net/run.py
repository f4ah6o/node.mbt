"""Compare real net and DNS entrypoints, including an external TCP peer."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import socket
import subprocess
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENV = {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TZ": "UTC"}
CASES = {
    "api": ["api.cjs"],
    "address": ["address.cjs"],
    "lookup": ["lookup.cjs"],
    "dns-api": ["dns-api.cjs"],
    "dns-records": ["dns.cjs"],
    "lifecycle": ["lifecycle.cjs"],
    "duplex-v4": ["duplex.cjs", "127.0.0.1"],
    "duplex-v6": ["duplex.cjs", "::1"],
    "unref": ["unref.cjs"],
    "restart": ["restart.cjs"],
    "drain": ["drain.cjs"],
    "refused": ["refused.cjs"],
    "timeout": ["timeout.cjs"],
    "external": ["external.cjs"],
    "datagram-api": ["datagram-api.cjs"],
    "datagram-v4": ["datagram.cjs", "127.0.0.1"],
    "datagram-v6": ["datagram.cjs", "::1"],
}


def read_exact(peer, length):
    data = bytearray()
    while len(data) < length:
        packet = peer.recv(length - len(data))
        if not packet:
            raise EOFError(f"short reply at {len(data)} of {length} bytes")
        data.extend(packet)
    return bytes(data)


def external_peers(port):
    # Acknowledgement makes the split observable even if TCP coalesces writes.
    with ExitStack() as stack:
        peers = [stack.enter_context(socket.create_connection(("127.0.0.1", port), timeout=5))
                 for _ in range(4)]
        for peer in peers:
            if read_exact(peer, 1) != b"R":
                raise ValueError("peer did not reach acceptance barrier")
        payloads = [b"", b"\x00\xff\x80\x7f", "反転テスト".encode(), bytes(range(256)) * 1025]
        for peer, payload in zip(peers, payloads):
            if payload:
                peer.sendall(payload[:1])
                if read_exact(peer, 1) != b"\xa5":
                    raise ValueError("incorrect offset in first fragment acknowledgement")
                for offset in range(1, len(payload), 1023):
                    peer.sendall(payload[offset:offset + 1023])
            peer.shutdown(socket.SHUT_WR)
        evidence = []
        for peer, payload in zip(peers, payloads):
            if payload:
                length = int.from_bytes(read_exact(peer, 4), "big")
                if length != len(payload):
                    raise ValueError("response length mismatch")
                reply = read_exact(peer, length)
                if reply != payload[::-1]:
                    raise ValueError("response content mismatch")
            else:
                reply = b""
            if peer.recv(1):
                raise ValueError("unexpected trailing bytes")
            evidence.append({"length": len(reply), "reply_sha256": hashlib.sha256(reply).hexdigest()})
        return evidence


def run(exe, name, cwd):
    script, *params = CASES[name]
    args = [str(exe), str(HERE / script), *params]
    record = {"argv": args, "side_effects": []}
    first_line = b""
    with subprocess.Popen(args, env=ENV, cwd=cwd, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0) as process:
        try:
            if name == "external":
                with selectors.DefaultSelector() as sel:
                    sel.register(process.stdout, selectors.EVENT_READ)
                    if not sel.select(5):
                        raise TimeoutError("no listening notification")
                first_line = process.stdout.readline()
                match = re.fullmatch(rb"ready (\d+)\n", first_line)
                if match:
                    record["side_effects"] = external_peers(int(match[1]))
                else:
                    record["driver_error"] = "no dynamic loopback port"
            out, err = process.communicate(timeout=8)
        except (subprocess.TimeoutExpired, TimeoutError, EOFError, OSError, ValueError) as exc:
            record["driver_error"] = str(exc)
            record["timeout"] = isinstance(exc, (subprocess.TimeoutExpired, TimeoutError))
            if process.poll() is None:
                process.kill()
            out, err = process.communicate()
        record.update(exit=process.returncode, stdout=(first_line + out).decode(errors="replace"),
                      stderr=err.decode(errors="replace"))
    return record


def comparable(record):
    # Both servers bind port zero. Preserve the raw port in the evidence above.
    stdout = re.sub(r"^ready \d+\n", "ready <port>\n", record["stdout"])
    return record["exit"], stdout, record["stderr"], record["side_effects"]


def classify(baseline, native):
    if baseline.get("timeout") or native.get("timeout"):
        return "TIMEOUT"
    if baseline["exit"] < 0 or native["exit"] < 0:
        return "CRASH"
    if baseline["exit"] != 0 or baseline.get("driver_error"):
        return "BLOCKED" if "EPERM" in baseline["stderr"] else "REFERENCE_FAILED"
    if native.get("driver_error") or native["exit"] != 0:
        return "FAIL"
    if comparable(baseline) != comparable(native):
        return "DIFF"
    return "PASS"


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    p.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    p.add_argument("--out", type=Path)
    p.add_argument("--only", choices=CASES, nargs="+")
    args = p.parse_args()
    reference = args.node.resolve()
    runtime = args.runtime.resolve()
    data = {"node": str(reference), "runtime": str(runtime), "cases": []}
    with tempfile.TemporaryDirectory(prefix="node-mbt-net-") as cwd:
        for name, exe in (("reference", reference), ("native", runtime)):
            cmd = [str(exe), "-p", "JSON.stringify(process.versions)"]
            result = subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True, text=True, timeout=5)
            data[name] = {"argv": cmd, "stdout": result.stdout, "stderr": result.stderr,
                          "exit": result.returncode}
        for name in args.only or CASES:
            baseline = run(reference, name, cwd)
            native = run(runtime, name, cwd)
            status = classify(baseline, native)
            row = {"name": name, "reference": baseline, "native": native, "status": status}
            if name == "external" and status == "PASS":
                row["repeat"] = []
                for _ in range(2):
                    ref = run(reference, name, cwd)
                    guest = run(runtime, name, cwd)
                    check = classify(ref, guest)
                    row["repeat"].append({"status": check, "reference": ref, "native": guest})
                    if check != "PASS":
                        row["status"] = status = check
            print(f"{status} net/{name}", flush=True)
            data["cases"].append(row)
            if args.out:
                args.out.parent.mkdir(exist_ok=True, parents=True)
                args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
            elif status != "PASS":
                print(json.dumps(row, ensure_ascii=False))
    return int(any(row["status"] != "PASS" for row in data["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
