"""Verify the one pinned color-semantic PTY receipt and reject negative controls."""
import argparse
import copy
import json
from pathlib import Path
import shutil
import tempfile

import tty_upstream as oracle


def validate(report, source, node, runtime):
    expected = list(oracle.programs(source, additional=True))
    rows = report["tests"]
    if (not oracle.additional_summary_ok(rows) or
            report["summary"] != {"PASS": 16, oracle.CONSOLE_COLORS_STATUS: 1} or
            report["reference_sha256"] != oracle.digest(node.read_bytes()) or
            report["runtime_sha256"] != oracle.digest(runtime.read_bytes()) or
            [r["name"] for r in rows] != [p[0] for p in expected]):
        raise AssertionError("Incomplete or mismatched additional PTY receipt")
    for row, (name, script, flags, args, inputs) in zip(rows, expected):
        if (row["sha256"] != oracle.digest(script.read_bytes()) or row["flags"] != flags or
                row["args"] != args or row["stdin_sha256"] != oracle.digest(inputs.get("stdin", b"")) or
                row["stty"] != inputs.get("stty", False) or row["variables"] != inputs.get("variables", {})):
            raise AssertionError("Mismatched pinned PTY source/options: " + name)
        ref, cand = row["reference"], row["candidate"]
        if oracle.classify(ref, cand) != row["wire_status"]:
            raise AssertionError("Inconsistent raw wire status: " + name)
        if name != oracle.CONSOLE_COLORS:
            continue
        # This pinned fixture emits only valid UTF-8 and no PID warnings.
        # Recompute both full wire digests from the untouched actual output.
        for result in (ref, cand):
            output = result["output"].encode()
            if (len(output) != result["bytes"] or
                    oracle.digest(output) != result["wire_sha256"] or
                    result["wire_sha256"] != result["normalized_sha256"]):
                raise AssertionError("Truncated or altered console color evidence")
        if oracle.console_colors_status(ref, cand, script) != oracle.CONSOLE_COLORS_STATUS:
            raise AssertionError("Color semantic oracle mismatch")
    return next(r for r in rows if r["name"] == oracle.CONSOLE_COLORS)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--node-source", type=Path, required=True)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    opts = parser.parse_args()
    report = json.loads(opts.receipt.read_text())
    row = validate(report, opts.node_source, opts.node, opts.runtime)
    script = opts.node_source / "test/pseudo-tty/console_colors.js"
    ref, cand = row["reference"], row["candidate"]
    print("PASS complete pinned actual receipt")
    # Exercise the exact classifier using mutated copies of the actual wire,
    # with recomputed digests to ensure failures are semantic, not hash-only.
    def changed(label, change, *, side="candidate"):
        r, c = copy.deepcopy(ref), copy.deepcopy(cand)
        target = r if side == "reference" else c
        target["output"] = change(target["output"])
        raw = target["output"].encode()
        target["bytes"] = len(raw)
        target["wire_sha256"] = target["normalized_sha256"] = oracle.digest(raw)
        if oracle.console_colors_status(r, c, script) == oracle.CONSOLE_COLORS_STATUS:
            raise AssertionError("Accepted invalid " + label)
        print("PASS rejected", label)

    changed("user message", lambda s: s.replace("foobar", "changed", 1))
    changed("user frame", lambda s: s.replace("console_colors.js:14:3", "console_colors.js:15:3", 1))
    changed("green string", lambda s: s.replace("\x1b[32m", "\x1b[31m", 1))
    changed("grey internal frame", lambda s: s.replace("\x1b[90m", "", 1))
    changed("unknown internal module", lambda s: s.replace("node:internal/node.mbt/loader:", "node:internal/unknown:", 1))
    changed("wrong function", lambda s: s.replace("Module._compile", "Module._notCompile", 1))
    changed("nonpositive source line", lambda s: s.replace("loader:" + s.split("loader:", 1)[1].split(":", 1)[0] + ":", "loader:0:", 1))
    changed("missing internal frame", lambda s: "\r\n".join(line for i, line in enumerate(s.split("\r\n")) if i != 7))
    changed("reordered internal frame", lambda s: "\r\n".join(s.split("\r\n")[:7] + [s.split("\r\n")[8], s.split("\r\n")[7]] + s.split("\r\n")[9:]))
    changed("missing CRLF", lambda s: s.replace("\r\n", "\n", 1))
    changed("reference wrong module", lambda s: s.replace("node:internal/modules/cjs/loader:", "node:internal/wrong:", 1), side="reference")
    for name, value in (("exit", -15), ("restored", False), ("skipped", True)):
        broken = copy.deepcopy(cand)
        broken[name] = value
        if oracle.console_colors_status(ref, broken, script) == oracle.CONSOLE_COLORS_STATUS:
            raise AssertionError("Accepted invalid " + name)
        print("PASS rejected", name)
    # The official output contract and harness are pinned separately
    # from the JS input; altered versions are rejected before execution.
    for name in ("console_colors.js", "console_colors.out", "testcfg.py"):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            pseudo = source / "test/pseudo-tty"
            shutil.copytree(opts.node_source / "test/pseudo-tty", pseudo)
            with (pseudo / name).open("ab") as changed_file:
                changed_file.write(b"altered")
            try:
                list(oracle.programs(source, additional=True))
            except ValueError:
                print("PASS rejected pinned input", name)
            else:
                raise AssertionError("Accepted altered pinned input " + name)
    for field, value in (("sha256", "0" * 64), ("wire_status", "PASS"), ("status", "PASS")):
        broken = copy.deepcopy(report)
        target = next(r for r in broken["tests"] if r["name"] == oracle.CONSOLE_COLORS)
        target[field] = value
        try:
            validate(broken, opts.node_source, opts.node, opts.runtime)
        except AssertionError:
            print("PASS rejected receipt", field)
        else:
            raise AssertionError("Accepted invalid receipt " + field)


if __name__ == "__main__":
    main()
