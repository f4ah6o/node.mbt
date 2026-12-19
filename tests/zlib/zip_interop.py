"""Exchange synthetic stored and deflated ZIP members, without extraction."""
import argparse
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

from interop import HERE, ROOT, digest, execute
from run import run

MEMBERS = {'data/start': bytes([0, 1, 127, 128, 255]),
           'data/資料.txt': b'ab-cd\n' * 24000, 'empty': b''}


class Sequential(io.BytesIO):
    """Require zipfile to emit a data descriptor after each member."""
    def seek(self, *args):
        raise io.UnsupportedOperation('sequential output')


def make_input(dest, stream, *, wide=False):
    with zipfile.ZipFile(stream, 'w') as archive:
        archive.comment = b'wire'
        for name, data in MEMBERS.items():
            info = zipfile.ZipInfo(name, (2021, 11, 12, 3, 4, 6))
            info.compress_type = zipfile.ZIP_DEFLATED if len(data) > 1000 else zipfile.ZIP_STORED
            with archive.open(info, 'w', force_zip64=wide) as member:
                member.write(data)
    dest.write_bytes(stream.getvalue())


def validate(path):
    try:
        with zipfile.ZipFile(path) as archive:
            return (archive.comment == b'wire' and archive.namelist() == list(MEMBERS)
                    and all(archive.read(name) == data for name, data in MEMBERS.items()))
    except (OSError, KeyError, zipfile.BadZipFile, NotImplementedError):
        return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default=os.environ.get('NODE_ORACLE', 'node'))
    parser.add_argument('--runtime', type=Path, default=ROOT/'dist/node-mbt')
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    node = Path(shutil.which(args.node) or args.node).resolve(strict=True)
    runtime = args.runtime.resolve(strict=True)
    version = subprocess.check_output([node, '--version'], env={}, text=True).strip()
    if version != 'v26.15.0':
        parser.error('Expected Node.js v26.15.0, got ' + version)
    report = {'node': version, 'node_sha256': digest(node), 'runtime_sha256': digest(runtime),
              'python': sys.version.split()[0], 'cases': {}}
    with tempfile.TemporaryDirectory(prefix='node-mbt-zip-') as temp:
        for engine, writer, reader in [('node', node, runtime), ('standalone', runtime, node)]:
            cwd = Path(temp)/engine
            cwd.mkdir()
            make_input(cwd/'plain.zip', io.BytesIO())
            make_input(cwd/'descriptor.zip', Sequential())
            make_input(cwd/'wide-local.zip', io.BytesIO(), wide=True)
            make_input(cwd/'wide-stream.zip', Sequential(), wide=True)
            exchange = execute(writer, 'zip-wire.js', 'exchange', str(cwd))
            accepted = {name: validate(cwd/name) for name in ('buffer.zip', 'stream.zip')}
            cross = execute(reader, 'zip-wire.js', 'read', str(cwd))
            passed = (exchange['status'] == cross['status'] == 'PASS' and all(accepted.values())
                      and exchange['files'] == cross['files'])
            status = 'PASS' if passed else 'FAIL'
            report['cases'][engine] = {'status': status, 'exchange': exchange,
                                       'accepted_by_python': accepted, 'read_by_peer': cross}
            print(status, engine, 'ZIP exchange')
    a, b = report['cases'].values()
    equal = all(a[key][field] == b[key][field]
                for key in ['exchange', 'read_by_peer'] for field in ['files', 'stdout'])
    report['identical_files_and_output'] = equal
    # Component-wise no-follow is deliberately stronger than Node's default.
    # This independent check is excluded from the interoperability tallies.
    policy = run(runtime, HERE/'zip-policy.js', 15, fd_limit=48)
    checked = (policy['exit'] == 0 and policy['stdout'] == 'done\n'
               and not policy['stderr'] and policy['binary_unchanged'])
    report['standalone_policy'] = {'status': 'PASS' if checked else 'FAIL',
                                   'fd_limit': 48, 'script_sha256': digest(HERE/'zip-policy.js'),
                                   'run': policy}
    report['runtime_unchanged'] = digest(runtime) == report['runtime_sha256']
    print('PASS' if equal else 'DIFF', 'wire bytes and output')
    print(report['standalone_policy']['status'], 'standalone ZIP policy')
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    return int(not equal or not checked or not report['runtime_unchanged'] or a['status'] != b['status']
               or a['status'] != 'PASS')


if __name__ == '__main__':
    raise SystemExit(main())
