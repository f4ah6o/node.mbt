#!/usr/bin/env python3
"""Run emoon's local HTTP and optional headless subprocess acceptance checks."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time


UPSTREAM = {
    'targets/deepseek-harness/verify_nodecute_libnode.mjs':
        '271f199921a14f4c722125d3a695f859862cb42458c3e86df93e5724db817f06',
    'targets/deepseek-harness/gate2_host_ipc.mjs':
        'a539b5a8b46eccfa28bf442fb025442097ebc1ee068ba2eae9393e63ce8d863d',
    'targets/deepseek-harness/audit_api_coverage.mjs':
        '7ba0c599f0cd3b77df495be004e6781ba954bbc7ee90f7e8b7d724316efba8ea',
    'docs/dsh-desktop-baseline.json':
        '23a67166434b1ce5e8d37bf336aeb70cf855d2aa9194ee61105373f20bdef704',
    'electron_v2/electron_module_js.mbt':
        'a8e71ca67bcfa66d9bb5c50ffc800bff0705dae4fb61c63e7228acb0b29ccde7',
    'tests/acceptance/run_suite.mjs':
        '8e343b6ab96368d16a4eb65f9b777040af7153567e7b37fc9022349d31587d8c',
    'tests/acceptance/node_mode_reentry.mjs':
        'c460e5cd1365f14b91fee08c741c315a66d8921b9f3fe34f559cd484a2524517',
    'tests/acceptance/main_exit.mjs':
        '2f7ac32a9b01bb9997b7ffb40e1736e7d9dee40cc6ea668510e0fb6a905c24ac',
    'tests/fixtures/minimal-electron-app-vfs.manifest.json':
        '5ab59a1f9db79c4eafff27b335557397aae5b91af730a4a19917ad4478cb3d74',
}


def check(out, name, argv, validate):
    record = {'command': list(map(str, argv)), 'started': time.time(), 'status': 'RUNNING'}
    receipt = out / (name + '.json')
    receipt.write_text(json.dumps(record, indent=2) + '\n')
    with tempfile.TemporaryDirectory(prefix='node-mbt-emoon-') as cwd:
        env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'TMPDIR': cwd,
               'EMOON_USER_DATA_DIR': cwd, 'EMOON_DISABLE_WINDOW_HOST': '1',
               'DSH_HOME': cwd, 'DSH_TELEMETRY_DISABLED': '1',
               'XDG_CONFIG_HOME': cwd, 'XDG_CACHE_HOME': cwd, 'XDG_DATA_HOME': cwd}
        try:
            p = subprocess.run(argv, env=env, cwd=cwd, capture_output=True, text=True, timeout=180)
            record.update(code=p.returncode, stdout=p.stdout, stderr=p.stderr, cwd=cwd,
                          status='CRASH' if p.returncode < 0 else 'FAIL')
            if p.returncode == 0 and validate(p.stdout):
                record['status'] = 'PASS'
        except subprocess.TimeoutExpired as error:
            record.update(code=None, status='TIMEOUT', cwd=cwd,
                          stdout=(error.stdout or b'').decode(errors='replace'),
                          stderr=(error.stderr or b'').decode(errors='replace'))
    record.update(finished=time.time())
    receipt.write_text(json.dumps(record, indent=2) + '\n')
    print(name, record['status'], receipt)
    return record['status'] == 'PASS'


def verify(work, out, node, label, headless):
    lib = work / f'{label}-libnode'
    shim = work / f'{label}-smoke/emoon_node_smoke'
    emoon = (work / f'{label}-runtime/moon/native/release/build'
             / 'f4ah6o/emoon/cmd/emoon/emoon.exe')
    manifest = lib / 'nodecute-manifest.json'
    for path in (manifest, shim, emoon):
        # The upstream script skips missing executables. Require both here.
        if not path.is_file() or not path.resolve().is_relative_to(work):
            raise ValueError(f'Missing or external build artifact: {path}')
    if json.loads(manifest.read_text())['profile'] != 'cute-emoon':
        raise ValueError(f'Unexpected nodecute profile in {manifest}')
    report = out / f'{label}.dsh-report.json'
    argv = [node, work / 'emoon/targets/deepseek-harness/verify_nodecute_libnode.mjs',
            '--libnode-dir', lib, '--smoke', shim, '--emoon', emoon, '--report-out', report]

    def dsh_passed(stdout):
        if not report.is_file() or 'Verification PASS' not in stdout:
            return False
        checks = json.loads(report.read_text())['checks']
        return all(checks.get(target + 'Builtins', {}).get('httpBody') == 'dsh-http-ok'
                   and 'PASS' in checks.get(target + 'Gate2Ipc', '')
                   for target in ('smoke', 'emoon'))

    passed = [check(out, label + '.dsh-loopback', argv, dsh_passed)]
    if headless:
        suite = work / 'emoon/tests/acceptance'
        passed.append(check(out, label + '.acceptance', [node, suite / 'run_suite.mjs', emoon],
                      lambda s: '"realLibnodeLinked": true' in s and '"runAsNodeExitCode": 42' in s))
        passed.append(check(out, label + '.app-exit', [node, suite / 'main_exit.mjs', emoon],
                      lambda s: 'embedded Main success/failure distinction PASS' in s))
        for kind, target in [('shim', shim), ('emoon', emoon)]:
            passed.append(check(out, f'{label}.{kind}-reentry',
                          [node, suite / 'node_mode_reentry.mjs', target],
                          lambda s: 'Node reentry PASS: v26.15.0' in s))
    return all(passed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--work', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--variant', choices=('baseline', 'replacement'))
    parser.add_argument('--headless', action='store_true',
                        help='Also run the upstream non-graphical subprocess checks')
    opt = parser.parse_args()
    work = opt.work.resolve()
    out = opt.out.resolve()
    node = opt.node.resolve()
    for name, expected in UPSTREAM.items():
        source = work / 'emoon' / name
        if hashlib.sha256(source.read_bytes()).hexdigest() != expected:
            raise ValueError(f'Different emoon source: {name}')
    if subprocess.check_output([node, '--version'], env={}, text=True).strip() != 'v26.15.0':
        raise ValueError('Use Node.js v26.15.0')
    out.mkdir(parents=True, exist_ok=True)
    labels = [opt.variant] if opt.variant else ['baseline', 'replacement']
    passed = [verify(work, out, node, label, opt.headless) for label in labels]
    return 0 if all(passed) else 1


if __name__ == '__main__':
    raise SystemExit(main())
