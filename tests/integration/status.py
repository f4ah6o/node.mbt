#!/usr/bin/env python3
"""Pair raw integration outcomes without combining standalone and V8 results."""

import argparse
from collections import Counter
import json
from pathlib import Path

from nodecute import VM_TESTS, vm_result


def read(path):
    return json.loads(path.read_text()) if path.is_file() else {}


def status(path):
    receipt = read(path)
    if 'status' in receipt:
        return receipt['status']
    if 'code' in receipt:
        return 'PASS' if receipt['code'] == 0 else 'FAIL'
    return 'RUNNING' if 'started' in receipt else 'NOT_RUN'


def app_results(folder, prefix, expected_hash):
    raw = read(folder / (prefix + '-apps.json'))
    actual = raw.get('runtime_sha256')
    binary = 'NOT_RUN'
    if actual and expected_hash:
        binary = 'PASS' if actual == expected_hash else 'DIFF'
    return {
        'status': status(folder / (prefix + '-apps-suite.json')),
        'same_executable': binary,
        'summary': raw.get('summary'),
        'cases': {r['name']: r['status'] for r in raw.get('tests', [])},
        'lock_sha256': raw.get('package_lock_sha256'),
    }


def collect(results, local, dsh, variant, extra_apps=()):
    def command(name):
        return status(results / f'{variant}.{name}.json')

    suite = {
        'build': {key: command(key) for key in ('configure', 'build', 'manifest',
                  'smoke-configure', 'smoke-build', 'emoon-build')},
        'sources': read(results / f'{variant}.path-hashes.json'),
        'js2c': read(results / f'{variant}.js2c.json'),
        'oracle': {key: command('oracle-' + key) for key in VM_TESTS},
        'loader': read(results / f'{variant}.loader.json'),
        'contexts': {key: command(key) for key in ('hosted-build', 'main-reply',
                     'clone-upstream', 'clone-build', 'clone-native')},
        'cloning': read(results / f'{variant}.clone-details.json'),
        'programs': {},
        'emoon': {key: command(key) for key in ('smoke', 'acceptance', 'app-exit',
                  'app-path', 'app-bundled', 'shim-host-ipc', 'shim-reentry', 'shim-recovery',
                  'emoon-host-ipc', 'emoon-reentry', 'emoon-recovery', 'audit', 'dsh-loopback')},
    }
    for program in ('node', 'shim', 'emoon'):
        prefix = f'{variant}.{program}'
        path = read(results / (prefix + '-path.json'))
        digest = path.get('target_sha256')
        entry = {
            'link': command(program + '-ldd'),
            'proof': command(program + '-proof'),
            'executable_sha256': digest,
            'path': path.get('status', 'NOT_RUN'),
            'input_sha256': path.get('cases_sha256'),
            'case_count': path.get('actual_count'),
            'official': path.get('official_counts'),
            'official_cases': {r['file']: r['status'] for r in path.get('official', [])},
            'apps': app_results(results, prefix, digest),
            'extra_apps': {folder.name: app_results(folder, prefix, digest) for folder in extra_apps},
            'vm': {case: command(program + '-' + case) for case in VM_TESTS},
            'vm_comparison': {case: vm_result(results, case, f'{variant}.oracle-{case}',
                                             f'{prefix}-{case}') for case in VM_TESTS},
        }
        if entry['proof'] == 'PASS':
            entry['observed'] = read(results / (prefix + '-proof.stdout'))
        if local:
            entry['dsh_ready'] = status(local / (prefix + '.dsh-ready.json'))
        if dsh:
            report = read(dsh / (prefix + '.dsh-cli.json'))
            exports = read(dsh / (prefix + '.dsh-exports.json'))
            entry['dsh'] = {
                'cli': {name: row['status'] for name, row in report.get('cases', {}).items()},
                'entry_sha256': report.get('entry_sha256'),
                'host': status(dsh / (prefix + '.dsh-host.json')),
                'lifecycle': status(dsh / (prefix + '.dsh-lifecycle.events.json')),
                'audit': status(dsh / (prefix + '.dsh-audit.json')),
                'addon_requires': exports.get('addon_requires'),
                'addon_present': exports.get('addon_present'),
            }
        suite['programs'][program] = entry
    if local:
        # Keep any sandbox denials alongside the separately authorized rerun.
        suite['local_rerun'] = {key: status(local / f'{variant}.{key}.json')
                                for key in ('dsh-loopback', 'acceptance', 'app-exit',
                                            'shim-reentry', 'emoon-reentry', 'oracle-ws',
                                            'node-ws', 'shim-ws', 'emoon-ws')}
        suite['local_rerun']['oracle-dsh-ready'] = status(local / 'oracle.dsh-ready.json')
    return suite


def comparison(left, right):
    """Compare individual verdicts, including failed controls, and immutable test inputs."""
    def rows(tree, key=''):
        for field, value in tree.items():
            path = f'{key}/{field}' if key else field
            if isinstance(value, dict):
                yield from rows(value, path)
            elif isinstance(value, str) and (
                    value in {'PASS', 'FAIL', 'DIFF', 'SKIP', 'REFERENCE_FAIL',
                              'CRASH', 'TIMEOUT', 'RUNNING', 'NOT_RUN', 'UNSUPPORTED'}
                    or field in ('input_sha256', 'entry_sha256', 'lock_sha256', 'source_sha256',
                                 'config_sha256', 'other_sources_sha256')):
                yield path, value

    before, after = dict(rows(left)), dict(rows(right))
    changed = {}
    unchanged = Counter()
    for key in sorted(before.keys() | after.keys()):
        a, b = before.get(key), after.get(key)
        if a != b:
            changed[key] = {'baseline': a, 'replacement': b}
        elif not key.endswith('_sha256'):
            unchanged[a] += 1
    return {'changes': changed, 'unchanged_status_fields': dict(unchanged)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--results', type=Path, required=True)
    parser.add_argument('--local', type=Path, help='Results from loopback.py --headless')
    parser.add_argument('--dsh', type=Path, help='Results from dsh.py --variant ...')
    parser.add_argument('--extra-apps', action='append', type=Path, default=[],
                        help='Additional --step apps output folder. May be repeated.')
    opt = parser.parse_args()
    if len({folder.name for folder in opt.extra_apps}) != len(opt.extra_apps):
        parser.error('Give each additional application result directory a unique name')
    report = {'config': read(opt.results / 'features.json'),
              'ffi_stub_owner_reply': status(opt.results / 'common.owner-reply-fixture.json')}
    for label in ('baseline', 'replacement'):
        report[label] = collect(opt.results, opt.local, opt.dsh, label, opt.extra_apps)
    report['comparison'] = comparison(report['baseline'], report['replacement'])
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
