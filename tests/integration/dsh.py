#!/usr/bin/env python3
"""Optional DeepSeek Harness upstream host build and direct entry point checks."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from nodecute import HERE, SOURCES, Pair, sha256, write_json


def build(pair, store):
    dsh = pair.work / 'dsh'
    pnpm_dir = pair.work / 'pnpm'
    pair.extract('dsh.tar.gz', dsh)
    pair.extract('pnpm.tgz', pnpm_dir)
    source = SOURCES['dsh.tar.gz']
    if sha256(dsh / 'pnpm-lock.yaml') != source['lock_sha256']:
        raise ValueError('Unexpected DeepSeek Harness lockfile')
    pnpm = pnpm_dir / 'bin/pnpm.cjs'
    env = dict(
        CI='1', GOMAXPROCS='3', RAYON_NUM_THREADS='3',
        DSH_CLIENT_COMMIT_HASH=source['url'].split('/')[-1],
        DSH_TELEMETRY_DISABLED='1', NPM_CONFIG_USERCONFIG='/dev/null',
        NPM_CONFIG_GLOBALCONFIG='/dev/null', pnpm_config_verify_deps_before_run='error',
        XDG_CONFIG_HOME=str(pair.work / 'config'),
        XDG_STATE_HOME=str(pair.work / 'state'),
    )
    network_env = {
        key: os.environ[key]
        for key in ('NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTPS_PROXY', 'HTTP_PROXY',
                    'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy')
        if os.environ.get(key)
    }
    node = ['nice', '-n', '10', pair.node]
    import_method = 'copy' if store else 'auto'
    command = [*node, pnpm, 'install', '--frozen-lockfile', '--ignore-scripts',
               f'--config.package-import-method={import_method}', '--reporter', 'append-only']
    if store:
        # Use the read-only, pre-populated content-addressable store. pnpm
        # also needs cached package metadata for its release-age checks.
        command += ['--offline', '--frozen-store', '--store-dir', store.resolve()]
        env.update(pnpm_config_offline='true', npm_config_offline='true')
        pair.env.pop('XDG_CACHE_HOME')
    else:
        command += ['--store-dir', pair.work / 'pnpm-store']
    pair.run('install', command, env=env, passthrough_env=network_env, cwd=dsh, timeout=900)
    pair.env['XDG_CACHE_HOME'] = str(pair.work / 'cache')
    tools = env | {'PATH': str(dsh / 'node_modules/.bin') + ':' + pair.env['PATH']}
    # These are the three steps of upstream's build:lib:host. Loading tsx as
    # a Node import also works on hosts that disallow tsx CLI's IPC listener.
    pair.run('host-libraries', [*node, '--import', 'tsx',
             'scripts/compile-referenced-projects.ts', 'host-libraries'],
             cwd=dsh, env=tools, timeout=1200)
    pair.run('host-types', [*node, 'scripts/tsc-compat/bin.ts', '-p', 'tsconfig.host.json'],
             cwd=dsh, env=tools, timeout=1200)
    pair.run('bundle', [*node, pnpm, '--filter', '@deepseek-ai/dsh-desktop', 'run', 'bundle'],
             cwd=dsh, env=env)
    inputs = [f'apps/{p}' for p in ('desktop/lib/main.js', 'desktop-host/lib/index.js',
                                   'cli/lib/bin.js')]
    write_json(pair.output / 'dsh-binaries.json', {p: sha256(dsh / p) for p in inputs})


def inventory(pair):
    dsh = pair.work / 'dsh'
    checkout = pair.work / 'dsh-audit'
    source = Path('targets/deepseek-harness/pin_baseline.mjs')
    # pin_baseline always rewrites docs. Keep the emoon fixtures untouched.
    (checkout / source.parent).mkdir(parents=True, exist_ok=True)
    shutil.copyfile(pair.emoon / source, checkout / source)
    pair.run('inventory', [pair.node, source, '--skip-clone', '--clone-dir', dsh,
             '--build-dir', dsh / 'apps/desktop/lib'], cwd=checkout)
    generated = checkout / 'docs/dsh-desktop-baseline.json'
    pin = json.loads(generated.read_text())['pinned']
    if (pin['upstreamSha'] != SOURCES['dsh.tar.gz']['url'].split('/')[-1] or
            pin['actualPackageVersion'] != pin['packageVersion'] or
            pin['pnpmLockSha256'] != SOURCES['dsh.tar.gz']['lock_sha256']):
        raise ValueError('The local DSH build differs from the pinned emoon baseline')
    for path in generated.parent.glob('dsh-desktop-baseline*.json'):
        shutil.copyfile(path, pair.output / path.name)


def inspect_addon(pair):
    """Distinguish the entry ABI from modules required at the application layer."""
    dsh = pair.work / 'dsh'
    package = 'node-addon-require-builtin-linux-x64-gnu'
    root = dsh / f'node_modules/.pnpm/{package}@0.1.10/node_modules/{package}'
    build = json.loads((root / 'prebuilds.json').read_text())['binaries'][0]
    binary = root / build['path']
    dynamic = pair.run('link', ['readelf', '--dynamic', binary]).read_text()
    imports = pair.run('imports', ['nm', '--dynamic', '--undefined-only', '--demangle',
                                   binary]).read_text()
    exports = pair.run('exports', ['nm', '--dynamic', '--defined-only', '--demangle',
                                   binary]).read_text()
    source = dsh / 'packages/boot/app-boot/src/profile-resolution/resolver.ts'
    internal = {}
    for number, line in enumerate(source.read_text().splitlines(), 1):
        call = re.search(r"addon\.requireBuiltin\('(internal/[^']+)'\)", line)
        if call:
            internal[call.group(1)] = number
    # A symbol name in a data section is only a hint about runtime probes.
    # It does not establish which ones ran, or that every name is required.
    data = binary.read_bytes().split(b'\x00')
    write_json(pair.output / 'dsh-addon.json', {
        'package': package, 'version': json.loads((root / 'package.json').read_text())['version'],
        'build': build, 'sha256': sha256(binary),
        'needed': re.findall(r'\(NEEDED\).*?\[([^\]]+)\]', dynamic),
        'node_api_registration': 'napi_register_module_v1' in exports,
        'node_api_import_count': len(re.findall(r'\b(?:napi_|node_api_)\w+', imports)),
        'direct_node_v8_cpp_imports': [s.strip() for s in imports.splitlines()
                                       if 'v8::' in s or 'node::' in s],
        'imports_dlsym': 'dlsym' in imports,
        'embedded_symbol_strings': {
            key: sum(bool(re.match(prefix, item)) for item in data)
            for key, prefix in [('v8', rb'_ZNK?2v8'), ('node', rb'_ZNK?4node')]
        },
        'resolver_source': str(source.relative_to(dsh)), 'resolver_sha256': sha256(source),
        'internal_modules_by_line': internal,
    })


def runtime_exports(pair, label, executable):
    """Compare only public Node-API names. Shared-library exports are not counted."""
    imports = (pair.output / 'dsh.imports.stdout').read_text()
    required = set(re.findall(r'\b(?:napi_|node_api_)\w+', imports))
    command = ['nm', '--dynamic', '--defined-only', '--format=just-symbols', str(executable)]
    result = subprocess.run(command, capture_output=True, text=True, env=pair.env, timeout=30)
    exported = {name for name in result.stdout.splitlines()
                if name.startswith(('napi_', 'node_api_'))}
    write_json(pair.output / f'{label}.dsh-exports.json', {
        'command': command, 'code': result.returncode, 'stderr': result.stderr,
        'executable_sha256': sha256(executable), 'filtered_stdout': sorted(exported),
        'addon_requires': len(required), 'addon_present': len(required & exported),
        'addon_missing': sorted(required - exported),
    })
    if result.returncode:
        pair.failures.append(label + '.dsh-exports')


def check_cli(pair, label, executable, extra_args=()):
    pair.label = label
    cli = pair.work / 'dsh/apps/cli/lib/bin.js'
    base = {'DSH_TELEMETRY_DISABLED': '1', 'PATH': '/nonexistent'}
    if label.endswith(('.shim', '.emoon')):
        base['ELECTRON_RUN_AS_NODE'] = '1'
    cases = [('version', ['--version'], 0), ('help', ['--help'], 0),
             ('profile', ['--profile'], 1)]
    # Upstream's dump modes parse and compose YAML without starting plugins
    # or executing a service. Each invocation gets an empty, isolated home.
    for profile in ('headless', 'web', 'acp', 'sdk', 'sdk-minimal', 'sdk-preset'):
        cases.append(('dump-' + profile, ['--profile', profile, '--dump-default-config'], 0))
    cases.append(('overlay', ['--profile', 'sdk-minimal', '--dump-config',
                               '--patch', 'fixture.yml'], 0))
    summary = {'executable': str(executable), 'sha256': sha256(executable),
               'runtime_args': list(extra_args),
               'entry': str(cli), 'entry_sha256': sha256(cli), 'cases': {}}
    for name, args, expected in cases:
        with tempfile.TemporaryDirectory(prefix='dsh-cli-', dir=pair.temp) as tmp:
            work = Path(tmp)
            env = base | {'TMPDIR': tmp, 'DSH_HOME': str(work / 'home'),
                          'DSH_AGENTS_HOME': str(work / 'agents'),
                          'XDG_CONFIG_HOME': str(work / 'config'),
                          'XDG_DATA_HOME': str(work / 'data'),
                          'XDG_CACHE_HOME': str(work / 'cache'),
                          'XDG_STATE_HOME': str(work / 'state')}
            if name == 'overlay':
                (work / 'fixture.yml').write_text(
                    '- insert:\n    - id: fixture-node-mbt\n      name: "example-fixture"\n')
            path = pair.run('dsh-' + name, [executable, *extra_args, cli, *args], cwd=work, env=env,
                            required=False, timeout=30, expected_code=expected)
            effects = {str(file.relative_to(work)): sha256(file)
                       for file in sorted(work.rglob('*')) if file.is_file()}
            write_json(path.with_suffix('.files.json'), effects)
            receipt = json.loads(path.with_suffix('.json').read_text())
            different = []
            if receipt['code'] != expected:
                different.append('code')
            if expected == 0 and not path.read_text().strip():
                different.append('missing output')
            if (name.startswith('dump-') or name == 'overlay') and not any(
                    f.endswith('/cordis.yml') for f in effects):
                different.append('missing profile')
            if name == 'overlay' and 'fixture-node-mbt' not in path.read_text():
                different.append('missing overlay')
            if label != 'oracle':
                def reference(suffix):
                    return pair.output / f'oracle.dsh-{name}.{suffix}'
                original = json.loads(reference('json').read_text())
                if original['code'] != expected:
                    different.append('reference failed')
                for suffix in ('stdout', 'stderr'):
                    # The overlay's source comment includes the random home directory.
                    oracle = reference(suffix).read_bytes().replace(original['cwd'].encode(), b'<TMP>')
                    actual = path.with_suffix('.' + suffix).read_bytes().replace(tmp.encode(), b'<TMP>')
                    if oracle != actual:
                        different.append(suffix)
                if json.loads(reference('files.json').read_text()) != effects:
                    different.append('files')
            result = dict(status='DIFF' if different else 'PASS', code=receipt['code'],
                          different=different, stdout_bytes=path.stat().st_size, files=len(effects))
            if receipt['status'] in ('CRASH', 'TIMEOUT', 'NOT_RUN'):
                result['status'] = receipt['status']
            summary['cases'][name] = result
            if different:
                pair.failures.append(label + '.dsh-' + name + '-comparison')
    write_json(pair.output / f'{label}.dsh-cli.json', summary)
    return base


def lifecycle(pair, label, executable, extra_args=()):
    """A synthetic, local-only profile through the unmodified DSH CLI."""
    pair.label = label
    runtime_exports(pair, label, executable)
    with tempfile.TemporaryDirectory(prefix='dsh-lifecycle-', dir=pair.temp) as tmp:
        work = Path(tmp)
        home = work / 'home'
        profile = home / 'profiles/example'
        bundle = profile / 'node_modules/example-bundle'
        bundle.mkdir(parents=True)
        write_json(profile / 'package.json', {
            'name': 'dsh-profile-example', 'private': True, 'dependencies': {},
            'dsh': {'profile': {'bundles': ['example-bundle']}},
        })
        (profile / 'cordis.patch.yml').write_text('[]\n')
        write_json(bundle / 'package.json', {
            'name': 'example-bundle', 'type': 'module', 'version': '1.0.0',
            'dsh': {'bundle': {'patch': './cordis.patch.yml'}},
        })
        plugin = bundle / 'fixture.mjs'
        shutil.copyfile(HERE / 'dsh-fixture.mjs', plugin)
        (bundle / 'cordis.patch.yml').write_text(
            f'- insert:\n    - id: local-fixture\n      name: {plugin.as_uri()}\n'
            '      config:\n        greeting: hello\n')
        env = {'PATH': '/nonexistent', 'TMPDIR': tmp, 'DSH_HOME': str(home),
               'DSH_AGENTS_HOME': str(work / 'agents'), 'DSH_TELEMETRY_DISABLED': '1',
               'XDG_CONFIG_HOME': str(work / 'config'), 'XDG_CACHE_HOME': str(work / 'cache'),
               'XDG_STATE_HOME': str(work / 'state'), 'XDG_DATA_HOME': str(work / 'data')}
        if label.endswith(('.shim', '.emoon')):
            env['ELECTRON_RUN_AS_NODE'] = '1'
        path = pair.run('dsh-lifecycle', [executable, *extra_args, pair.work / 'dsh/apps/cli/lib/bin.js',
                        '--profile', 'example'], cwd=work, env=env, required=False, timeout=30)
        messages = home / 'messages.txt'
        events = messages.read_text().splitlines() if messages.is_file() else []
        status = json.loads(path.with_suffix('.json').read_text())['status']
        if status == 'PASS' and (events != ['start hello', 'settled', 'disposed']
                                 or path.read_bytes() or path.with_suffix('.stderr').read_bytes()):
            status = 'DIFF'
            pair.failures.append(label + '.dsh-lifecycle-events')
        write_json(path.with_suffix('.events.json'), {'status': status, 'events': events,
                                                      'executable': str(executable),
                                                      'executable_sha256': sha256(executable),
                                                      'runtime_args': list(extra_args),
                                                      'plugin_sha256': sha256(plugin)})


def check(pair, label, executable):
    env = check_cli(pair, label, executable)
    pair.run('dsh-host', [pair.node, HERE / 'dsh_host.mjs', executable, pair.work / 'dsh'],
             cwd=pair.temp, timeout=45, required=False,
             contains=['"messages":["starting","shutdown-complete"]'])
    pair.run('dsh-audit', [executable, 'targets/deepseek-harness/audit_api_coverage.mjs',
             pair.output / 'dsh-desktop-baseline.json'], cwd=pair.emoon, env=env, required=False,
             contains=['runtimeCoveragePct'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--work', type=Path, required=True)
    parser.add_argument('--archives', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--node', default=os.environ.get('NODE26', 'node'))
    parser.add_argument('--build', action='store_true', help='Extract and compile DSH in new folders')
    parser.add_argument('--offline-store', type=Path, help='Use a populated read-only pnpm store')
    parser.add_argument('--variant', action='append', choices=('baseline', 'replacement'))
    parser.add_argument('--standalone', type=Path, help='Also run the DSH CLI on node.mbt')
    parser.add_argument('--standalone-arg', action='append', default=[],
                        help='Extra CLI argument passed only to --standalone')
    parser.add_argument('--lifecycle', action='store_true',
                        help='Also start and stop a local-only DSH profile with a fixture plugin')
    parser.set_defaults(jobs=1)
    opt = parser.parse_args()
    pair = Pair(opt)
    pair.label = 'dsh'
    version = pair.run('node-version', [pair.node, '--version'])
    if version.read_text().strip() != 'v26.15.0':
        raise ValueError('Use Node.js v26.15.0 as the reference')
    if opt.build:
        build(pair, opt.offline_store)
    pair.env.pop('HOME', None)
    inventory(pair)
    if opt.lifecycle:
        inspect_addon(pair)
    check(pair, 'oracle', pair.node)
    if opt.lifecycle:
        lifecycle(pair, 'oracle', pair.node)
    if opt.standalone:
        check_cli(pair, 'standalone', opt.standalone.resolve(), opt.standalone_arg)
        if opt.lifecycle:
            lifecycle(pair, 'standalone', opt.standalone.resolve(), opt.standalone_arg)
    for variant in opt.variant or []:
        pair.use(variant)
        for name, exe in [('node', pair.src / 'out/Release/node'),
                          ('shim', pair.smoke), ('emoon', pair.binary)]:
            check(pair, variant + '.' + name, exe)
            if opt.lifecycle:
                lifecycle(pair, variant + '.' + name, exe)
    if pair.failures:
        raise SystemExit('Failed checks: ' + ', '.join(pair.failures))


if __name__ == '__main__':
    main()
