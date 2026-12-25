"""Compare two clean installed daemons. Emit only version, health codes, counts and timings."""
from datetime import datetime, timezone
from pathlib import Path
import argparse
import hashlib
import http.client
import json
import os
import re
import runpy
import subprocess
import sys
import tempfile
import time

LIB = '337b12ddfb9d27ec81b2f237e7e6b527106bdc10aacd1236ca19684b72c98484'


def code(value):
    if (not isinstance(value, str) or len(value) > 80 or
            not re.fullmatch(r'[A-Za-z][a-zA-Z0-9_-]*(?:[.][a-zA-Z0-9_-]+)*', value)):
        raise ValueError('Unexpected code')
    return value


def summarize(status, data, version):
    if data.get('version') != version:
        raise ValueError('Wrong service')
    warnings = []
    for warning in data.get('warnings', []):
        kind = code(warning.get('kind') or warning.get('code'))
        warnings.append([kind, code(warning.get('severity', 'unspecified'))])
    # Keep repetitions. Several instances can emit the same kind.
    return dict(http=status, version=version, status=code(data['status']), ping=code(data['ping']),
                warnings=sorted(warnings), count=len(warnings))


def observe(port, version):
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=12)
    try:
        client.request('GET', '/api/v1/health', headers={'Accept-Encoding': 'identity'})
        response = client.getresponse()
        return summarize(response.status, json.loads(response.read(1048576)), version)
    finally:
        client.close()


def inspect(lib, root, version, row):
    if root.is_symlink():
        raise ValueError('Linked package')
    root = root.resolve(strict=True)
    files = lib['inspect_install'](root, version)
    row['studio_sha256'] = lib['verify_assets'](files, version)
    with tempfile.TemporaryDirectory(prefix='health-') as folder:
        home = Path(folder).resolve()
        db, output = home / 'core.db', home / 'service.log'
        port = None
        with output.open('xb') as log:
            process = subprocess.Popen(lib['command'](root, db), cwd=home, env=lib['isolated_env'](home),
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            try:
                port = lib['wait_ready'](process, output, db)
                start = time.monotonic()
                for name, offset in [('ready', 0), ('after_3s', 3), ('after_8s', 8)]:
                    time.sleep(max(0, start + offset - time.monotonic()))
                    if process.poll() is not None:
                        raise ValueError('Early exit')
                    row[name] = observe(port, version)
            finally:
                lib['stop'](process, port, row, output)


def compare(rows):
    left, right = rows['0.28.6'], rows['0.28.7']
    checks = {}
    for name in ('ready', 'after_3s', 'after_8s'):
        a, b = left[name], right[name]
        checks[name] = dict(same_warnings=a['warnings'] == b['warnings'],
                            both_healthy=all((x['http'], x['status'], x['ping']) == (200, 'ok', 'ok')
                                             for x in (a, b)),
                            five_each=a['count'] == b['count'] == 5)
    return checks


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--control-dir', required=True, type=Path)
    p.add_argument('--candidate-dir', required=True, type=Path)
    p.add_argument('--out', required=True, type=Path)
    args = p.parse_args()
    if (sys.platform != 'linux' or os.environ.get('GITHUB_ACTIONS') != 'true' or
            os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'):
        p.error('Use a GitHub-hosted Linux runner')
    args.out.mkdir(exist_ok=True, parents=True)
    dest = args.out / 'health.json'
    if dest.exists() or dest.is_symlink():
        p.error('Choose a fresh output path')
    library = Path(__file__).resolve().with_name('installed.py')
    if library.is_symlink() or hashlib.sha256(library.read_bytes()).hexdigest() != LIB:
        p.error('Unexpected installed.py')
    lib = runpy.run_path(str(library))
    report = dict(started=datetime.now(timezone.utc).isoformat(), library_sha256=LIB,
                  probe_sha256=lib['sha'](Path(__file__).read_bytes()), versions={}, verdict='FAILED')
    for version, root in [('0.28.6', args.control_dir), ('0.28.7', args.candidate_dir)]:
        row = report['versions'][version] = {}
        try:
            inspect(lib, root, version, row)
        except Exception as e:
            row['error'] = type(e).__name__
    if not any('error' in r for r in report['versions'].values()):
        report['checks'] = compare(report['versions'])
        if all(pair['both_healthy'] and pair['same_warnings'] for pair in report['checks'].values()):
            report['verdict'] = 'MATCH'
    report['finished'] = datetime.now(timezone.utc).isoformat()
    with dest.open('x', encoding='utf-8') as out:
        json.dump(report, out, indent=2)
        out.write('\n')
    print(json.dumps(report, sort_keys=True))
    return int(report['verdict'] != 'MATCH')


if __name__ == '__main__':
    sys.exit(main())
