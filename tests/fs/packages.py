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
    parser.add_argument('--extended', action='store_true',
                        help='Include @humanfs/node, chokidar, glob, path-scurry and readdirp in --modules')
    parser.add_argument('--tooling', action='store_true',
                        help='Include globbing, file caches, logging and precompressed assets')
    parser.add_argument('--serve', action='store_true',
                        help='Also serve encoded assets from a loopback HTTP server on an ephemeral port')
    parser.add_argument('--npm-modules', type=Path, help='Also check the pinned npm filesystem and manifest packages')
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
              'node_sha256': digest(oracle), 'runtime_sha256': digest(runtime),
              'environment': {'LANG': 'C.UTF-8', 'TZ': 'UTC', 'TMPDIR': 'per-case cwd'}}
    cases = [(script, modules) for script in sorted((HERE/'packages').glob('*.cjs'))]
    pins = [(modules, 'graceful-fs', '4.2.12'), (modules, 'watchpack', '2.8.1')]
    extra = HERE/'packages'/'extra'
    if args.extended:
        pins.extend([(modules, 'chokidar', '6.0.1'), (modules, 'glob', '15.0.9'),
                     (modules, 'readdirp', '5.1.1'), (modules, 'path-scurry', '4.1.4'),
                     (modules, '@humanfs/node', '0.16.8'), (modules, '@humanfs/core', '0.19.2'),
                     (modules, '@humanwhocodes/retry', '0.4.3')])
        cases.extend([(extra/'glob.cjs', modules), (extra/'chokidar.mjs', modules),
                      (extra/'humanfs.mjs', modules), (extra/'devwatch.mjs', modules)])
    if args.tooling or args.serve:
        pins.extend([(modules, 'tinyglobby', '0.2.17'), (modules, 'fdir', '6.5.0'),
                     (modules, 'picomatch', '4.0.7')])
    if args.tooling:
        pins.extend([(modules, 'find-up', '5.0.0'),
                     (modules, 'file-entry-cache', '11.1.7'), (modules, 'flat-cache', '6.1.25'),
                     (modules, 'cacheable', '2.6.0'), (modules, 'flatted', '3.6.1'),
                     (modules, 'hookified', '3.3.0'),
                     (modules, 'read-cache', '1.0.2'), (modules, 'sonic-boom', '4.2.1'),
                     (modules, 'atomic-sleep', '1.0.0')])
        cases.extend([(extra/'tooling.cjs', modules), (extra/'sonic.cjs', modules),
                      (extra/'cache.cjs', modules), (extra/'assets.cjs', modules)])
    if args.serve:
        pins.extend([(modules, 'serve-static', '2.2.1'), (modules, 'send', '1.2.1'),
                     (modules, 'on-finished', '2.4.2'), (modules, 'mime-types', '3.0.2')])
        cases.append((extra/'serve.cjs', modules))
        report['loopback'] = {'address': '127.0.0.1', 'port': 0,
                              'prepare_sha256': digest(extra/'assets.cjs')}
    if args.npm_modules:
        bundled = args.npm_modules.resolve(strict=True)
        pins.extend([(bundled, 'write-file-atomic', '7.0.1'), (bundled, 'signal-exit', '4.1.0'),
                     (bundled, '@npmcli/fs', '5.0.0'), (bundled, '@npmcli/package-json', '7.0.5'),
                     (bundled, '@npmcli/installed-package-contents', '4.0.0')])
        cases.extend([(extra/'atomic.cjs', bundled), (extra/'npm.cjs', bundled)])
    for root, name, pin in pins:
        path = root/name
        package = json.loads((path/'package.json').read_text())
        if (package['name'], package['version']) != (name, pin):
            parser.error('Expected ' + name + '@' + pin)
        files = sorted(f for f in path.rglob('*') if f.is_file() and
                       (f.name == 'package.json' or f.suffix in {'.js', '.cjs', '.mjs'}))
        report['packages'][name] = {'version': pin, 'main': package.get('main'),
                                    'sha256': {str(f.relative_to(path)): digest(f) for f in files}}
    for script, root in cases:
        expected = run(oracle, script, 15, argv=[root])
        candidate = run(runtime, script, 15, argv=[root])
        diff = [key for key in ('exit', 'stdout', 'stderr', 'files') if expected[key] != candidate[key]]
        if (script.name == 'serve.cjs' and 'listen EPERM' in expected['stderr']
                and 'listen EPERM' in candidate['stderr']):
            status = 'NOT_RUN'
        elif expected['exit'] != 0 or 'done' not in expected['stdout'].splitlines():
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
