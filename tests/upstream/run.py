"""Execute complete files from a checksum-pinned Node source archive."""
import argparse
import errno
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import tty

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
VERSION = "v26.15.0"
COMMIT = "d818f1a89471e73fe9d139b743784b7a9d24224c"
ARCHIVE = "node-" + VERSION + ".tar.xz"
SHA = "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b"
# These are upstream files, including the test harness. No rewriting, preload,
# environment flag for skipping checks, or substitutions in the tested code.
FIXTURES = {
    "test-runner/extraneous_set_immediate_async.mjs",
    "test-runner/extraneous_set_timeout_async.mjs",
    "test-runner/async-error-in-test-hook.mjs",
    "test-runner/syntax-error-test.mjs",
    "test-runner/error-reporter-fail-fast/a.mjs", "test-runner/error-reporter-fail-fast/b.mjs",
    "test-runner/execution-ordered-bypass/fast-fail.mjs",
    "test-runner/execution-ordered-bypass/slow.mjs",
    "test-runner/concurrency/a.mjs", "test-runner/concurrency/b.mjs",
    "test-runner/coverage/stdin.test.js", "test-runner/index.js",
    "test-runner/entry-file/a.test.mjs", "test-runner/entry-file/b.test.mjs",
    "test-runner/entry-file/helper.mjs", "test-runner/root-duration.mjs",
    "test-runner/mock-nm-dual-pkg.js", "test-runner/todo-suite-failing-hook.mjs",
    "test-runner/node_modules/dual-pkg-with-exports/index.js",
    "test-runner/node_modules/dual-pkg-with-exports/index.cjs",
    "test-runner/node_modules/dual-pkg-with-exports/package.json",
    "test-runner/mock-nm.js", "test-runner/rerun.js", "test-runner/rerun-todo.js", "test-runner/rerun-duration.js",
    "test-runner/rerun-shared-helper-swallows-failure.mjs",
    "source-map/disk-relative-path.js", "source-map/disk.map", "source-map/disk-index.map",
    "source-map/typescript-throw.js", "source-map/typescript-throw.js.map",
    "source-map/get-call-sites-mapped.js", "source-map/get-call-sites-mapped.map",
    "source-map/get-call-sites-function-name-mapped.js", "source-map/get-call-sites-function-name-mapped.map",
    "snapshot/typescript.js", "test-runner/test-runner-global-hooks.mjs",
    "repl-load-multiline.js", "repl-load-multiline-no-trailing-newline.js",
    "value.cjs", "es-modules/message.mjs", "node_modules/bar.js", "simple.wasm", "shared-memory.wasm",
    "child-process-spawn-node.js", "child-process-echo-options.js", "child-process-message-and-exit.js",
    "GH-1899-output.js", "exit.js", "child_process_should_emit_error.js", "echo.js", "print-chars.js",
    "cycles/root.js", "cycles/folder/foo.js", "nested-index/one/index.js", "printA.js",
    "test-fs-readfile-error.js", "keys/Makefile", "keys/ec_p256_private.pem", "readfile_pipe_test.txt",
    "empty.txt", "x.txt", "loop.js", "baz.js", "a.js", "path-resolve.js",
    "mime-whatwg.js", "mime-whatwg-generated.js", "url-tests-additional.js",
    "url-searchparams.js", "url-setter-tests-additional.js", "wpt/url/resources/urltestdata.json",
    "wpt/url/resources/urltestdata-javascript-only.json", "wpt/url/resources/setters_tests.json",
    "worker-data.cjs", "worker-data.mjs", "pseudo-multimember-gzip.z",
    "pseudo-multimember-gzip.gz", "person.jpg", "sample.png",
    "crypto/hmac.js", "crypto/aes_cbc.js", "crypto/aes_ctr.js", "crypto/aes_gcm.js", "crypto/aes_ocb.js",
    "person.jpg.gz", "person.jpg.br", "person.jpg.zst",
    "dotenv/valid.env", "pss-vectors.json",
    "test-nodetiming-uvmetricsinfo.js", "worker-script.mjs", "worker-script.ts", "syntax/bad_syntax.js",
    "es-modules/import-process-exit.mjs", "es-modules/process-exit.mjs",
    "es-modules/tla/terminate-worker.mjs", "es-modules/tla/terminate-worker-tla.mjs",
    "elipses.txt", "assert-first-line.js", "assert-long-line.js",
    "test-runner/test-id-fixture.js", "test-runner/mock-timers-with-timeout.js",
    "test-runner/diagnostics-channel-bindstore-end.js",
    "test-runner/diagnostics-channel-error-test.js", "test-runner/throws-after-test.mjs",
    "test-runner/filtered-suite-async-build.mjs", "test-runner/tagged.js", "empty.js",
    "test-runner/throws_sync_and_async.js", "test-runner/log-events/basic.mjs",
    "test-runner/reporters.js", "test-runner/default-behavior/index.test.js",
    "test-runner/custom_reporters/custom.mjs", "test-runner/custom_reporters/custom.js",
    "test-runner/custom_reporters/custom.cjs", "test-runner/custom_reporters/throwing.js",
    "test-runner/custom_reporters/throwing-async.js",
    "test-runner/node_modules/reporter-cjs/package.json", "test-runner/node_modules/reporter-cjs/index.js",
    "test-runner/node_modules/reporter-esm/package.json", "test-runner/node_modules/reporter-esm/index.mjs",
}


def sha(file):
    h = hashlib.sha256()
    with file.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


SERIAL_DIRS = {"sequential", "pummel"}


def source_path(name, spec):
    directory = spec.get("directory", "parallel")
    # Directories can contain different tests with the same basename.
    # Preserve all existing identifiers and qualify serial test IDs.
    leaf = Path(name).name
    expected = f"{directory}/{leaf}" if directory in SERIAL_DIRS else leaf
    if (directory not in {"parallel", "module-hooks", "es-module", "async-hooks", *SERIAL_DIRS}
            or not leaf or leaf in {".", ".."} or name != expected):
        raise ValueError(f"Unreviewed source location: {directory}/{name}")
    return f"{directory}/{leaf}"


# Test helpers are source files, not separately executed cases.
ASYNC_HOOKS_HELPERS = {
    "async-hooks/verify-graph.js": "a5a95b1c97d9922a40a21a5883bce2086acea767450f835113198c26eccec6bb",
    "async-hooks/init-hooks.js": "40dd54924376cd1c42543c05ef428aaea5c9ae452c9b9ee34e1351b2ea41c8db",
    "async-hooks/hook-checks.js": "c2f78b9bfca5ce7e089e11ac6fa2f7553188b1dec54daae608df0466b3ce3b31"
}


def prepare(archive, destination, tests):
    if sha(archive) != SHA:
        raise ValueError(f"Use the unmodified nodejs.org/dist/{VERSION}/{ARCHIVE}")
    wanted = {source_path(key, spec) for key, spec in tests.items()} | {"fixtures/" + key for key in FIXTURES}
    helpers = dict(ASYNC_HOOKS_HELPERS) if any(
        spec.get("directory") == "async-hooks" for spec in tests.values()) else {}
    if "test-buffer-constructor-node-modules.js" in tests:
        helpers.update({
            "fixtures/warning_node_modules/new-buffer-cjs.js":
                "68aab0b56ba57a299ff97715971c3364593f6975d58681317ac1ac6c1c680b0b",
            "fixtures/warning_node_modules/new-buffer-esm.mjs":
                "0e821a73de3d3bc99c43969daefa1673403278e5135f5755f9d922145000876a",
            "fixtures/warning_node_modules/node_modules/new-buffer-cjs/index.js":
                "51552f8b3d9a4f47831593b58c3e0efe299999c099261a4db939858f520774d7",
            "fixtures/warning_node_modules/node_modules/new-buffer-cjs/package.json":
                "c34aa923d87db51a345c4a34632c7553410f9fa9ba6a5cdda870f5c2d1996d2c",
            "fixtures/warning_node_modules/node_modules/new-buffer-esm/index.js":
                "3aba67a89107dc895c71ca37fb24cb6aa1429f35ab92559675770c7120bb567c",
            "fixtures/warning_node_modules/node_modules/new-buffer-esm/package.json":
                "7e7e6fdd5d0ecf21d3559bf8e9ba6f1aebfcb3cf44755fbb67e3d3a62b97ef87",
        })
    if any(name.startswith("test-webworker-") or name == "test-worker-spec-differences.js" for name in tests):
        helpers.update({
            "fixtures/web-worker/classic.mjs": "68874a3b5f01261226279f3876a27679ddff589cb1b2d461d1e735112fcc4fdc",
            "fixtures/web-worker/close.js": "39ee68707c66b481ebf8f14f98e2cddbe800b7a96c0afb46b3cd5e66f9666edf",
            "fixtures/web-worker/echo.js": "f2228c5c8731c7c09c2d384c02e8d27e356c1d26af3d9517c0edb662d601c9b7",
            "fixtures/web-worker/import-scheme.js": "1e60b7c9e1ab766061054608a97e63f4435fb819457ba935e37ef123e2fe2243",
            "fixtures/web-worker/module-dependency.mjs": "1e9b5c9910fe722ab2686f251dabb0faa442a7a997ac38d20366fbdf688e744b",
            "fixtures/web-worker/module.cjs": "77ba366e1d2d0795b9b46874b1f22178399c5cf1d49a2452365a794241995896",
            "fixtures/web-worker/no-events.js": "21fdf675df5d915556309a61f138f7a0a3f216d5f82927e78e845e6ec8f8a152",
            "fixtures/web-worker/relative.js": "cb50eee4a0a9679502a757bfc39523988733f2d960c00f502d0da89ef9fec54d",
            "fixtures/web-worker/typescript/dependency.ts": "f4ce5df2e0467218f5a3a348ee2319944a53477d3c717dc0d667eaee23977af8",
            "fixtures/web-worker/typescript/entry.ts": "a937f5a9d19f4eb370fca107e9015c3c8ec01f564140edbc08dab94d4fd07ee7",
            "fixtures/web-worker/typescript/module.ts": "d053385cb21cf2b51d2b25bd3d5595dca509c6198d2c442451d606bb9787602d",
        })
    if any(spec.get("directory") in ("module-hooks", "es-module") or
           name.startswith(("test-module-", "test-require-")) or name in {
               "test-webworker-conditions.js", "test-common-wpt-webworker-error.js",
               "test-package-map-cli.js", "test-data-url.js",
           } for name, spec in tests.items()):
        helpers.update(json.loads((HERE / "loader-fixtures.json").read_text()))
    elif "test-stream-preprocess.js" in tests:
        # This stream fixture also uses the loader's UTF-8 input pair
        # when the test is run on its own or in a stream-only selection.
        fixtures = json.loads((HERE / "loader-fixtures.json").read_text())
        for path in ("fixtures/file-to-read-with-bom.txt", "fixtures/file-to-read-without-bom.txt"):
            helpers[path] = fixtures[path]
    if "test-whatwg-encoding-singlebyte.mjs" in tests:
        helpers.update(json.loads((HERE / "encoding-fixtures.json").read_text()))
    if "test-worker-node-options.js" in tests:
        helpers["fixtures/spawn-worker-with-copied-env.js"] = (
            "d136082c8554385b26ca5f9841e4304d169c6efe8e438b67e8214cf29fc1f090")
        helpers["fixtures/spawn-worker-with-trace-exit.js"] = (
            "00db132cfd9e6adad0c91db077a9017daa8f707f2cf3de6f298fc878e1ece300")
    if "test-trace-exit-stack-limit.js" in tests:
        helpers["fixtures/deep-exit.js"] = (
            "1975bd0fba1392788b8dae8485cae126927e633830f57ac31f23814d258459b4")
    if "test-dotenv.js" in tests:
        helpers["fixtures/dotenv/valid.env"] = (
            "2630934c3515ecf460aa2cec305630f6fce0666f14de661c51ac3bd602882ce8")
    if "test-crypto-authenticated.js" in tests:
        helpers["fixtures/aead-vectors.js"] = "336456ce59114a8648725577bf4980535d3f4bd8c7d467f3efa6e3772f3cd3ec"
    if "sequential/test-fs-stat-sync-overflow.js" in tests:
        helpers["fixtures/test-fs-stat-sync-overflow.js"] = (
            "0b2a5a155db5f2bbcb236a28e12d51ecdbe99267bed024b1b1b208d20df4d364")
    if "sequential/test-stream2-fs.js" in tests:
        helpers["fixtures/x1024.txt"] = "49abd65bbf7f7e40c7055093ed2e3fd75f2f602f2c5fcf955c213e3135eb03f7"
    if {"test-process-redirect-warnings.js", "test-process-redirect-warnings-env.js"} & set(tests):
        helpers["fixtures/warnings.js"] = "d478a4547ea6444ad42a5c0840794a46d85cdbd7b107daafcf0d99da398c3358"
    if "test-process-uncaught-exception-monitor.js" in tests:
        helpers["fixtures/uncaught-exceptions/uncaught-monitor1.js"] = (
            "960fb6c04d38748eacb38fe1ab56d91e184711d0ff9b3810d5294b970d42e459")
        helpers["fixtures/uncaught-exceptions/uncaught-monitor2.js"] = (
            "c2824102229e8ffafe874ffc07ae99f3c498e0b9cf7ebdc02702adae675f22bd")
    if "test-process-warnings.mjs" in tests:
        helpers["fixtures/disable-warning.js"] = "e497ee4773d30a1e37222e2658f032dca0e8fbc21e59f507550eca01c78e1e16"
        helpers["fixtures/disable-warning-worker.js"] = (
            "93e0b4d9045a975be768525c8bec88b94b9ab346ff32b4080a3706d0eac9c982")
    if "test-sqlite-backup.mjs" in tests:
        helpers["fixtures/sqlite/backup-last-request.mjs"] = (
            "1b98f6bdc83d817804163805a11800edb99c5ffd0809d5f7df8f2b27eccd77a4")
    if "test-sqlite-session.js" in tests:
        helpers["sqlite/next-db.js"] = (
            "419a7992077a5ab76361bcfb707903cf712ea9deb08e06b38a615548c0d8ed06")
        helpers["sqlite/worker.js"] = (
            "ff5845f7997261400f6fb7fd78978e6f2afe984dcdfd3f13471933d83f9ea5ca")
    wanted.update(helpers)
    hashes = {}
    prefix = f"node-{VERSION}/test/"
    with tarfile.open(archive, "r|xz") as tar:
        for item in tar:
            if not item.isfile() or not item.name.startswith(prefix):
                continue
            suffix = item.name[len(prefix):]
            support = suffix.startswith("common/") and suffix.endswith((".js", ".mjs", ".cjs", ".json"))
            support |= suffix.startswith(("fixtures/module-mocking/", "fixtures/module-hooks/", "fixtures/es-modules/custom-condition/", "fixtures/GH-7131/")) \
                       and suffix.endswith((".js", ".mjs", ".cjs", ".json", ".ts", ".mts", ".cts"))
            support |= suffix.startswith(("fixtures/test-runner/global-setup-teardown/",
                                          "fixtures/test-runner/worker-id/", "fixtures/test-runner/shards/",
                                          "fixtures/test-runner/randomize/")) and suffix.endswith(
                                              (".js", ".mjs", ".cjs", ".ts"))
            support |= suffix.startswith("fixtures/typescript/") and suffix.endswith(
                (".js", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".tsx", ".json"))
            support |= suffix.startswith("fixtures/copy/") and suffix.endswith((".js", ".json", ".md"))
            support |= suffix.startswith(("fixtures/test-runner/no-isolation/", "fixtures/test-runner/plan/")) \
                       and suffix.endswith((".js", ".mjs", ".cjs"))
            support |= suffix.startswith("fixtures/test-runner/snapshots/") and suffix.endswith(
                (".js", ".snapshot"))
            if not support and suffix not in wanted:
                continue
            path = destination / "test" / suffix
            if not path.resolve().is_relative_to(destination):
                raise ValueError("Invalid source path")
            path.parent.mkdir(exist_ok=True, parents=True)
            with tar.extractfile(item) as src, path.open("xb") as out:
                shutil.copyfileobj(src, out)
            hashes[suffix] = sha(path)
    for name, spec in tests.items():
        if hashes.get(source_path(name, spec)) != spec["sha256"]:
            raise ValueError(f"Mismatched source: {name}")
    for path, expected in helpers.items():
        if hashes.get(path) != expected:
            raise ValueError(f"Mismatched helper: {path}")
    if not {"common/index.js", "common/tmpdir.js"} <= set(hashes):
        raise ValueError("Missing test helper")
    return hashes


def files(cwd):
    result = {}
    for p in cwd.rglob("*"):
        key = str(p.relative_to(cwd))
        if p.is_symlink():
            result[key] = {"link": os.readlink(p)}
        elif p.is_file():
            result[key] = {"size": p.stat().st_size, "sha256": sha(p)}
        elif p.is_dir():
            result[key] = {"directory": True}
    return result


def drain_terminal(master, output):
    try:
        while block := os.read(master, 16384):
            output.extend(block)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
    finally:
        os.close(master)


def run(binary, source, cwd, timeout, flags, terminal, file_stdio=False):
    env = {"LANG": "C.UTF-8", "PATH": "/nonexistent", "TMPDIR": str(cwd),
           "NODE_TEST_DIR": str(cwd), "NODE_DISABLE_COMPILE_CACHE": "1", "TZ": "UTC"}
    argv = [str(binary), *flags, str(source)]
    if terminal:
        master, slave = pty.openpty()
        tty.setraw(slave)
        collected = bytearray()
        reader = threading.Thread(target=drain_terminal, args=(master, collected), daemon=True)
        reader.start()
    start = time.monotonic()
    try:
        # A pipe can itself add PipeWrap to the active handles being counted.
        # Regular file output still records every byte, with no such handle.
        out_file = err_file = None
        if file_stdio:
            out_file, err_file = tempfile.TemporaryFile(), tempfile.TemporaryFile()
        process = subprocess.run(argv, cwd=cwd, env=env, stdout=out_file or subprocess.PIPE,
                                 stderr=slave if terminal else err_file or subprocess.PIPE,
                                 stdin=subprocess.DEVNULL, timeout=timeout)
        code, out, err = process.returncode, process.stdout, process.stderr
    except subprocess.TimeoutExpired as e:
        code, out, err = None, e.stdout or b"", e.stderr or b""
    finally:
        if out_file:
            out_file.seek(0)
            err_file.seek(0)
            out, err = out_file.read(), err_file.read()
            out_file.close()
            err_file.close()
        if terminal:
            os.close(slave)
            reader.join(timeout=5)
            if reader.is_alive():
                raise RuntimeError("Terminal still open")
            err = bytes(collected)
    return dict(argv=argv, cwd=str(cwd), env=env, exit=code, stderr_tty=terminal, file_stdio=file_stdio,
                stdout=out.decode(errors="replace"),
                stderr=err.decode(errors="replace"), stdout_sha256=hashlib.sha256(out).hexdigest(),
                stderr_sha256=hashlib.sha256(err).hexdigest(), files=files(cwd),
                elapsed_ms=round(1000 * (time.monotonic() - start), 3))


def normalized(text, console_time=False):
    # Preserve the timer names and units. The wall time between timeLog calls varies.
    if console_time:
        text = re.sub(r"^([^\n]+: )[0-9]+(?:\.[0-9]+)?ms$", r"\1<elapsed>ms", text, flags=re.MULTILINE)
    # Preserve repeated close operands and identities within a set of log
    # messages. The two unmanaged-mode warnings originate in separate Workers
    # with different opens. OS descriptor reuse across Workers is optional.
    text = re.sub(r"(?<=\.removeme-fs-readfile-)\d+(?=-)", "<pid>", text)
    identities = {}
    def fd(match):
        number = match.group(2)
        label = identities.setdefault(number, f"<fd{len(identities)}>")
        return match.group(1) + label
    text = re.sub(r"^fs\.close (\d+) \1$", "fs.close <fd> <fd>", text, flags=re.MULTILINE)
    text = re.sub(r"^(\(node:\d+\) Warning: File descriptor )\d+"
                  r"(?= (?:opened in unmanaged mode twice|closed but not opened in unmanaged mode)$)",
                  r"\1<fd>", text, flags=re.MULTILINE)
    # Compare only default en-US date/time prefixes. A padded single-digit
    # hour remains a format difference; the seconds themselves vary.
    text = re.sub(r"^(?:[1-9]|1[0-2])/(?:[1-9]|[12]\d|3[01])/\d{4}, (?:[1-9]|1[0-2]):[0-5]\d:[0-5]\d [AP]M ",
                  "<time> ", text, flags=re.MULTILINE)
    text = re.sub(r"^(<time> closed )(\d+)$", fd, text, flags=re.MULTILINE)
    text = re.sub(r"^\(node:\d+\)", "(node:<pid>)", text, flags=re.MULTILINE)
    if re.search(r"^ℹ duration_ms [0-9.]+$", text, re.MULTILINE):
        text = re.sub(r"^(ℹ duration_ms )[0-9.]+$", r"\1<elapsed>", text, flags=re.MULTILINE)
        text = re.sub(r"^( *[✔✖﹣⚠] .*) \([0-9.]+ms\)(?= # |$)", r"\1 (<elapsed>ms)", text, flags=re.MULTILINE)
    return text


FS_READFILE_EXPECTED = {
    "1K": "1024",
    "64K": "65536",
    "64KLessOne": "65535",
    "1M": "1048576",
    "1MPlusOne": "1048577",
}
FS_READFILE_LINE_RE = re.compile(
    r"^Validating readFile on file (?P<prefix>[^\n]+[/\\])"
    r"\.removeme-fs-readfile-<pid>-"
    r"(?P<label>1K|64K|64KLessOne|1M|1MPlusOne)\.txt "
    r"of length (?P<length>\d+)$"
)


def parse_fs_readfile_stdout(text):
    if not text.endswith("\n"):
        return None
    lines = text[:-1].split("\n")
    if len(lines) != len(FS_READFILE_EXPECTED):
        return None
    prefix = None
    seen = set()
    for line in lines:
        match = FS_READFILE_LINE_RE.fullmatch(line)
        if match is None:
            return None
        label = match.group("label")
        if label in seen or FS_READFILE_EXPECTED[label] != match.group("length"):
            return None
        line_prefix = match.group("prefix")
        if prefix is None:
            prefix = line_prefix
        elif line_prefix != prefix:
            return None
        seen.add(label)
    if seen != set(FS_READFILE_EXPECTED):
        return None
    return prefix


def stdout_matches(name, left_text, right_text, console_time=False):
    left_norm = normalized(left_text, console_time)
    right_norm = normalized(right_text, console_time)
    if name == "test-fs-readfile.js":
        left_prefix = parse_fs_readfile_stdout(left_norm)
        right_prefix = parse_fs_readfile_stdout(right_norm)
        return left_prefix is not None and left_prefix == right_prefix
    return left_norm == right_norm


def diff_runs(name, left, right, console_time=False):
    diff = [key for key in ("exit", "files") if left[key] != right[key]]
    if not stdout_matches(name, left["stdout"], right["stdout"], console_time=console_time):
        diff.append("stdout")
    if normalized(left["stderr"]) != normalized(right["stderr"]):
        diff.append("stderr")
    return diff


def classify(a, b, diff):
    if a["exit"] != 0:
        return "REFERENCE_TIMEOUT" if a["exit"] is None else "REFERENCE_FAIL"
    if b["exit"] is None:
        return "TIMEOUT"
    if b["exit"] < 0:
        return "CRASH"
    if b["exit"] and "Cannot find module" in b["stderr"] and (
        "/test/common/" in b["stderr"] or "internal/test/binding" in b["stderr"]
    ):
        return "HELPER_FAIL"
    if b["exit"] and re.search("bad option|not implemented|Cannot find module|No such built-in", b["stderr"]):
        return "UNSUPPORTED"
    if b["exit"]:
        return "FAIL"
    skipped = r"^1\.\.0 # Skip"
    if re.search(skipped, a["stdout"], re.I):
        return "SKIP" if re.search(skipped, b["stdout"], re.I) else "REFERENCE_SKIP"
    if re.search(skipped, b["stdout"], re.I):
        return "CANDIDATE_SKIP"
    count_skips = r"^ℹ skipped ([0-9]+)$"
    skipped_a = re.search(count_skips, a["stdout"], re.MULTILINE)
    skipped_b = re.search(count_skips, b["stdout"], re.MULTILINE)
    if skipped_a and skipped_b and int(skipped_a.group(1)) < int(skipped_b.group(1)):
        return "CANDIDATE_SKIP"
    if diff:
        return "DIFF"
    return "PASS"



# This exact upstream test terminates its Web Worker upon the result message.
# The worker's real DEP0205 warning can race with termination even on Node
# itself (including regular files and raw PTYs). Qualify only this pinned test
# by a bounded, predeclared batch of complete observations, never by ignoring
# stderr, synthesizing an expected warning, or retrying until a match.
WEBWORKER_CONDITIONS_SHA = "e49ed7120ca474950289fe4af633abf8bdb1bf9026c68680437ceb56755eba6b"
WEBWORKER_CONDITIONS_SAMPLES = 16


def measured_sample_count(name, spec):
    if (name == "test-webworker-conditions.js"
            and spec.get("directory", "parallel") == "parallel"
            and spec.get("sha256") == WEBWORKER_CONDITIONS_SHA):
        return WEBWORKER_CONDITIONS_SAMPLES
    return 1


def compare_measured_samples(name, references, candidates, console_time=False):
    if (name != "test-webworker-conditions.js"
            or len(references) != WEBWORKER_CONDITIONS_SAMPLES
            or len(candidates) != WEBWORKER_CONDITIONS_SAMPLES):
        raise ValueError("Incomplete or unreviewed measured oracle batch")
    matches = []
    observations = []
    for candidate in candidates:
        comparisons = [diff_runs(name, reference, candidate, console_time=console_time)
                       for reference in references]
        matched = next((i for i, (reference, diff) in enumerate(zip(references, comparisons))
                        if classify(reference, candidate, diff) == "PASS"), None)
        matches.append(matched)
        observations.append(comparisons)
    def result(status, ref_index, candidate_index):
        return dict(status=status, reference=references[ref_index],
                    candidate=candidates[candidate_index],
                    differences=observations[candidate_index][ref_index],
                    measured_oracle=dict(reference_samples=references, candidate_samples=candidates,
                                         matched_reference_indices=matches,
                                         representative_reference_index=ref_index,
                                         representative_candidate_index=candidate_index,
                                         comparisons=observations))
    # Every oracle run must pass its upstream assertions. A failed or skipped
    # sample cannot be discarded just because other runs matched the candidate.
    for i, reference in enumerate(references):
        status = classify(reference, reference, [])
        if status != "PASS":
            return result("REFERENCE_SKIP" if status == "SKIP" else status, i, 0)
    # All candidates must match a *single complete* successful observation.
    # No cross-sample mixing of stdout, stderr, file state or exit status.
    for j, matched in enumerate(matches):
        if matched is None:
            return result(classify(references[0], candidates[j], observations[j][0]), 0, j)
    return result("PASS", matches[0], 0)


# A relative CLI preload is executed before the test itself. Bind each
# reviewed flag pair to the exact official source and its local fixture.
LOADER_PRELOADS = {
    "259eb657e8327a2173279c70196fa6a32bb688841a33977427bc8b8c7dbf0cfc":
        ("--import", "assertionless-json-import.mjs"),
    "6a0ab17bb5d49f102d1efc9929816c33608bb99290f3277c36cd0fefb1ce2d36":
        ("--experimental-loader", "example-loader.mjs"),
    "ed74ed56064c2c14a731ebbf44e37a764f522dd3b13651dee5e164296fee4577":
        ("--experimental-loader", "loader-with-custom-condition.mjs"),
    "00c209710d6aa058b1dfc4bc886fb5bc02b92e4c0e78c4625b92548570b19c2c":
        ("--experimental-loader", "loader-with-dep.mjs"),
    "3e4e07f1c2035d37b405fe7eb31aa873950c42a08aad86dac44113554fb18488":
        ("--experimental-loader", "hooks-custom.mjs"),
    "68b95c3e99c865c32bf0dd38652b8ce0f8755ffe23eb20727d69f44b4abc8ae5":
        ("--experimental-loader", "loader-invalid-format.mjs"),
    "c6c5102c56db01e7dacc5010d45fc5c93948f8cf6775e66b2ae40c9fb1a49a4d":
        ("--experimental-loader", "loader-invalid-url.mjs"),
    "1c6703ee27de860f9b0cb954c2662248be7b1b78907f8a4feb629e5d24a66cfe":
        ("--experimental-loader", "string-sources.mjs"),
    "5f8a61b6a05f12c1cdddd903bac9cb94c5899c606b81ed8c4decafdc410869ff":
        ("--experimental-loader", "preset-cjs-source.mjs"),
    "8e1fb88b2ec3ca9cdebd4037ca565368db69abd977756833dbefca1d0000db1d":
        ("--experimental-loader", "hooks-custom.mjs"),
    "93a8236e1f6c883dc7b1f4f8895e1d01b82c3ae9974593a71537e9a4d62b3519":
        ("--import", "builtin-named-exports.mjs"),
    "3382c8a769b4a47939edbbb82fc8440ba36c22de75ea3ff72c53625177a1af15":
        ("--experimental-loader", "not-found-assert-loader.mjs"),
    "a7251accaf04225e2577e5f0eeab1c92fdbf93cf649f7a713d27b15836e7e82f":
        ("--experimental-loader", "not-found-assert-loader.mjs"),
    "12147544bd8a045acae9160509bd5818391d503465aba0bcdc11b1e277da559f":
        ("--experimental-loader", "loader-shared-dep.mjs"),
    "f3cd8d1436f97257bc7380acd8b343b7a4a227aa6e341884484f025a8d450420":
        ("--experimental-loader", "loader-unknown-builtin-module.mjs"),
}


# VM-module tests can select either of the two parser features as a
# second switch. Bind each additional switch to the reviewed source file.
VM_MODULE_SYNTAX = {
    "a1b7d9282f4e1524835c551c7d2a83b48e601441faf3446e2b52badf41d07ce9": "--harmony-import-attributes",
    "2fc84c4a4fa2091981efb38698bbd5af118a85e3496cf088f85f3e657a837c63": "--js-source-phase-imports",
    "ecdfd643214ae81b85158fb36116a165eb4ec853feac73475056e4066f874e28": "--js-source-phase-imports",
    "552e922e6bab16e65679fafafa2c95488ebd042d8c66baef2ac6b5d3de986e72": "--js-source-phase-imports",
    "281cd98b9f59e1623e4e9b44a88410399b41cfa390c705b258c78a1286597217": "--js-source-phase-imports",
}


def reviewed_flags(flags, spec):
    if flags[:1] == ["--experimental-vm-modules"]:
        syntax = VM_MODULE_SYNTAX.get(spec.get("sha256"))
        return spec.get("group") == "vm-modules" and flags[1:] == ([syntax] if syntax else [])
    preload = LOADER_PRELOADS.get(spec.get("sha256"))
    if preload:
        flag, filename = preload
        fixture = "es-module-loaders/" + filename
        return (flags == [flag, "./test/fixtures/" + fixture] and
                fixture in spec.get("project_fixtures", ()))
    if flags == ["--no-async-context-frame"]:
        return spec.get("sha256") == "56d35e3d3023a0b553e7e377cf0b590c031d2075f0ac373c80e817e380c1e894"
    if flags == ["--expose-internals", "--no-async-context-frame"]:
        return spec.get("sha256") == "43ee68d2c153acf9741f12d704592118d786dae9ddac758e91679b42ac21a605"
    if flags == ["--experimental-import-meta-resolve"]:
        return spec.get("sha256") in (
            "3a6938c5250045d69e85725502821200a3d045911581f6a55b2be48ec0e9a6d3",
            "3d3e6eaeee487d30181827dbcaa218c66c0f1bfa965181d7f0e547c1e3ed7ab6",
        )
    if flags == ["--experimental-import-text"]:
        return spec.get("sha256") == "db4c84aa3f0169af3088bb31bd1600dd62a2c9c6cc53a619ffc0dab3b85069a4"
    if flags == ["--expose-internals", "--experimental-import-text"]:
        return spec.get("sha256") == "aa3e77c6f1fde17a125df4aab806f45a1cb73b8b9b27ec3ac8f5714e15a244e1"
    if flags == ["--experimental-print-required-tla"]:
        return spec.get("sha256") == "827f960903160e02dcfb039608c4584fcac8c65cc66058de8a57f0aeb4d89f68"
    if flags == ["--no-experimental-require-module"]:
        return spec.get("sha256") == "8d0b212d09e7b449c0006f648a8adca3d01d8798c4b51f273f6e64f9cf635512"
    if flags == ["--preserve-symlinks"]:
        return spec.get("sha256") in {
            "d47dc6b08bf941816c019a915c8be01e57d9db888f9825cc9468560a8dbf1b2e",
            "63892768b834d7a27bb8cf359adf7a6607ace6812d17708d47167a9238d79893",
        }
    if flags == ["--expose-gc", "--experimental-sqlite"]:
        return (spec.get("group") == "sqlite" and spec.get("sha256") ==
                "a8990e7b6dc5e0bcd46f6d4baade53b4e31b31013e6cb63761fd69ea096c2037")
    if flags == ["--title=foo"]:
        return spec.get("sha256") == "7dd455b83d5e81b8727867d4e1698e15549f53bef9b17edc3b9fd2e740246c11"
    # Treat the env-file pair as a unit. Neither arbitrary paths nor
    # environment flags from an unreviewed test may enter the CLI.
    if flags == ["--env-file", "test/fixtures/dotenv/valid.env"]:
        return spec.get("project_fixtures") == ["dotenv"]
    if flags in (["--experimental-web-worker"], ["--experimental-web-worker", "--no-strip-types"],
                 ["--experimental-web-worker", "--conditions=custom-condition"]):
        return True
    return set(flags) <= {"--expose-gc", "--expose_gc", "--expose-internals", "--no-warnings", "--zero-fill-buffers",
                     "--experimental-test-module-mocks", "--experimental-require-module", "--enable-source-maps",
                     "--network-family-autoselection-attempt-timeout=123", "--no-network-family-autoselection",
                     "--no-node-snapshot", "--pending-deprecation", "--experimental-stream-iter",
                     "--unhandled-rejections=warn", "--disable-warning=ExperimentalWarning", "--experimental-vfs",
                     "--no-experimental-strip-types", "--experimental-eventsource", "--no-experimental-websocket", "--test-only", "--no-deprecation"}


def exercise(source, spec, opts):
    directory = spec.get("directory")
    name = f"{directory}/{source.name}" if directory in SERIAL_DIRS else source.name
    row = dict(name=name, **spec)
    flags = [arg for line in source.read_text().splitlines() if line.startswith("// Flags:")
             for arg in line.split()[2:]]
    if not reviewed_flags(flags, spec):
        return dict(row, status="NOT_RUN", reason=f"Unreviewed upstream flags: {flags}")
    with tempfile.TemporaryDirectory(prefix="node-mbt-official-") as work:
        cwd = Path(work) / "cwd"
        terminal = spec.get("stderr_tty", False)
        def one(executable):
            cwd.mkdir()
            entry = source
            if spec.get("copy_fixtures") or spec.get("project_fixtures"):
                # Some cases pass fixture directories as destinations in
                # failing operations. Keep even unexpected writes isolated.
                entry = cwd / "test" / source_path(name, spec)
                entry.parent.mkdir(parents=True)
                shutil.copyfile(source, entry)
                # Some native runner tests assert location keys relative to the project root.
                folders = spec.get("project_fixtures", ["copy"])
                for subdir in ("common", *("fixtures/" + name for name in folders)):
                    origin = source.parents[1] / subdir
                    target = cwd / "test" / subdir
                    if origin.is_file():
                        target.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(origin, target)
                    else:
                        shutil.copytree(origin, target)
            return run(executable, entry, cwd, spec.get("timeout", opts.timeout), flags, terminal,
                       spec.get("file_stdio", False))
        count = measured_sample_count(name, spec)
        if count > 1:
            references, candidates = [], []
            # Fixed-size batches are completed even after a successful match
            # (or failure). Each sample has a fresh, identical working path.
            for target, results in ((opts.node, references), (opts.runtime, candidates)):
                for _ in range(count):
                    results.append(one(target))
                    shutil.rmtree(cwd)
            return dict(row, **compare_measured_samples(
                name, references, candidates, console_time=spec.get("console_time", False)))
        left = one(opts.node)
        shutil.rmtree(cwd)
        right = one(opts.runtime)
        diff = diff_runs(name, left, right, console_time=spec.get("console_time", False))
        return dict(row, reference=left, candidate=right, status=classify(left, right, diff), differences=diff)


def scheduled(tests, compare, jobs):
    """Finish all ordinary jobs before the sequential and pummel tests."""
    ordinary, sequential = [], []
    for name, spec in tests.items():
        (sequential if spec.get("directory") in SERIAL_DIRS else ordinary).append(name)
    with ThreadPoolExecutor(max_workers=jobs) as executor:
        yield from executor.map(compare, ordinary)
    for name in sequential:
        yield compare(name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26", shutil.which("node")))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--archive", type=Path, default=ROOT / ".deps" / ARCHIVE)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--case", action="append")
    parser.add_argument("--group", action="append")
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--timeout", type=float, default=90)
    opts = parser.parse_args()
    opts.node = opts.node.resolve(strict=True)
    opts.runtime = opts.runtime.resolve(strict=True)
    if opts.node.samefile(opts.runtime) or subprocess.check_output([opts.node, "--version"], env={}, text=True).strip() != VERSION:
        parser.error(f"Independent CLI and {VERSION} reference are required")
    selection = json.loads((HERE / "selection.json").read_text())
    tests = {name: spec for name, spec in selection.items()
             if (not opts.case or name in opts.case) and (not opts.group or spec["group"] in opts.group)}
    if not tests or (opts.case and set(opts.case) != set(tests)):
        parser.error("No matching complete selection")
    opts.out.parent.mkdir(exist_ok=True, parents=True)
    report = dict(reference=VERSION, commit=COMMIT, archive=ARCHIVE, sha256=SHA,
                  reference_sha256=sha(opts.node), runtime_sha256=sha(opts.runtime),
                  normalization="Ignore warning and temporary readFile filename PIDs, node:test duration, en-US wall time and OS file descriptor IDs only. Keep close operand equality. Separate Worker warnings refer to independent opens. For test-fs-readfile.js only, accept any permutation of the exact 5 expected readFile validation lines (1K=1024, 64K=65536, 64KLessOne=65535, 1M=1048576, 1MPlusOne=1048577) with matching directory prefix. For the exact source-pinned test-webworker-conditions.js only, compare fixed batches of 16 independent observations from each runtime, require every run successful and every complete candidate output to match a complete measured reference; retain all raw observations.",
                  planned=len(tests), tests=[])
    with tempfile.TemporaryDirectory(prefix="node-mbt-node-source-") as tmp:
        tree = Path(tmp)
        report["source_sha256"] = prepare(opts.archive, tree, tests)
        def compare(name):
            return exercise(tree / "test" / source_path(name, tests[name]), tests[name], opts)
        for row in scheduled(tests, compare, opts.jobs):
            report["tests"].append(row)
            if row["status"] != "PASS":
                print(row["status"], row["name"], row.get("differences", []), flush=True)
            if len(report["tests"]) % 20 == 0:
                opts.out.write_text(json.dumps(report, ensure_ascii=False) + "\n")
    if report["runtime_sha256"] != sha(opts.runtime):
        raise RuntimeError("Runtime changed during the run")
    report["summary"] = dict(Counter(t["status"] for t in report["tests"]))
    opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print("upstream", report["summary"])
    return int(any(t["status"] not in ("PASS", "SKIP") for t in report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
