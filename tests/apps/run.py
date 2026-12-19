#!/usr/bin/env python3
"""Run the same original package entry points on Node v26.15.0 and node-mbt."""

import argparse
import hashlib
import http.client
import json
import os
import re
import select
import shutil
import subprocess
import tempfile
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
NODE = "v26.15.0"
COMMIT = "d818f1a89471e73fe9d139b743784b7a9d24224c"
SEMVER_TREE = "c81e85cf5638aa9c4eafc7b5f2afddfd26b65d44970b0ca5a237fb313410dbab"
GROUPS = ("semver", "commander", "yaml", "tsc", "express", "ws", "hono", "prettier",
          "acorn", "marked", "eslint", "webpack", "fastify", "babel", "socketio")
ENV = {"PATH": "", "LANG": "C.UTF-8", "TZ": "UTC", "NODE_DISABLE_COMPILE_CACHE": "1"}
LISTEN = re.compile(rb"^LISTEN ([0-9]+)\n")
TS_FLAGS = ("--pretty", "false", "--target", "ES2020", "--module", "nodenext",
            "--skipLibCheck", "--outDir", "out", "--noEmitOnError")
DOC = "base: &base\n  count: 7\nbox:\n  <<: *base\n  tags: [one, 二]\n"


@dataclass(frozen=True)
class Case:
    group: str
    name: str
    args: tuple
    exit_code: int = 0
    stdin: str = ""
    files: tuple = ()
    emitted: str = ""
    server: str = ""
    verify: tuple = ()


def cases(semver, modules):
    cli = str(semver / "bin/semver.js")
    for name, code, argv in [
        ("range", 0, ("-r", "^1.0.0", "2.0.0", "1.4.0", "1.0.0")),
        ("no-match", 1, ("-r", "^3.0.0", "2.0.0")),
        ("help", 0, ("--help",)),
        ("invalid", 1, ("not.a.version", "1", "1..2")),
        ("prerelease", 0, ("-p", "-r", "~2.4.0", "2.4.3-beta.2", "2.4.1", "2.5.1")),
        ("coerce", 0, ("--coerce", "--rtl", "v5.17.8.3", "release-19")),
        ("increment", 0, ("--inc=prerelease", "--preid", "next", "2.7.8")),
        ("increment-error", 1, ("--inc", "patch", "1.0.0", "2.0.0")),
        ("unknown", 0, ("--unknown", "v6.0.0", "--reverse", "0.0.3", "9.1.2+meta")),
    ]:
        yield Case("semver", name, (cli, *argv), code)

    for name, code, argv in [
        ("labels", 0, ("labels.cjs", "-pu:", "-u", "hello", "café")),
        ("help", 0, ("labels.cjs", "--help")),
        ("missing", 1, ("labels.cjs", "item")),
        ("unknown", 1, ("labels.cjs", "-p", "t:", "--prifix", "tag", "item")),
        ("esm", 0, ("colors.mjs", "--color", "red", "apple")),
        ("esm-choice", 1, ("colors.mjs", "--color", "green", "apple")),
    ]:
        yield Case("commander", name, argv, code, files=(argv[0],))

    yaml = str(modules / "yaml/bin.mjs")
    yield Case("yaml", "document", ("document.cjs", DOC, "試験"), files=("document.cjs",))
    yield Case("yaml", "json", (yaml, "-m", "-j", "-1"), stdin=DOC)
    yield Case("yaml", "validate", (yaml, "valid"), stdin="items: [a, b]\n")
    yield Case("yaml", "lexer", (yaml, "lex", "--json"), stdin="a: 42\nb: hi\n")
    yield Case("yaml", "visit", (yaml, "-j", "--visit", "visit.mjs"),
               stdin="a: [3, 7]\n", files=("visit.mjs",))
    yield Case("yaml", "empty", (yaml, "--single"), 3)
    yield Case("yaml", "unknown", (yaml, "unknown"), 2)

    tsc = str(modules / "typescript/bin/tsc")
    yield Case("tsc", "version", (tsc, "--version"))
    yield Case("tsc", "compile", (tsc, *TS_FLAGS, "good.ts"),
               files=("good.ts",), emitted="out/good.js")
    yield Case("tsc", "type-error", (tsc, *TS_FLAGS, "bad.ts"), 1, files=("bad.ts",))
    yield Case("tsc", "project", (tsc, "--pretty", "false", "-p", "."),
               files=("tsconfig.json", "lib.ts", "main.ts"), emitted="out/main.js")
    yield Case("tsc", "declarations", (tsc, *TS_FLAGS, "--declaration", "--sourceMap", "lib.ts", "main.ts"),
               files=("lib.ts", "main.ts"), emitted="out/main.js")

    for server in ("express", "ws"):
        yield Case(server, "load", ("load.cjs", server), files=("load.cjs",))
        shared = ("routes.cjs",) if server == "express" else ()
        memory = server + "-memory.cjs"
        yield Case(server, "memory", (memory,), files=(memory, *shared))
        if server == "express":
            files = ("express-wire.cjs", "routes.cjs", "wire.cjs", "duplex.cjs")
            yield Case(server, "wire", ("express-wire.cjs",), files=files)
            yield Case(server, "gzip", ("express-wire.cjs", "gzip"), files=files)
        else:
            yield Case(server, "deflate", ("ws-deflate.cjs",), files=("ws-deflate.cjs",))
        entry = server + ".cjs"
        yield Case(server, "tcp", (entry,), files=(entry, *shared), server=server)
    yield Case("ws", "client-tcp", ("ws.cjs",), files=("ws.cjs",), server="ws-client")
    for mode in ("reuse", "reset"):
        yield Case("ws", "client-deflate-" + mode, ("ws-deflate-server.cjs", mode),
                   files=("ws-deflate-server.cjs", "ws-deflate-flow.mjs"), server="ws-" + mode)

    yield Case("hono", "fetch", ("hono-fetch.mjs",), files=("hono-fetch.mjs", "hono-app.mjs"))
    yield Case("hono", "wire", ("hono-wire.mjs",),
               files=("hono-wire.mjs", "hono-app.mjs", "wire.cjs", "duplex.cjs"))
    yield Case("hono", "tcp", ("hono-server.mjs",),
               files=("hono-server.mjs", "hono-app.mjs"), server="hono")

    prettier = str(modules / "prettier/bin/prettier.cjs")
    flags = ("--no-config", "--no-editorconfig", "--parser")
    yield Case("prettier", "version", (prettier, "--version"))
    yield Case("prettier", "js", (prettier, *flags, "babel", "--single-quote"),
               stdin='const data={name:"hello",values:[1,2,3]}')
    yield Case("prettier", "json", (prettier, *flags, "json"), stdin='{"values":[1,2,3]}')
    yield Case("prettier", "bad-parser", (prettier, *flags, "not-a-parser"), 1, stdin="42")
    flags = (prettier, "--config", "prettier.config.mjs", "--no-editorconfig", "--log-level", "silent")
    yield Case("prettier", "write", (*flags, "--write", "format.mjs"),
               files=("prettier.config.mjs", "format.mjs"), emitted="format.mjs",
               verify=(*flags, "--check", "format.mjs"))

    acorn = str(modules / "acorn/bin/acorn")
    flags = ("--ecma2024", "--module", "--compact")
    yield Case("acorn", "module", (acorn, *flags), stdin="export const sum=(a,b=1)=>a+b;\n")
    yield Case("acorn", "tokens", (acorn, *flags, "--tokenize", "--locations"),
               stdin="let 名前 = '日本語';\n")
    yield Case("acorn", "syntax", (acorn, *flags), 1, stdin="const bad = ;\n")

    marked = str(modules / "marked/bin/marked.js")
    config = ("--config", "marked.json")
    markdown = "# 見出し\n\n- [x] hello **world**\n- [ ] finish\n"
    yield Case("marked", "html", (marked, *config), stdin=markdown, files=("marked.json",))
    yield Case("marked", "tokens", (marked, *config, "--tokens"),
               stdin="text *item*\n", files=("marked.json",))
    yield Case("marked", "file", (marked, *config, "--output", "article.html", "article.md"),
               files=("marked.json", "article.md"))

    eslint = str(modules / "eslint/bin/eslint.js")
    flags = ("--no-config-lookup", "--stdin", "--format", "json", "--rule", "no-undef:error")
    yield Case("eslint", "version", (eslint, "--version"))
    yield Case("eslint", "clean", (eslint, *flags), stdin="export const answer = 6 * 7;\n")
    yield Case("eslint", "missing", (eslint, *flags), 1, stdin="export const answer = missing + 2;\n")
    yield Case("eslint", "fix", (eslint, *flags, "--rule", "prefer-const:error", "--fix-dry-run"),
               stdin="let x = 7; export { x };\n")
    flags = (eslint, "--config", "eslint.config.mjs")
    yield Case("eslint", "write", (*flags, "--fix", "format.mjs"),
               files=("eslint.config.mjs", "format.mjs"), emitted="format.mjs",
               verify=(*flags, "--max-warnings", "0", "format.mjs"))

    webpack = str(modules / "webpack/bin/webpack.js")
    webpack_cli = str(modules / "webpack-cli/bin/cli.js")
    config = ("--config", "webpack.config.cjs", "--no-color")
    shared = ("webpack.config.cjs", "math.cjs", "item.mjs")
    yield Case("webpack", "build", (webpack, *config),
               files=("entry.mjs", *shared), emitted="out/main.cjs")
    yield Case("webpack", "split", (webpack_cli, *config, "--entry-reset", "--entry", "./split.mjs"),
               files=("split.mjs", *shared), emitted="out/main.cjs")
    yield Case("webpack", "missing", (webpack_cli, *config, "--entry-reset", "--entry", "./broken.mjs"),
               1, files=("webpack.config.cjs", "broken.mjs"))
    yield Case("webpack", "production", (webpack_cli, *config, "--mode", "production"),
               files=("entry.mjs", *shared), emitted="out/main.cjs")

    yield Case("fastify", "inject", ("fastify-inject.cjs",),
               files=("fastify-inject.cjs", "fastify-app.cjs"))
    yield Case("fastify", "schema", ("fastify-schema.mjs",),
               files=("fastify-schema.mjs", "fastify-app.cjs"))
    yield Case("fastify", "tracing", ("fastify-tracing.mjs",),
               files=("fastify-tracing.mjs", "fastify-app.cjs"))
    yield Case("fastify", "wire", ("fastify-wire.mjs",),
               files=("fastify-wire.mjs", "fastify-app.cjs", "wire.cjs", "duplex.cjs"))
    yield Case("fastify", "tcp", ("fastify-server.mjs",),
               files=("fastify-server.mjs", "fastify-app.cjs"), server="fastify")

    babel = str(modules / "@babel/cli/bin/babel.js")
    yield Case("babel", "version", (babel, "--version"))
    yield Case("babel", "unknown", (babel, "--unknown-flag"), 1)
    yield Case("babel", "syntax", ("babel-error.mjs",), files=("babel-error.mjs",))
    yield Case("babel", "compile", (babel, "source.mjs", "--config-file", "./babel.config.json",
               "--no-babelrc", "--source-maps", "--out-file", "out/compiled.cjs"),
               files=("source.mjs", "babel.config.json"), emitted="out/compiled.cjs")

    yield Case("socketio", "load", ("load.cjs", "socket.io"), files=("load.cjs",))
    yield Case("socketio", "client-load", ("load.cjs", "socket.io-client"), files=("load.cjs",))
    yield Case("socketio", "polling-wire", ("socket-memory.cjs",),
               files=("socket-memory.cjs", "duplex.cjs"))
    for transport in ("websocket", "polling", "upgrade", "denied"):
        for endpoint in ("server", "client"):
            channel = endpoint + "-" + transport
            client = "socket-denied.cjs" if transport == "denied" else "socket-client.cjs"
            yield Case("socketio", channel, ("socket-server.cjs",),
                       files=("socket-server.cjs", client), server=channel)


def fixture(name):
    if name == "duplex.cjs":
        return HERE.parent / "http" / name
    return FIXTURES / name


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def emitted_text(path):
    # Keep line endings intact when recording compiler output.
    return path.read_bytes().decode("utf-8", "backslashreplace")


def tree_digest(root):
    entries = sorted((p.relative_to(root).as_posix(), sha256(p))
                     for p in root.rglob("*") if p.is_file())
    return hashlib.sha256("".join(f"{digest}  {name}\n" for name, digest in entries).encode()).hexdigest()


def run(cmd, cwd, timeout, stdin=""):
    start = time.monotonic()
    try:
        proc = subprocess.run(cmd, cwd=cwd, input=stdin.encode(), capture_output=True,
                              env={**ENV, "TMPDIR": str(cwd)}, timeout=timeout)
        code, out, err = proc.returncode, proc.stdout, proc.stderr
        status = "CRASH" if code < 0 else "EXIT"
    except subprocess.TimeoutExpired as exc:
        code, out, err, status = None, exc.stdout or b"", exc.stderr or b"", "TIMEOUT"
    except OSError as exc:
        code, out, err, status = None, b"", str(exc).encode(), "NOT_RUN"
    return record(cmd, cwd, status, code, out, err, start)


def record(cmd, cwd, status, code, out, err, start):
    return {"command": list(map(str, cmd)), "cwd": str(cwd), "status": status, "exit": code,
            "stdout": out.decode("utf-8", "backslashreplace"),
            "stderr": err.decode("utf-8", "backslashreplace"),
            "elapsed_ms": round((time.monotonic() - start) * 1000)}


def http_exchange(port, timeout, stop_only=False):
    requests = [
        ("GET", "/scale/6?by=7", b""),
        ("POST", "/messages", '{"text":"分割","tags":["a","b","c"]}'.encode()),
        ("GET", "/missing", b""),
        ("GET", "/stop", b""),
    ]
    results = []
    for method, path, data in (requests[-1:] if stop_only else requests):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            connection.putrequest(method, path)
            connection.putheader("Connection", "close")
            if data:
                connection.putheader("Content-Type", "application/json")
                connection.putheader("Content-Length", str(len(data)))
            connection.endheaders()
            if data:
                # The write boundary is within the first multibyte character.
                connection.send(data[:10])
                connection.send(data[10:])
            response = connection.getresponse()
            results.append({"method": method, "path": path, "sent": data.decode(),
                            "status": response.status, "body": response.read().decode(),
                            "type": response.getheader("Content-Type"),
                            "etag": response.getheader("ETag")})
        finally:
            connection.close()
    return results


def run_server(cmd, cwd, timeout, name, client_runtime):
    start = time.monotonic()
    prefix = b""
    effects = {}
    try:
        proc = subprocess.Popen(cmd, cwd=cwd, env={**ENV, "TMPDIR": str(cwd)},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE)
    except OSError as exc:
        return record(cmd, cwd, "NOT_RUN", None, b"", str(exc).encode(), start)
    status = "EXIT"
    try:
        while b"\n" not in prefix:
            left = max(0.0, start + timeout - time.monotonic())
            if not select.select([proc.stdout], [], [], left)[0]:
                raise TimeoutError("server readiness")
            chunk = os.read(proc.stdout.fileno(), 4096)
            if not chunk:
                break
            prefix += chunk
        match = LISTEN.match(prefix)
        if match:
            port = int(match[1])
            if name in ("express", "hono", "fastify"):
                effects["requests"] = http_exchange(port, timeout)
            else:
                if name in ("ws", "ws-client"):
                    entry = "ws-flow.mjs" if name == "ws-client" else "ws-client.mjs"
                    client = [client_runtime, FIXTURES / entry, str(port)]
                elif name.startswith("ws-"):
                    client = [client_runtime, "ws-deflate-flow.mjs", str(port)]
                elif name.endswith("-denied"):
                    client = [client_runtime, "socket-denied.cjs", str(port)]
                else:
                    client = [client_runtime, "socket-client.cjs", str(port), name.split("-")[1]]
                effects["client"] = run(client, cwd, timeout)
                if effects["client"]["exit"] != 0:
                    proc.terminate()
                elif not name.startswith("ws"):
                    effects["requests"] = http_exchange(port, timeout, stop_only=True)
        out, err = proc.communicate(timeout=timeout)
    except (TimeoutError, subprocess.TimeoutExpired, OSError, http.client.HTTPException) as exc:
        status = "TIMEOUT" if isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)) else "FAIL"
        effects["driver_error"] = str(exc)
        proc.kill()
        out, err = proc.communicate()
    if status == "EXIT" and proc.returncode < 0:
        status = "CRASH"
    result = record(cmd, cwd, status, proc.returncode, prefix + out, err, start)
    result.update(effects)
    return result


def execute(case, runtime, opts):
    timeout = opts.timeout * (5 if case.group in ("tsc", "webpack", "babel") else 1)
    with tempfile.TemporaryDirectory(prefix="node-mbt-app-") as root:
        cwd = Path(root)
        for filename in case.files:
            shutil.copyfile(fixture(filename), cwd / filename)
        if case.group != "semver":
            (cwd / "node_modules").symlink_to(opts.modules, target_is_directory=True)
        command = [runtime, *case.args]
        if case.server.startswith(("ws-", "client-")):
            return run_server([opts.node, *case.args], cwd, timeout, case.server, runtime)
        if case.server:
            return run_server(command, cwd, timeout, case.server, opts.node)
        result = run(command, cwd, timeout, case.stdin)
        if case.group in ("tsc", "webpack", "babel"):
            result["emit"] = {str(p.relative_to(cwd)): emitted_text(p)
                              for p in sorted((cwd / "out").rglob("*")) if p.is_file()}
            if case.emitted in result["emit"]:
                result["generated"] = run([runtime, case.emitted], cwd, timeout)
        if case.group == "marked" and case.name == "file":
            output = cwd / "article.html"
            result["emit"] = {"article.html": emitted_text(output)} if output.is_file() else {}
        if case.verify:
            output = cwd / case.emitted
            result["emit"] = {case.emitted: emitted_text(output)} if output.is_file() else {}
            if output.is_file() and result["exit"] == 0:
                result["verify"] = run([runtime, *case.verify], cwd, timeout)
                result["generated"] = run([runtime, case.emitted], cwd, timeout)
        if "emit" in result:
            result["emit_sha256"] = {path: sha256(cwd / path) for path in result["emit"]}
        return result


def reference_failure(case, r):
    if r["status"] != "EXIT" or r["exit"] != case.exit_code:
        if case.server and re.search(r"listen (?:EPERM|EACCES)", r["stderr"]):
            return "reference cannot bind a dynamic loopback port"
        return "reference process did not reach its expected exit"
    if case.emitted and (r.get("generated", {}).get("exit") != 0):
        return "tool did not emit runnable JavaScript"
    if case.verify:
        if r["emit"][case.emitted] == emitted_text(fixture(case.emitted)) or r["verify"]["exit"] != 0:
            return "source was not rewritten and rechecked"
    if case.group == "tsc" and case.name == "declarations":
        if not {"out/lib.d.ts", "out/main.d.ts", "out/main.js.map", "out/lib.js.map"} <= set(r["emit"]):
            return "compiler did not emit declarations and source maps"
    if case.group == "tsc" and case.name == "type-error":
        if r["emit"] or "TS2322" not in r["stdout"]:
            return "reference did not reject the assignment without emitting"
    if case.group == "marked" and case.name == "file":
        if "<table>" not in r["emit"].get("article.html", ""):
            return "markdown renderer did not generate the table"
    if case.group == "eslint" and case.name == "missing" and '"ruleId":"no-undef"' not in r["stdout"]:
        return "reference did not report the missing binding"
    if case.group == "eslint" and case.name == "fix" and "const x = 7" not in r["stdout"]:
        return "reference did not emit the corrected source"
    if case.group == "ws" and case.name == "deflate" and r["stdout"] != "permessage-deflate\nreceived 4096\n":
        return "compressed frame was not received"
    if case.group == "webpack":
        if case.name == "missing":
            if "Can't resolve './absent.mjs'" not in r["stdout"] + r["stderr"]:
                return "webpack did not report the missing dependency"
        elif r["generated"]["stdout"] != '["試験",42]\n':
            return "webpack output did not produce the expected value"
        if case.name == "split" and len(r["emit"]) != 2:
            return "webpack did not generate a split chunk"
    if case.group == "fastify" and case.name == "schema":
        if not r["stdout"].startswith("[400,") or "FST_ERR_VALIDATION" not in r["stdout"]:
            return "schema did not reject the malformed request"
    if case.group == "fastify" and case.name == "tracing":
        if not all(phase in r["stdout"] for phase in ('"start"', '"end"', '"asyncStart"', '"asyncEnd"', '"error"')):
            return "Fastify did not publish the expected handler events"
    if case.group == "babel" and case.name == "syntax":
        if r["stdout"] != '["SyntaxError","BABEL_PARSE_ERROR","UnexpectedToken",1,22]\n':
            return "Babel did not report the invalid token at the expected location"
    if case.group == "babel" and case.name == "compile":
        if "out/compiled.cjs.map" not in r["emit"] or r["generated"]["stdout"] != "42 6\n":
            return "Babel source map or compiled result is missing"
    if case.name in ("memory", "wire", "gzip", "fetch", "inject"):
        messages = r["stdout"].splitlines()
        if len(messages) != 3:
            return "incomplete in-memory exchange"
        if case.group in ("hono", "express", "fastify"):
            rows = [json.loads(item) for item in messages]
            if [row[0] for row in rows] != [200, 201, 404]:
                return "unexpected route status"
            if json.loads(rows[0][-1]) != {"result": 42} or json.loads(rows[1][-1]) != {"text": "分割", "length": 3}:
                return "unexpected in-memory body"
    if case.server and not r["stdout"].endswith("\nclosed\n"):
        return "server did not close"
    if case.server in ("express", "hono", "fastify"):
        replies = r.get("requests", [])
        if [item["status"] for item in replies] != [200, 201, 404, 200]:
            return "unexpected HTTP response"
        if json.loads(replies[0]["body"]) != {"result": 42}:
            return "request did not route"
        if json.loads(replies[1]["body"]) != {"text": "分割", "length": 3}:
            return "request body was not parsed"
    if case.server == "ws":
        client = r.get("client", {})
        if client.get("exit") != 0 or client.get("stdout") != "echo:日本語\n[2,1,0,255]\nclose 1000 done\n":
            return "websocket exchange incomplete"
    if case.server == "ws-client":
        client = r.get("client", {})
        if client.get("exit") != 0 or not client.get("stdout", "").endswith("closed 1000 done true\n"):
            return "client framing or close exchange incomplete"
    if case.server in ("ws-reset", "ws-reuse"):
        client = r.get("client", {})
        reset = "true" if case.server == "ws-reset" else "false"
        expected = (f"extension true {reset}\ntext 4096\nbytes 8192\nbytes 8192\n"
                    "text 8\nclosed 1000 done true\n")
        if client.get("exit") != 0 or client.get("stdout") != expected:
            return "compressed fragments, ping, context mode or close exchange incomplete"
    if case.group == "socketio" and case.name == "polling-wire":
        rows = [json.loads(line) for line in r["stdout"].splitlines()]
        expected = [[200, ["websocket"], 25000, 20000], [[200, "ok"], 200],
                    [[200, "ok"], [200, '431["hello 試験"]']], [200, "ok"]]
        if len(rows) != 5 or rows[:4] != expected or rows[4][0] != 400 or "Session ID unknown" not in rows[4][1]:
            return "Socket.IO polling setup, acknowledgement or invalid session check failed"
    if case.group == "socketio" and case.server:
        client = r.get("client", {})
        mode = case.server.split("-")[1]
        if mode == "upgrade":
            mode = [["polling", "websocket"], ["polling", "websocket"]]
        expected = [mode, [True, True], {"size": 4}, ["日本語", 2, 1, 0, 255]]
        if mode == "denied":
            expected = ["role unavailable", {"role": "visitor"}, False]
        payload = json.dumps(expected, ensure_ascii=False, separators=(",", ":")) + "\n"
        if client.get("exit") != 0 or client.get("stdout") != payload:
            return "Socket.IO transport, binary delivery or acknowledgement incomplete"
        if [(row["status"], row["body"]) for row in r.get("requests", [])] != [(200, "closing")]:
            return "Socket.IO shutdown failed"
    return None


def comparable(r):
    view = {key: r[key] for key in ("status", "exit", "stdout", "stderr", "emit", "emit_sha256", "requests")
            if key in r}
    for name in ("generated", "client", "verify"):
        if name in r:
            view[name] = comparable(r[name])
    return view


def compare(case, reference, candidate):
    problem = reference_failure(case, reference)
    if problem:
        return "NOT_RUN", problem
    if candidate is None:
        return "NOT_RUN", "reference only"
    for field in ("client", "generated", "verify"):
        if field in candidate:
            if candidate[field]["status"] != "EXIT":
                return candidate[field]["status"], f"{field} did not exit normally"
            if candidate[field]["exit"] != 0:
                return "FAIL", f"{field} exited with an error"
    if candidate["status"] != "EXIT":
        return candidate["status"], "candidate did not exit normally"
    expected, actual = comparable(reference), comparable(candidate)
    if case.server:
        # Preserve the raw transcripts. Only ephemeral ports vary in the protocol.
        for view in (expected, actual):
            view["stdout"] = re.sub(r"^LISTEN [0-9]+\n", "LISTEN <port>\n", view["stdout"])
    if case.group == "webpack" and case.name == "missing":
        for view, source in ((expected, reference), (actual, candidate)):
            for field in ("stdout", "stderr"):
                view[field] = view[field].replace(source["cwd"], "<cwd>")
    changed = sorted(k for k in expected.keys() | actual.keys() if expected.get(k) != actual.get(k))
    if changed:
        unsupported = ("ERR_NOT_IMPLEMENTED", "not implemented in node.mbt", "No such built-in module:")
        if any(marker in candidate["stderr"] + candidate["stdout"] for marker in unsupported):
            return "UNSUPPORTED", ", ".join(changed)
        if reference["exit"] == 0 and candidate["exit"] != 0:
            return "FAIL", ", ".join(changed)
        return "DIFF", ", ".join(changed)
    return "PASS", ""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("groups", nargs="*", metavar="group", help=", ".join(GROUPS))
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--semver", type=Path, help="Node's deps/npm/node_modules/semver")
    parser.add_argument("--modules", type=Path, default=HERE / "node_modules")
    parser.add_argument("--reference-only", action="store_true")
    parser.add_argument("--as-node", action="store_true",
                        help="run a separate Electron-compatible candidate in Node mode")
    parser.add_argument("--timeout", type=float, default=12)
    parser.add_argument("--out", "--output", type=Path, help="write complete JSON evidence")
    opts = parser.parse_args()
    if opts.as_node:
        ENV["ELECTRON_RUN_AS_NODE"] = "1"
    groups = opts.groups or GROUPS
    if set(groups) - set(GROUPS):
        parser.error("unknown group, choose from " + ", ".join(GROUPS))
    if not opts.node:
        parser.error("specify --node /path/to/v26.15.0/bin/node")
    opts.node, opts.runtime, opts.modules = opts.node.resolve(), opts.runtime.resolve(), opts.modules.resolve()
    if opts.runtime.exists() and opts.runtime.samefile(opts.node) and not opts.reference_only:
        parser.error("reference and candidate must be separate executables")
    actual = subprocess.check_output([opts.node, "--version"], env=ENV, text=True).strip()
    if actual != NODE:
        parser.error(f"expected {NODE}, got {actual}")
    semver = opts.semver or opts.node.parents[1] / "lib/node_modules/npm/node_modules/semver"
    semver = semver.resolve()
    if "semver" in groups and tree_digest(semver) != SEMVER_TREE:
        parser.error("semver content mismatch, specify --semver with the original Node v26.15.0 tree")
    manifest = json.loads((HERE / "package.json").read_text())
    dependencies = {
        "semver": (), "tsc": ("typescript",), "hono": ("hono", "@hono/node-server"),
        "webpack": ("webpack", "webpack-cli"), "babel": ("@babel/cli", "@babel/core", "@babel/preset-env"),
        "socketio": ("socket.io", "socket.io-client"),
    }
    selected = {package for group in groups for package in dependencies.get(group, (group,))}
    packages = {}
    for name in sorted(selected):
        package = opts.modules / name / "package.json"
        if not package.exists():
            parser.error(f"{name} missing. Run npm ci --ignore-scripts in {HERE}, or supply --modules")
        installed = json.loads(package.read_text())["version"]
        if installed != manifest["dependencies"][name]:
            parser.error(f"{name} version mismatch, found {installed}")
        packages[name] = installed
    if "semver" in groups:
        packages["semver"] = "7.8.6"
    mode = "run-as-node" if opts.as_node else "native"
    report = {"mode": "reference-only" if opts.reference_only else mode,
              "reference": {"version": NODE, "commit": COMMIT, "sha256": sha256(opts.node)},
              "runtime_sha256": sha256(opts.runtime) if opts.runtime.is_file() else None,
              "packages": packages, "package_lock_sha256": sha256(HERE / "package-lock.json"),
              "semver_tree_sha256": SEMVER_TREE, "env": {**ENV, "TMPDIR": "<cwd>"},
              "normalization": "Compare exit, stdout, stderr and effects. Substitute server LISTEN port (OS assigned) and webpack/missing diagnostic cwd (fresh temporary directory). HTTP comparison omits Date.",
              "tests": []}
    for case in cases(semver, opts.modules):
        if case.group not in groups:
            continue
        reference = execute(case, opts.node, opts)
        candidate = None if opts.reference_only else execute(case, opts.runtime, opts)
        status, reason = compare(case, reference, candidate)
        problem = reference_failure(case, reference)
        entry = {"name": f"{case.group}/{case.name}", "status": status, "reason": reason,
                 "reference_status": "FAIL" if problem else "PASS", "reference_reason": problem,
                 "input": {"stdin": case.stdin, "files": {n: emitted_text(fixture(n)) for n in case.files}},
                 "reference": reference, "candidate": candidate}
        if case.server in ("ws", "ws-client"):
            filename = "ws-flow.mjs" if case.server == "ws-client" else "ws-client.mjs"
            entry["input"]["files"][filename] = emitted_text(fixture(filename))
        report["tests"].append(entry)
        print(f"{status:11} {entry['name']} {reason}".rstrip(), flush=True)
    report["summary"] = dict(Counter(c["status"] for c in report["tests"]))
    if not opts.reference_only and report["runtime_sha256"] and (
            not opts.runtime.is_file() or sha256(opts.runtime) != report["runtime_sha256"]):
        report["error"] = "runtime changed during this run; repeat with one build"
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(report["summary"])
    if opts.reference_only:
        return int(any(c["reason"] != "reference only" for c in report["tests"]))
    return int("error" in report or any(c["status"] != "PASS" for c in report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
