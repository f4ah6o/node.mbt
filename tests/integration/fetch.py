#!/usr/bin/env python3
"""Download the public, checksummed sources needed for the integration checks."""

import argparse
from pathlib import Path
import subprocess
import tempfile

from nodecute import SOURCES, sha256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--dsh', action='store_true', help='Also fetch DSH and pnpm')
    opt = parser.parse_args()
    opt.directory.mkdir(parents=True, exist_ok=True)
    for name, source in SOURCES.items():
        if name in ('dsh.tar.gz', 'pnpm.tgz') and not opt.dsh:
            continue
        dest = opt.directory / name
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=opt.directory) as temp:
                archive = Path(temp) / name
                subprocess.run(['curl', '-q', '--fail', '--location', '--proto', '=https',
                                '--retry', '2', '--output', archive, source['url']], check=True)
                if sha256(archive) != source['sha256']:
                    raise ValueError(f'{name}: SHA-256 mismatch')
                archive.rename(dest)
        if sha256(dest) != source['sha256']:
            raise ValueError(f'{dest}: SHA-256 mismatch')
        print(source['sha256'], name)


if __name__ == '__main__':
    main()
