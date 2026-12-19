"""Pin the standalone engine sources and the matching libuv headers."""
import hashlib
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import zipfile

deps = Path(".deps")
deps.mkdir(exist_ok=True)


def acquire(filename, url, sha):
    path = deps / filename
    if not path.exists():
        with tempfile.TemporaryDirectory(dir=deps) as work:
            temp = Path(work) / filename
            subprocess.run(["curl", "-q", "-fLSs", "--proto", "=https", "--retry", "2",
                            url, "-o", str(temp)], check=True)
            verify(temp, sha)
            temp.replace(path)
    else:
        verify(path, sha)
    print(f"{sha}  {path}")
    return path


def verify(path, sha):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != sha:
            raise SystemExit(f"SHA-256 mismatch for {path}")


if sys.argv[1:] == ["--upstream"]:
    acquire("node-v26.15.0.tar.xz",
            "https://nodejs.org/dist/v26.15.0/node-v26.15.0.tar.xz",
            "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b")
    raise SystemExit(0)
if sys.argv[1:] == ["--wasmtime"]:
    prefix = "wasmtime-v51.0.2-x86_64-linux-c-api"
    source = acquire(prefix + ".tar.xz",
                     "https://github.com/bytecodealliance/wasmtime/releases/download/v51.0.2/" +
                     prefix + ".tar.xz",
                     "f3ba9833ebf8de262d21e1fa0c3ad584911d4525719d17c4ad912edf3efdfd72")
    with tarfile.open(source) as tar:
        for entry in tar:
            if not entry.isfile():
                continue
            if entry.name.startswith(prefix + "/include/") or entry.name in (
                prefix + "/lib/libwasmtime.a", prefix + "/LICENSE"
            ):
                tar.extract(entry, deps, **({"filter": "data"} if hasattr(tarfile, "data_filter") else {}))
    verify(deps / prefix / "lib/libwasmtime.a",
           "aaa8c1d9ad78f34ae4ec3196854d515e55e9e0ea2b50299358accf279e985e4e")
    for path in ("include/wasmtime.h", "lib/libwasmtime.a", "LICENSE"):
        if not (deps / prefix / path).is_file():
            raise SystemExit(f"Missing Wasmtime component: {path}")
    raise SystemExit(0)
if sys.argv[1:]:
    raise SystemExit("usage: dependencies.py [--upstream|--wasmtime]")

engine = acquire("quickjs-0.2.4.zip",
                 "https://download.mooncakes.io/user/justjavac/quickjs/0.2.4.zip",
                 "095225082438bd3e643f3c68ffeb9b577b0b487a0fa574a858e0d2c97c3e2287")
headers = acquire("libuv-v1.48.0.tar.gz",
                  "https://dist.libuv.org/dist/v1.48.0/libuv-v1.48.0.tar.gz",
                  "7f1db8ac368d89d1baf163bac1ea5fe5120697a73910c8ae6b2fffb3551d59fb")
with zipfile.ZipFile(engine) as src:
    for entry in src.namelist():
        if entry.startswith("src/native/") or entry == "LICENSE":
            src.extract(entry, deps / "quickjs")
with tarfile.open(headers) as src:
    for entry in src:
        if entry.name.startswith("libuv-v1.48.0/include/") or entry.name == "libuv-v1.48.0/LICENSE":
            src.extract(entry, deps, **({"filter": "data"} if hasattr(tarfile, "data_filter") else {}))
