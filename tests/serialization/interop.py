"""Shared bidirectional CLI file exchange for binary interoperability tests."""
import hashlib
from pathlib import Path
import runpy
import shutil
from tempfile import TemporaryDirectory

_buffer = runpy.run_path(str(Path(__file__).resolve().parents[1] / "buffer/run.py"))
run, classify = _buffer["run"], _buffer["classify"]


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def exchange(script, executables, modules=None, prepare=None, *, write_timeout=60):
    """Each source writes once. Both readers consume each file independently."""
    with TemporaryDirectory(prefix="node-mbt-serialization-") as tmp:
        cwd = Path(tmp)
        shutil.copyfile(script, cwd / script.name)
        if prepare:
            prepare(cwd)
        if modules:
            (cwd / "node_modules").symlink_to(modules, target_is_directory=True)
        files = {}
        writers = {}
        for owner, exe in executables.items():
            name = owner + ".bin"
            writers[owner] = run(exe, [script.name, "write", name], tmp, timeout=write_timeout)
            if (cwd / name).is_file():
                files[owner] = dict(sha256=digest(cwd / name), size=(cwd / name).stat().st_size)
        status = classify(writers["reference"], writers["runtime"])
        if status == "PASS" and len(files) < 2:
            status = "FAIL"
        yield dict(name=script.stem + "/write", kind="wire", status=status,
                   script_sha256=digest(script), files=files, **writers)
        if len(files) == 2:
            status = "PASS" if files["reference"] == files["runtime"] else "DIFF"
        else:
            status = "NOT_RUN"
        yield dict(name=script.stem + "/bytes", kind="wire", status=status, files=files)
        for owner in executables:
            row = dict(name=script.stem + "/read-" + owner, kind="wire",
                       script_sha256=digest(script), status="NOT_RUN")
            if owner in files:
                for dest, exe in executables.items():
                    row[dest] = run(exe, [script.name, "read", owner + ".bin"], tmp)
                row["status"] = classify(row["reference"], row["runtime"])
                if owner == "runtime" and row["status"] == "REFERENCE_FAILURE":
                    row["status"] = "FAIL"
                    row["reason"] = "Node could not read the candidate's payload"
            yield row
