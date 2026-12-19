#!/usr/bin/env python3
"""Pair raw integration outcomes without combining standalone and V8 results."""

import argparse
import json
from pathlib import Path

from nodecute import VM_TESTS


def read(path):
    return json.loads(path.read_text()) if path.is_file() else {}


def status(path):
    receipt = read(path)
    if 'status' in receipt:
        return receipt['status']
    if 'code' in receipt:
        return 'PASS' if receipt['code'] == 0 else 'FAIL'
    return 'RUNNING' if 'started' in receipt else 'NOT_RUN'


def collect(results, local, dsh, variant):
    def command(name):
        return status(results / f'{variant}.{name}.json')

    suite = {
        'build': {key: command(key) for key in ('configure', 'build', 'manifest',
                  'smoke-configure', 'smoke-build', 'emoon-build')},
        'sources': read(results / f'{variant}.path-hashes.json'),
        'oracle': {key: command('oracle-' + key) for key in VM_TESTS},
        'loader': read(results / f'{variant}.loader.json'),
        'programs': {},
        'emoon': {key: command(key) for key in ('smoke', 'acceptance', 'app-exit',
                  'app-path', 'app-bundled', 'shim-host-ipc', 'shim-reentry', 'shim-recovery',
                  'emoon-host-ipc', 'emoon-reentry', 'emoon-recovery', 'audit', 'dsh-loopback')},
    }
    for program in ('node', 'shim', 'emoon'):
        prefix = f'{variant}.{program}'
        path = read(results / (prefix + '-path.json'))
        entry = {
            'link': command(program + '-ldd'),
            'proof': command(program + '-proof'),
            'executable_sha256': path.get('target_sha256'),
            'path': path.get('status', 'NOT_RUN'),
            'case_count': path.get('actual_count'),
            'official': path.get('official_counts'),
            'vm': {case: command(program + '-' + case) for case in VM_TESTS},
        }
        if entry['proof'] == 'PASS':
            entry['observed'] = read(results / (prefix + '-proof.stdout'))
        if dsh:
            report = read(dsh / (prefix + '.dsh-cli.json'))
            exports = read(dsh / (prefix + '.dsh-exports.json'))
            entry['dsh'] = {
                'cli': {name: row['status'] for name, row in report.get('cases', {}).items()},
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
                                            'shim-reentry', 'emoon-reentry')}
    return suite


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--results', type=Path, required=True)
    parser.add_argument('--local', type=Path, help='Results from loopback.py --headless')
    parser.add_argument('--dsh', type=Path, help='Results from dsh.py --variant ...')
    opt = parser.parse_args()
    report = {'config': read(opt.results / 'features.json')}
    for label in ('baseline', 'replacement'):
        report[label] = collect(opt.results, opt.local, opt.dsh, label)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
