#!/usr/bin/env python3
"""Run the upstream emoon VM checks with an independent CLI and the Node oracle."""

import argparse
from collections import Counter
import json
from pathlib import Path
import tempfile

from nodecute import Pair, VM_TESTS, sha256, vm_result, write_json


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--work', type=Path, required=True, help='Prepared nodecute work directory')
    parser.add_argument('--output', type=Path, required=True)
    parser.set_defaults(archives=None, jobs=1)
    opt = parser.parse_args()
    pair = Pair(opt)
    runtime = opt.runtime.resolve(strict=True)
    if runtime.samefile(pair.node):
        parser.error('Provide the independent CLI and a distinct Node oracle')
    report = {'mode': 'standalone-emoon-vm', 'reference_sha256': sha256(pair.node),
              'runtime_sha256': sha256(runtime), 'tests': {}}
    pair.env.pop('HOME', None)
    version = pair.run('node-version', [pair.node, '--version'])
    if version.read_text().strip() != 'v26.15.0':
        parser.error('Use Node.js v26.15.0')
    for case in VM_TESTS:
        script = pair.emoon / 'tests/acceptance' / (case + '.mjs')
        row = {'sha256': sha256(script)}
        report['tests'][case] = row
        for label, executable in [('oracle', pair.node), ('standalone', runtime)]:
            pair.label = label
            with tempfile.TemporaryDirectory(prefix='emoon-vm-', dir=pair.temp) as temp:
                # No host node or npm on PATH. A subprocess asking for node
                # by name receives the executable currently under test.
                bin_dir = Path(temp) / 'bin'
                bin_dir.mkdir()
                (bin_dir / 'node').symlink_to(executable)
                env = dict(PATH=str(bin_dir), TMPDIR=temp, XDG_CACHE_HOME=temp,
                           XDG_CONFIG_HOME=temp, XDG_DATA_HOME=temp, XDG_STATE_HOME=temp,
                           EMOON_DISABLE_WINDOW_HOST='1', EMOON_USER_DATA_DIR=temp)
                out = pair.run(case, [executable, script], env=env, cwd=pair.emoon,
                               required=False, contains=['PASS'], timeout=30)
                record = out.with_suffix('.json')
                row[label] = json.loads(record.read_text())['status']
                row[label + '_record'] = record.name
        row['status'] = vm_result(pair.output, case, 'oracle.' + case, 'standalone.' + case)
    report['unchanged_runtime'] = sha256(runtime) == report['runtime_sha256']
    report['summary'] = {key: dict(Counter(row[key] for row in report['tests'].values()))
                         for key in ('oracle', 'standalone', 'status')}
    write_json(pair.output / 'standalone-vm.json', report)
    print(report['summary'])
    return int(not report['unchanged_runtime'] or set(report['summary']['status']) != {'PASS'})


if __name__ == '__main__':
    raise SystemExit(main())
