#!/usr/bin/env python3
"""Compare custom Duplex sessions and both directions of native HTTP/2 interoperability."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import select
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ENV = {"PATH": "", "LANG": "C.UTF-8", "TZ": "UTC", "NODE_DISABLE_COMPILE_CACHE": "1"}
PIN = "v26.15.0"
TIMEOUT = 7
LOCAL = ("settings", "memory", "compat", "multiplex", "state", "file", "negotiation", "cancel", "headers",
         "diagnostics", "extensions", "pending", "window", "limits", "session", "head", "lifecycle", "response",
         "information", "shutdown", "context", "performance", "request", "early-upload", "padding", "inbound", "outbound",
         "compat-duplex", "core-options", "control-arguments")
LOCAL_TCP = ("compat-fields", "compat-status", "compat-completion", "compat-expect",
             "compat-push", "compat-abort", "compat-headbody", "core-field-order", "core-field-errors",
             "core-early-close", "core-inform", "core-reject", "core-strict", "core-timeout",
             "core-trailing", "core-path", "control-closed", "control-connect", "control-destroy",
             "control-drain", "control-exhaust", "control-ping", "control-reset", "control-invalid-frame")
APPS = ("hono", "fastify")


def result(command, code, out, err, **extra):
    return {"command": [str(c) for c in command], "exit": code,
            "stdout": out.decode("utf-8", "replace"), "stderr": err.decode("utf-8", "replace"),
            **extra}


def run(command, cwd):
    try:
        p = subprocess.run(command, capture_output=True, cwd=cwd, env=ENV, timeout=TIMEOUT)
    except subprocess.TimeoutExpired as exc:
        return result(command, None, exc.stdout or b"", exc.stderr or b"", timeout=True)
    return result(command, p.returncode, p.stdout, p.stderr)


def exchange(server, client, transport, cwd, *, credentials=None):
    if transport == "tls":
        make_credentials = runpy.run_path(str(HERE.parent / "tls" / "fixtures.py"))["make_credentials"]
        make_credentials(cwd, **(credentials or {}))
    application = transport in APPS
    command = [server, "app.cjs" if application else "server.cjs", transport]
    p = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, env=ENV)
    first = b""
    details = {}
    pair = {}
    try:
        if not select.select([p.stdout], [], [], TIMEOUT)[0]:
            raise TimeoutError("server did not report listening")
        first = p.stdout.readline()
        port = re.fullmatch(rb"LISTEN (\d+)\n", first)
        if port and 1 <= int(port[1]) <= 65535:
            fixture = "app-client.cjs" if application else "client.cjs"
            pair["client"] = run([client, fixture, port[1].decode(), transport], cwd)
            if pair["client"]["exit"] != 0 and p.poll() is None:
                p.kill()
                details["stopped_after_client_error"] = True
        out, err = p.communicate(timeout=TIMEOUT)
    except (TimeoutError, subprocess.TimeoutExpired):
        details["timeout"] = True
        p.kill()
        out, err = p.communicate()
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()
    if re.search(rb"LISTEN_ERROR (EPERM|EACCES)", err):
        details["blocked"] = "loopback listen denied"
    pair["server"] = result(command, p.returncode, first + out, err, **details)
    return pair


def exercise(server, client, name, modules):
    with tempfile.TemporaryDirectory(prefix="node-mbt-http2-") as temp:
        cwd = Path(temp)
        for source in HERE.glob("*.cjs"):
            shutil.copyfile(source, cwd / source.name)
        if name in LOCAL or name in LOCAL_TCP:
            if name in ("negotiation", "extensions", "pending", "lifecycle", "shutdown"):
                runpy.run_path(str(HERE.parent / "tls" / "fixtures.py"))["make_credentials"](cwd)
            return {name: run([server, name + ".cjs"], cwd)}
        app = name.removesuffix("-memory")
        if app in APPS:
            (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
            shutil.copyfile(HERE.parent / "apps" / "fixtures" / "hono-app.mjs", cwd / "hono-app.mjs")
            if name.endswith("-memory"):
                return {"application": run([server, "app.cjs", app, "memory"], cwd)}
        return exchange(server, client, name, cwd)


def classify(reference, candidate, *, client_warning=None):
    for group in (reference, candidate):
        for key, res in group.items():
            if res.get("blocked"):
                return "NOT_RUN"
            if res.get("timeout"):
                return "TIMEOUT"
            if res["exit"] is not None and res["exit"] < 0 and not res.get("stopped_after_client_error"):
                return "CRASH"
            if res["exit"] != 0 or not res["stdout"]:
                return "FAIL"
            if key == "response":
                if res["stderr"].count("UnsupportedWarning:") != 2:
                    return "FAIL"
            elif client_warning and key in ("client", "application"):
                # Preserve the warning for the comparison below. Only the
                # process ID in Node's standard prefix varies between runs.
                if res["stderr"].count("[" + client_warning + "] Warning:") != 1:
                    return "FAIL"
            elif res["stderr"]:
                return "FAIL"
            marker = {"memory": "closed", "multiplex": "closed", "state": "closed", "file": "closed", "cancel": "closed",
                      "headers": "closed", "diagnostics": "closed", "extensions": "closed", "compat": "SERVER_DONE",
                      "negotiation": "negotiated", "pending": "closed", "window": "closed", "limits": "closed",
                      "session": "closed", "head": "closed", "lifecycle": "closed", "application": "APPLICATION_DONE",
                      "response": "closed", "information": "closed", "shutdown": "closed", "context": "closed",
                      "performance": "closed", "request": "closed", "early-upload": "closed", "padding": "closed",
                      "inbound": "closed", "outbound": "closed", "client": "CLIENT_DONE",
                      "server": "CLOSED", "compat-duplex": "closed", "core-options": "closed",
                      "control-arguments": "closed"}.get(key)
            if key in LOCAL_TCP:
                marker = "closed"
            if marker and not res["stdout"].endswith(marker + "\n"):
                return "FAIL"

    def observed(group):
        return {key: (re.sub(r"^LISTEN [0-9]+\n", "LISTEN <ephemeral>\n", res["stdout"]),
                      re.sub(r"(?m)^\(node:\d+\)", "(node:<pid>)", res["stderr"]))
                for key, res in group.items()}

    return "PASS" if observed(reference) == observed(candidate) else "DIFF"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--node", type=Path, default=os.getenv("NODE", shutil.which("node") or "node"))
    ap.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--mode", choices=("all", "protocol", "tcp", "tls"), default="all")
    ap.add_argument("--modules", type=Path, help="Also run Hono and Fastify from tests/apps/node_modules")
    args = ap.parse_args()
    node = args.node.resolve()
    runtime = args.runtime.resolve()
    version = subprocess.check_output([node, "--version"], env=ENV, text=True).strip()
    if version != PIN:
        ap.error(f"expected {PIN}, found {version} (use --node)")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    report = {"node": version, "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
              "normalization": "Only the dynamic loopback port in LISTEN and the PID in warning prefixes. "
                               "The response case compares both UnsupportedWarnings. Other cases require "
                               "empty stderr. Output covers selected headers, trailers, "
                               "status, stream IDs and decoded bodies. The fixture checks every byte "
                               "of the binary echo before reporting its size.",
              "cases": []}
    if args.modules:
        args.modules = args.modules.resolve()
        pinned = json.loads((HERE.parent / "apps" / "package.json").read_text())["dependencies"]
        report["packages"] = {}
        for dependency in ("hono", "@hono/node-server", "fastify"):
            manifest = args.modules / dependency / "package.json"
            if not manifest.is_file() or json.loads(manifest.read_text())["version"] != pinned[dependency]:
                ap.error(f"expected {dependency}@{pinned[dependency]} under --modules")
            report["packages"][dependency] = pinned[dependency]
    cases = []
    if args.mode in ("all", "protocol"):
        cases.extend((name, name, runtime, runtime) for name in LOCAL)
        if args.modules:
            cases.extend((name + "-memory", name + "-memory", runtime, runtime) for name in APPS)
    if args.mode in ("all", "tcp"):
        cases.extend((name, name, runtime, runtime) for name in LOCAL_TCP)
    for transport in ("tcp", "tls"):
        if args.mode in ("all", transport):
            cases.extend([(transport + "-server", transport, runtime, node),
                          (transport + "-client", transport, node, runtime),
                          (transport + "-both", transport, runtime, runtime)])
    if args.modules and args.mode in ("all", "tcp"):
        cases.extend((name + "-tcp", name, runtime, node) for name in APPS)
    references = {}
    for case, name, server, client in cases:
        if name not in references:
            references[name] = exercise(node, node, name, args.modules)
        reference = references[name]
        actual = exercise(server, client, name, args.modules)
        status = classify(reference, actual)
        report["cases"].append({"case": case, "status": status, "reference": reference, "actual": actual})
        report["summary"] = dict(Counter(row["status"] for row in report["cases"]))
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(case, status, flush=True)
    print(report["summary"])
    return int(report["summary"].get("PASS", 0) != len(cases))


if __name__ == "__main__":
    raise SystemExit(main())
