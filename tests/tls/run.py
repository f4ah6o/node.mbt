"""TLS differential tests with temporary, independently generated test CAs."""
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
import ssl
import subprocess
import tempfile

from fixtures import make_credentials

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENV = {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TZ": "UTC"}
CASES = {
    "context": ["context.cjs"],
    "x509": ["x509.cjs"],
    "keys": ["keys.cjs"],
    "private-keys": ["private-keys.cjs"],
    "web-keys": ["web-keys.cjs"],
    "names": ["names.cjs"],
    "async-12": ["async-hooks.cjs", "TLSv1.2"],
    "async-13": ["async-hooks.cjs", "TLSv1.3"],
    "memory": ["memory.cjs"],
    "memory-sni": ["memory.cjs", "sni"],
    "memory-key": ["memory.cjs", "key"],
    "upgrade-memory": ["upgrade.cjs", "memory"],
    "upgrade-tcp": ["upgrade.cjs", "tcp"],
    "chain": ["chain.cjs", "complete"],
    "application-check": ["chain.cjs", "application"],
    "chain-incomplete": ["chain.cjs", "incomplete"],
    "expired": ["chain.cjs", "expired"],
    "dns-mismatch": ["chain.cjs", "dns-mismatch"],
    "ip-mismatch": ["chain.cjs", "ip-mismatch"],
    "timeout": ["timeout.cjs"],
    "abort": ["abort.cjs"],
    "traffic-12": ["traffic.cjs", "TLSv1.2"],
    "traffic-13": ["traffic.cjs", "TLSv1.3"],
    "metadata-12": ["metadata.cjs", "TLSv1.2"],
    "metadata-13": ["metadata.cjs", "TLSv1.3"],
    "pfx-12": ["pfx.cjs", "TLSv1.2"],
    "pfx-13": ["pfx.cjs", "TLSv1.3"],
    **{f"crl-{role}-1{minor}": ["revocation.cjs", role, "TLSv1." + minor]
       for minor in ("2", "3")
       for role in ("clean", "client", "server", "sni-default", "sni-clean", "sni-client")},
    "crl-rotation-12": ["rotation.cjs", "TLSv1.2"],
    "crl-rotation-13": ["rotation.cjs", "TLSv1.3"],
    "onread-static": ["onread.cjs", "static"],
    "onread-explicit": ["onread.cjs", "explicit"],
    "onread-dynamic": ["onread.cjs", "dynamic"],
    "onread-burst": ["onread.cjs", "burst"],
    "pair-12": ["pair.cjs", "TLSv1.2", "server"],
    "pair-13": ["pair.cjs", "TLSv1.3", "server"],
    "mutual": ["pair.cjs", "TLSv1.3", "mutual"],
    "sni": ["sni.cjs"],
    "hostname": ["reject.cjs", "hostname"],
    "untrusted": ["reject.cjs", "trust"],
    "external-server": ["external.cjs"],
    "external-client": ["client.cjs"],
    "peer-hostname": ["peer-reject.cjs"],
    "peer-untrusted": ["peer-reject.cjs"],
    "peer-no-client-cert": ["peer-policy.cjs", "mutual"],
    "peer-no-protocol": ["peer-policy.cjs", "protocol"],
}
# The application callback delegates to tls.checkServerIdentity in both
# runtimes. Retain the observable ordering difference as a separate report.
POLICY = {
    "custom-dns-mismatch": ["chain.cjs", "dns-mismatch", "observe"],
    "custom-ip-mismatch": ["chain.cjs", "ip-mismatch", "observe"],
}
# Keep actual provider-dependent names and ordering in their own comparison.
# No algorithm choice or name is rewritten to make these rows pass.
NEGOTIATED = {
    "negotiated-12": ["metadata.cjs", "TLSv1.2", "details"],
    "negotiated-13": ["metadata.cjs", "TLSv1.3", "details"],
}


def receive(peer, count):
    data = bytearray()
    while len(data) < count:
        part = peer.recv(count - len(data))
        if not part:
            raise EOFError("TLS stream ended early")
        data.extend(part)
    return bytes(data)


def drive_client(directory, port):
    trust = ssl.create_default_context(cafile=str(directory / "ca.pem"))
    trust.load_cert_chain(directory / "client.pem", directory / "client.key")
    trust.set_alpn_protocols(["echo"])
    with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
        with trust.wrap_socket(raw, server_hostname="localhost") as peer:
            payload = bytes(range(256)) * 256 + b"\x00"
            peer.sendall(payload[:1])
            if receive(peer, 5) != b"ready":
                raise ValueError("Peer acknowledgement mismatch")
            peer.sendall(payload[1:])
            response = receive(peer, len(payload))
            if response != payload[::-1]:
                raise ValueError("TLS payload mismatch")
            info = {"version": peer.version(), "alpn": peer.selected_alpn_protocol(),
                    "size": len(response), "reply_sha256": hashlib.sha256(response).hexdigest()}
            peer.unwrap().close()
            return info


def rejecting_client(directory, port, mode):
    mismatch = mode == "peer-hostname"
    expected = "mismatch.test" if mismatch else "localhost"
    trust = ssl.create_default_context(cafile=str(directory / ("ca.pem" if mismatch else "other-ca.pem")))
    with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
        try:
            with trust.wrap_socket(raw, server_hostname=expected):
                raise ValueError("Peer certificate should have failed verification")
        except ssl.SSLCertVerificationError as exc:
            return {"verify_code": exc.verify_code, "verify_message": exc.verify_message}


def rejected_by_server(directory, port, mode):
    trust = ssl.create_default_context(cafile=str(directory / "ca.pem"))
    trust.minimum_version = ssl.TLSVersion.TLSv1_3
    trust.set_alpn_protocols(["echo" if mode == "peer-no-client-cert" else "other"])
    with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
        try:
            with trust.wrap_socket(raw, server_hostname="worker.service.test") as peer:
                # TLS 1.3 can report the server's client-authentication
                # failure on the first read after the local handshake.
                if peer.recv(1):
                    raise ValueError("unauthenticated application data")
                raise ValueError("expected a fatal TLS alert")
        except ssl.SSLCertVerificationError:
            raise
        except ssl.SSLError as exc:
            return {"alert": exc.reason}


def drive_server(directory, listener):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(directory / "server.pem", directory / "server.key")
    context.set_alpn_protocols(["echo"])
    raw, _ = listener.accept()
    with raw:
        raw.settimeout(5)
        with context.wrap_socket(raw, server_side=True) as peer:
            request = receive(peer, 7)
            if request != b"abc\x00\x01\x02\xff":
                raise ValueError("TLS upload mismatch")
            peer.sendall(b"reply:" + request[::-1])
            info = {"version": peer.version(), "alpn": peer.selected_alpn_protocol(),
                    "request_hex": request.hex()}
            peer.unwrap().close()
            return info


def run(exe, name, directory):
    script, *params = {**CASES, **POLICY, **NEGOTIATED}[name]
    args = [str(exe), str(HERE / script), *params]
    result = {"argv": args, "side_effects": {}}
    with ExitStack() as context:
        if name == "external-client":
            try:
                listener = context.enter_context(socket.socket())
                listener.bind(("127.0.0.1", 0))
                listener.listen(1)
                listener.settimeout(5)
                args.append(str(listener.getsockname()[1]))
            except OSError as exc:
                return dict(result, exit=None, stdout="", stderr="", blocked=str(exc))
        proc = context.enter_context(subprocess.Popen(args, cwd=directory, env=ENV, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0))
        first = b""
        try:
            if name == "external-server" or name.startswith("peer-"):
                with selectors.DefaultSelector() as sel:
                    sel.register(proc.stdout, selectors.EVENT_READ)
                    if not sel.select(5):
                        raise TimeoutError("TLS server did not announce a port")
                first = proc.stdout.readline()
                m = re.fullmatch(rb"ready (\d+)\n", first)
                if m:
                    port = int(m[1])
                    if name == "external-server":
                        result["side_effects"] = drive_client(directory, port)
                    elif name in ("peer-no-client-cert", "peer-no-protocol"):
                        result["side_effects"] = rejected_by_server(directory, port, name)
                    else:
                        result["side_effects"] = rejecting_client(directory, port, name)
                else:
                    result["driver_error"] = "No usable port"
            elif name == "external-client":
                result["side_effects"] = drive_server(directory, listener)
            out, err = proc.communicate(timeout=8)
        except (TimeoutError, subprocess.TimeoutExpired, OSError, EOFError, ValueError) as exc:
            result["driver_error"] = str(exc)
            result["timeout"] = isinstance(exc, (TimeoutError, subprocess.TimeoutExpired))
            if proc.poll() is None:
                proc.kill()
            out, err = proc.communicate()
        result.update(exit=proc.returncode, stdout=(first + out).decode(errors="replace"),
                      stderr=err.decode(errors="replace"))
    return result


def comparable(row):
    stdout = re.sub(r"^ready \d+\n", "ready <dynamic-port>\n", row["stdout"])
    return row["exit"], stdout, row["stderr"], row["side_effects"]


def classify(baseline, native):
    if baseline.get("blocked") or native.get("blocked") or "EPERM" in baseline["stderr"]:
        return "BLOCKED"
    if baseline.get("timeout") or native.get("timeout"):
        return "TIMEOUT"
    if baseline["exit"] < 0 or native["exit"] < 0:
        return "CRASH"
    if baseline["exit"] != 0 or baseline.get("driver_error") or not baseline["stdout"]:
        return "REFERENCE_FAILED"
    if native["exit"] != 0 or native.get("driver_error"):
        return "FAIL"
    return "PASS" if comparable(baseline) == comparable(native) else "DIFF"



def private_key_inputs(reference, runtime, directory):
    """Create shared random ciphertext once per producer, never archive it."""
    script = HERE / "private-keys.cjs"
    for label, exe in (("reference", reference), ("native", runtime)):
        result = subprocess.run([str(exe), str(script), "--prepare-shared", label],
                                cwd=directory, env=ENV, capture_output=True, timeout=8)
        if result.returncode or result.stdout or result.stderr:
            raise RuntimeError("private-key shared input creation failed: " + label)
    return private_key_input_hashes(directory)


def private_key_input_hashes(directory):
    return {
        name: hashlib.sha256((directory / name).read_bytes()).hexdigest()
        for producer in ("reference", "native")
        for suffix in ("pkcs8.pem", "pkcs8.der", "sec1.pem")
        for name in ("private-" + producer + "-" + suffix,)
    }

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    p.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    p.add_argument("--out", type=Path)
    select = p.add_mutually_exclusive_group()
    select.add_argument("--only", choices=CASES, nargs="+")
    select.add_argument("--policy", action="store_true",
                        help="Compare application callback timing for rejected peer identities")
    select.add_argument("--negotiated", action="store_true",
                        help="Compare unmodified negotiated names and algorithm lists from the TLS providers")
    opts = p.parse_args()
    reference = opts.node.resolve()
    runtime = opts.runtime.resolve()
    data = {"node": str(reference), "runtime": str(runtime), "cases": [],
            "external_tls": ssl.OPENSSL_VERSION,
            "binary_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest()}
    for name, exe in (("reference", reference), ("native", runtime)):
        cmd = [str(exe), "-p", "JSON.stringify(process.versions)"]
        result = subprocess.run(cmd, env=ENV, capture_output=True, text=True, timeout=5)
        data[name] = {"argv": cmd, "stdout": result.stdout, "stderr": result.stderr, "exit": result.returncode}
    if json.loads(data["reference"]["stdout"])["node"] != "26.15.0":
        p.error("Node.js v26.15.0 is required")
    selected = POLICY if opts.policy else NEGOTIATED if opts.negotiated else (opts.only or CASES)
    for name in selected:
        with tempfile.TemporaryDirectory(prefix="node-mbt-tls-") as path:
            directory = Path(path)
            pfx = name.startswith("pfx-")
            make_credentials(directory, names=name == "names", revocation=name.startswith("crl-"), pfx=pfx,
                             intermediate=pfx or name in ("chain", "chain-incomplete"), expired=name == "expired")
            shared = private_key_inputs(reference, runtime, directory) if name == "private-keys" else None
            baseline = run(reference, name, directory)
            if shared is not None and private_key_input_hashes(directory) != shared:
                raise RuntimeError("reference changed private-key shared inputs")
            native = run(runtime, name, directory)
            if shared is not None and private_key_input_hashes(directory) != shared:
                raise RuntimeError("candidate changed private-key shared inputs")
        status = classify(baseline, native)
        row = {"name": name, "reference": baseline, "native": native, "status": status}
        if shared is not None:
            row["shared_encrypted_inputs_sha256"] = shared
        print(f"{status} tls/{name}", flush=True)
        data["cases"].append(row)
        if opts.out:
            opts.out.parent.mkdir(parents=True, exist_ok=True)
            opts.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        elif status != "PASS":
            print(json.dumps(row, ensure_ascii=False))
    return int(any(case["status"] != "PASS" for case in data["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
