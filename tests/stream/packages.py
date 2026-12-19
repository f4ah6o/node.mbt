"""Run real npm stream packages from the same archive as make upstream-deps."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True
from run import HERE, ROOT, comparison, fixture_run, run


VERSION = 'v26.15.0'
ARCHIVE = 'node-' + VERSION + '.tar.xz'
CHECKSUM = 'b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b'
PACKAGES = (
    'minipass', 'minipass-pipeline', 'minipass-collect', 'minipass-sized',
    'minipass-flush', 'minizlib', '@isaacs/fs-minipass', 'chownr', 'yallist', 'tar',
)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def extract(archive, root):
    prefix = 'node-' + VERSION + '/deps/npm/node_modules/'
    includes = tuple(prefix + name + '/' for name in PACKAGES)
    modules = root / 'node_modules'
    files = {}
    with tarfile.open(archive, 'r|xz') as source:
        for item in source:
            if not item.isfile() or not item.name.startswith(includes):
                continue
            relative = item.name[len(prefix):]
            path = modules / relative
            if not path.resolve().is_relative_to(modules):
                raise ValueError('Path outside package tree')
            path.parent.mkdir(parents=True, exist_ok=True)
            with source.extractfile(item) as data, path.open('xb') as output:
                shutil.copyfileobj(data, output)
            files[relative] = sha(path)
    versions = {}
    for name in PACKAGES:
        info = json.loads((modules / name / 'package.json').read_text())
        versions[name] = info['version']
    return {'versions': versions, 'files': files}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default='node')
    parser.add_argument('--runtime', type=Path, default=ROOT / 'dist/node-mbt')
    parser.add_argument('--archive', type=Path, default=ROOT / '.deps' / ARCHIVE)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    node = shutil.which(args.node)
    if not node or not args.runtime.is_file():
        parser.error('Pass --node /path/to/node and --runtime /path/to/node-mbt')
    version = run([node, '--version'], HERE)
    if version['stdout'].strip() != VERSION:
        parser.error('Expected Node ' + VERSION)
    if not args.archive.is_file() or sha(args.archive) != CHECKSUM:
        parser.error('Run make upstream-deps for the checksum-pinned archive.')
    runtime = args.runtime.resolve()
    report = {
        'reference': version, 'runtime': str(runtime), 'mode': 'native',
        'archive': str(args.archive.resolve()), 'archive_sha256': CHECKSUM,
        'runtime_sha256': sha(runtime), 'tests': [],
        'normalizations': ['stderr only: variable PID in a Node warning prefix'],
    }
    # Only read the packages, never invoke install hooks or npm. Runtime input
    # and emitted files go in a separate, fresh working directory per process.
    with tempfile.TemporaryDirectory(dir=ROOT / '.deps', prefix='stream-packages-') as temp:
        directory = Path(temp)
        report['packages'] = extract(args.archive, directory)
        for source in sorted((HERE / 'packages').glob('*.mjs')):
            fixture = directory / source.name
            shutil.copyfile(source, fixture)
            reference = fixture_run(node, fixture, False, '')
            actual = fixture_run(runtime, fixture, False, '')
            if reference['status'] != 'PASS' or not reference['stdout'].endswith('complete\n'):
                status = 'REFERENCE_FAIL'
            elif actual['status'] != 'PASS':
                status = actual['status']
            elif comparison(reference) != comparison(actual):
                status = 'DIFF'
            else:
                status = 'PASS'
            print(status, source.name, flush=True)
            report['tests'].append({
                'name': source.name, 'sha256': sha(source), 'status': status,
                'reference': reference, 'runtime': actual,
            })
    report['runtime_sha256_after'] = sha(runtime)
    report['summary'] = Counter(test['status'] for test in report['tests'])
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    changed = report['runtime_sha256'] != report['runtime_sha256_after']
    if changed:
        print('RUNTIME_CHANGED: rerun against a single build', file=sys.stderr)
    return int(changed or not report['tests'] or any(row['status'] != 'PASS' for row in report['tests']))


if __name__ == '__main__':
    sys.exit(main())
