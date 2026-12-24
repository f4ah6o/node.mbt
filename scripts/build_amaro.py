"""Extract the upstream SWC Wasm package and its notices without invoking npm."""
import argparse
import hashlib
import json
from pathlib import Path
import tarfile
import tempfile

from build_sqlite import ARCHIVE_SHA256, sha
from compress_asset import compress_bytes, decompress_bytes

VERSION = '1.3.0'
BASE = 'node-v26.15.0/deps/amaro/'
SOURCES = {
    'lib/wasm.js': '7f3dd0220983590a6f4eb8fa76e792a239023ff4a9d3e0614b61d4abc5e232db',
    'LICENSE.md': 'cba9aeb25bd2b45d01611a062df64db41b20302ffa81c4eb0d0d71b359e19e7c',
    'dist/LICENSE': '21da174fa23042e1b27dce5a4f691c0340f8df53dbc3e435f2646a9d0ea8c3ec',
}


def build(archive, out):
    if sha(archive) != ARCHIVE_SHA256:
        raise ValueError('Unexpected upstream archive')
    out.mkdir(exist_ok=True, parents=True)
    wanted = {BASE + key: key for key in SOURCES}
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        with tarfile.open(archive, 'r|xz') as tar:
            for entry in tar:
                if entry.name not in wanted or not entry.isfile():
                    continue
                key = wanted.pop(entry.name)
                data = tar.extractfile(entry).read()
                if hashlib.sha256(data).hexdigest() != SOURCES[key]:
                    raise ValueError(f'Unexpected Amaro digest for {key}')
                (Path(tmp) / Path(key).name).write_bytes(data)
                if not wanted:
                    break
        if wanted:
            raise ValueError('Incomplete Amaro package')
        wasm_raw = (Path(tmp) / 'wasm.js').read_bytes()
        (Path(tmp) / 'wasm.js.z').write_bytes(compress_bytes(wasm_raw, level=9))
        for key in SOURCES:
            name = Path(key).name
            (Path(tmp) / name).replace(out / name)
        (Path(tmp) / 'wasm.js.z').replace(out / 'wasm.js.z')
    (out / 'manifest.json').write_text(json.dumps({
        'version': VERSION, 'files': SOURCES, 'archive_sha256': ARCHIVE_SHA256,
    }, indent=2) + '\n')


def verify(binary, directory):
    obj = binary.read_bytes()
    for key, expected in SOURCES.items():
        name = Path(key).name
        path = directory / name
        if sha(path) != expected:
            return False
        if name == 'wasm.js':
            comp = directory / 'wasm.js.z'
            if path.read_bytes() in obj:
                continue
            if comp.is_file():
                blob = comp.read_bytes()
                if blob in obj and hashlib.sha256(decompress_bytes(blob)).hexdigest() == expected:
                    continue
            return False
        elif path.read_bytes() not in obj:
            return False
    return True


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--archive', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    build(args.archive, args.out)
