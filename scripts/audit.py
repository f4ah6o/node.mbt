"""Inspect the actual link and trace process creation, if ptrace is available."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import build_addon
import build_amaro
import build_sqlite
from build_zlib import ARCHIVE_SHA256, LIBRARY, SOURCES, verify_symbols
from build_native_deps import NODE_SHA, OPENSSL_SHA

p = argparse.ArgumentParser()
p.add_argument("--out", required=True, type=Path)
p.add_argument("guest", nargs=argparse.REMAINDER)
args = p.parse_args()
root = Path(__file__).resolve().parents[1]
out = args.out.resolve()
out.mkdir(exist_ok=True, parents=True)
binary = root / "dist/node-mbt"
link_map = root / "build/node-mbt.map"
shutil.copyfile(link_map, out / "node-mbt.map")
report = {"binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest()}
for name, cmd in [("libraries", ["ldd", str(binary)]),
                  ("dynamic", ["readelf", "-d", str(binary)]),
                  ("exports", ["nm", "-D", "--defined-only", str(binary)]),
                  ("host", ["ar", "t", "build/host.a"]),
                  ("symbols", ["nm", "-C", str(binary)]),
                  ("link", ["moon", "build", "--dry-run", "--release", "--target", "native", "src/native"])]:
    proc = subprocess.run(cmd, cwd=root, text=True, capture_output=True, check=True)
    (out / (name + ".txt")).write_text(proc.stdout)
    report[name] = dict(argv=cmd, exit=proc.returncode, stderr=proc.stderr,
                        stdout=name + ".txt")
inputs = link_map.read_text() + (out / "libraries.txt").read_text() + (out / "symbols.txt").read_text()
report["libnode_or_v8_hits"] = sorted(set(re.findall(
    r"(?:\blibnode(?:\.a|\.so[.0-9]*)|\blibv8(?:\.a|\.so[.0-9]*)|node::Start\(|v8::Isolate::)", inputs)))
report["quickjs_linked"] = "qjs-quickjs.o" in inputs and "JS_NewRuntime" in inputs
zlib = root / "build/compat-zlib"
manifest = json.loads((zlib / "manifest.json").read_text())
objects = subprocess.check_output(["ar", "t", str(zlib / LIBRARY)], text=True).splitlines()
archive = hashlib.sha256((zlib / LIBRARY).read_bytes()).hexdigest()
symbols = verify_symbols(zlib, ["nm"])
report["zlib"] = dict(objects=objects, archive_sha256=archive, manifest=manifest,
                      defined_symbols=symbols)
report["zlib_verified"] = (
    ARCHIVE_SHA256 == manifest["archive_sha256"] and
    archive == manifest["library_sha256"] and LIBRARY in inputs and
    list(SOURCES) == manifest["sources"] and
    objects == [Path(source).stem + ".o" for source in SOURCES] and
    symbols == manifest["defined_symbols"]
)
# Verify the actual archive members, not just the successful compiler log.
sqlite = root / "build/sqlite"
sql_manifest = json.loads((sqlite / "manifest.json").read_text())
sql_object = subprocess.check_output(["ar", "p", str(root / "build/host.a"), "sqlite3.o"])
sql_digest = hashlib.sha256(sql_object).hexdigest()
report["sqlite"] = dict(object_in_host=sql_digest, manifest=sql_manifest)
report["sqlite_verified"] = (
    ARCHIVE_SHA256 == sql_manifest["archive_sha256"] and
    sql_manifest["inputs"] == build_sqlite.SOURCES and
    sql_manifest["argv"][-len(build_sqlite.FLAGS) - 4:] ==
        build_sqlite.FLAGS + ["-c", "sqlite3.c", "-o", "sqlite3.o"] and
    sql_digest == sql_manifest["object_sha256"] == build_sqlite.sha(sqlite / "sqlite3.o") and
    "host.a(sqlite3.o)" in inputs and "sqlite3_prepare_v3" in inputs and
    "sqlite3_load_extension" not in inputs
)
addon_dir = root / "build/addon"
header_hashes = {name: build_addon.digest((addon_dir / name).read_bytes())
                 for name in build_addon.HEADERS}
headers = b"".join((addon_dir / name).read_bytes() for name in ("node_api.h", "js_native_api.h"))
public = {s.decode() for s in re.findall(rb"\b((?:napi|node_api)_[a-z0-9_]+)\s*\(", headers)}
exported = set(re.findall(r"\b(?:napi|node_api)_[a-z0-9_]+$", (out / "exports.txt").read_text(), re.M))
report["node_api"] = dict(header_sha256=header_hashes, exported=sorted(exported),
                           undeclared=sorted(exported - public), unavailable=sorted(public - exported))
report["node_api_verified"] = (
    header_hashes == build_addon.HEADERS and ARCHIVE_SHA256 == build_addon.ARCHIVE_DIGEST and
    {"napi_get_version", "napi_module_register", "napi_create_function",
     "napi_create_buffer", "napi_create_threadsafe_function"} <= exported <= public and
    "host.a(addon.o)" in inputs and "nm_install_addon" in inputs
)
report["amaro"] = dict(version=build_amaro.VERSION, files=build_amaro.SOURCES)
report["amaro_verified"] = build_amaro.verify(binary, root / "build/amaro")
wasm = root / ".deps/wasmtime-v51.0.2-x86_64-linux-c-api"
wasm_digest = build_sqlite.sha(wasm / "lib/libwasmtime.a")
report["wasmtime"] = dict(version="51.0.2", archive_sha256=wasm_digest)
report["wasmtime_verified"] = (
    wasm_digest == "aaa8c1d9ad78f34ae4ec3196854d515e55e9e0ea2b50299358accf279e985e4e" and
    "libwasmtime.a(" in inputs and "wasm_engine_new" in inputs and "wasmtime_module_new" in inputs
)
report["linked_system_libraries"] = sorted(set(re.findall(
    r"Shared library: \[([^\]]+)\]", (out / "dynamic.txt").read_text())))
report["native_providers"] = {}
for component, version, source, libraries, forbidden in (
    ('uv', '1.52.1', NODE_SHA, ('libuv.a',), ('libuv.so',)),
    ('openssl', '3.5.10', OPENSSL_SHA, ('libssl.a', 'libcrypto.a'), ('libssl.so', 'libcrypto.so')),
):
    directory = root / 'build' / ('compat-' + component)
    metadata = json.loads((directory / 'manifest.json').read_text())
    actual = {name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in libraries}
    linked = all(name + '(' in inputs for name in libraries)
    forbidden_link = any(dep.startswith(forbidden) for dep in report['linked_system_libraries'])
    verified = (metadata['version'] == version and metadata['archive_sha256'] == source and
                metadata['libraries'] == actual and linked and not forbidden_link)
    report['native_providers'][component] = dict(verified=verified, manifest=metadata, actual=actual)
report['native_providers_verified'] = all(x['verified'] for x in report['native_providers'].values())
trace = out / "exec.trace"
guest = args.guest or ["-e", "Promise.resolve(1).then(console.log);setTimeout(()=>console.log(2),2)"]
with tempfile.TemporaryDirectory() as temp:
    if shutil.which("strace"):
        cmd = [shutil.which("strace"), "-qq", "-f", "-o", str(trace),
               "-e", "trace=execve,execveat,fork,vfork,clone,clone3", str(binary), *guest]
        proc = subprocess.run(cmd, env={"PATH": "/nonexistent", "LANG": "C.UTF-8"},
                              cwd=temp, capture_output=True, text=True, timeout=30)
        log = trace.read_text() if trace.exists() else ""
        execs = [s for s in log.splitlines() if re.search(r"\bexecve(?:at)?\(", s)]
        forks = [s for s in log.splitlines() if re.search(r"\b(?:v?fork|clone3?)\(", s)
                 and "CLONE_THREAD" not in s and "= -1 " not in s]
        result = "UNAVAILABLE" if not execs else (
            "PASS" if len(execs) == 1 and not forks and proc.returncode == 0 else "FAIL")
        report["trace"] = dict(argv=cmd, exit=proc.returncode, stdout=proc.stdout, stderr=proc.stderr,
                               status=result, execs=execs, subprocesses=forks)
    else:
        report["trace"] = {"status": "UNAVAILABLE", "reason": "strace not installed"}
(out / "audit.json").write_text(json.dumps(report, indent=2) + "\n")
print("libnode/v8", report["libnode_or_v8_hits"], "QuickJS", report["quickjs_linked"],
      "trace", report["trace"]["status"])
if (report["libnode_or_v8_hits"] or not report["quickjs_linked"] or
        not report["node_api_verified"] or not report["sqlite_verified"] or not report["wasmtime_verified"] or not report["amaro_verified"] or
        not report["zlib_verified"] or not report["native_providers_verified"] or report["trace"]["status"] == "FAIL"):
    raise SystemExit(1)
