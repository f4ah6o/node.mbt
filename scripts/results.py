"""Summarize saved receipts without counting duplicate or non-native tests."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re


def cases(suite, data):
    if isinstance(data, list):
        return data
    if suite == 'http-clients':
        return [dict(name=row['profile'] + '/' + row['mode'], status=row['status']) for row in data['cases']]
    if suite == 'webpack-cache':
        return [dict(name='/'.join([row['writer'], row['reader'], row['step']]), status=row['status'])
                for row in data['tests']]
    if suite == 'zip-interop':
        return [dict(name=name, status=row["status"]) for name, row in data["cases"].items()] + [
            dict(name="wire-and-output", status="PASS" if data["identical_files_and_output"] else "DIFF"),
            dict(name="zip-policy", status=data.get("standalone_policy", {}).get("status", "NOT_RUN"))]
    if suite == 'path':
        return [dict(name='path', status=data['overall_status'], inputs=data['actual_count'])]
    for key in ('tests', 'cases', 'results'):
        if key in data:
            return data[key] or [dict(name=suite, status=data.get('status', 'NOT_RUN'))]
    raise ValueError(f'Unrecognized receipt for {suite}')


def read(path):
    return json.loads(path.read_text())


def summarize(directory, upstream=None, moon_log=None):
    report = {'suites': {}, 'exceptions': [], 'audits': {}, 'inputs': {},
              'deduplicated': [], 'binaries': {}}
    totals = defaultdict(Counter)
    sources = {p.stem: p for p in directory.glob('*.json') if p.name != 'summary.json'}
    if upstream:
        sources['upstream'] = upstream
    for name in ('audit', 'semver-audit'):
        path = directory / name / 'audit.json'
        if not path.exists():
            continue
        audit = read(path)
        report['binaries'][name] = audit['binary_sha256']
        trace = audit['trace']
        linked = audit['quickjs_linked'] and not audit['libnode_or_v8_hits'] and audit.get('native_providers_verified', False)
        report['audits'][name] = dict(link='PASS' if linked else 'FAIL',
                                      zlib=audit.get('zlib_verified', 'NOT_RUN'),
                                      sqlite=audit.get('sqlite_verified', 'NOT_RUN'),
                                      node_api=audit.get('node_api_verified', 'NOT_RUN'),
                                      amaro=audit.get('amaro_verified', 'NOT_RUN'),
                                      wasmtime=audit.get('wasmtime_verified', 'NOT_RUN'),
                                      trace=trace['status'], execs=len(trace.get('execs', ())))
    groups = {'browser': 'browser', 'isolation': 'landlock', 'upstream': 'official',
              'zip-interop': 'zip-interop', 'interop': 'node-parent', 'webpack-cache': 'webpack-cache',
              'program-name': 'program-name', 'addon-upstream': 'official-addon'}
    seen = set()
    for suite, path in sorted(sources.items()):
        data = read(path)
        if isinstance(data, dict):
            for field in ('runtime_sha256', 'binary_sha256', 'target_sha256'):
                if field in data and suite != 'browser':
                    report['binaries'][suite] = data[field]
                    break
        current = Counter()
        rows = cases(suite, data)
        if suite == 'upstream' and data['planned'] != len(rows):
            raise ValueError('Incomplete upstream run')
        for case in rows:
            name = case['name'] if 'name' in case else case['case']
            status = case['status']
            section = groups.get(suite, 'standalone')
            if case.get('kind') in ('official', 'url-inputs'):
                section = 'supplemental'
            if suite == 'zip-interop' and name == 'zip-policy':
                section = 'standalone-policy'
            if suite == 'semver' and name in seen:
                section = 'repeated'
                report['deduplicated'].append(name)
            if suite == 'apps':
                seen.add(name)
            if 'inputs' in case and isinstance(case['inputs'], int):
                report['inputs'][suite] = case['inputs']
            totals[section][status] += 1
            current[status] += 1
            if status != 'PASS':
                report['exceptions'].append(dict(group=section, suite=suite, name=name, status=status))
        report['suites'][suite] = dict(current)
    if moon_log:
        match = re.search(r'Total tests: (\d+), passed: (\d+), failed: (\d+)', moon_log.read_text())
        if match:
            total, passed, failed = map(int, match.groups())
            if total != passed + failed:
                raise ValueError('Inconsistent MoonBit results')
            totals['moon-js'].update(PASS=passed, FAIL=failed)
        else:
            totals['moon-js']['UNKNOWN'] += 1
    report['totals'] = {group: dict(counts) for group, counts in totals.items()}
    digests = set(report['binaries'].values())
    report['same_binary'] = len(digests) == 1 if digests else None
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--upstream', type=Path)
    parser.add_argument('--moon-log', type=Path)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    report = summarize(args.directory, args.upstream, args.moon_log)
    if args.out:
        args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')
    print('Same native executable:', report['same_binary'])
    for group, values in report['totals'].items():
        print(group, dict(values))
    for item in report['exceptions']:
        print(item['status'], item['suite'], item['name'])
    for name, audit in report['audits'].items():
        print(name, audit)
    return int(not report['totals'] or report['same_binary'] is False)


if __name__ == '__main__':
    raise SystemExit(main())
