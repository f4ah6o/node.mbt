"""Extract and compile the pinned SQLite library, independent of any JS engine."""
import argparse
import hashlib
import json
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile

ARCHIVE_SHA256 = "b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b"
PREFIX = "node-v26.15.0/deps/sqlite/"
SOURCES = {
    "sqlite3.c": "0c657666d819f261cc4007526ad57e1669de9949df7a8ea847aa284a2bf0ee52",
    "sqlite3.h": "d6c84557261893439b341d2e6c35187ae3ea24fbfd843ad94616f72d89242b8c",
}
FLAGS = [
    "-std=c11", "-Os", "-ffunction-sections", "-fdata-sections",
    "-fPIC", "-fvisibility=hidden", "-fno-strict-aliasing",
    "-D_GNU_SOURCE", "-DSQLITE_DEFAULT_MEMSTATUS=0", "-DSQLITE_OMIT_LOAD_EXTENSION",
    "-DSQLITE_ENABLE_COLUMN_METADATA", "-DSQLITE_ENABLE_DBSTAT_VTAB",
    "-DSQLITE_ENABLE_FTS3", "-DSQLITE_ENABLE_FTS3_PARENTHESIS", "-DSQLITE_ENABLE_FTS5",
    "-DSQLITE_ENABLE_GEOPOLY", "-DSQLITE_ENABLE_MATH_FUNCTIONS", "-DSQLITE_ENABLE_PERCENTILE",
    "-DSQLITE_ENABLE_PREUPDATE_HOOK", "-DSQLITE_ENABLE_RBU", "-DSQLITE_ENABLE_RTREE",
    "-DSQLITE_ENABLE_SESSION",
]


def sha(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def extract(archive, work):
    if sha(archive) != ARCHIVE_SHA256:
        raise ValueError("Unrecognized source archive")
    wanted = {PREFIX + key: key for key in SOURCES}
    with tarfile.open(archive, "r|xz") as tar:
        for entry in tar:
            if entry.name not in wanted or not entry.isfile():
                continue
            name = wanted.pop(entry.name)
            data = tar.extractfile(entry).read()
            if hashlib.sha256(data).hexdigest() != SOURCES[name]:
                raise ValueError(f"Unexpected SQLite source hash for {name}")
            (work / name).write_bytes(data)
            if not wanted:
                return
    raise ValueError(f"Missing SQLite sources: {list(wanted)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--cc", default="cc")
    opts = parser.parse_args()
    opts.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=opts.out) as tmp:
        work = Path(tmp)
        extract(opts.archive, work)
        argv = [*shlex.split(opts.cc), *FLAGS, "-c", "sqlite3.c", "-o", "sqlite3.o"]
        subprocess.run(argv, cwd=work, check=True)
        record = dict(archive_sha256=ARCHIVE_SHA256, inputs=SOURCES, argv=argv,
                      object_sha256=sha(work / "sqlite3.o"))
        (work / "manifest.json").write_text(json.dumps(record, indent=2) + "\n")
        for name in ("sqlite3.h", "manifest.json", "sqlite3.o"):
            (work / name).replace(opts.out / name)


if __name__ == "__main__":
    main()
