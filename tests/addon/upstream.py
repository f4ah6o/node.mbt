"""Run pinned, unmodified Node-API tests through the actual Linux CLI."""

import argparse
import ast
import json
from pathlib import Path
import re
import tarfile
import tempfile

from helpers import HERE, ROOT, classify, compile_addon, finish, options, run, sha, start


def prepare(opts, manifest, directory):
    files = manifest['files']
    if opts.source:
        def emit():
            for name in files:
                yield name, (opts.source / 'test' / name).read_bytes()
    else:
        if sha(opts.archive) != manifest['archive_sha256']:
            raise SystemExit('Unexpected reference archive')
        prefix = manifest['source'] + '/test/'

        def emit():
            with tarfile.open(opts.archive, 'r|xz') as archive:
                for entry in archive:
                    name = entry.name.removeprefix(prefix)
                    if entry.name.startswith(prefix) and name in files and entry.isfile():
                        yield name, archive.extractfile(entry).read()
    for name, data in emit():
        file = directory / name
        file.parent.mkdir(exist_ok=True, parents=True)
        file.write_bytes(data)
    for name, digest in files.items():
        if sha(directory / name) != digest:
            raise SystemExit('Missing or changed upstream test input ' + name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options(parser)
    parser.add_argument('--archive', type=Path, default=ROOT / '.deps/node-v26.15.0.tar.xz')
    parser.add_argument('--source', type=Path, help='alternative unpacked Node.js v26.15.0 source')
    opts = parser.parse_args()
    manifest = json.loads((HERE / 'upstream.json').read_text())
    with tempfile.TemporaryDirectory(prefix='node-mbt-addon-upstream-') as temp:
        tmp = Path(temp)
        tests = tmp / 'test'
        prepare(opts, manifest, tests)
        report = start(opts, tmp)
        report['manifest'] = manifest
        builds = {}
        for name, target_name in manifest['cases'].items():
            script = tests / name
            folder = script.parent
            output = folder / 'build' / 'Release' / (target_name + '.node')
            if output not in builds:
                targets = ast.literal_eval((folder / 'binding.gyp').read_text())['targets']
                target = next(t for t in targets if t['target_name'] == target_name)
                sources = [folder / f for f in target['sources'] if f.endswith(('.c', '.cc'))]
                build = compile_addon(opts, tmp, sources, output, target.get('defines', ()))
                builds[output] = build
                report['builds'].append(build)
            if builds[output]['exit'] != 0:
                row = dict(name=name, status='BUILD_FAILURE')
            else:
                flags = re.findall(r'^// Flags: (.*)$', script.read_text(), re.M)
                args = [option for line in flags for option in line.split()] + [script]
                ref = run([opts.node, *args], tmp)
                result = run([opts.runtime, *args], tmp)
                row = dict(name=name, status=classify(ref, result), reference=ref, runtime=result)
                if row['status'] == 'PASS' and ref['stdout'].startswith('1..0 # Skipped'):
                    row['status'] = 'SKIPPED'
            report['tests'].append(row)
            print(row['status'], name, flush=True)
        finish(opts, report)


if __name__ == '__main__':
    main()
