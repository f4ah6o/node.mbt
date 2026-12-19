"""Run public package entry points in the same isolated fixtures on both CLIs."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess

from run import HERE, ROOT, digest, run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--modules', type=Path, required=True, help='Directory containing installed packages')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--node', default=os.environ.get('NODE_ORACLE', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT/'dist/node-mbt')
    args = parser.parse_args()
    oracle = Path(shutil.which(args.node) or args.node).resolve(strict=True)
    runtime = args.runtime.resolve(strict=True)
    modules = args.modules.resolve(strict=True)
    version = subprocess.check_output([oracle, '--version'], env={}, text=True).strip()
    if version != 'v26.15.0':
        parser.error('Expected Node.js v26.15.0, got ' + version)
    report = {'node': version, 'packages': {}, 'cases': [],
              'environment': {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': 'per-case cwd'}}
    for name, pin in [('graceful-fs', '4.2.12'), ('watchpack', '2.8.1')]:
        path = modules/name
        package = json.loads((path/'package.json').read_text())
        if (package['name'], package['version']) != (name, pin):
            parser.error('Expected ' + name + '@' + pin)
        files = sorted([*path.rglob('*.js'), path/'package.json'])
        report['packages'][name] = {'version': pin, 'main': package['main'],
                                    'sha256': {str(f.relative_to(path)): digest(f) for f in files}}
    for script in sorted((HERE/'packages').glob('*.cjs')):
        expected = run(oracle, script, 10, argv=[modules])
        candidate = run(runtime, script, 10, argv=[modules])
        diff = [key for key in ('exit', 'stdout', 'stderr', 'files') if expected[key] != candidate[key]]
        if expected['exit'] != 0 or 'done' not in expected['stdout'].splitlines():
            status = 'ORACLE_FAIL'
        elif not candidate['binary_unchanged']:
            status = 'RUNTIME_CHANGED'
        elif candidate['exit'] is None:
            status = 'TIMEOUT'
        elif candidate['exit'] < 0:
            status = 'CRASH'
        else:
            status = 'FAIL' if diff else 'PASS'
        report['cases'].append({'name': script.name, 'sha256': digest(script), 'status': status,
                                'differences': diff, 'node': expected, 'standalone': candidate})
        print(status, script.name)
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    return int(any(case['status'] != 'PASS' for case in report['cases']))


if __name__ == '__main__':
    raise SystemExit(main())
