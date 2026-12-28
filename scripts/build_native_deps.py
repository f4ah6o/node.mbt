"""Build standalone, pinned native providers; no Node runtime code is linked."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shlex
import shutil
import subprocess
import tarfile
import tempfile

NODE_SHA = 'b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b'
OPENSSL_SHA = '809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03'
UV_PREFIX = 'node-v26.15.0/deps/uv/'
SSL_PREFIX = 'openssl-3.5.10/'
# libuv 1.52.1 Makefile.am: common, Unix, and Linux source lists.
UV_SOURCES = tuple('src/' + name for name in (
    'fs-poll.c', 'idna.c', 'inet.c', 'random.c', 'strscpy.c', 'thread-common.c',
    'threadpool.c', 'timer.c', 'uv-data-getter-setters.c', 'uv-common.c', 'version.c',
    'strtok.c', 'unix/async.c', 'unix/core.c', 'unix/dl.c', 'unix/fs.c',
    'unix/getaddrinfo.c', 'unix/getnameinfo.c', 'unix/loop-watcher.c', 'unix/loop.c',
    'unix/pipe.c', 'unix/poll.c', 'unix/process.c', 'unix/random-devurandom.c',
    'unix/signal.c', 'unix/stream.c', 'unix/tcp.c', 'unix/thread.c', 'unix/tty.c',
    'unix/udp.c', 'unix/linux.c', 'unix/procfs-exepath.c', 'unix/proctitle.c',
    'unix/random-getrandom.c', 'unix/random-sysctl-linux.c',
))
UV_FLAGS = ('-D_GNU_SOURCE', '-D_FILE_OFFSET_BITS=64', '-O2', '-fPIC', '-pthread',
            '-ffunction-sections', '-fdata-sections', '-Iinclude', '-Isrc', '-Isrc/unix')
SSL_FLAGS = ('linux-x86_64', 'no-shared', 'no-module', 'no-tests', 'no-docs',
             '--prefix=/usr', '--openssldir=/etc/ssl', '-Os', '-ffunction-sections',
             '-fdata-sections')


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def extract(archive, work, prefix, expected, only_uv=False):
    if digest(archive) != expected:
        raise SystemExit('native provider source SHA-256 mismatch')
    with tarfile.open(archive, 'r|*') as tar:
        for member in tar:
            if not member.name.startswith(prefix) or member.isdir():
                continue
            name = member.name[len(prefix):]
            if only_uv and not (name.startswith(('include/', 'src/')) or name in ('LICENSE', 'LICENSE-extra')):
                continue
            rel = PurePosixPath(name)
            if not member.isfile() or rel.is_absolute() or '..' in rel.parts:
                raise SystemExit('unexpected native provider source member: ' + name)
            dest = work / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as src, dest.open('wb') as dst:
                shutil.copyfileobj(src, dst)
            dest.chmod(member.mode & 0o755)


def build_uv(work, args):
    version = (work / 'include/uv/version.h').read_text()
    for token in ('#define UV_VERSION_MAJOR 1', '#define UV_VERSION_MINOR 52', '#define UV_VERSION_PATCH 1'):
        if token not in version:
            raise SystemExit('Unexpected libuv version: ' + token)
    objects = ['obj-' + str(i) + '.o' for i in range(len(UV_SOURCES))]
    def compile_one(pair):
        source, obj = pair
        subprocess.run([*shlex.split(args.cc), *UV_FLAGS, '-c', source, '-o', obj], cwd=work, check=True)
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        list(pool.map(compile_one, zip(UV_SOURCES, objects)))
    subprocess.run([*shlex.split(args.ar), 'rcs', 'libuv.a', *objects], cwd=work, check=True)
    return ['libuv.a'], ['LICENSE', 'LICENSE-extra'], list(UV_FLAGS)


def build_ssl(work, args):
    version = (work / 'VERSION.dat').read_text()
    if not all(token in version.splitlines() for token in ('MAJOR=3', 'MINOR=5', 'PATCH=10')):
        raise SystemExit('Unexpected OpenSSL version')
    env = dict(os.environ, CC=args.cc, AR=args.ar)
    subprocess.run(['perl', 'Configure', *SSL_FLAGS], cwd=work, env=env, check=True)
    # Explicit -j avoids inheriting a closed outer make jobserver.
    subprocess.run(['make', f'-j{args.jobs}', 'build_libs'], cwd=work, env=env, check=True)
    return ['libssl.a', 'libcrypto.a'], ['LICENSE.txt'], list(SSL_FLAGS)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--kind', choices=('uv', 'openssl'), required=True)
    p.add_argument('--archive', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--cc', default='cc')
    p.add_argument('--ar', default='ar')
    p.add_argument('--jobs', type=int, default=2)
    args = p.parse_args()
    if args.jobs < 1:
        p.error('--jobs must be positive')
    args.out.parent.mkdir(parents=True, exist_ok=True)
    uv = args.kind == 'uv'
    prefix, sha, version = (UV_PREFIX, NODE_SHA, '1.52.1') if uv else (SSL_PREFIX, OPENSSL_SHA, '3.5.10')
    with tempfile.TemporaryDirectory(prefix=args.kind + '-', dir=args.out.parent) as tmp:
        work = Path(tmp)
        extract(args.archive, work, prefix, sha, only_uv=uv)
        libraries, notices, flags = build_uv(work, args) if uv else build_ssl(work, args)
        output = work / 'output'
        output.mkdir()
        shutil.copytree(work / 'include', output / 'include')
        for name in (*libraries, *notices):
            shutil.copy2(work / name, output / name)
        (output / 'manifest.json').write_text(json.dumps({'component': args.kind, 'version': version,
            'archive_sha256': sha, 'prefix': prefix, 'flags': flags,
            'libraries': {name: digest(output / name) for name in libraries}}, indent=2) + '\n')
        if args.out.exists():
            shutil.rmtree(args.out)
        output.rename(args.out)


if __name__ == '__main__':
    main()
