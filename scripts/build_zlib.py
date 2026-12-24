"""Build only Chromium zlib from the pinned source release.

Chromium's DEFLATE matching differs from the system zlib and changes npm
tarball bytes. The archive is a source for this standalone C library only.
No Node runtime code, bindings, V8 or libnode are compiled or linked here.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile


ARCHIVE_SHA256 = 'b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b'
PREFIX = 'node-v26.15.0/deps/zlib/'
LIBRARY = 'libcompat-z.a'
SOURCES = (
    'adler32.c', 'crc32.c', 'deflate.c', 'inffast.c',
    'inflate.c', 'inftrees.c', 'trees.c', 'zutil.c',
)
HEADERS = (
    'compare256.h', 'contrib/optimizations/insert_string.h', 'cpu_features.h',
    'crc32.h', 'deflate.h', 'gzguts.h', 'inffast.h', 'inffixed.h', 'inflate.h',
    'inftrees.h', 'trees.h', 'zconf.h', 'zlib.h', 'zutil.h',
)
NOTICES = ('LICENSE', 'README.chromium')
FLAGS = (
    '-std=c11', '-Os', '-ffunction-sections', '-fdata-sections',
    '-fPIC', '-fvisibility=hidden', '-fno-strict-aliasing',
    '-D_GNU_SOURCE', '-DCPU_NO_SIMD', '-DHAVE_HIDDEN', '-DZ_PREFIX',
    # Chromium's three internal helpers are outside zconf.h's prefix list.
    '-Dcopy_with_crc=z_copy_with_crc', '-Dcrc_finalize=z_crc_finalize',
    '-Dcrc_reset=z_crc_reset', '-I.',
)


def extract(archive, work):
    files = {}
    required = {PREFIX + name: name for name in (*SOURCES, *HEADERS, *NOTICES)}
    with archive.open('rb') as source:
        digest = hashlib.sha256()
        for block in iter(lambda: source.read(1 << 20), b''):
            digest.update(block)
        if digest.hexdigest() != ARCHIVE_SHA256:
            raise SystemExit('Expected the verified Node.js v26.15.0 source archive (SHA-256 mismatch)')
        source.seek(0)
        with tarfile.open(fileobj=source, mode='r|xz') as tar:
            for item in tar:
                name = required.get(item.name)
                if name is None:
                    continue
                if not item.isfile() or name in files:
                    raise SystemExit('Invalid zlib source member: ' + name)
                # Use the allowlisted destination, never an archive-supplied path.
                path = work / name
                path.parent.mkdir(exist_ok=True, parents=True)
                with tar.extractfile(item) as stream:
                    data = stream.read()
                path.write_bytes(data)
                files[name] = hashlib.sha256(data).hexdigest()
                if len(files) == len(required):
                    break
    if set(required.values()) != files.keys():
        raise SystemExit('Missing zlib source members: ' + ', '.join(sorted(set(required.values()) - files.keys())))
    return files


def verify_symbols(work, nm):
    listing = subprocess.check_output([*nm, '-g', '--defined-only', LIBRARY], cwd=work, text=True)
    names = {line.split()[-1] for line in listing.splitlines() if len(line.split()) >= 3}
    unexpected = sorted(name for name in names if not name.startswith('z_'))
    if unexpected:
        raise SystemExit('Unprefixed zlib definitions: ' + ', '.join(unexpected))
    if not {'z_deflate', 'z_inflate', 'z_crc32', 'z_zlibVersion'} <= names:
        raise SystemExit('Missing zlib exports')
    return sorted(names)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--cc', default='cc')
    parser.add_argument('--ar', default='ar')
    parser.add_argument('--nm', default='nm')
    args = parser.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='zlib-', dir=args.out.parent) as tmp:
        work = Path(tmp)
        files = extract(args.archive, work)
        subprocess.run([*shlex.split(args.cc), *FLAGS, '-c', *SOURCES], cwd=work, check=True)
        objects = [Path(source).with_suffix('.o') for source in SOURCES]
        subprocess.run([*shlex.split(args.ar), 'rcs', LIBRARY, *objects], cwd=work, check=True)
        names = verify_symbols(work, shlex.split(args.nm))
        manifest = {
            'library': 'Chromium zlib 1.4',
            'archive_sha256': ARCHIVE_SHA256,
            'prefix': PREFIX,
            'file_sha256': files,
            'sources': SOURCES,
            'compile_flags': FLAGS,
            'defined_symbols': names,
            'library_sha256': hashlib.sha256((work / LIBRARY).read_bytes()).hexdigest(),
        }
        (work / 'manifest.json').write_text(json.dumps(manifest, indent=2, sort_keys=True) + '\n')
        include = args.out / 'include'
        include.mkdir(parents=True, exist_ok=True)
        for name in ('zlib.h', 'zconf.h'):
            (work / name).replace(include / name)
        # Install the make target last. Failed builds leave the old library in place.
        for name in (*NOTICES, 'manifest.json', LIBRARY):
            (work / name).replace(args.out / name)


if __name__ == '__main__':
    main()
