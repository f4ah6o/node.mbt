"""Compare real net and DNS entrypoints, including an external TCP peer."""
import argparse
from contextlib import ExitStack
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import socket
import struct
import subprocess
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENV = {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TZ": "UTC"}
NETWORK_ARGUMENTS = {
    "address-internals": ["--expose-internals", "--no-warnings"],
    "internal-network": ["--expose-internals", "--no-warnings"],
    "internal-socket-lists": ["--expose-internals", "--no-warnings"],
    "datagram-handle-v4": ["--expose-internals", "--no-warnings"],
    "datagram-handle-v6": ["--expose-internals", "--no-warnings"],
    "datagram-order": ["--expose-internals", "--no-warnings"],
    "lookup-binding": ["--expose-internals", "--no-warnings"],
    "dns-exceptions": ["--expose-internals", "--no-warnings"],
    "resolver-settings": ["--expose-internals", "--no-warnings"],
    "resolver-query": ["--expose-internals", "--no-warnings"],
    "stream-handle-read": ["--expose-internals", "--no-warnings"],
    "stream-handle-direct": ["--expose-internals", "--no-warnings"],
    "stream-handle-write": ["--expose-internals", "--no-warnings"],
    "stream-handle-errors": ["--expose-internals", "--no-warnings"],
    "connect-retry": ["--expose-gc"],
    "socket-timeouts": ["--no-warnings"],  # Captured as warning events.
    "network-order": ["--dns-result-order=ipv4first", "--no-network-family-autoselection",
                      "--network-family-autoselection-attempt-timeout=1"],
    "network-environment": ["--dns-result-order", "ipv6first", "--enable-network-family-autoselection"],
    "network-worker": ["--dns-result-order=ipv6first", "--no-network-family-autoselection",
                       "--network-family-autoselection-attempt-timeout", "90"],
}
NETWORK_ENV = ("--dns-result-order ipv4first --network-family-autoselection-attempt-timeout=37 "
               "--no-network-family-autoselection")
CASES = {
    "async-offline": ["async-hooks.cjs", "offline"],
    "async-tcp": ["async-hooks.cjs", "tcp"],
    "async-udp": ["async-hooks.cjs", "udp"],
    "network-order": ["network-options.cjs"],
    "network-environment": ["network-options.cjs"],
    "network-worker": ["network-options.cjs", "worker"],
    "api": ["api.cjs"],
    "connect-options": ["connect-options.cjs"],
    "connect-retry": ["connect-retry.cjs"],
    "connect-errors-v4": ["connect-errors.cjs", "127.0.0.1"],
    "connect-errors-v6": ["connect-errors.cjs", "::1"],
    "lookup-order": ["lookup-order.cjs"],
    "listen-options": ["listen-options.cjs"],
    "server-abort": ["server-control.cjs", "abort"],
    "server-admission-v4": ["server-control.cjs", "admission", "127.0.0.1"],
    "server-admission-v6": ["server-control.cjs", "admission", "::1"],
    "server-rejections": ["server-control.cjs", "rejections"],
    "fin-order-v4": ["fin-order.cjs", "127.0.0.1"],
    "fin-order-v6": ["fin-order.cjs", "::1"],
    "socket-settings": ["socket-settings.cjs"],
    "socket-config-v4": ["socket-config.cjs", "127.0.0.1"],
    "socket-config-v6": ["socket-config.cjs", "::1"],
    "socket-names": ["socket-names.cjs"],
    "stream-handle-read": ["stream-handle.cjs", "read"],
    "stream-handle-direct": ["stream-handle.cjs", "direct"],
    "stream-handle-write": ["stream-handle.cjs", "write"],
    "stream-handle-errors": ["stream-errors.cjs"],
    "pending-write": ["pending-write.cjs"],
    "write-errors": ["write-errors.cjs"],
    "connect-bytes": ["connect-bytes.cjs"],
    "peer-end": ["peer-end.cjs"],
    "address": ["address.cjs"],
    "address-sharing": ["address-sharing.cjs"],
    "address-parse": ["parse.cjs"],
    "address-validation": ["address-validation.cjs"],
    "address-internals": ["address-internals.cjs"],
    "internal-network": ["internal-network.cjs", "addresses"],
    "internal-socket-lists": ["internal-network.cjs", "lists"],
    "transfer-count-v4": ["transfer-count.cjs", "127.0.0.1"],
    "transfer-count-v6": ["transfer-count.cjs", "::1"],
    "transfer-source-v4": ["transfer-source.cjs", "127.0.0.1"],
    "transfer-source-v6": ["transfer-source.cjs", "::1"],
    "transfer-direct-v4": ["transfer-direct.cjs", "127.0.0.1"],
    "transfer-direct-v6": ["transfer-direct.cjs", "::1"],
    "transfer-inactive-v4": ["transfer-inactive.cjs", "127.0.0.1"],
    "transfer-inactive-v6": ["transfer-inactive.cjs", "::1"],
    "transfer-limit-v4": ["transfer-limit.cjs", "127.0.0.1"],
    "transfer-limit-v6": ["transfer-limit.cjs", "::1"],
    "transfer-cluster-v4": ["transfer-cluster.cjs", "127.0.0.1"],
    "transfer-cluster-v6": ["transfer-cluster.cjs", "::1"],
    "transfer-backlog-v4": ["transfer-backlog.cjs", "127.0.0.1"],
    "transfer-backlog-v6": ["transfer-backlog.cjs", "::1"],
    "transfer-backlog-plain": ["transfer-backlog.cjs", "plain"],
    "transfer-listeners-v4": ["transfer-listeners.cjs", "127.0.0.1"],
    "transfer-listeners-v6": ["transfer-listeners.cjs", "::1"],
    "transfer-listeners-plain": ["transfer-listeners.cjs", "plain"],
    "transfer-validation-v4": ["transfer-validation.cjs", "127.0.0.1"],
    "transfer-validation-v6": ["transfer-validation.cjs", "::1"],
    "transfer-validation-plain": ["transfer-validation.cjs", "plain"],
    "cluster-worker": ["cluster-worker.cjs"],
    "cluster-listening-v4": ["cluster-listening.cjs", "127.0.0.1"],
    "cluster-listening-v6": ["cluster-listening.cjs", "::1"],
    "cluster-reference-v4": ["cluster-reference.cjs", "127.0.0.1"],
    "cluster-reference-v6": ["cluster-reference.cjs", "::1"],
    "cluster-settings": ["cluster-settings.cjs", "settings"],
    "cluster-arguments": ["cluster-arguments.cjs", "settings"],
    "cluster-fork-arguments": ["cluster-arguments.cjs", "fork"],
    "cluster-policy": ["cluster-settings.cjs", "policy"],
    "cluster-policy-v4": ["cluster-settings.cjs", "listen", "127.0.0.1"],
    "cluster-policy-v6": ["cluster-settings.cjs", "listen", "::1"],
    "cluster-drain": ["cluster-drain.cjs", "ipc"],
    "cluster-drain-v4": ["cluster-drain.cjs", "127.0.0.1"],
    "cluster-drain-v6": ["cluster-drain.cjs", "::1"],
    "address-private": ["address-internals.cjs", "private"],
    "blocklist-rules": ["blocklist-rules.cjs"],
    "blocklist-import": ["blocklist-import.cjs"],
    "lookup": ["lookup.cjs"],
    "lookup-errors": ["lookup-errors.cjs"],
    "lookup-options": ["lookup-options.cjs"],
    "lookup-requests": ["lookup-requests.cjs"],
    "lookup-binding": ["lookup-binding.cjs"],
    "lookup-performance": ["lookup-performance.cjs"],
    "dns-api": ["dns-api.cjs"],
    "dns-exceptions": ["dns-exceptions.cjs"],
    "dns-channel": ["dns-channel.cjs"],
    "resolver-settings": ["resolver-settings.cjs"],
    "resolver-query": ["resolver-query.cjs"],
    "dns-options": ["dns-options.cjs"],
    "dns-records": ["dns.cjs"],
    "dns-records-v6": ["dns.cjs", "ipv6"],
    "dns-requests": ["dns.cjs", "requests"],
    "diagnostics": ["diagnostics.cjs"],
    "diagnostics-offline": ["diagnostics.cjs", "offline"],
    "dns-tcp": ["dns-tcp.cjs"],
    "dns-tcp-v6": ["dns-tcp.cjs", "ipv6"],
    "dns-failover": ["dns-failover.cjs"],
    "dns-backoff": ["dns-backoff.cjs"],
    "dns-lifecycle": ["dns-lifecycle.cjs"],
    "lifecycle": ["lifecycle.cjs"],
    "duplex-v4": ["duplex.cjs", "127.0.0.1"],
    "duplex-v6": ["duplex.cjs", "::1"],
    "family-v4": ["family.cjs", "127.0.0.1"],
    "family-v6": ["family.cjs", "::1"],
    "family-after-connect-v4": ["family.cjs", "127.0.0.1", "after-connect"],
    "family-after-connect-v6": ["family.cjs", "::1", "after-connect"],
    "unref": ["unref.cjs"],
    "restart": ["restart.cjs"],
    "listen-race": ["listen-race.cjs"],
    "bound-options": ["bound.cjs"],
    "bound-transfer": ["bound-transfer.cjs"],
    "transfer-pressure-partial": ["transfer-pressure.cjs", "127.0.0.1", "partial"],
    "transfer-pressure-queued": ["transfer-pressure.cjs", "::1", "full"],
    "transfer-pressure-plain": ["transfer-pressure.cjs", "127.0.0.1", "plain"],
    "bound-worker-v4": ["bound-worker.cjs", "127.0.0.1"],
    "bound-worker-v6": ["bound-worker.cjs", "::1"],
    "bound-v4": ["bound.cjs", "127.0.0.1"],
    "bound-v6": ["bound.cjs", "::1"],
    "socket-dispose-v4": ["socket-dispose.cjs", "127.0.0.1"],
    "socket-dispose-v6": ["socket-dispose.cjs", "::1"],
    "reconnect": ["reconnect.cjs"],
    "abort": ["abort.cjs"],
    "limits": ["limits.cjs"],
    "options": ["options.cjs"],
    "options-v4": ["options.cjs", "127.0.0.1"],
    "options-v6": ["options.cjs", "::1"],
    "onread": ["onread.cjs"],
    "onread-control": ["read-control.cjs", "direct"],
    "pause-connect": ["read-control.cjs", "ordinary"],
    "drain": ["drain.cjs"],
    "pending-data": ["pending.cjs", "data"],
    "pending-eof": ["pending.cjs", "eof"],
    "refused": ["refused.cjs"],
    "timeout": ["timeout.cjs"],
    "socket-timeouts": ["socket-timeouts.cjs"],
    "external": ["external.cjs"],
    "datagram-api": ["datagram-api.cjs"],
    "datagram-family-v4": ["datagram-family.cjs", "127.0.0.1"],
    "datagram-family-v6": ["datagram-family.cjs", "::1"],
    "datagram-dispose-v4": ["datagram-dispose.cjs", "127.0.0.1"],
    "datagram-dispose-v6": ["datagram-dispose.cjs", "::1"],
    "datagram-arguments-v4": ["datagram-arguments.cjs", "127.0.0.1"],
    "datagram-arguments-v6": ["datagram-arguments.cjs", "::1"],
    "datagram-vectors-v4": ["datagram-vectors.cjs", "127.0.0.1"],
    "datagram-vectors-v6": ["datagram-vectors.cjs", "::1"],
    "datagram-signal-v4": ["datagram-signal.cjs", "127.0.0.1"],
    "datagram-signal-v6": ["datagram-signal.cjs", "::1"],
    "datagram-settings-v4": ["datagram-settings.cjs", "127.0.0.1"],
    "datagram-settings-v6": ["datagram-settings.cjs", "::1"],
    "datagram-lookup": ["datagram-lookup.cjs"],
    "datagram-lookup-v4": ["datagram-lookup.cjs", "127.0.0.1"],
    "datagram-lookup-v6": ["datagram-lookup.cjs", "::1"],
    "datagram-handles": ["datagram-handles.cjs"],
    "datagram-handle-v4": ["datagram-handle.cjs", "127.0.0.1"],
    "datagram-handle-v6": ["datagram-handle.cjs", "::1"],
    "datagram-order": ["datagram-order.cjs"],
    "datagram-close-v4": ["datagram-close.cjs", "127.0.0.1"],
    "datagram-close-v6": ["datagram-close.cjs", "::1"],
    "datagram-block": ["datagram-block.cjs"],
    "datagram-v4": ["datagram.cjs", "127.0.0.1"],
    "datagram-v6": ["datagram.cjs", "::1"],
    "datagram-sync-v4": ["datagram-sync.cjs", "127.0.0.1"],
    "datagram-sync-v6": ["datagram-sync.cjs", "::1"],
}
# Original Node sources only. These exercise argument checks, address
# handling and key APIs without a listener or external name server.
OFFICIAL = (
    "test-net-isip", "test-net-isipv4", "test-net-isipv6", "test-net-server-options",
    "test-net-connect-options-invalid", "test-net-socket-connect-invalid-autoselectfamily",
    "test-net-socket-connect-invalid-autoselectfamilyattempttimeout",
    "test-dns-setlocaladdress", "test-tls-alpn-protocols-validation",
    "test-net-access-byteswritten", "test-net-end-without-connect", "test-net-negative-zero",
    "test-net-timeout-no-handle", "test-dns-promises-exists", "test-dgram-abort-closed",
    "test-dgram-close-signal", "test-dgram-ref", "test-tls-socket-allow-half-open-option",
    "test-tls-wrap-event-emmiter", "test-dns-negative-zero", "test-dns-resolvens-typeerror",
    "test-dgram-send-invalid-msg-type", "test-net-write-arguments", "test-tls-basic-validations",
    "test-crypto-secret-keygen", "test-global-webcrypto", "test-crypto-hmac-independent-contexts",
    "test-dns-setservers-type-check",
    "test-crypto-randomuuid", "test-crypto-randomuuidv7", "test-crypto-oneshot-hash-xof",
    "test-dgram-sendto", "test-net-socket-no-halfopen-enforcer",
    "test-dns-resolve-null-bytes", "test-net-autoselectfamily-attempt-timeout-default-value",
    "test-crypto-randomfillsync-regression",
    "test-diagnostics-channel-udp", "test-net-options-lookup",
    "test-blocklist", "test-blocklist-clone", "test-net-connect-destroy",
    "test-net-connect-reset", "test-net-socket-unref-timer-parent-chain",
)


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


def dns_sockets(stack, ipv6):
    # DNS requires UDP and TCP at the same address. Let the kernel pick the
    # ephemeral TCP port, pairing the datagram socket only after assignment.
    family = socket.AF_INET6 if ipv6 else socket.AF_INET
    host = "::1" if ipv6 else "127.0.0.1"
    for _ in range(8):
        with ExitStack() as attempt:
            stream = attempt.enter_context(socket.socket(family, socket.SOCK_STREAM))
            stream.settimeout(5)
            stream.bind((host, 0))
            datagrams = attempt.enter_context(socket.socket(family, socket.SOCK_DGRAM))
            datagrams.settimeout(5)
            try:
                datagrams.bind(stream.getsockname())
            except OSError as exc:
                if exc.errno == errno.EADDRINUSE:
                    continue
                raise
            stream.listen(1)
            stack.enter_context(attempt.pop_all())
            return datagrams, stream
    raise OSError("no ephemeral UDP/TCP port pair available")


def dns_fallback(datagrams, stream):
    # Preserve the original question (including case) and transaction ID.
    question = b"\x08fallback\x03dns\x04test\x00\x00\x01\x00\x01"

    def response(request, truncated):
        wire = request[12:12 + len(question)]
        if wire.lower() != question:
            raise ValueError("unexpected DNS query")
        header = struct.pack("!HHHHH", 0x8380 if truncated else 0x8180, 1, 0 if truncated else 1, 0, 0)
        body = b"" if truncated else struct.pack("!HHHIH4B", 0xc00c, 1, 1, 90, 4, 192, 0, 2, 17)
        return request[:2] + header + wire + body

    query, remote = datagrams.recvfrom(65535)
    datagrams.sendto(response(query, True), remote)
    conn, _ = stream.accept()
    with conn:
        conn.settimeout(5)
        size = int.from_bytes(read_exact(conn, 2), "big")
        reply = response(read_exact(conn, size), False)
        frame = len(reply).to_bytes(2, "big") + reply
        conn.sendall(frame[:1])
        conn.sendall(frame[1:])
    return [{"via": ["udp", "tcp"], "answer_length": len(reply)}]


def run(exe, name, cwd, source=None):
    script, *params = [source] if source else CASES[name]
    args = [str(exe), *NETWORK_ARGUMENTS.get(name, ()), str(HERE / script), *params]
    record = {"argv": args, "side_effects": []}
    env = {**ENV, "NODE_TEST_DIR": cwd}
    if name == "network-environment":
        env["NODE_OPTIONS"] = record["NODE_OPTIONS"] = NETWORK_ENV
    first_line = b""
    with ExitStack() as stack:
        if name in ("dns-tcp", "dns-tcp-v6"):
            try:
                datagrams, listener = dns_sockets(stack, name == "dns-tcp-v6")
            except OSError as exc:
                return dict(record, exit=None, stdout="", stderr="", blocked=str(exc))
            args.append(str(listener.getsockname()[1]))
        process = stack.enter_context(subprocess.Popen(
            args, env=env, cwd=cwd, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0))
        try:
            if name in ("dns-tcp", "dns-tcp-v6"):
                record["side_effects"] = dns_fallback(datagrams, listener)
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
            # Keep the original pre-connect end() cases observable through
            # a longer timeout, separately from ending on 'connect'.
            out, err = process.communicate(timeout=20 if name in ("family-v4", "family-v6") else 8)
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
    # Preserve the raw port and warning process ID in the evidence above.
    stdout = re.sub(r"^ready \d+\n", "ready <port>\n", record["stdout"])
    stderr = re.sub(r"(?m)^\(node:\d+\)(?= \[DEP\d+\] DeprecationWarning:)", "(node:<pid>)", record["stderr"])
    return record["exit"], stdout, stderr, record["side_effects"]


def classify(baseline, native):
    if baseline.get("blocked") or native.get("blocked"):
        return "BLOCKED"
    if native.get("timeout"):
        return "TIMEOUT"
    if baseline.get("timeout"):
        return "REFERENCE_TIMEOUT"
    if baseline["exit"] < 0 or native["exit"] < 0:
        return "CRASH"
    if baseline["exit"] != 0 or baseline.get("driver_error"):
        return "BLOCKED" if "EPERM" in baseline["stderr"] else "REFERENCE_FAILED"
    if any("1..0 # Skipped" in result["stdout"] for result in [baseline, native]):
        return "NOT_RUN"
    if "not implemented" in native["stderr"] and native["exit"] != 0:
        return "UNSUPPORTED"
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
    p.add_argument("--official-only", type=Path, metavar="NODE_SOURCE",
                   help="Run selected unmodified Node.js v26.15.0 source tests")
    args = p.parse_args()
    reference = args.node.resolve()
    runtime = args.runtime.resolve()
    data = {"node": str(reference), "runtime": str(runtime), "cases": [],
            "normalization": "Only the dynamic listener port and deprecation warning PID."}
    if args.official_only and args.only:
        p.error("--only and --official-only select independent suites")
    data["binary_sha256"] = hashlib.sha256(runtime.read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory(prefix="node-mbt-net-") as cwd:
        for name, exe in (("reference", reference), ("native", runtime)):
            cmd = [str(exe), "-p", "JSON.stringify(process.versions)"]
            result = subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True, text=True, timeout=5)
            data[name] = {"argv": cmd, "stdout": result.stdout, "stderr": result.stderr,
                          "exit": result.returncode}
        if json.loads(data["reference"]["stdout"])["node"] != "26.15.0":
            p.error("Node.js v26.15.0 is required")
        for name in OFFICIAL if args.official_only else (args.only or CASES):
            source = None
            if args.official_only:
                source = args.official_only.resolve() / "test" / "parallel" / (name + ".js")
                if not source.is_file():
                    data["cases"].append({"name": name, "status": "NOT_RUN", "reason": "missing source"})
                    print(f"NOT_RUN net/{name}", flush=True)
                    continue
            baseline = run(reference, name, cwd, source)
            native = run(runtime, name, cwd, source)
            status = classify(baseline, native)
            row = {"name": name, "reference": baseline, "native": native, "status": status}
            if source:
                row["kind"] = "official"
                row["sha256"] = hashlib.sha256(source.read_bytes()).hexdigest()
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
    if args.out:
        args.out.parent.mkdir(exist_ok=True, parents=True)
        args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return int(any(row["status"] != "PASS" for row in data["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
