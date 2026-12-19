#!/usr/bin/env python3
"""Compare path results and optional unmodified upstream Node.js test files."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CASES = Path(__file__).resolve().with_name('cases.cjs')


def run(argv, cwd, extra_env=None):
    command = list(map(str, argv))
    env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'TMPDIR': str(cwd)}
    if extra_env:
        env.update(extra_env)
    result = {'command': command, 'cwd': str(cwd)}
    try:
        p = subprocess.run(command, capture_output=True, text=True, cwd=cwd,
                           env=env, timeout=15)
        result.update(code=p.returncode, stdout=p.stdout, stderr=p.stderr)
        if p.returncode < 0:
            status = 'CRASH'
        elif p.returncode:
            status = 'FAIL'
        elif '# Skipped:' in p.stdout:
            status = 'SKIP'
        else:
            status = 'PASS'
    except subprocess.TimeoutExpired as e:
        status = 'TIMEOUT'
        result.update(code=None, stdout=(e.stdout or b'').decode(errors='replace'),
                      stderr=(e.stderr or b'').decode(errors='replace'))
    except OSError as error:
        status = 'NOT_RUN'
        result.update(code=None, stdout='', stderr=str(error))
    result['status'] = status
    return result


def compare(node, target, *, library=None, official=None, extra_env=None):
    args = [CASES] + ([library] if library else [])
    artifact = library or target
    report = {'mode': 'generated-js' if library else 'builtin',
              'target_env': extra_env or {},
              'cases_sha256': hashlib.sha256(CASES.read_bytes()).hexdigest(),
              'target_sha256': hashlib.sha256(artifact.read_bytes()).hexdigest()
              if artifact.is_file() else None}
    with tempfile.TemporaryDirectory(prefix='node-mbt-path-') as tmp:
        work = Path(tmp)
        report['reference_version'] = run([node, '--version'], work)
        if report['reference_version']['stdout'].strip() != 'v26.15.0':
            raise SystemExit('The reference executable must be Node.js v26.15.0')
        # The reference loads the real Node.js builtin in both modes.
        reference = run([node, CASES], work)
        observed = run([target, *args], work, extra_env)
        report.update(reference=reference, observed=observed)
        status = observed['status']
        if reference['status'] != 'PASS':
            status = 'REFERENCE_FAIL'
        elif status == 'PASS':
            try:
                expected = json.loads(reference['stdout'])
                actual = json.loads(observed['stdout'])
            except json.JSONDecodeError:
                expected, actual = [], []
            if library:
                expected = [row for row in expected if row[0] != 'builtin']
            diffs = [{'expected': a, 'actual': b}
                     for a, b in zip(expected, actual) if a != b]
            report.update(expected_count=len(expected), actual_count=len(actual),
                          differences=diffs)
            if (not expected or diffs or len(expected) != len(actual) or
                    reference['stderr'] != observed['stderr']):
                status = 'DIFF'
        report['status'] = status
        if official:
            tests = sorted((official / 'test/parallel').glob('test-path*.js'))
            if not tests:
                raise SystemExit('No upstream path test files found')
            upstream = []
            for test in tests:
                oracle = run([node, test], work)
                candidate = run([target, test], work, extra_env)
                test_status = candidate['status']
                if oracle['status'] not in {'PASS', 'SKIP'}:
                    test_status = 'REFERENCE_FAIL'
                elif test_status in {'PASS', 'SKIP'} and (
                        test_status != oracle['status'] or
                        candidate['stdout'] != oracle['stdout'] or
                        candidate['stderr'] != oracle['stderr']):
                    test_status = 'DIFF'
                upstream.append({'file': test.name, 'status': test_status,
                                 'reference': oracle, 'observed': candidate})
            report['official'] = upstream
            report['official_counts'] = dict(Counter(test['status'] for test in upstream))
        report['overall_status'] = status
        if status == 'PASS' and any(
                test['status'] not in {'PASS', 'SKIP'} for test in report.get('official', [])):
            report['overall_status'] = 'FAIL'
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default=os.environ.get('NODE26', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT / 'dist/node-mbt')
    parser.add_argument('--library', type=Path,
                        help='Only probe the generated CJS path library on Node.js')
    parser.add_argument('--official', type=Path, help='Extracted Node.js v26.15.0 tree')
    parser.add_argument('--as-node', action='store_true',
                        help='Set ELECTRON_RUN_AS_NODE=1 for the candidate executable')
    parser.add_argument('--output', type=Path, help='Save full stdout, stderr and results')
    opt = parser.parse_args()
    if opt.library and (opt.official or opt.as_node):
        parser.error('Official and emoon checks must run through the actual executable')
    node = Path(shutil.which(opt.node) or opt.node).resolve()
    report = compare(node, node if opt.library else opt.runtime.resolve(),
                     library=opt.library and opt.library.resolve(),
                     official=opt.official and opt.official.resolve(),
                     extra_env={'ELECTRON_RUN_AS_NODE': '1'} if opt.as_node else None)
    if opt.output:
        opt.output.parent.mkdir(parents=True, exist_ok=True)
        opt.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(f"path {report['mode']} {report['status']} ({report.get('actual_count', 0)} cases)")
    if report.get('differences'):
        print(json.dumps(report['differences'][:3], ensure_ascii=False))
    for test in report.get('official', []):
        print(test['file'], test['status'])
    return 0 if report['overall_status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
