#!/usr/bin/env python3
"""Run `moon build` with explicit checkout-local --target-dir and resolve the exact artifact path.

Works identically in both standalone checkouts and parent `moon.work` workspaces
without assuming `_build/<target>/release/build/<pkg>/...` layout or picking up
stale artifacts from a parent workspace or sibling checkout.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def resolve_artifact(root: Path, target: str, package_path: str, expected_packages: set[str], clean_previous: list[Path], out: Path) -> Path:
    root = root.resolve()
    target_dir = root / '_build'
    for rel in clean_previous:
        prev = target_dir / rel
        if prev.is_file() or prev.is_symlink():
            backup = root / 'build' / 'previous-native.exe'
            backup.parent.mkdir(parents=True, exist_ok=True)
            if backup.exists():
                backup.unlink()
            shutil.move(str(prev), str(backup))

    cmd = [
        'moon', 'build',
        '--target', target,
        '--release',
        '--target-dir', str(target_dir),
        '--output-json',
        package_path,
    ]
    proc = subprocess.run(cmd, cwd=root, capture_output=True, text=True)
    if proc.stderr:
        sys.stderr.write(proc.stderr)
    if proc.returncode != 0:
        if proc.stdout:
            sys.stdout.write(proc.stdout)
        raise SystemExit(proc.returncode)

    matches: list[Path] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line.startswith('{'):
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            msg.get('$message_type') == 'artifact'
            and msg.get('target_backend') == target
            and msg.get('package') in expected_packages
            and isinstance(msg.get('path'), str)
        ):
            matches.append(Path(msg['path']))

    if len(matches) != 1:
        raise SystemExit(
            f'Expected exactly 1 {target} artifact for {sorted(expected_packages)}, '
            f'got {len(matches)}: {[str(m) for m in matches]}\nstdout:\n{proc.stdout}'
        )

    artifact = matches[0].resolve()
    target_dir_resolved = target_dir.resolve()
    try:
        artifact.relative_to(target_dir_resolved)
    except ValueError as exc:
        raise SystemExit(
            f'Refusing artifact outside checkout target-dir {target_dir_resolved}: {artifact}'
        ) from exc

    if not artifact.is_file():
        raise SystemExit(f'Reported artifact does not exist as a regular file: {artifact}')

    out.parent.mkdir(parents=True, exist_ok=True)
    if target == 'native':
        shutil.move(str(artifact), str(out))
    else:
        if not out.exists() or artifact.read_bytes() != out.read_bytes():
            shutil.copy2(str(artifact), str(out))
    return artifact


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path.cwd())
    parser.add_argument('--target', choices=('js', 'native'), required=True)
    parser.add_argument('--package', required=True)
    parser.add_argument('--expect-package', action='append', required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()

    clean_previous: list[Path] = []
    if args.target == 'native':
        clean_previous = [
            Path('native/release/build/native/native.exe'),
            Path('native/release/build/f4ah6o/node/native/native.exe'),
        ]
    out_path = args.out if args.out.is_absolute() else args.root / args.out
    artifact = resolve_artifact(
        root=args.root,
        target=args.target,
        package_path=args.package,
        expected_packages=set(args.expect_package),
        clean_previous=clean_previous,
        out=out_path,
    )
    print(f'Resolved {args.target} artifact: {artifact} -> {out_path}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
