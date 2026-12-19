"""Isolated compilation and native-entry comparison shared by add-on tests."""

import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def run(command, directory, timeout=20, build=False):
    argv = list(map(str, command))
    env = {"PATH": "/usr/bin:/bin" if build else "/nonexistent", "LC_ALL": "C.UTF-8",
           "NODE_DISABLE_COMPILE_CACHE": "1", "TMPDIR": str(directory), "NODE_TEST_DIR": str(directory)}
    begin = time.monotonic()
    proc = subprocess.Popen(argv, cwd=directory, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env=env, start_new_session=True)
    try:
        out, err = proc.communicate(timeout=timeout)
        status = proc.returncode
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        out, err = proc.communicate()
        status = None
    return dict(argv=argv, cwd=str(directory), env=env, timeout=timeout, exit=status,
                seconds=round(time.monotonic() - begin, 4), stdout=out.decode(errors='replace'),
                stderr=err.decode(errors='replace'))


def classify(ref, result):
    if ref["exit"] != 0:
        return 'REFERENCE_FAILURE'
    if result["exit"] is None:
        return 'TIMEOUT'
    if result["exit"] < 0:
        return 'CRASH'
    if result["exit"]:
        if 'not implemented' in result["stderr"] or 'Unsupported Node-API' in result["stderr"]:
            return 'UNSUPPORTED'
        return 'FAIL'
    if (ref["stderr"], ref["stdout"]) != (result["stderr"], result["stdout"]):
        return 'DIFF'
    return 'PASS'


def options(parser):
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--runtime', type=Path, default=ROOT / 'dist/node-mbt')
    parser.add_argument('--headers', type=Path, default=ROOT / 'build/addon')
    parser.add_argument('--out', type=Path)


def start(opts, tmp):
    opts.node, opts.runtime, opts.headers = opts.node.resolve(), opts.runtime.resolve(), opts.headers.resolve()
    if opts.runtime.samefile(opts.node):
        raise SystemExit('Candidate and reference must be different programs')
    headers = {name: sha(opts.headers / name) for name in (
        'node_api.h', 'node_api_types.h', 'js_native_api.h', 'js_native_api_types.h')}
    version = run([opts.node, '--version'], tmp)
    if version['exit'] or version['stdout'].strip() != 'v26.15.0':
        raise SystemExit('Expected Node.js v26.15.0')
    return dict(node_version=version, node_sha256=sha(opts.node), runtime_sha256=sha(opts.runtime),
                engine=run([opts.runtime, '-p', 'JSON.stringify(process.versions)'], tmp),
                header_sha256=headers, builds=[], tests=[])


def compile_addon(opts, cwd, sources, output, defines=()):
    cxx = any(Path(source).suffix == '.cc' for source in sources)
    compiler = 'c++' if cxx else 'cc'
    output.parent.mkdir(parents=True, exist_ok=True)
    cmd = [compiler, '-shared', '-fPIC', '-O2', '-D_GNU_SOURCE', '-pthread',
           '-I', opts.headers, '-I', ROOT / '.deps/libuv-v1.48.0/include']
    record = run([*cmd, *('-D' + d for d in defines), *sources, '-o', output], cwd, build=True)
    if record['exit'] == 0:
        record['sha256'] = sha(output)
        record['dynamic'] = run(['readelf', '-d', output], cwd, build=True)
        if record['dynamic']['exit'] or any(name in record['dynamic']['stdout']
                                             for name in ('libnode.so', 'libv8')):
            raise SystemExit('Unexpected dependency of ' + output.name)
    return record


def finish(opts, report):
    from collections import Counter
    report['summary'] = dict(Counter(row['status'] for row in report['tests']))
    report['runtime_sha256_after'] = sha(opts.runtime)
    if opts.out:
        opts.out.parent.mkdir(exist_ok=True, parents=True)
        opts.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')
    print(report['summary'])
    if report['runtime_sha256_after'] != report['runtime_sha256']:
        raise SystemExit('Runtime changed during test')
    if any(row['status'] != 'PASS' for row in report['tests']):
        raise SystemExit(1)
