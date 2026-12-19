"""Exercise complete, unmodified Node v26.15.0 fs tests, including test/common."""
import argparse
import json
import os
import re
from pathlib import Path
import shutil
import subprocess

from run import HERE, ROOT, digest, run

# Keep the pinned case visible in the totals even when it cannot be run
# with synthetic, per-case inputs. Apply this check after every --case filter.
EXCLUDED = {
    'parallel/test-fs-promises-file-handle-readFile.js':
        'Reads the host name from procfs outside the test directory.',
}


def comparable(record, key, unordered=False):
    if key == 'stderr':
        # Preserve mismatches between the received fd and the stream's fd.
        value = re.sub(r'^fs\.close (\d+) \1$', 'fs.close <fd> <fd>', record[key], flags=re.MULTILINE)
        value = re.sub(r'^(\(node:\d+\) Warning: File descriptor )\d+(?= (?:opened|closed) )',
                       r'\1<fd>', value, flags=re.MULTILINE)
        return re.sub(r'^\(node:\d+\) ', '(node:<pid>) ', value, flags=re.MULTILINE)
    if key == 'stdout':
        value = record[key].replace(record['cwd'] + '/', '<cwd>/')
        value = re.sub(r'(\.removeme-[a-z-]+-)\d+(?=-)', r'\1<pid>', value)
        if unordered:
            value = ''.join(sorted(value.splitlines(keepends=True)))
        value = re.sub(r'^( *✔ .+) \([0-9.]+ms\)$', r'\1 (<duration>ms)', value, flags=re.MULTILINE)
        value = re.sub(r'^\d{1,2}/\d{1,2}/\d{4}, \d{1,2}:\d{2}:\d{2} [AP]M ',
                       '<wall-time> ', value, flags=re.MULTILINE)
        value = re.sub(r'^<wall-time> closed \d+$', '<wall-time> closed <fd>', value, flags=re.MULTILINE)
        return re.sub(r'^ℹ duration_ms [0-9.]+$', 'ℹ duration_ms <duration>', value, flags=re.MULTILINE)
    return record[key]


def skipped(output):
    return bool(re.search(r'^.*#\s*skip\b|^ℹ skipped [1-9]|^skip(?:ped)?\b', output, re.MULTILINE | re.I))


def main(here=HERE, timeout=15):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True, help='Unpacked Node.js v26.15.0 source tree')
    parser.add_argument('--node', default=os.environ.get('NODE_ORACLE', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT/'dist/node-mbt')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--timeout', type=int, default=timeout,
                        help='Maximum seconds per test for each executable')
    parser.add_argument('--case', action='append', help='Run selected pinned file(s) by basename')
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error('--timeout must be positive')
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
              'timeout_seconds': args.timeout,
              'runtime_sha256': digest(runtime), 'cases': [],
              'normalization': ('Warning PIDs and descriptor numbers in fd warnings and equal fs.close pairs vary per '
                                'process. node:test durations, debug timestamps and allocated close descriptors vary '
                                'per execution. Locale hour padding is outside this FS check. Temporary cwd and '
                                'generated filename PIDs are normalized. Only manifest-listed independent '
                                'completion lines are compared without ordering. Raw streams retained.'),
              'environment': {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': 'per-case cwd',
                              'NODE_TEST_DIR': 'per-case cwd'}}
    for name in pin['files']:
        if not name.startswith('parallel/') or (args.case and Path(name).name not in args.case):
            continue
        if name in EXCLUDED:
            report['cases'].append({'name': name, 'status': 'NOT_RUN', 'reason': EXCLUDED[name]})
            print('NOT_RUN', name)
            continue
        layout = name in pin.get('source_layout', [])
        unordered = name in pin.get('unordered_stdout', [])
        expected = run(oracle, tests/name, args.timeout, upstream=True, source_layout=layout)
        candidate = run(runtime, tests/name, args.timeout, upstream=True, source_layout=layout)
        diff = [key for key in ('exit', 'stdout', 'stderr', 'files')
                if comparable(expected, key, unordered) != comparable(candidate, key, unordered)]
        if expected['exit'] != 0:
            status = 'ORACLE_FAIL'
        elif not candidate['binary_unchanged']:
            status = 'RUNTIME_CHANGED'
        elif skipped(expected['stdout']) or skipped(candidate['stdout']):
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
