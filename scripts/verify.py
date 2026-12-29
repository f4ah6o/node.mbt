"""Build and run local verification, retaining results even for failing suites."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time

from results import summarize


ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / 'dist/node-mbt'


def digest():
    return hashlib.sha256(BINARY.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description='Run full node.mbt verification suite.')
    parser.add_argument(
        '--prebuilt',
        action='store_true',
        help='Skip rebuilding dist/node-mbt and verify the existing normal binary in place.',
    )
    args = parser.parse_args()
    skip_build = args.prebuilt or os.environ.get('NM_VERIFY_SKIP_BUILD') == '1'

    out = Path(tempfile.mkdtemp(prefix='node-mbt-verify-'))
    print('Evidence:', out, flush=True)
    report = {'commands': [], 'prebuilt': skip_build}

    def save():
        (out / 'verification.json').write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')

    def command(name, argv):
        start = time.monotonic()
        print('Running', *argv, flush=True)
        proc = subprocess.run(argv, cwd=ROOT, capture_output=True)
        for stream in ('stdout', 'stderr'):
            (out / f'{name}.{stream}').write_bytes(getattr(proc, stream))
        receipt = dict(name=name, argv=argv, exit=proc.returncode,
                       stdout=f'{name}.stdout', stderr=f'{name}.stderr',
                       elapsed_seconds=round(time.monotonic() - start, 2))
        report['commands'].append(receipt)
        if argv[0] == 'bash':
            match = re.match(rb'Test evidence in (/tmp/node-mbt-tests\.[a-zA-Z0-9]{8})\n', proc.stdout)
            if match:
                source = Path(match[1].decode())
                if source.is_dir() and not source.is_symlink():
                    shutil.copytree(source, out / name)
                    receipt['evidence'] = name
        save()
        print(name, 'exit', proc.returncode, flush=True)
        return proc.returncode

    if skip_build:
        if not BINARY.is_file():
            print('Prebuilt binary missing:', BINARY)
            return 1
        if command('browser', ['make', '-j4', 'browser']):
            print('Browser build failed. See', out / 'browser.stderr')
            return 1
    else:
        if command('build', ['make', '-j4', 'all', 'browser']):
            print('Build failed. See', out / 'build.stderr')
            return 1
    report['binary_sha256'] = digest()
    report['binary_bytes'] = BINARY.stat().st_size
    command('moon', ['make', 'test-js'])
    command('standalone', ['bash', 'tests/scripts_smoke.sh'])
    command('official', ['bash', 'tests/scripts_smoke.sh', '--upstream'])
    report['binary_sha256_after'] = digest()
    report['binary_bytes_after'] = BINARY.stat().st_size
    official = out / 'official/upstream.json'
    summary = summarize(out / 'standalone', official if official.is_file() else None, out / 'moon.stdout')
    report['summary'] = summary
    missing = {'apps', 'addon', 'addon-upstream', 'semver', 'browser', 'isolation', 'upstream'} - summary['suites'].keys()
    missing.update({'audit', 'semver-audit'} - summary['audits'].keys())
    # The known-difference adoption gate may allow a nonzero raw suite exit.
    # Require the new prompt comparison's complete receipt and unchanged binary
    # independently, even when earlier pinned differences remain.
    prompt_path = out / 'standalone/npm-prompt.json'
    prompt = json.loads(prompt_path.read_text()) if prompt_path.is_file() else {}
    prompt_cases = prompt.get('tests', [])
    if (summary['suites'].get('npm-prompt') != {'PASS': 5} or
            {row.get('name') for row in prompt_cases} !=
            {'editor', 'line', 'default', 'template', 'template-default'} or
            prompt.get('runtime_sha256') != report['binary_sha256'] or
            prompt.get('runtime_sha256_after') != report['binary_sha256']):
        missing.add('npm-prompt-complete')
    if not (ROOT / 'tests/addon/packages/node_modules').is_dir():
        missing.add('native-npm-packages')
    report['missing'] = sorted(missing)
    ok = (not missing and summary['same_binary'] is True and
          report['binary_sha256'] == report['binary_sha256_after'] and
          report['binary_bytes'] > 0 and report['binary_bytes'] == report['binary_bytes_after'] and
          bool(summary['binaries']) and
          set(summary['binaries'].values()) == {report['binary_sha256']} and
          not summary['exceptions'] and
          all(c['exit'] == 0 for c in report['commands']) and
          all(a['trace'] == a['link'] == 'PASS' and a['execs'] == 1 and a['zlib'] is True and
              a['sqlite'] is True and a['wasmtime'] is True and a['node_api'] is True and a['amaro'] is True for a in summary['audits'].values()))
    report['status'] = 'PASS' if ok else 'INCOMPLETE'
    save()
    print(json.dumps(summary['totals'], indent=2))
    print('Evidence:', out)
    if missing:
        print('Missing receipts:', ', '.join(sorted(missing)))
    return 0 if ok else 1


if __name__ == '__main__':
    raise SystemExit(main())
