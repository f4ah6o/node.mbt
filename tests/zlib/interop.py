"""Exchange real compressed files between engines and test the original ws package."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent/'fs'))
from run import ROOT, digest, snapshot


def execute(exe, script, arg, temp):
    command = [str(exe), str(HERE/script), str(arg)]
    started = time.monotonic()
    try:
        proc = subprocess.run(command, cwd=temp, env={'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': temp},
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        code, out, err = proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as exc:
        code, out, err = None, exc.stdout or b'', exc.stderr or b''
    status = ('TIMEOUT' if code is None else 'CRASH' if code < 0 else
              'PASS' if code == 0 and not err and b'done' in out.splitlines() else 'FAIL')
    return {'command': command, 'script_sha256': digest(HERE/script), 'status': status, 'exit': code,
            'elapsed_ms': round((time.monotonic()-started)*1000),
            'stdout': out.decode(errors='backslashreplace'),
            'stderr': err.decode(errors='backslashreplace'), 'files': snapshot(Path(temp))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default=os.environ.get('NODE_ORACLE', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT/'dist/node-mbt')
    parser.add_argument('--ws', type=Path, required=True, help='Unmodified ws 8.23.4 package directory')
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    oracle = Path(shutil.which(args.node) or args.node).resolve(strict=True)
    runtime = args.runtime.resolve(strict=True)
    ws = args.ws.resolve(strict=True)
    package = json.loads((ws/'package.json').read_text())
    if (package['name'], package['version']) != ('ws', '8.23.4'):
        parser.error('Expected ws 8.23.4')
    version = subprocess.check_output([oracle, '--version'], env={}, text=True).strip()
    if version != 'v26.15.0':
        parser.error('Expected Node.js v26.15.0, got ' + version)
    results = {}
    for name, encoder, decoder in [('node-to-standalone', oracle, runtime),
                                   ('standalone-to-node', runtime, oracle)]:
        with tempfile.TemporaryDirectory(prefix='node-mbt-wire-') as temp:
            encode = execute(encoder, 'wire.js', 'encode', temp)
            decode = execute(decoder, 'wire.js', 'decode', temp)
            results[name] = {'encode': encode, 'decode': decode}
    for name, exe in [('ws-node', oracle), ('ws-standalone', runtime)]:
        with tempfile.TemporaryDirectory(prefix='node-mbt-ws-') as temp:
            results[name] = execute(exe, 'ws.js', ws, temp)
    a, b = results['node-to-standalone'], results['standalone-to-node']
    files_a, files_b = a['encode']['files'], b['encode']['files']
    wire_ok = (all(proc['status'] == 'PASS' for case in (a, b) for proc in case.values())
               and a['decode']['stdout'] == b['decode']['stdout'])
    ws_ok = (results['ws-node']['status'] == results['ws-standalone']['status'] == 'PASS'
             and results['ws-node']['stdout'] == results['ws-standalone']['stdout'])
    differences = [n for n in sorted(set(files_a) | set(files_b)) if files_a.get(n) != files_b.get(n)]
    report = {'node': version, 'node_sha256': digest(oracle), 'runtime_sha256': digest(runtime),
              'ws': package['version'], 'ws_sha256': {p.name: digest(p) for p in sorted((ws/'lib').glob('*.js'))},
              'environment': {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': 'per-case cwd'},
              'cases': results, 'wire_interoperability': 'PASS' if wire_ok else 'FAIL',
              'encoded_byte_differences': differences, 'ws_difference': 'PASS' if ws_ok else 'FAIL'}
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(report['wire_interoperability'], 'wire interoperability')
    print('DIFF' if differences else 'PASS', 'encoded bytes', *differences)
    print(report['ws_difference'], 'ws permessage-deflate')
    return int(not wire_ok or not ws_ok)


if __name__ == '__main__':
    raise SystemExit(main())
