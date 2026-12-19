#!/usr/bin/env python3
"""Build and exercise paired nodecute and emoon copies. See README.md."""

import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
SOURCES = json.loads((HERE / 'sources.json').read_text())
NODE = 'node-v26.15.0.tar.xz'
STEPS = ('prepare', 'configure', 'compile', 'js2c', 'stage', 'embed', 'test', 'loader', 'contexts')
# Keep auto-detected features (e.g. Temporal via a local Rust installation) identical.
NODE_ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin'}
EMOON_EXE = 'moon/native/release/build/f4ah6o/emoon/cmd/emoon/emoon.exe'
VM_TESTS = ('ipc_send', 'main_loader_ipc', 'main_loader_authority', 'menu_quit',
            'protocol_load_url_virtual', 'preload_document', 'web_primitives', 'web_request',
            'electron_virtual_module', 'fetch_post', 'svg_parser', 'ws_client', 'ws_owner', 'ws_wire',
            'preload_sandbox_isolation')
APP_GROUPS = ('semver', 'commander', 'yaml', 'tsc', 'prettier', 'acorn', 'marked',
              'eslint', 'webpack', 'babel', 'terser', 'postcss', 'asar')
EXTRA_APPS = ('vue', 'svelte', 'protobuf', 'rollup', 'mocha', 'kysely', 'hydrate')
NETWORK_APPS = ('express', 'ws', 'hono', 'fastify', 'socketio', 'axios', 'undici',
                'node-fetch', 'react', 'graphql')


def sha256(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n')


def vm_result(folder, case, reference, candidate):
    """Compare output from successful upstream VM tests without changing the logs."""
    raw = {}
    for label, key in [('oracle', reference), ('candidate', candidate)]:
        record = folder / (key + '.json')
        if not record.is_file():
            return 'NOT_RUN'
        raw[label] = json.loads(record.read_text())
    if raw['oracle']['status'] != 'PASS':
        return 'REFERENCE_FAIL'
    if raw['candidate']['status'] != 'PASS':
        return raw['candidate']['status']
    for stream in ('stdout', 'stderr'):
        values = [(folder / record[stream]).read_bytes() for record in raw.values()]
        if case == 'svg_parser' and stream == 'stdout':
            # The upstream test checks 10,000 nodes and asserts elapsed < 3,000 ms.
            # Its final JSON includes the measured duration, which varies per run.
            values = [re.sub(rb'("largeElapsedMs":)[0-9]+(?=\}\n?$)', rb'\1<ms>', v) for v in values]
        if values[0] != values[1]:
            return 'DIFF'
    return 'PASS'


def check_plans(base, replacement):
    if any(plan['upstream_commit'] != SOURCES[NODE]['commit'] for plan in (base, replacement)):
        raise ValueError('The nodecute plan has a different upstream commit')
    extra = 'patches/v26.15.0/0004-js2c-override-file.patch'
    if replacement['patches'] != [*base['patches'], extra]:
        raise ValueError('Unexpected patches in the replacement plan')
    changed = replacement['moonbit_replacements']
    if base['moonbit_replacements'] or len(changed) != 1 or (
            changed[0]['module'], changed[0]['upstream_path']) != ('path', 'lib/path.js'):
        raise ValueError('Expected only the path module to change')
    expected = base | {'patches': replacement['patches'], 'moonbit_replacements': changed}
    if expected != replacement:
        raise ValueError('Feature profile drift between the two plans')


class Pair:
    def __init__(self, opt):
        self.work = opt.work.resolve()
        self.output = opt.output.resolve() if opt.output else self.work / 'results'
        self.archives = opt.archives.resolve() if opt.archives else self.work / 'sources'
        self.node = Path(shutil.which(opt.node) or opt.node).resolve()
        self.jobs = opt.jobs
        self.work.mkdir(parents=True, exist_ok=True)
        self.output.mkdir(parents=True, exist_ok=True)
        self.temp = self.work / 'tmp'
        self.temp.mkdir(exist_ok=True)
        self.env = {
            'LANG': 'C.UTF-8',
            'PATH': os.pathsep.join([str(self.node.parent), os.environ['PATH']]),
            'TMPDIR': str(self.temp),
            'XDG_CACHE_HOME': str(self.work / 'cache'),
            'MOON_DEP_CACHE': str(self.work / 'dep-cache'),
            'RUST_LOG': 'warn',
        }
        for key in ('HOME', 'MOON_HOME', 'LD_LIBRARY_PATH'):
            if key in os.environ:
                self.env[key] = os.environ[key]
        self.cute = self.work / 'nodecute'
        self.emoon = self.work / 'emoon'
        self.failures = []
        self.label = 'common'

    _OMITTED_LOG_ENV = frozenset({
        'PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
        'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
    })

    def run(self, name, argv, *, cwd=None, env=None, passthrough_env=None, timeout=300, required=True,
            stdin=None, contains=(), excludes=(), stderr_contains=(), expected_code=0,
            skip_prefix=None):
        """A command receipt is visible while building, including interrupted runs."""
        directory = cwd or self.work
        prefix = self.label + '.' + name + '.'
        command = list(map(str, argv))
        receipt = self.output / (prefix + 'json')
        record = dict(command=command, cwd=str(directory), status='RUNNING', expected_code=expected_code,
                      started=time.time(), stdout=prefix + 'stdout', stderr=prefix + 'stderr')
        if env:
            logged = {k: v for k, v in env.items() if k.upper() not in self._OMITTED_LOG_ENV}
            if logged:
                record['options'] = logged
        write_json(receipt, record)
        print(prefix[:-1], flush=True)
        with (self.output / record['stdout']).open('wb') as out, \
             (self.output / record['stderr']).open('wb') as err:
            try:
                proc_env = self.env | (passthrough_env or {}) | (env or {})
                proc = subprocess.run(command, cwd=directory, input=stdin, stdout=out,
                                      stderr=err, env=proc_env, timeout=timeout)
                status = 'PASS' if proc.returncode == expected_code else (
                    'CRASH' if proc.returncode < 0 else 'FAIL')
                record.update(status=status, code=proc.returncode)
            except subprocess.TimeoutExpired:
                record.update(status='TIMEOUT', code=None)
            except OSError as error:
                record.update(status='NOT_RUN', code=None, reason=str(error))
        if record['status'] == 'PASS' and (contains or excludes or stderr_contains or skip_prefix):
            result = (self.output / record['stdout']).read_text()
            errors = (self.output / record['stderr']).read_text()
            missing = [s for s in contains if s not in result]
            missing += ['stderr: ' + s for s in stderr_contains if s not in errors]
            unexpected = [s for s in excludes if s in result]
            if skip_prefix and result.startswith(skip_prefix):
                record.update(status='SKIP', reason=result.strip())
            elif missing or unexpected:
                record.update(status='DIFF', missing=missing, unexpected=unexpected)
        record.update(finished=time.time())
        write_json(receipt, record)
        if record['status'] not in ('PASS', 'SKIP'):
            self.failures.append(prefix[:-1])
            if required:
                raise RuntimeError(f"Command failed, see {receipt}")
        return self.output / record['stdout']

    def extract(self, source, dest):
        archive = self.archives / source
        if sha256(archive) != SOURCES[source]['sha256']:
            raise ValueError(f'{archive} SHA-256 mismatch')
        # Never run the destructive nodecute configure pass over a previous copy.
        dest.mkdir()
        self.run('unpack-' + source, ['tar', '-xf', archive, '--strip-components=1'],
                 cwd=dest)

    def prepare(self):
        version = self.run('version', [self.node, '--version']).read_text().strip()
        if version != 'v26.15.0':
            raise ValueError('Expected Node.js v26.15.0 as the reference')
        self.run('moon', ['moon', 'version', '--all'])
        self.extract('nodecute.tar.gz', self.cute)
        self.extract('emoon.tar.gz', self.emoon)
        self.extract('gpui-main.tar.gz', self.work / 'gpui')
        for target in ('native', 'js'):
            self.run('nodecute-tests-' + target,
                     ['moon', 'test', '--target', target], cwd=self.cute)
        (self.emoon / 'moon.work').write_text('members = [".", "../gpui"]\n')
        self.run('emoon-check', ['moon', 'check', '--target', 'native', 'cmd/emoon'],
                 cwd=self.emoon)
        # This isolated FFI test links a stub. It is not a V8 program result.
        self.run('owner-reply-fixture', ['bash', 'scripts/test_owner_reply.sh'],
                 cwd=self.emoon, required=False, contains=['passed: 1, failed: 0'])
        # Use the exact upstream script body and resolve its filesystem import
        # at emoon's pinned version, rather than the newest registry release.
        tool = self.work / 'emoon-plan'
        tool.mkdir()
        text = (self.emoon / 'scripts/build_libnode.mbtx').read_text()
        header, imports, body = text.split('----\n', 2)
        if header:
            raise ValueError('Unexpected emoon plan script header')
        (tool / 'moon.mod').write_text('name = "node-mbt/emoon-plan"\n'
                                       'version = "0.0.0"\nimport { "moonbitlang/x@0.5.9", }\n')
        (tool / 'moon.pkg').write_text(imports + 'pkgtype(kind: "executable")\n')
        (tool / 'main.mbt').write_text(body)
        base = (self.cute / 'profiles/cute-emoon.toml').read_text()
        variant = base.replace('[build]', '[modules]\nreplace = ["path"]\n\n[build]')
        plans = []
        for profile, args, output in [
            ('base', ['plan', 'cute-emoon'], 'plan.json'),
            ('override', ['plan-toml', variant], 'plan-override.json'),
        ]:
            result = self.run('plan-' + profile, ['moon', 'run', '--target', 'native',
                               'cmd/cute', '--', *args], cwd=self.cute)
            plan = json.loads(result.read_text())
            write_json(self.work / output, plan)
            plans.append(plan)
        check_plans(*plans)
        self.run('generate', [sys.executable, HERE / 'path_module.py',
                              self.work / 'replacement-path.cjs'])
        self.run('generated-js', [sys.executable, HERE.parent / 'path/run.py',
                 '--node', self.node, '--library', self.work / 'replacement-path.cjs',
                 '--output', self.output / 'generated-js.json'])

    def use(self, label):
        self.label = label
        self.replacing = label == 'replacement'
        self.src = self.work / label
        files = {'baseline': self.work / 'plan.json', 'replacement': self.work / 'plan-override.json'}
        plans = {key: json.loads(path.read_text()) for key, path in files.items()}
        check_plans(plans['baseline'], plans['replacement'])
        self.plan_file = files[label]
        self.plan = plans[label]
        self.stage_dir = self.work / (label + '-libnode')
        self.runtime_dir = self.work / (label + '-runtime')
        self.smoke_dir = self.work / (label + '-smoke')
        self.binary = self.runtime_dir / EMOON_EXE
        self.smoke = self.smoke_dir / 'emoon_node_smoke'

    def configure(self):
        self.extract(NODE, self.src)
        for index, patch in enumerate(self.plan['patches'], 1):
            self.run(f'patch-{index}', ['git', 'apply', self.cute / patch], cwd=self.src)
        excluded = self.work / 'exclude.txt'
        excluded.write_text('\n'.join(self.plan['js2c_excludes']) + '\n')
        flags = [*self.plan['configure_flags'], '--js2c-exclude-file=' + str(excluded)]
        target = self.src / 'lib/path.js'
        original = sha256(target)
        if self.replacing:
            replacement = self.work / 'replacement-path.cjs'
            overrides = self.work / 'override.txt'
            overrides.write_text(f'lib/path.js={replacement}\n')
            flags.append('--js2c-override-file=' + str(overrides))
        self.run('configure', ['python3', './configure.py', *flags], cwd=self.src, env=NODE_ENV)
        if self.replacing:
            if sha256(target) != sha256(replacement) or original == sha256(target):
                raise ValueError('Expected generated path.js in the replacement tree')
            if sha256(self.src / 'out/nodecute_orig/lib/path.js') != original:
                raise ValueError('The pre-override source is not the upstream file')
        elif sha256(target) != original:
            raise ValueError('Baseline source changed during configure')
        write_json(self.output / (self.label + '.path-hashes.json'),
                   dict(upstream=original, configured=sha256(target)))

        self.verify_pair()

    def verify_pair(self):
        configs = [self.work / label / 'config.gypi' for label in ('baseline', 'replacement')]
        if not all(path.exists() for path in configs):
            return
        base, other = [json.loads(path.read_text().split('\n', 1)[1]) for path in configs]
        override = other['variables'].pop('node_js2c_override_file', None)
        if not override or base != other:
            raise ValueError('The effective configurations differ beyond the JS replacement')
        write_json(self.output / 'features.json', {
            'status': 'PASS', 'ignored_difference': 'node_js2c_override_file',
            'config_sha256': [sha256(path) for path in configs],
            'temporal': base['variables']['v8_enable_temporal_support'],
        })

    def compile(self):
        self.verify_pair()
        self.run('build', ['nice', '-n', '10', 'make', f'-j{self.jobs}', 'V=0'],
                 cwd=self.src, env=NODE_ENV, timeout=None)

    def js2c(self):
        """Check actual v26 generated C++ literals independently of the runtime trace."""
        source = self.src / 'out/Release/obj/gen/node_javascript.cc'
        remaining = source.read_bytes()
        details = {'file': str(source), 'file_sha256': sha256(source)}
        for name in ('path', 'config'):
            start = remaining.index(f'static const uint8_t *{name}_raw'.encode())
            end = remaining.index(b'\n', remaining.index(f'{name}_resource({name}_raw,'.encode(), start))
            literal = remaining[start:end].split(b'uint8_t*>(', 1)[1].split(
                b');static StaticExternalOneByteResource ', 1)[0]
            # js2c emits raw ASCII literals and escaped Latin-1 octets for
            # one-byte V8 strings. Hash their JS source in UTF-8.
            if literal.startswith(b'R"'):
                octets = literal.split(b'(', 1)[1].rsplit(b')', 1)[0]
            else:
                octets = ast.literal_eval('b' + literal.decode('ascii'))
            data = octets.decode('latin1').encode('utf-8')
            if name == 'path':
                details['path_sha256'] = hashlib.sha256(data).hexdigest()
                details['status'] = 'PASS' if data == (self.src / 'lib/path.js').read_bytes() else 'DIFF'
            else:
                config = json.loads(data)
                config['variables'].pop('node_js2c_override_file', None)
                normalized = json.dumps(config, sort_keys=True).encode()
                details['config_sha256'] = hashlib.sha256(normalized).hexdigest()
            remaining = remaining[:start] + remaining[end:]
        details['other_sources_sha256'] = hashlib.sha256(remaining).hexdigest()
        write_json(self.output / f'{self.label}.js2c.json', details)
        if details['status'] != 'PASS':
            self.failures.append(self.label + '.js2c')

    def stage(self):
        plan = self.run('manifest', ['moon', 'run', '--target', 'native', '.', '--',
                        '--plan', self.plan_file, '--patches-dir', self.cute, '--plan-only'],
                        cwd=self.work / 'emoon-plan')
        marker = '=== Effective nodecute-manifest.json (plan-only) ==='
        manifest = json.loads(plan.read_text().split(marker, 1)[1])
        if manifest['effective_configure_flags'] != self.plan['configure_flags']:
            raise ValueError('emoon requested other configure flags')
        lib = self.stage_dir / 'lib'
        headers = self.stage_dir / 'include/node'
        lib.mkdir(parents=True, exist_ok=True)
        headers.mkdir(parents=True, exist_ok=True)
        write_json(self.stage_dir / 'nodecute-manifest.json', manifest)
        release = self.src / 'out/Release'
        archives = sorted((release / 'obj.target').rglob('*.a'))
        if (release / 'libnode.a').is_file():
            archives = [a for a in archives if a.name != 'libnode.a']
            archives.append(release / 'libnode.a')
        staged = {}
        for archive in archives:
            dest = lib / archive.name
            if archive.name in staged:
                raise ValueError(f'Duplicate static library name: {archive}')
            with archive.open('rb') as f:
                thin = f.read(8) == b'!<thin>\n'
            if thin:
                instructions = f'CREATE {dest}\nADDLIB {archive.relative_to(release)}\nSAVE\nEND\n'
                self.run('ar-' + archive.name, ['ar', '-M'], cwd=release,
                         stdin=instructions.encode())
            else:
                shutil.copyfile(archive, dest)
            with dest.open('rb') as f:
                if f.read(8) != b'!<arch>\n':
                    raise ValueError(f'Invalid standalone archive: {dest}')
            staged[archive.name] = {'source': str(archive.relative_to(release)),
                                    'sha256': sha256(dest), 'bytes': dest.stat().st_size}
        if not (lib / 'libnode.a').is_file():
            raise ValueError('Missing static libnode archive')
        write_json(self.output / (self.label + '.archives.json'), staged)
        for name in ('node', 'node_version', 'node_api', 'node_api_types',
                     'js_native_api', 'js_native_api_types'):
            shutil.copyfile(self.src / f'src/{name}.h', headers / (name + '.h'))
        for dep in ('v8', 'uv'):
            shutil.copytree(self.src / f'deps/{dep}/include', headers, dirs_exist_ok=True)

    def embed(self):
        self.run('smoke-configure', ['cmake', '-S', 'native/libnode_shim', '-B',
                 self.smoke_dir, '-G', 'Ninja', '-DEMOON_LIBNODE_DIR=' + str(self.stage_dir)],
                 cwd=self.emoon)
        self.run('smoke-build', ['cmake', '--build', self.smoke_dir], cwd=self.emoon)
        # moon.work adds the module name to the build directory. Keep all
        # upstream compiler, linker and launch commands. Only the path of the
        # resulting binary differs from a non-workspace build.
        build = (self.emoon / 'scripts/build_linux_runtime.sh').read_text()
        original = 'moon/native/release/build/cmd/emoon/emoon.exe'
        if build.count(original) != 1:
            raise ValueError('Unexpected emoon build script layout')
        script = self.work / 'build-emoon-linux.sh'
        script.write_text(build.replace(original, EMOON_EXE))
        self.run('emoon-build', ['bash', script, self.runtime_dir],
                 cwd=self.emoon, env={'EMOON_LIBNODE_DIR': str(self.stage_dir)}, timeout=1800)

    def test(self):
        self.env.pop('HOME', None)
        self.env.update(EMOON_USER_DATA_DIR=str(self.temp / (self.label + '-emoon')),
                        XDG_CONFIG_HOME=str(self.temp / 'config'),
                        XDG_DATA_HOME=str(self.temp / 'data'),
                        XDG_STATE_HOME=str(self.temp / 'state'))
        as_node = {'ELECTRON_RUN_AS_NODE': '1'}
        cli = self.src / 'out/Release/node'
        for case in VM_TESTS:
            self.run('oracle-' + case, [self.node, 'tests/acceptance/' + case + '.mjs'],
                     cwd=self.emoon, required=False, contains=['PASS'])
        for name, program, env in [('node', cli, {}), ('shim', self.smoke, as_node),
                                   ('emoon', self.binary, as_node)]:
            self.run(name + '-ldd', ['ldd', program], required=False,
                     excludes=['libnode.so', 'libv8.so', 'not found'])
            self.run(name + '-proof', [program, HERE / 'probe.cjs',
                     self.src / 'lib/path.js', self.label], env=env, required=False,
                     contains=['"node":"v26.15.0"', '"moonbitCalled":' + json.dumps(self.replacing)])
            result = self.output / f'{self.label}.{name}-path.json'
            self.run(name + '-path-suite', [sys.executable, HERE.parent / 'path/run.py',
                     '--node', self.node, '--runtime', program, '--official', self.src,
                     '--output', result, *(['--as-node'] if env else [])], required=False)
            for case in VM_TESTS:
                self.run(name + '-' + case, [program, 'tests/acceptance/' + case + '.mjs'],
                         cwd=self.emoon, env=env, required=False, contains=['PASS'])
        self.run('smoke', [self.smoke], cwd=self.emoon, required=False,
                 contains=['nodecute_profile=cute-emoon', 'eval="ok"', 'promise=settled',
                           'revoke="revoked-ok"', 'emoon_node_smoke: PASS'])
        self.run('acceptance', [self.node, 'tests/acceptance/run_suite.mjs', self.binary],
                 cwd=self.emoon, required=False,
                 contains=['"realLibnodeLinked": true', '"runAsNodeExitCode": 42'])
        self.run('app-exit', [self.node, 'tests/acceptance/main_exit.mjs', self.binary],
                 cwd=self.emoon, required=False, env={'EMOON_DISABLE_WINDOW_HOST': '1'},
                 contains=['embedded Main success/failure distinction PASS'])
        self.run('app-path', [self.binary, '--app-dir', HERE / 'emoon-app'],
                 cwd=self.temp, env={'EMOON_DISABLE_WINDOW_HOST': '1'}, timeout=30,
                 contains=['emoon embedded path PASS'], required=False)
        for name, target in [('shim', self.smoke), ('emoon', self.binary)]:
            for case, script in [('host-ipc', 'targets/deepseek-harness/gate2_host_ipc.mjs'),
                                 ('reentry', 'tests/acceptance/node_mode_reentry.mjs'),
                                 ('recovery', 'tests/acceptance/host_crash_recovery.mjs')]:
                self.run(name + '-' + case, [self.node, script, target], cwd=self.emoon,
                         required=False, contains=['PASS'])
        self.run('audit', [self.binary, 'targets/deepseek-harness/audit_api_coverage.mjs'],
                 cwd=self.emoon, env=as_node, required=False, contains=['runtimeCoveragePct'])
        self.run('dsh', [sys.executable, HERE / 'loopback.py', '--work', self.work,
                 '--node', self.node, '--out', self.output, '--variant', self.label],
                 required=False)

    def loader(self):
        """Separate entrypoint failures from app.exit handling and stdout from Node mode."""
        self.env.pop('HOME', None)
        # Exercise only the disabled host branch from normal_entry.mjs.
        # Do not count it as the interactive acceptance test.
        with tempfile.TemporaryDirectory(prefix='emoon-embedded-', dir=self.temp) as tmp:
            self.run('app-bundled', [self.binary], cwd=tmp, required=False, timeout=15,
                     env=dict(EMOON_DISABLE_WINDOW_HOST='1', TMPDIR=tmp, EMOON_USER_DATA_DIR=tmp),
                     expected_code=1, contains=['emoon: app execution or teardown failed'],
                     stderr_contains=['emoon: ipcMain.handle registered',
                                      'emoon: BrowserWindow host unavailable',
                                      'file:///emoon-app/main.js:'])
        cases = [
            ('esm', 'module', None, 0),
            ('cjs', 'commonjs', None, 0),
            ('exit0', 'module', 'app.exit(0)', 0),
            ('exit7', 'module', 'app.exit(7)', 1),
            ('throw', 'module', "throw Error('failure')", 1),
        ]
        results = {}
        for case, kind, statement, expected in cases:
            with tempfile.TemporaryDirectory(prefix='emoon-main-', dir=self.temp) as tmp:
                app = Path(tmp)
                package = dict(name='entry-test', version='1.0.0', type=kind, main='main.js')
                write_json(app / 'package.json', package)
                main = app / 'main.js'
                marker = 'entrypoint executed'
                source = f"console.log('{marker}');\n"
                if statement:
                    source = "import { app } from 'electron';\n" + source
                    source += f"setImmediate(() => {{ {statement} }});\n"
                else:
                    source += "export default true;\n" if kind == 'module' else "module.exports = true;\n"
                main.write_text(source)
                env = dict(EMOON_DISABLE_WINDOW_HOST='1', TMPDIR=tmp, EMOON_USER_DATA_DIR=tmp,
                           XDG_CONFIG_HOME=tmp, XDG_CACHE_HOME=tmp, XDG_DATA_HOME=tmp)
                # No dependencies in either control. Each runs the identical file.
                targets = [('app', [self.binary, '--app-dir', app], env)]
                if not statement:
                    targets += [('oracle', [self.node, main], env),
                                ('node', [self.src / 'out/Release/node', main], env),
                                ('reentry', [self.binary, main], env | {'ELECTRON_RUN_AS_NODE': '1'})]
                for name, argv, options in targets:
                    key = f'{name}-{case}'
                    stdout = self.run('loader-' + key, argv, cwd=app, env=options, required=False,
                                      timeout=15, contains=[marker], expected_code=expected)
                    stderr = stdout.with_suffix('.stderr').read_text()
                    receipt = json.loads(stdout.with_suffix('.json').read_text())
                    # A startup failure may also return 1. Never count that
                    # as evidence of handling the app's nonzero exit.
                    results[key] = dict(status=receipt['status'], code=receipt['code'],
                                        source=source, package=package, executed=marker in stdout.read_text(),
                                        builtin_only_import=all(flag in stderr for flag in (
                                            'ERR_UNKNOWN_BUILTIN_MODULE', main.as_uri(),
                                            'importModuleDynamicallyForEmbedder')))
        write_json(self.output / f'{self.label}.loader.json', results)

    def contexts(self):
        """Run IPC and isolated-context checks against the actual staged v26 libraries."""
        self.env.pop('HOME', None)
        suite = self.emoon / 'tests/acceptance'
        shim = self.emoon / 'native/libnode_shim'
        library = self.smoke_dir / 'libemoon_node_shim.a'
        headers = self.stage_dir / 'include/node'
        build = self.work / (self.label + '-contexts')
        build.mkdir(exist_ok=True)
        # The upstream shell runner pins 24.22.3. Compile its fixture against
        # the actual v26 headers, recording any incompatibility separately.
        addon = build / 'window_callback.node'
        receipt = self.run('hosted-build', ['nice', '-n', '10', 'c++', '-std=c++20',
                           '-O2', '-UNDEBUG', '-fPIC', '-shared', '-pthread',
                           '-DEMOON_HAS_LIBNODE=1', '-isystem', headers, '-I', shim / 'include',
                           '-I', shim / 'src', suite / 'window_callback.cpp', '-o', addon],
                           cwd=build, required=False)
        if json.loads(receipt.with_suffix('.json').read_text())['status'] == 'PASS':
            self.run('main-reply', [self.src / 'out/Release/node', suite / 'main_reply.mjs',
                     addon], cwd=build, required=False, timeout=60)
        else:
            write_json(self.output / f'{self.label}.main-reply.json',
                       dict(status='NOT_RUN', reason='hosted-build failed'))

        test = suite / 'structured_clone.mjs'
        self.run('clone-upstream', [self.node, test], cwd=build, required=False,
                 env={'EMOON_SHIM_LIB': str(library)}, skip_prefix='structuredClone test skipped:',
                 contains=['structuredClone isolated preload/renderer PASS'])
        # Keep the original test result above. Its JS driver looks under a
        # fixed v24 directory. Build its literal C++ probe unmodified for v26.
        source = test.read_text().split('const harnessSource = String.raw`', 1)[1].split('`', 1)[0]
        if '${' in source or 'int main() {' not in source:
            raise ValueError('Unexpected structuredClone harness source')
        cpp = build / 'structured_clone.cpp'
        cpp.write_text(source)
        executable = build / 'structured_clone'
        receipt = self.run('clone-build', ['nice', '-n', '10', 'c++', '-std=c++20', '-O0',
                 '-I', shim / 'include', '-I', headers, cpp, '-o', executable,
                 library, '@' + str(self.smoke_dir / 'libnode.rsp'), '-pthread', '-ldl', '-lm'],
                 cwd=build, required=False)
        if json.loads(receipt.with_suffix('.json').read_text())['status'] != 'PASS':
            write_json(self.output / f'{self.label}.clone-native.json',
                       dict(status='NOT_RUN', reason='clone-build failed'))
            return
        result = self.run('clone-native', [executable], cwd=build, timeout=15, required=False,
                          contains=['preload={"pass":true', 'renderer={"pass":true'])
        summary = {'source_sha256': sha256(cpp), 'executable_sha256': sha256(executable)}
        for line in result.read_text().splitlines():
            name, _, data = line.partition('=')
            if name in ('preload', 'renderer'):
                record = json.loads(data)
                summary[name] = dict(passed=record['pass'], checks=len(record['checks']),
                                     rejections=len(record['rejections']))
        write_json(self.output / f'{self.label}.clone-details.json', summary)

    def apps(self, modules, groups):
        """Reuse the package fixtures and entrypoints of the standalone CLI suite."""
        self.env.pop('HOME', None)
        for name, program in [('node', self.src / 'out/Release/node'),
                              ('shim', self.smoke), ('emoon', self.binary)]:
            result = self.output / f'{self.label}.{name}-apps.json'
            self.run(name + '-apps-suite', [sys.executable, HERE.parent / 'apps/run.py',
                     '--node', self.node, '--runtime', program, '--modules', modules.resolve(),
                     '--semver', self.src / 'deps/npm/node_modules/semver', '--out', result,
                     *(['--as-node'] if name != 'node' else []), *groups],
                     cwd=self.temp, required=False, timeout=900)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--work', type=Path, required=True)
    parser.add_argument('--archives', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--node', default=os.environ.get('NODE26', 'node'))
    parser.add_argument('--jobs', default=5, type=int)
    parser.add_argument('--variant', choices=['baseline', 'replacement'])
    parser.add_argument('--step', action='append', choices=(*STEPS, 'apps'))
    parser.add_argument('--modules', type=Path, default=HERE.parent / 'apps/node_modules',
                        help='Existing dependencies from tests/apps for the optional --step apps')
    parser.add_argument('--app-group', action='append', choices=APP_GROUPS + EXTRA_APPS + NETWORK_APPS,
                        help='Select a package group for --step apps. May be repeated.')
    options = parser.parse_args()
    if options.jobs < 1:
        parser.error('--jobs must be positive')
    pair = Pair(options)
    steps = options.step or STEPS
    if options.app_group and 'apps' not in steps:
        parser.error('--app-group requires --step apps')
    if 'prepare' in steps:
        pair.prepare()
    if set(steps) - {'prepare'}:
        # Guest tests remove HOME and set isolated application paths. Do not
        # carry that test environment into the next variant's build.
        build_env = pair.env.copy()
        for label in [options.variant] if options.variant else ('baseline', 'replacement'):
            pair.env = build_env.copy()
            pair.use(label)
            for step in STEPS[1:]:
                if step in steps:
                    getattr(pair, step)()
            if 'apps' in steps:
                pair.apps(options.modules, options.app_group or APP_GROUPS)
    if pair.failures:
        raise SystemExit('Failed checks: ' + ', '.join(pair.failures))


if __name__ == '__main__':
    main()
