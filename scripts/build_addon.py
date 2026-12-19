"""Extract Node-API declarations only. No Node.js or V8 code enters the link."""
import argparse
import hashlib
from pathlib import Path
import re
import tarfile

VERSION = "26.15.0"
ARCHIVE_DIGEST = "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b"
HEADERS = {
    "node_api.h": "2d4560831e525b47b060ec8a0864ab73993df9e20215ce9f0fe7b24cd31af32a",
    "node_api_types.h": "a25356630d3058f0a0c8937d9f297e9471e037fda58c2696d8a505c2bd99cb00",
    "js_native_api.h": "82d3708ce120f8000ec34d72e1aa70b0d7d8a43027986293681374a71b2cb840",
    "js_native_api_types.h": "c12406a8c0036aefdb66b98065fc88e2e7a053c1f274deef33af6c26c099b933",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def extract(archive, output):
    if digest(archive.read_bytes()) != ARCHIVE_DIGEST:
        raise SystemExit("Expected official node-v" + VERSION + ".tar.xz")
    names = {f"node-v{VERSION}/src/{name}": name for name in HEADERS}
    headers = {}
    with tarfile.open(archive, mode="r|xz") as source:
        for item in source:
            if item.name not in names:
                continue
            name = names.pop(item.name)
            if not item.isfile() or item.size > 65536:
                raise SystemExit("Invalid public header " + name)
            data = source.extractfile(item).read()
            if digest(data) != HEADERS[name]:
                raise SystemExit("Unexpected Node-API header " + name)
            headers[name] = data
            if not names:
                break
    if names:
        raise SystemExit("Missing Node-API headers " + ", ".join(names))
    output.mkdir(parents=True, exist_ok=True)
    for name, data in headers.items():
        (output / name).write_bytes(data)
    # The linker only exposes public, declared names actually defined by our
    # executable. Avoid -rdynamic, which would publish private engine symbols.
    symbols = sorted(set(re.findall(rb"\b((?:napi|node_api)_[a-z0-9_]+)\s*\(",
                                    headers["node_api.h"] + headers["js_native_api.h"])))
    if b"napi_module_register" not in symbols or b"napi_get_version" not in symbols:
        raise SystemExit("Unexpected Node-API declarations")
    (output / "exports.list").write_bytes(b"{\n" + b"".join(b"  " + s + b";\n" for s in symbols) + b"};\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    opts = parser.parse_args()
    extract(opts.archive, opts.out)


if __name__ == "__main__":
    main()
