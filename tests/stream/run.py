"""Differential stream tests. Run from any directory after make."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
# The ESM test/common helper probes the host's IPv6 interfaces at import
# time. Allow it to be run independently from network-restricted suites.
WEB_TRANSFER = "test-webstream-structured-clone-no-leftovers.mjs"
REPL_CHILD = ("test-repl-inspect-defaults.js", "test-repl-require-after-write.js")
GC_FIXTURES = {"test-async-hooks-destroy-on-gc.js", "test-async-hooks-prevent-double-destroy.js",
               "resource-gc.cjs", "stream-gc.cjs"}
READLINE_INTERNALS = (
    "test-readline-csi.js",
    "test-readline-interface.js",
    "test-readline-position.js",
    "test-readline-promises-csi.mjs",
    "test-readline-promises-interface.js",
    "test-readline-promises-tab-complete.js",
    "test-readline-tab-complete.js",
)
OFFICIAL = (
    "test-async-hooks-async-await.js",
    "test-async-hooks-asyncresource-constructor.js",
    "test-async-hooks-close-during-destroy.js",
    "test-async-hooks-constructor.js",
    "test-async-hooks-correctly-switch-promise-hook.js",
    "test-async-hooks-destroy-on-gc.js",
    "test-async-hooks-disable-during-promise.js",
    "test-async-hooks-enable-before-promise-resolve.js",
    "test-async-hooks-enable-disable-enable.js",
    "test-async-hooks-enable-disable.js",
    "test-async-hooks-enable-during-promise.js",
    "test-async-hooks-enable-recursive.js",
    "test-async-hooks-prevent-double-destroy.js",
    "test-async-hooks-promise-enable-disable.js",
    "test-async-hooks-promise-triggerid.js",
    "test-async-hooks-promise.js",
    "test-async-hooks-recursive-stack-runInAsyncScope.js",
    "test-async-hooks-run-in-async-scope-caught-exception.js",
    "test-async-hooks-run-in-async-scope-this-arg.js",
    "test-async-hooks-top-level-clearimmediate.js",
    "test-async-local-storage-bind.js",
    "test-async-local-storage-contexts.js",
    "test-async-local-storage-deep-stack.js",
    "test-async-local-storage-enter-with.js",
    "test-async-local-storage-exit-does-not-leak.js",
    "test-async-local-storage-isolation.js",
    "test-async-local-storage-run-scope.js",
    "test-async-local-storage-snapshot.js",
    "test-console-assign-undefined.js",
    "test-console-async-write-error.js",
    "test-console-clear.js",
    "test-console-count.js",
    "test-console-diagnostics-channels.js",
    "test-console-group.js",
    "test-console-instance.js",
    "test-console-issue-43095.js",
    "test-console-log-stdio-broken-dest.js",
    "test-console-log-throw-primitive.js",
    "test-console-methods.js",
    "test-console-not-call-toString.js",
    "test-console-self-assign.js",
    "test-console-stdio-setters.js",
    "test-console-sync-write-error.js",
    "test-console-table.js",
    "test-console-tty-colors-per-stream.js",
    "test-console-tty-colors.js",
    "test-domain-add-remove.js",
    "test-domain-bind-timeout.js",
    "test-domain-ee-error-listener.js",
    "test-domain-ee-implicit.js",
    "test-domain-ee.js",
    "test-domain-emit-error-handler-stack.js",
    "test-domain-enter-exit.js",
    "test-domain-implicit-binding.js",
    "test-domain-intercept.js",
    "test-domain-nested.js",
    "test-domain-nexttick.js",
    "test-domain-promise.js",
    "test-domain-run.js",
    "test-domain-safe-exit.js",
    "test-domain-stack.js",
    "test-domain-thrown-error-handler-stack.js",
    "test-domain-timer.js",
    "test-domain-timers-uncaught-exception.js",
    "test-domain-timers.js",
    "test-domain-top-level-error-handler-clears-stack.js",
    "test-domain-vm-promise-isolation.js",
    "test-event-capture-rejections.js",
    "test-event-emitter-add-listeners.js",
    "test-event-emitter-check-listener-leaks.js",
    "test-event-emitter-emit-context.js",
    "test-event-emitter-error-monitor.js",
    "test-event-emitter-errors.js",
    "test-event-emitter-get-max-listeners.js",
    "test-event-emitter-invalid-listener.js",
    "test-event-emitter-listener-count.js",
    "test-event-emitter-listeners-side-effects.js",
    "test-event-emitter-listeners.js",
    "test-event-emitter-max-listeners.js",
    "test-event-emitter-method-names.js",
    "test-event-emitter-modify-in-emit.js",
    "test-event-emitter-no-error-provided-to-error-event.js",
    "test-event-emitter-num-args.js",
    "test-event-emitter-once.js",
    "test-event-emitter-prepend.js",
    "test-event-emitter-remove-all-listeners.js",
    "test-event-emitter-remove-listeners.js",
    "test-event-emitter-set-max-listeners-side-effects.js",
    "test-event-emitter-special-event-names.js",
    "test-event-emitter-subclass.js",
    "test-event-emitter-symbols.js",
    "test-event-target.js",
    "test-eventemitter-asyncresource.js",
    "test-events-getmaxlisteners.js",
    "test-events-list.js",
    "test-events-listener-count-with-listener.js",
    "test-events-once.js",
    "test-events-uncaught-exception-stack.js",
    "test-eventtarget-custom-inspect-does-not-throw.js",
    "test-eventtarget-once-twice.js",
    *READLINE_INTERNALS,
    "test-readline-async-iterators-backpressure.js",
    "test-readline-async-iterators-destroy.js",
    "test-readline-async-iterators.js",
    "test-readline-carriage-return-between-chunks.js",
    "test-readline-emit-keypress-events.js",
    "test-readline-input-onerror.js",
    "test-readline-interface-escapecodetimeout.js",
    "test-readline-interface-no-trailing-newline.js",
    "test-readline-interface-recursive-writes.js",
    "test-readline-keys.js",
    "test-readline-line-separators.js",
    "test-readline-reopen.js",
    "test-readline-set-raw-mode.js",
    "test-readline-undefined-columns.js",
    "test-readline.js",
    "test-repl-completion-on-getters-disabled.js",
    "test-repl-context.js",
    "test-repl-custom-eval.js",
    "test-repl-definecommand.js",
    "test-repl-domain.js",
    "test-repl-editor.js",
    "test-repl-empty.js",
    "test-repl-end-emits-exit.js",
    "test-repl-eval-error-after-close.js",
    "test-repl-function-definition-edge-case.js",
    "test-repl-history-dedup-multiline.js",
    "test-repl-let-process.js",
    "test-repl-load-multiline-no-trailing-newline.js",
    "test-repl-load-multiline.js",
    "test-repl-multiline.js",
    "test-repl-multiple-instances-async-error.js",
    "test-repl-no-terminal.js",
    "test-repl-null-thrown.js",
    "test-repl-null.js",
    "test-repl-recoverable.js",
    "test-repl-require-cache.js",
    "test-repl-reset-event.js",
    "test-repl-save-load-invalid-save.js",
    "test-repl-save-load-load-dir.js",
    "test-repl-save-load-load-non-existent.js",
    "test-repl-save-load-load-without-name.js",
    "test-repl-save-load-save-without-name.js",
    "test-repl-tab-complete-computed-props.js",
    "test-repl-tab-complete-crash.js",
    "test-repl-tab-complete-custom-completer.js",
    "test-repl-tab-complete-no-warn.js",
    "test-repl-tab-complete-nosideeffects.js",
    "test-repl-tab-complete-on-editor-mode.js",
    "test-repl-tab-complete-unary-expressions.js",
    "test-repl-throw-null-or-undefined.js",
    "test-repl-uncaught-exception-after-input-ended.js",
    "test-repl-underscore.js",
    "test-stream-auto-destroy.js",
    "test-stream-await-drain-writers-in-synchronously-recursion-write.js",
    "test-stream-backpressure.js",
    "test-stream-big-packet.js",
    "test-stream-big-push.js",
    "test-stream-catch-rejections.js",
    "test-stream-compose.js",
    "test-stream-construct.js",
    "test-stream-decoder-objectmode.js",
    "test-stream-destroy-event-order.js",
    "test-stream-drop-take.js",
    "test-stream-duplex-destroy.js",
    "test-stream-duplex-end.js",
    "test-stream-duplex-from.js",
    "test-stream-duplex-props.js",
    "test-stream-duplex-readable-end.js",
    "test-stream-duplex-readable-writable.js",
    "test-stream-duplex-writable-finished.js",
    "test-stream-duplex.js",
    "test-stream-duplexpair.js",
    "test-stream-end-of-streams.js",
    "test-stream-end-paused.js",
    "test-stream-err-multiple-callback-construction.js",
    "test-stream-error-once.js",
    "test-stream-event-names.js",
    "test-stream-events-prepend.js",
    "test-stream-filter.js",
    "test-stream-forEach.js",
    "test-stream-inheritance.js",
    "test-stream-ispaused.js",
    "test-stream-map.js",
    "test-stream-objectmode-undefined.js",
    "test-stream-once-readable-pipe.js",
    "test-stream-passthrough-drain.js",
    "test-stream-pipe-after-end.js",
    "test-stream-pipe-await-drain-manual-resume.js",
    "test-stream-pipe-await-drain-push-while-write.js",
    "test-stream-pipe-await-drain.js",
    "test-stream-pipe-cleanup-pause.js",
    "test-stream-pipe-cleanup.js",
    "test-stream-pipe-deadlock.js",
    "test-stream-pipe-error-handling.js",
    "test-stream-pipe-error-unhandled.js",
    "test-stream-pipe-event.js",
    "test-stream-pipe-flow-after-unpipe.js",
    "test-stream-pipe-flow.js",
    "test-stream-pipe-manual-resume.js",
    "test-stream-pipe-multiple-destinations-error.js",
    "test-stream-pipe-multiple-pipes.js",
    "test-stream-pipe-needDrain.js",
    "test-stream-pipe-objectmode-to-non-objectmode.js",
    "test-stream-pipe-same-destination-twice.js",
    "test-stream-pipe-unpipe-streams.js",
    "test-stream-pipe-without-listenerCount.js",
    "test-stream-pipeline-async-iterator.js",
    "test-stream-pipeline-duplex.js",
    "test-stream-pipeline-listeners.js",
    "test-stream-pipeline-queued-end-in-destroy.js",
    "test-stream-pipeline-uncaught.js",
    "test-stream-pipeline-with-empty-string.js",
    "test-stream-push-order.js",
    "test-stream-push-strings.js",
    "test-stream-readable-aborted.js",
    "test-stream-readable-add-chunk-during-data.js",
    "test-stream-readable-async-iter-half-open-duplex.js",
    "test-stream-readable-compose.js",
    "test-stream-readable-constructor-set-methods.js",
    "test-stream-readable-data.js",
    "test-stream-readable-default-encoding.js",
    "test-stream-readable-destroy.js",
    "test-stream-readable-didRead.js",
    "test-stream-readable-dispose.js",
    "test-stream-readable-emit-readable-short-stream.js",
    "test-stream-readable-emittedReadable.js",
    "test-stream-readable-end-destroyed.js",
    "test-stream-readable-ended.js",
    "test-stream-readable-error-end.js",
    "test-stream-readable-event.js",
    "test-stream-readable-flow-recursion.js",
    "test-stream-readable-from-web-termination.js",
    "test-stream-readable-hwm-0-async.js",
    "test-stream-readable-hwm-0-no-flow-data.js",
    "test-stream-readable-hwm-0.js",
    "test-stream-readable-infinite-read.js",
    "test-stream-readable-invalid-chunk.js",
    "test-stream-readable-needReadable.js",
    "test-stream-readable-next-no-null.js",
    "test-stream-readable-no-unneeded-readable.js",
    "test-stream-readable-object-multi-push-async.js",
    "test-stream-readable-pause-and-resume.js",
    "test-stream-readable-readable-one.js",
    "test-stream-readable-readable-then-resume.js",
    "test-stream-readable-readable.js",
    "test-stream-readable-reading-readingMore.js",
    "test-stream-readable-resume-hwm.js",
    "test-stream-readable-resumeScheduled.js",
    "test-stream-readable-setEncoding-existing-buffers.js",
    "test-stream-readable-setEncoding-null.js",
    "test-stream-readable-strategy-option.js",
    "test-stream-readable-to-web-byob.js",
    "test-stream-readable-to-web-termination-byob.js",
    "test-stream-readable-to-web-termination.js",
    "test-stream-readable-unobserved-eof-readable.js",
    "test-stream-readable-unshift.js",
    "test-stream-readable-with-unimplemented-_read.js",
    "test-stream-readableListening-state.js",
    "test-stream-reduce.js",
    "test-stream-set-default-hwm.js",
    "test-stream-toArray.js",
    "test-stream-transform-callback-twice.js",
    "test-stream-transform-constructor-set-methods.js",
    "test-stream-transform-destroy.js",
    "test-stream-transform-final-sync.js",
    "test-stream-transform-final.js",
    "test-stream-transform-flush-data.js",
    "test-stream-transform-hwm0.js",
    "test-stream-transform-objectmode-falsey-value.js",
    "test-stream-transform-split-highwatermark.js",
    "test-stream-transform-split-objectmode.js",
    "test-stream-typedarray.js",
    "test-stream-uint8array.js",
    "test-stream-unpipe-event.js",
    "test-stream-unshift-empty-chunk.js",
    "test-stream-unshift-read-race.js",
    "test-stream-writable-aborted.js",
    "test-stream-writable-change-default-encoding.js",
    "test-stream-writable-clear-buffer.js",
    "test-stream-writable-constructor-set-methods.js",
    "test-stream-writable-decoded-encoding.js",
    "test-stream-writable-destroy.js",
    "test-stream-writable-end-cb-error.js",
    "test-stream-writable-end-cb-uncaught.js",
    "test-stream-writable-end-multiple.js",
    "test-stream-writable-ended-state.js",
    "test-stream-writable-final-async.js",
    "test-stream-writable-final-destroy.js",
    "test-stream-writable-final-throw.js",
    "test-stream-writable-finish-destroyed.js",
    "test-stream-writable-finished-state.js",
    "test-stream-writable-finished.js",
    "test-stream-writable-invalid-chunk.js",
    "test-stream-writable-needdrain-state.js",
    "test-stream-writable-null.js",
    "test-stream-writable-properties.js",
    "test-stream-writable-samecb-singletick.js",
    "test-stream-writable-writable.js",
    "test-stream-writable-write-cb-error.js",
    "test-stream-writable-write-cb-twice.js",
    "test-stream-writable-write-error.js",
    "test-stream-writable-write-writev-finish.js",
    "test-stream-writableState-ending.js",
    "test-stream-writableState-uncorked-bufferedRequestCount.js",
    "test-stream-write-destroy.js",
    "test-stream-write-drain.js",
    "test-stream-write-final.js",
    "test-stream-writev.js",
    "test-stream2-base64-single-char-read-end.js",
    "test-stream2-basic.js",
    "test-stream2-compatibility.js",
    "test-stream2-decode-partial.js",
    "test-stream2-finish-pipe-error.js",
    "test-stream2-finish-pipe.js",
    "test-stream2-large-read-stall.js",
    "test-stream2-objects.js",
    "test-stream2-pipe-error-handling.js",
    "test-stream2-pipe-error-once-listener.js",
    "test-stream2-push.js",
    "test-stream2-read-correct-num-bytes-in-utf8.js",
    "test-stream2-read-sync-stack.js",
    "test-stream2-readable-empty-buffer-no-eof.js",
    "test-stream2-readable-legacy-drain.js",
    "test-stream2-readable-non-empty-end.js",
    "test-stream2-readable-wrap-destroy.js",
    "test-stream2-readable-wrap-empty.js",
    "test-stream2-readable-wrap-error.js",
    "test-stream2-readable-wrap-proxy-methods.js",
    "test-stream2-readable-wrap.js",
    "test-stream2-set-encoding.js",
    "test-stream2-transform.js",
    "test-stream2-unpipe-drain.js",
    "test-stream2-unpipe-leak.js",
    "test-stream2-writable.js",
    "test-stream3-cork-end.js",
    "test-stream3-cork-uncork.js",
    "test-stream3-pause-then-read.js",
    "test-stream3-pipeline-async-iterator.js",
    "test-streams-highwatermark.js",
    "test-timers-dispose.js",
    "test-vm-source-map-url.js",
    "test-webstreams-abort-controller.js",
    "test-webstreams-adapters-writable-buffer-sources.js",
    "test-webstreams-clone-unref.js",
    "test-webstreams-compose.js",
    "test-webstreams-compression-bad-chunks.js",
    "test-webstreams-compression-buffer-source.js",
    "test-webstreams-decompression-reject-trailing.js",
    "test-webstreams-duplex-fromweb-writev-unhandled-rejection.js",
    "test-webstreams-finished.js",
    "test-webstreams-pipeto-writer-released-race.js",
    "test-webstreams-queue-wraparound.js",
    "test-webstreams-writer-closed-abort-pending.js",
)


def run(cmd, cwd, *, official=False, stdin=""):
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TZ": "UTC"}
    if official:
        env["NODE_TEST_DIR"] = str(cwd)
        if Path(cmd[-1]).name.startswith("test-repl-"):
            # A spawned interactive child must not use the account history.
            env["NODE_REPL_HISTORY"] = ""
    try:
        result = subprocess.run(
            [str(p) for p in cmd], cwd=cwd, timeout=10, check=False,
            env=env,
            input=stdin.encode(), capture_output=True,
        )
    except subprocess.TimeoutExpired as exc:
        return {
            "command": list(map(str, cmd)), "status": "TIMEOUT", "code": None,
            "stdout": (exc.stdout or b"").decode(errors="replace"),
            "stderr": (exc.stderr or b"").decode(errors="replace"),
        }
    return {
        "command": result.args, "code": result.returncode,
        "stdout": result.stdout.decode(errors="replace"),
        "stderr": result.stderr.decode(errors="replace"),
        "status": ("CRASH" if result.returncode < 0 else
                   "FAIL" if result.returncode else "PASS"),
    }


def fixture_run(executable, fixture, official, stdin, extra_flags=()):
    # Use a fresh scratch directory for each process. Capture persistent
    # effects in addition to the event ordering printed by the test.
    with tempfile.TemporaryDirectory(prefix="node-mbt-stream-") as work:
        flags = ["--expose_gc"] if fixture.name in GC_FIXTURES else []
        if fixture.name in ("web-stream-transfer-hooks.cjs", "web-stream-post.cjs"):
            flags = ["--expose-internals", "--no-warnings"]
        if fixture.name in READLINE_INTERNALS:
            flags = ["--expose-internals"]
        if fixture.name == "test-events-once.js":
            flags = ["--no-warnings"]
        result = run([executable, *flags, *extra_flags, fixture], work, official=official, stdin=stdin)
        files = {}
        for path in sorted(Path(work).rglob("*")):
            name = path.relative_to(work).as_posix()
            if path.is_symlink():
                files[name] = {"type": "symlink"}
            elif path.is_file():
                files[name] = {"type": "file", "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
            else:
                files[name] = {"type": "directory" if path.is_dir() else "other"}
        result["files"] = files
        return result


def comparison(result):
    # Keep the original bytes as text in the report. PIDs change on every run.
    stderr = re.sub(r"(?m)^\(node:\d+\)(?= (?:\[|MaxListenersExceededWarning:))",
                    "(node:<pid>)", result["stderr"])
    stdout = re.sub(r"(?m)^(\s*✔ .+) \(\d+(?:\.\d+)?ms\)$", r"\1 (<time>ms)", result["stdout"])
    stdout = re.sub(r"(?m)^ℹ duration_ms \d+(?:\.\d+)?$", "ℹ duration_ms <time>", stdout)
    return result["code"], stdout, stderr, result["files"]


def helper_failed(stderr):
    """A missing dependency required directly by test/common is not an assertion."""
    if "Require stack:" not in stderr:
        return False
    first = stderr.partition("Require stack:")[2].strip().splitlines()
    return bool(first and "/test/common/" in first[0])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default=os.environ.get("NODE26", "node"))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--output", "--out", type=Path)
    parser.add_argument("--suite", action="append", choices=("stream", "readline", "async_hooks", "repl", "console", "domain"),
                        help="Repeat to run multiple suites. Default: stream.")
    parser.add_argument("--node-source", type=Path,
                        help="Also run unmodified tests from a v26.15.0 source tree")
    groups = parser.add_mutually_exclusive_group()
    groups.add_argument("--repl-child-only", action="store_true",
                        help="Run the unmodified interactive child tests (requires --node-source)")
    groups.add_argument("--web-transfer-only", action="store_true",
                        help="Run the unmodified ESM stream transfer test (requires --node-source)")
    args = parser.parse_args()
    if len(OFFICIAL) != len(set(OFFICIAL)):
        parser.error("Duplicate upstream test name")
    node = shutil.which(args.node)
    runtime = args.runtime.resolve()
    if not node or not runtime.is_file():
        parser.error("Pass --node /path/to/node and --runtime /path/to/node-mbt")
    if (args.web_transfer_only or args.repl_child_only) and not args.node_source:
        parser.error("Official test groups require --node-source")
    if runtime.samefile(node):
        parser.error("Reference and runtime must be distinct executables")
    version = run([node, "--version"], HERE)
    if version["stdout"].strip() != "v26.15.0":
        parser.error("Reference must be v26.15.0. Pass --node or set NODE26.")
    report = {
        "reference": version, "runtime": str(runtime), "mode": "native",
        "runtime_sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
        "normalizations": [
            "stderr only: replace the variable PID in a (node:PID) [warning code] prefix.",
            "stdout only: replace node:test pass and summary durations in milliseconds.",
        ],
        "tests": [],
    }
    suites = args.suite or ["stream"]
    scripts = sorted(path for suite in suites for suffix in ("*.cjs", "*.mjs")
                     for path in (HERE.parent / suite).glob(suffix))
    if args.node_source:
        source = args.node_source.resolve() / "test" / "parallel"
        if args.web_transfer_only:
            scripts = [source / WEB_TRANSFER]
        elif args.repl_child_only:
            scripts = [source / name for name in REPL_CHILD]
        else:
            scripts.extend(source / name for name in OFFICIAL)
    for fixture in scripts:
        official = fixture.name in OFFICIAL or fixture.name == WEB_TRANSFER or fixture.name in REPL_CHILD
        if not fixture.is_file():
            parser.error(f"Missing test {fixture}")
        data = fixture.with_suffix(".stdin")
        stdin = data.read_bytes().decode() if data.is_file() else ""
        expected = fixture_run(node, fixture, official, stdin)
        actual = fixture_run(runtime, fixture, official, stdin)
        if expected["status"] != "PASS":
            status = "REFERENCE_FAIL"
        elif official and "1..0 # Skipped:" in expected["stdout"]:
            status = "REFERENCE_SKIP"
        elif official and actual["status"] == "FAIL" and helper_failed(actual["stderr"]):
            status = "HELPER_FAIL"
        elif actual["status"] != "PASS":
            status = actual["status"]
        elif comparison(expected) != comparison(actual):
            status = "DIFF"
        else:
            status = "PASS"
        report["tests"].append({"name": fixture.name, "status": status,
                                "suite": "node-v26.15.0" if official else fixture.parent.name,
                                "stdin": stdin,
                                "sha256": hashlib.sha256(fixture.read_bytes()).hexdigest(),
                                "reference": expected, "runtime": actual})
        print(f"{status:14} {fixture.name}", flush=True)
        if status != "PASS":
            print("reference", expected)
            print("runtime  ", actual)
    report["runtime_sha256_after"] = hashlib.sha256(runtime.read_bytes()).hexdigest()
    changed = report["runtime_sha256"] != report["runtime_sha256_after"]
    if changed:
        print("RUNTIME_CHANGED: rerun against a single build", file=sys.stderr)
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return int(changed or any(t["status"] != "PASS" for t in report["tests"]))


if __name__ == "__main__":
    sys.exit(main())
