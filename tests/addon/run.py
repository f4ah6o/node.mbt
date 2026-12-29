"""Load the same native binaries in both CLIs and compare their effects."""
import argparse
import json
from pathlib import Path
import shutil
import tempfile

from helpers import HERE, classify, compile_addon, finish, options, run, sha, start

# Restrict automated native loads to identified Linux x86-64 prebuilds.
NATIVE = {
    'bufferutil/prebuilds/linux-x64/bufferutil.node':
        '10a7fc9d786735b54bc9dec40fcad9067ff2cec7174a483c3376d4768c4d953c',
    'utf-8-validate/prebuilds/linux-x64/utf-8-validate.node':
        'd9142b20561caba68f9fb66f6a3e0d0a26994c0129ac1a3bffb60537d5cefab7',
    '@napi-rs/snappy-linux-x64-gnu/snappy.linux-x64-gnu.node':
        'dbb886eaa194ed6acc961afe8f37a6079d91c4d36f0ccdbc1ade0dd3a24c357d',
}
CASES = ('basic', 'binary', 'large', 'strings', 'work', 'thread', 'lifetime', 'loading', 'workers', 'errors', 'disabled')
PACKAGES = ('bufferutil', 'utf8', 'snappy', 'workers')


def prepare_modules(modules, cwd, report):
    lock = HERE / 'packages/package-lock.json'
    report['lock_sha256'] = sha(lock)
    report['prebuilds'] = {}
    report['package_versions'] = {}
    for key, data in json.loads(lock.read_text())['packages'].items():
        if not key:
            continue
        name = key.removeprefix('node_modules/')
        manifest = json.loads((modules / name / 'package.json').read_text())
        if (manifest['name'], manifest['version']) != (name, data['version']):
            raise SystemExit('Unexpected package version for ' + name)
        report['package_versions'][name] = data['version']
    for path, expected in NATIVE.items():
        source = (modules / path).resolve(strict=True)
        if not source.is_relative_to(modules) or sha(source) != expected:
            raise SystemExit('Unexpected prebuild: ' + path)
        check = run(['readelf', '-d', source], cwd, build=True)
        if check['exit'] or 'libnode' in check['stdout'] or 'libv8' in check['stdout']:
            raise SystemExit('Unexpected native dependency: ' + path)
        report['prebuilds'][path] = dict(sha256=expected, dynamic=check)
    (cwd / 'node_modules').symlink_to(modules, target_is_directory=True)


def exercise(opts, cwd, script, name):
    args = ['--no-addons'] if name == 'disabled' else []

    def one(binary):
        # Recreate the same path so error messages and import URLs can be
        # compared without removing any program names or absolute paths.
        work = cwd / 'case'
        work.mkdir()
        try:
            shutil.copyfile(HERE / script, work / script)
            if script == 'cases.cjs':
                shutil.copyfile(cwd / 'fixture.node', work / 'fixture.node')
                (work / 'bad.node').write_bytes(b'test')
            result = run([binary, *args, script, name], work, timeout=45)
            result['effects'] = {path.name: sha(path) for path in work.iterdir() if path.is_file()}
            log = work / 'finalizers.log'
            result['finalizers'] = log.read_text() if log.is_file() else ''
            return result
        finally:
            shutil.rmtree(work)

    reference, runtime = one(opts.node), one(opts.runtime)
    status = classify(reference, runtime)
    if status == 'PASS' and name == 'strings':
        expected = 'S' * len(json.loads(reference['stdout']))
        if reference['finalizers'] != expected:
            status = 'REFERENCE_FAILURE'
        elif runtime['finalizers'] != expected:
            status = 'DIFF'
    if status == 'PASS' and reference['effects'] != runtime['effects']:
        status = 'DIFF'
    return dict(name=('native/' if script == 'cases.cjs' else 'npm/') + name,
                script_sha256=sha(HERE / script), reference=reference, runtime=runtime, status=status)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options(parser)
    parser.add_argument('--modules', type=Path, help='npm ci --ignore-scripts in tests/addon/packages')
    opts = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='node-mbt-addon-') as temporary:
        cwd = Path(temporary)
        report = start(opts, cwd)
        build = compile_addon(opts, cwd, [HERE / 'fixture.c'], cwd / 'fixture.node')
        build['source_sha256'] = sha(HERE / 'fixture.c')
        report['builds'].append(build)
        for name in CASES:
            if build['exit']:
                report['tests'].append(dict(name='native/' + name, status='BUILD_FAILURE'))
            else:
                report['tests'].append(exercise(opts, cwd, 'cases.cjs', name))
        if opts.modules:
            prepare_modules(opts.modules.resolve(), cwd, report)
            for name in PACKAGES:
                report['tests'].append(exercise(opts, cwd, 'native-packages.cjs', name))
        else:
            report['packages'] = 'NOT_RUN: --modules was not supplied'
        for row in report['tests']:
            print(row['status'], row['name'])
        finish(opts, report)


if __name__ == '__main__':
    main()
