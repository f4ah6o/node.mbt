"""Run the same standalone scripts in isolated directories on Node and node.mbt."""
import argparse
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@lru_cache(maxsize=8)
def _binary_digest(path, device, inode, modified, size):
    return digest(path)


def binary_digest(path):
    stat = path.stat()
    return _binary_digest(path, stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size)


def snapshot(root):
    result = {}
    for path in sorted(root.rglob('*')):
        name = str(path.relative_to(root))
        if path.is_symlink():
            result[name] = {'symlink': os.readlink(path)}
        elif path.is_dir():
            result[name] = {'dir': True}
        elif path.is_file():
            result[name] = {'bytes': path.stat().st_size, 'sha256': digest(path)}
    return result


def feature_flags(script):
    # Keep experimental tests distinct from the default module surface.
    # Each experimental API opts in independently.
    with open(script, encoding='utf-8') as source:
        line = source.readline().strip()
    if line == '// Flags: --experimental-vfs':
        return ('--experimental-vfs',)
    if line == '// Flags: --experimental-stream-iter --experimental-vfs':
        return ('--experimental-stream-iter', '--experimental-vfs')
    if not line.startswith('// Flags: --experimental-stream-iter'):
        return ()
    flags = tuple(line[len('// Flags: '):].split())
    if set(flags) - {'--experimental-stream-iter', '--expose-gc'}:
        raise ValueError('Unexpected stream iterator flags in ' + str(script))
    return flags


def run(binary, script, timeout, upstream=False, argv=(), fd_limit=None, source_layout=False,
        input_data=None):
    flags = feature_flags(script)
    cmd = [str(binary), *flags, str(script), *map(str, argv)]
    def limit_descriptors():
        resource.setrlimit(resource.RLIMIT_NOFILE, (fd_limit, fd_limit))

    with tempfile.TemporaryDirectory(prefix='node-mbt-fs-') as directory:
        env = {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': directory}
        if upstream:
            env['NODE_TEST_DIR'] = directory
        if source_layout:
            # Some upstream tests address their own source relative to cwd.
            # Stage the unchanged program and helpers separately per runtime.
            root = Path(directory)/'test'
            target = root/'parallel'/script.name
            target.parent.mkdir(parents=True)
            shutil.copy2(script, target)
            shutil.copytree(script.parent.parent/'common', root/'common')
            cmd[1 + len(flags)] = str(target)
        binary_hash = binary_digest(binary)
        started = time.monotonic()
        try:
            proc = subprocess.run(cmd, cwd=directory, input=input_data,
                                  stdin=subprocess.DEVNULL if input_data is None else None,
                                  env=env,
                                  preexec_fn=limit_descriptors if fd_limit else None,
                                  capture_output=True, timeout=timeout)
            code = proc.returncode
            stdout, stderr = proc.stdout, proc.stderr
        except subprocess.TimeoutExpired as exc:
            code = None
            stdout, stderr = exc.stdout or b'', exc.stderr or b''
        return {'command': cmd, 'cwd': directory, 'exit': code, 'elapsed_ms': round((time.monotonic()-started)*1000),
                'binary_sha256': binary_hash, 'binary_unchanged': binary_digest(binary) == binary_hash,
                'stdout': stdout.decode(errors='backslashreplace'),
                'stderr': stderr.decode(errors='backslashreplace'),
                'files': snapshot(Path(directory))}


def main(here=HERE):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default=os.environ.get('NODE_ORACLE', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT/'dist/node-mbt')
    parser.add_argument('--out', type=Path)
    parser.add_argument('--timeout', type=float, default=15)
    parser.add_argument('--fd-limit', type=int, help='Lower RLIMIT_NOFILE for both test children')
    parser.add_argument('cases', nargs='*')
    args = parser.parse_args()
    if args.fd_limit is not None and not 1 <= args.fd_limit <= resource.getrlimit(resource.RLIMIT_NOFILE)[0]:
        parser.error('--fd-limit must be positive and no larger than the current soft limit')
    oracle = Path(shutil.which(args.node) or args.node).resolve(strict=True)
    runtime = args.runtime.resolve(strict=True)
    version = subprocess.check_output([oracle, '--version'], env={}, text=True).strip()
    if version != 'v26.15.0':
        parser.error('Specify --node or NODE_ORACLE for Node.js v26.15.0. Got ' + version)
    report = {'node': version, 'node_sha256': digest(oracle), 'runtime_sha256': digest(runtime),
              'fd_limit': args.fd_limit,
              'environment': {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': 'per-case cwd'},
              'cases': []}
    scripts = sorted([*here.glob('*.cjs'), *here.glob('*.mjs')])
    unknown = set(args.cases) - {path.stem for path in scripts}
    if unknown:
        parser.error('unknown cases: ' + ','.join(sorted(unknown)))
    for script in scripts:
        if args.cases and script.stem not in args.cases:
            continue
        expected = 17 if script.stem == 'shutdown' else 0
        companion = script.with_suffix('.stdin')
        data = companion.read_bytes() if companion.is_file() else None
        reference = run(oracle, script, args.timeout, fd_limit=args.fd_limit, input_data=data)
        candidate = run(runtime, script, args.timeout, fd_limit=args.fd_limit, input_data=data)
        differences = [key for key in ('exit', 'stdout', 'stderr', 'files')
                       if reference[key] != candidate[key]]
        if reference['exit'] != expected or 'done' not in reference['stdout'].splitlines():
            status = 'ORACLE_FAIL'
        elif not candidate['binary_unchanged']:
            status = 'RUNTIME_CHANGED'
        elif candidate['exit'] is None:
            status = 'TIMEOUT'
        elif candidate['exit'] < 0:
            status = 'CRASH'
        elif differences:
            status = 'FAIL'
        else:
            status = 'PASS'
        report['cases'].append({'name': script.name, 'sha256': digest(script),
                                'status': status, 'differences': differences,
                                'node': reference, 'standalone': candidate})
        print(status, script.name, *differences)
        if data is not None:
            report['cases'][-1]['stdin_sha256'] = hashlib.sha256(data).hexdigest()
    if args.out:
        args.out.parent.mkdir(exist_ok=True, parents=True)
        args.out.write_text(json.dumps(report, ensure_ascii=True, indent=2) + '\n')
    return int(not report['cases'] or any(c['status'] != 'PASS' for c in report['cases']))


if __name__ == '__main__':
    raise SystemExit(main())
