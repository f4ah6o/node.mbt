"""Exercise complete, unmodified Node v26.15.0 fs tests, including test/common."""
import argparse
import json
import os
import re
from pathlib import Path
import shutil
import subprocess

from run import HERE, ROOT, digest, run


def comparable(record, key):
    if key == 'stderr':
        # Process IDs in Node's warning prefix necessarily differ. Keep the
        # complete, unmodified streams in the report.
        return re.sub(r'^\(node:\d+\) ', '(node:<pid>) ', record[key], flags=re.MULTILINE)
    return record[key]

def main(here=HERE):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True, help='Unpacked Node.js v26.15.0 source tree')
    parser.add_argument('--node', default=os.environ.get('NODE_ORACLE', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT/'dist/node-mbt')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--case', action='append', help='Run selected pinned file(s) by basename')
    args = parser.parse_args()
    pin = json.loads((here/'upstream.json').read_text())
    tests = (args.source/'test').resolve(strict=True)
    oracle = Path(shutil.which(args.node) or args.node).resolve(strict=True)
    runtime = args.runtime.resolve(strict=True)
    version = subprocess.check_output([oracle, '--version'], env={}, text=True).strip()
    if version != 'v26.15.0':
        parser.error('Expected Node.js v26.15.0, got ' + version)
    for name, sha in pin['files'].items():
        if digest(tests/name) != sha:
            parser.error('Mismatched upstream source: ' + name)
    available = {Path(name).name for name in pin['files'] if name.startswith('parallel/')}
    if args.case and not set(args.case) <= available:
        parser.error('Unknown test: ' + ','.join(sorted(set(args.case) - available)))
    report = {'upstream': pin, 'node': version, 'node_sha256': digest(oracle),
              'runtime_sha256': digest(runtime), 'cases': [],
              'normalization': 'Only process IDs at the start of stderr warning lines vary by process.',
              'environment': {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': 'per-case cwd',
                              'NODE_TEST_DIR': 'per-case cwd'}}
    for name in pin['files']:
        if not name.startswith('parallel/') or (args.case and Path(name).name not in args.case):
            continue
        expected = run(oracle, tests/name, 15, upstream=True)
        candidate = run(runtime, tests/name, 15, upstream=True)
        diff = [key for key in ('exit', 'stdout', 'stderr', 'files')
                if comparable(expected, key) != comparable(candidate, key)]
        if expected['exit'] != 0:
            status = 'ORACLE_FAIL'
        elif not candidate['binary_unchanged']:
            status = 'RUNTIME_CHANGED'
        elif 'skip' in expected['stdout'].lower() or 'skip' in candidate['stdout'].lower():
            status = 'SKIPPED'
        elif candidate['exit'] is None:
            status = 'TIMEOUT'
        elif candidate['exit'] < 0:
            status = 'CRASH'
        elif (candidate['exit'] and '/test/common/' in candidate['stderr']
              and 'Cannot find module' in candidate['stderr']):
            status = 'FAIL_HELPER'
        elif diff:
            status = 'FAIL'
        else:
            status = 'PASS'
        print(status, name)
        report['cases'].append({'name': name, 'status': status, 'differences': diff,
                                'node': expected, 'standalone': candidate})
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    return int(any(case['status'] != 'PASS' for case in report['cases']))


if __name__ == '__main__':
    raise SystemExit(main())
