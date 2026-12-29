"""Differential tests with stdin, stdout and stderr on one fresh Linux PTY.

Pass --node-source for the hash-pinned v26.15.0 test/pseudo-tty programs.
The default suite requires no stty or interactive input. --additional-only
also checks signal cleanup, terminal settings and input fixtures. For the
four additional raw-mode tests supply the system stty on Linux.
"""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import subprocess
import tempfile
import termios
import time

HERE = Path(__file__).resolve().parent
VERSION = "v26.15.0"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def environment(work):
    return {"PATH": "/nonexistent", "LANG": "C.UTF-8", "TERM": "xterm",
            "TZ": "UTC", "HOME": work, "TMPDIR": work}


def execute(binary, script, flags, args, *, variables=None, stdin=b"", stty=False):
    with tempfile.TemporaryDirectory(prefix="node-tty-") as work:
        env = environment(work)
        if variables:
            env.update(variables)
        if stty:
            # Never put the caller's PATH in a test. Expose just the
            # terminal settings utility used by the upstream child.
            utility = shutil.which("stty", path="/usr/bin:/bin")
            if not utility:
                raise RuntimeError("stty required for the additional raw-mode tests")
            tools = Path(work) / "tools"
            tools.mkdir()
            (tools / "stty").symlink_to(utility)
            env["PATH"] = str(tools)
        master, slave = os.openpty()
        try:
            termios.tcsetwinsize(slave, (31, 99))
            original = termios.tcgetattr(slave)
            command = [binary, *flags, script, *args]
            start = time.monotonic()
            wire = bytearray()
            with subprocess.Popen(command, env=env, cwd=work, start_new_session=True,
                                  stdin=slave, stdout=slave, stderr=slave) as process:
                try:
                    if stdin and os.write(master, stdin) != len(stdin):
                        raise OSError("incomplete PTY input")
                    while process.poll() is None:
                        if time.monotonic() - start >= 15:
                            break
                        if select.select([master], [], [], 0.05)[0]:
                            wire.extend(os.read(master, 65536))
                    code = process.returncode
                finally:
                    if process.poll() is None:
                        # This new session contains only our test and its
                        # own subprocesses. A timed-out REPL may own a child.
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        process.wait()
                while select.select([master], [], [], 0)[0]:
                    wire.extend(os.read(master, 65536))
            restored = termios.tcgetattr(slave) == original
        finally:
            os.close(master)
            os.close(slave)
        # The streams are intentionally merged on a real terminal. Do not
        # strip ANSI escapes, CRs, spaces or warning text from the comparison.
        normalized = re.sub(rb"(?m)^\(node:\d+\)(?= Warning:)", b"(node:<pid>)", wire)
        return {"exit": code, "restored": restored, "bytes": len(wire),
                "wire_sha256": digest(wire), "normalized_sha256": digest(normalized),
                "elapsed_ms": round((time.monotonic() - start) * 1000),
                "skipped": bool(re.search(rb"(?im)^1\.\.0 # skip", wire)),
                "output": normalized.decode("utf-8", errors="backslashreplace")}


def classify(ref, candidate):
    for prefix, result in (("REFERENCE_", ref), ("", candidate)):
        if result["exit"] is None:
            return prefix + "TIMEOUT"
        if result["exit"] or not result["restored"]:
            return prefix + "FAIL"
        if result["skipped"]:
            return prefix + "SKIP"
    return "PASS" if ref["normalized_sha256"] == candidate["normalized_sha256"] else "DIFF"



# console_colors.out (pinned Node v26.15.0) uses wildcards for grey
# runtime-specific internal frames. Do not substitute fake V8 frame
# names or strip arbitrary frames. The isolated cwd differs from Node's
# test harness cwd; verify every visible user line exactly on BOTH engines,
# plus each engine's known ordered, fully-grey internal frame sequence.
CONSOLE_COLORS = "pseudo-tty/console_colors.js"
CONSOLE_COLORS_STATUS = "COLOR_STRUCTURAL_PASS"


def console_colors_patterns(script, runtime):
    def literal(text):
        return re.escape(text)

    def grey(name, module):
        location = re.escape("node:" + module) + r":[1-9][0-9]*:[1-9][0-9]*"
        call = re.escape(name + " (") + location + r"\)" if name else location
        return re.escape("\x1b[90m    at ") + call + re.escape("\x1b[39m")

    if runtime:
        loader = "internal/node.mbt/loader"
        vm = "internal/node.mbt/vm"
        head = [grey("Module._compile", loader), grey("", loader),
                grey("Module.load", loader), grey("loadFile", loader)]
        tail = head + [grey("executeFile", loader),
                       grey("Module.executeUserEntryPoint [as runMain]", loader),
                       grey("execute", loader), grey("Object.start", loader)]
        require = head + [grey("Module._load", loader), grey("Module.require", loader),
                          grey("require", "internal/node.mbt/modules/helpers")]
        vm_frames = [grey("run", vm), grey("Script.runInThisContext", vm),
                     grey("Object.runInThisContext", vm)]
    else:
        loader = "internal/modules/cjs/loader"
        head = [grey("Module._compile", loader), grey("Object..js", loader),
                grey("Module.load", loader), grey("Module._load", loader),
                grey("wrapModuleLoad", loader)]
        tail = head + [grey("Module.executeUserEntryPoint [as runMain]", "internal/modules/run_main"),
                       grey("", "internal/main/run_main_module")]
        require = head + [grey("Module.require", loader),
                          grey("require", "internal/modules/helpers")]
        vm_frames = [grey("Script.runInThisContext", "vm"),
                     grey("Object.runInThisContext", "vm")]
    script = script.resolve()
    fixture = script.parent.parent / "fixtures/node_modules"
    def user(line):
        return literal(f"    at Object.<anonymous> ({script}:{line})")
    # Green inspected string, literal multiline message (the fake stack
    # line is NOT colored), real user frame, underlined module package,
    # user VM frame, and precise per-engine grey internal provenance.
    return (
        [literal("{ foo: \x1b[32m'bar'\x1b[39m }"), literal("string q"),
         literal("{ foo: \x1b[32m'bar'\x1b[39m } with object format param"),
         literal("Error: test"), literal("    at abc (../fixtures/node_modules/bar.js:4:4)"),
         literal("foobar"), user("14:3")] + tail +
        [literal("Error: Should not ever get here."),
         literal(f"    at Object.<anonymous> ({fixture}/\x1b[4mnode_modules\x1b[24m/bar.js:22:7)")] +
        require + [user("18:3")] + tail +
        [literal("Error"), literal("    at evalmachine.<anonymous>:1:13")] +
        vm_frames + [user("23:4")] + tail
    )


def console_colors_status(ref, candidate, script):
    wire = classify(ref, candidate)
    if wire not in ("PASS", "DIFF"):
        return wire
    for runtime, result in ((False, ref), (True, candidate)):
        expected = console_colors_patterns(script, runtime)
        actual = result["output"].split("\r\n")
        if (len(actual) != len(expected) + 1 or actual[-1] != "" or
                any(re.fullmatch(pattern, line) is None
                    for pattern, line in zip(expected, actual))):
            return "COLOR_STRUCTURAL_FAIL" if runtime else "REFERENCE_COLOR_STRUCTURAL_FAIL"
    return CONSOLE_COLORS_STATUS


def additional_summary_ok(rows):
    # Exactly 16 byte-equal cases and the one explicitly non-byte oracle.
    colors = [r for r in rows if r["name"] == CONSOLE_COLORS]
    return (len(rows) == 17 and len({r["name"] for r in rows}) == 17 and len(colors) == 1 and
            colors[0]["status"] == CONSOLE_COLORS_STATUS and colors[0]["wire_status"] == "DIFF" and
            all(r["status"] == r["wire_status"] == "PASS" for r in rows
                if r["name"] != CONSOLE_COLORS))


def programs(source, *, additional=False):
    flags = ["--expose-internals", "--no-warnings"]
    if not additional:
        yield "handles/ref", HERE / "fixtures/tty-ref.cjs", flags, [], {}
        for order in ["EO", "OE", "eO", "oE", "EE", "OO", "e", "o"]:
            yield "order/" + order, HERE / "fixtures/tty-order.cjs", flags, [order], {}
    if source is None:
        return
    filename = "tty_additional.json" if additional else "tty_upstream.json"
    pinned = json.loads((HERE / filename).read_text())
    for name, entry in pinned.items():
        spec = entry if additional else {"sha256": entry}
        expected = spec["sha256"]
        script = source / "test/pseudo-tty" / name
        data = script.read_bytes()
        if digest(data) != expected:
            raise ValueError(f"Expected {VERSION} source for {name}")
        if additional and name == "console_colors.js":
            if (digest(script.with_suffix(".out").read_bytes()) != spec["expected_sha256"] or
                    digest((script.parent / "testcfg.py").read_bytes()) != spec["testcfg_sha256"]):
                raise ValueError("Unexpected pinned console color oracle")
        match = re.search(r"^// Flags: (.*)$", data.decode(), re.M)
        options = match[1].split() if match else []
        allowed = [[], flags]
        if additional:
            allowed.append(["--test-isolation=none", "--expose-internals"])
        if options not in allowed:
            raise ValueError(f"Unexpected flags on {name}")
        inputs = {}
        if spec.get("stty"):
            inputs["stty"] = True
        if "stdin_sha256" in spec:
            stream = script.with_suffix(".in").read_bytes()
            if digest(stream) != spec["stdin_sha256"] or len(stream) > 1024:
                raise ValueError(f"Unexpected input for {name}")
            inputs["stdin"] = stream
        if additional:
            variables = {}
            for line in re.findall(r"^// Env: (.*)$", data.decode(), re.M):
                for item in line.split():
                    if not re.fullmatch(r"[A-Z]+_SET_ENV_VAR=[A-Z_]+", item):
                        raise ValueError(f"Unexpected environment on {name}")
                    key, value = item.split("=", 1)
                    variables[key] = value
            if variables:
                inputs["variables"] = variables
        yield "pseudo-tty/" + name, script, options, [], inputs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--node-source", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--additional-only", action="store_true",
                        help="Run the extended PTY manifest, including stty and CLI cases")
    opts = parser.parse_args()
    if opts.additional_only and not opts.node_source:
        parser.error("--additional-only requires --node-source")
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if runtime.samefile(node):
        parser.error("Reference and runtime must be different executables")
    with tempfile.TemporaryDirectory(prefix="node-tty-version-") as work:
        version = subprocess.check_output([node, "--version"], cwd=work, env=environment(work))
    if version.strip().decode() != VERSION:
        parser.error(f"Expected {VERSION}")
    data = {"reference": VERSION, "reference_sha256": digest(node.read_bytes()),
            "runtime_sha256": digest(runtime.read_bytes()), "tests": []}
    tests = list(programs(opts.node_source.resolve() if opts.node_source else None,
                          additional=opts.additional_only))
    for name, script, flags, args, inputs in tests:
        ref = execute(node, script, flags, args, **inputs)
        candidate = execute(runtime, script, flags, args, **inputs)
        wire_status = classify(ref, candidate)
        status = console_colors_status(ref, candidate, script) if name == CONSOLE_COLORS else wire_status
        print(status, name, "(raw wire " + wire_status + ")" if name == CONSOLE_COLORS else "", flush=True)
        data["tests"].append({"name": name, "stdin_sha256": digest(inputs.get("stdin", b"")),
                              "stty": inputs.get("stty", False), "variables": inputs.get("variables", {}),
                              "sha256": digest(script.read_bytes()), "flags": flags,
                              "args": args, "reference": ref, "candidate": candidate, "status": status,
                              "wire_status": wire_status})
    data["summary"] = dict(Counter(t["status"] for t in data["tests"]))
    if opts.out:
        opts.out.write_text(json.dumps(data, indent=2) + "\n")
    if (not additional_summary_ok(data["tests"]) if opts.additional_only else
            data["summary"].get("PASS", 0) != len(tests)):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
