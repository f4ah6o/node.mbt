#!/usr/bin/env python3
"""Compare standalone node-mbt and Node with separate protocol and real TCP cases."""

import argparse
from collections import Counter
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import select
import shutil
import socket
import subprocess
import tempfile
import threading
import time

HERE = Path(__file__).resolve().parent
ENV = {"PATH": "", "LANG": "C.UTF-8", "TZ": "UTC", "NODE_DISABLE_COMPILE_CACHE": "1"}
PIN = "v26.15.0"
HOST = "127.0.0.1"
CASES = ("headers", "binary", "chunked", "expect", "bodyless", "head", "pipeline",
         "upgrade", "custom", "client", "metadata", "outgoing", "websocket", "url", "drain", "agent",
         "diagnostics", "options", "signals", "internals", "timeouts", "parser", "information", "pool",
         "cancel", "finish", "chunks", "queued", "framing", "limits", "context", "performance", "client-headers",
         "header-values", "agent-options", "agent-origins", "body-fragments")
TIMEOUT = 8


def result(command, code, out, err, effects=None, **extra):
    return {"command": [str(c) for c in command], "exit": code, "stdout": out.decode("utf-8", "replace"),
            "stderr": err.decode("utf-8", "replace"), "effects": effects or [], **extra}


def run(command, cwd, effects=None):
    try:
        p = subprocess.run(command, capture_output=True, cwd=cwd, env=ENV, timeout=TIMEOUT)
    except subprocess.TimeoutExpired as exc:
        return result(command, None, exc.stdout or b"", exc.stderr or b"", effects, timeout=True)
    return result(command, p.returncode, p.stdout, p.stderr, effects)


def read_response(sock, method="GET"):
    resp = http.client.HTTPResponse(sock, method=method)
    resp.begin()
    data = resp.read()
    return [resp.status, resp.reason, sorted((k.lower(), v) for k, v in resp.getheaders()), data.hex()]


def exercise(port, records):
    def connect():
        return socket.create_connection((HOST, port), timeout=3)

    def invoke(method, path, *chunks, extra=b""):
        head = (method + " " + path + " HTTP/1.1\r\nHost: local\r\n"
                "Connection: close\r\nX-Input: hello\r\n").encode() + extra + b"\r\n"
        with connect() as s:
            s.sendall(head[:7])
            s.sendall(head[7:])
            for chunk in chunks:
                s.sendall(chunk)
            reply = read_response(s, method)
            records.append([method, path, reply])
            return reply

    invoke("GET", "/value/42?x=3")
    binary = bytes(range(256)) * 300
    invoke("POST", "/echo", binary[:3], binary[3:65540], binary[65540:],
           extra=f"Content-Length: {len(binary)}\r\n".encode())
    invoke("POST", "/echo", b"2\r\na", b"b\r\n3\r\n", b"def\r\n0\r\nX-Final: ok\r\n\r\n",
           extra=b"Transfer-Encoding: chunked\r\nTrailer: X-Final\r\n")
    invoke("GET", "/write")
    with connect() as stream:
        stream.sendall(b"GET /corked HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n")
        response = http.client.HTTPResponse(stream)
        response.begin()
        body = response.read()
        if response.status != 200 or body != b"first" + b"a" * 131089 + b"last":
            raise AssertionError("corked response truncated")
        records.append(["drain", len(body), hashlib.sha256(body).hexdigest()])
    invoke("HEAD", "/value/10")
    invoke("GET", "/missing")
    with connect() as slow:
        slow.sendall(b"GET /delayed HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n")
        invoke("GET", "/value/second")
        records.append(["concurrent", read_response(slow)])
    with connect() as keep:
        for index in range(2):
            keep.sendall(f"GET /value/{index} HTTP/1.1\r\nHost: local\r\nX-Input: keep\r\n\r\n".encode())
            records.append(["keepalive", read_response(keep)])
    with connect() as pipeline:
        pipeline.sendall(b"GET /value/0 HTTP/1.1\r\nHost: local\r\n\r\n"
                         b"GET /value/1 HTTP/1.1\r\nHost: local\r\n\r\n"
                         b"GET /value/2 HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n")
        with pipeline.makefile("rb") as stream:
            wire = stream.read()
        if wire.count(b"HTTP/1.1 200 OK") != 2 or wire.count(b"HTTP/1.1 503 Service Unavailable") != 1:
            raise AssertionError("missing response at maxRequestsPerSocket")
        records.append(["pipeline", wire.hex()])
    with connect() as cut:
        cut.sendall(b"POST /echo HTTP/1.1\r\nHost: local\r\nContent-Length: 20\r\n"
                    b"Expect: 100-continue\r\n\r\nabc")
        interim = cut.makefile("rb")
        records.append(["interim", interim.readline().decode("ascii").strip()])
        interim.close()
    # Wait for the close notification, without making scheduling a test oracle.
    for _ in range(30):
        size = len(records)
        stopped = invoke("GET", "/status")[-1]
        if stopped == "31":
            break
        del records[size:]
        time.sleep(0.02)
    else:
        raise AssertionError("request aborted event not observed")
    with connect() as upgrade:
        upgrade.sendall(b"GET / HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\nhello")
        with upgrade.makefile("rb") as stream:
            records.append(["upgrade", stream.read().hex()])
    invoke("GET", "/stop")


def server(binary, cwd):
    command = [binary, "server.cjs"]
    p = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, env=ENV)
    effects = []
    first = b""
    details = {}
    try:
        if not select.select([p.stdout], [], [], TIMEOUT)[0]:
            raise TimeoutError("server never reported listening")
        first = p.stdout.readline()
        m = re.fullmatch(rb"LISTEN (\d+)\n", first)
        if m:
            exercise(int(m[1]), effects)
        out, err = p.communicate(timeout=TIMEOUT)
    except (TimeoutError, subprocess.TimeoutExpired):
        details["timeout"] = True
        p.kill()
        out, err = p.communicate()
    except (OSError, AssertionError, http.client.HTTPException) as exc:
        details["client_failure"] = str(exc)
        if p.poll() is None:
            p.kill()
        out, err = p.communicate()
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()
    if re.search(rb"LISTEN_ERROR (EPERM|EACCES)", err):
        details["blocked"] = "loopback listen denied"
    return result(command, p.returncode, first + out, err, effects, **details)


class EchoHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def handle_message(self):
        data = self.rfile.read(int(self.headers.get("content-length") or 0))
        self.server.records.append([self.command, self.path, data.hex()])
        output = data or self.path.encode("ascii")
        self.send_response_only(200)
        self.send_header("Content-Length", str(len(output)))
        self.send_header("X-Method", self.command)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(output[:2])
            self.wfile.write(output[2:])

    do_GET = do_HEAD = do_POST = handle_message


def client(binary, cwd):
    try:
        origin = ThreadingHTTPServer((HOST, 0), EchoHandler)
    except PermissionError:
        return result([binary, "client.cjs", "<ephemeral>"], None, b"", b"", blocked="loopback listen denied")
    with origin:
        origin.records = []
        thread = threading.Thread(target=origin.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        try:
            return run([binary, "client.cjs", str(origin.server_port)], cwd, origin.records)
        finally:
            origin.shutdown()
            thread.join()


def classify(case, ref, actual):
    for item in (ref, actual):
        if item.get("blocked"):
            return "NOT_RUN"
        if item.get("timeout"):
            return "TIMEOUT"
        if (item["exit"] or 0) < 0 and not item.get("client_failure"):
            return "CRASH"
    for item in (ref, actual):
        if item["exit"] != 0 or item.get("client_failure") or item["stderr"]:
            return "FAIL"
        marker = {"tcp-server": "CLOSED", "tcp-client": "CLIENT_DONE"}.get(
            case, json.dumps(["complete", case], separators=(",", ":")))
        if not item["stdout"].endswith(marker + "\n"):
            return "FAIL"
    def observed(item):
        out = re.sub(r"^LISTEN [0-9]+\n", "LISTEN <ephemeral>\n", item["stdout"])
        return out, item["effects"]
    return "PASS" if observed(ref) == observed(actual) else "DIFF"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--node", type=Path, default=os.getenv("NODE", shutil.which("node") or "node"))
    ap.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--mode", choices=("all", "protocol", "tcp"), default="all")
    args = ap.parse_args()
    node = args.node.resolve()
    runtime = args.runtime.resolve()
    version = subprocess.check_output([node, "--version"], env=ENV, text=True).strip()
    if version != PIN:
        ap.error(f"expected {PIN}, found {version} (use --node)")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    report = {"node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "Only the loopback port assigned by the OS is replaced in server stdout. "
                               "sendDate=false is set by the fixture. Response fields are compared "
                               "case-insensitively by name, with decoded body bytes and status.",
              "cases": []}
    cases = []
    if args.mode != "tcp":
        cases.extend(CASES)
    if args.mode != "protocol":
        cases.extend(["tcp-server", "tcp-client", "client-encoding", "response-writes", "response-errors",
                      "aborted-response", "parser-sockets"])
    for case in cases:
        pair = []
        for binary in (node, runtime):
            with tempfile.TemporaryDirectory(prefix="node-mbt-http-") as root:
                for source in HERE.glob("*.cjs"):
                    shutil.copyfile(source, Path(root) / source.name)
                if case == "tcp-server":
                    pair.append(server(binary, root))
                elif case == "tcp-client":
                    pair.append(client(binary, root))
                else:
                    pair.append(run([binary, "protocol.cjs", case], root))
        status = classify(case, *pair)
        report["cases"].append({"case": case, "status": status, "reference": pair[0], "actual": pair[1]})
        print(case, status, flush=True)
        report["summary"] = dict(Counter(row["status"] for row in report["cases"]))
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(report["summary"])
    return int(report["summary"].get("PASS", 0) != len(cases))


if __name__ == "__main__":
    raise SystemExit(main())
