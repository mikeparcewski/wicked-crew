"""Compare the default isolated state directory with two earlier harness layouts. No browser or live job."""
from pathlib import Path
from datetime import datetime, timezone
import argparse
import hashlib
import http.client
import json
import os
import runpy
import subprocess
import sys
import tempfile
import time

HASHES = {'installed.py': '337b12ddfb9d27ec81b2f237e7e6b527106bdc10aacd1236ca19684b72c98484',
          'health.py': '453f1ef0065628160392b590da0eb6bf0f3ee67ad2317f2c7b36edb8d8e7477a'}
MODES = ('separate_state', 'shared_control', 'shared_with_browser_dir')


def category(warning):
    # Classify only fixed identifiers from the disposable test environment.
    # No raw names, paths, diagnostic messages or account data leave this function.
    labels = {'browser': 'browser_scratch', 'service.log': 'test_log', '.wicked': 'runtime_home',
              '.wicked-crew': 'default_state', '.cache': 'user_cache', '.config': 'user_config',
              '.local': 'user_data', '.npm': 'npm_cache', 'core.db': 'database', '.gitconfig': 'git_config'}
    first = warning.get('message', '').split('`', 2)
    return labels.get(first[1], 'other') if len(first) == 3 and not first[0] else 'unclassified'


def snapshot(health, port, version):
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=12)
    try:
        client.request('GET', '/api/v1/health', headers={'Accept-Encoding': 'identity'})
        response = client.getresponse()
        data = json.loads(response.read(1048576))
        safe = health['summarize'](response.status, data, version)
        safe['unregistered'] = sorted(category(w) for w in data.get('warnings', [])
                                      if w.get('kind') == 'state-home.unregistered')
        return safe
    finally:
        client.close()


def check_mode(lib, health, root, version, mode, row):
    with tempfile.TemporaryDirectory(prefix='layout-') as folder:
        home = Path(folder).resolve() / 'home'
        home.mkdir(mode=0o700)
        state = home
        if mode == 'separate_state':
            state = home / '.wicked-crew'
            state.mkdir(mode=0o700)
        if mode == 'shared_with_browser_dir':
            (home / 'browser').mkdir(mode=0o700)
        db = state / 'core.db'
        output = home / 'service.log'
        port = None
        with output.open('xb') as log:
            process = subprocess.Popen(lib['command'](root, db), cwd=home, env=lib['isolated_env'](home),
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            try:
                port = lib['wait_ready'](process, output, db)
                row['ready'] = snapshot(health, port, version)
                time.sleep(3)
                row['after_3s'] = snapshot(health, port, version)
            finally:
                lib['stop'](process, port, row, output)


def compare(versions):
    checks = {}
    left, right = versions['0.28.6'], versions['0.28.7']
    for mode in MODES:
        for key in ('ready', 'after_3s'):
            a = left[mode][key]
            b = right[mode][key]
            checks[mode + '_' + key] = dict(
                healthy=all((x['http'], x['status'], x['ping']) == (200, 'ok', 'ok') for x in (a, b)),
                same_codes=a['warnings'] == b['warnings'], same_categories=a['unregistered'] == b['unregistered'],
                state_clear=not a['unregistered'] and not b['unregistered'])
    return checks


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--control-dir', required=True, type=Path)
    parser.add_argument('--candidate-dir', required=True, type=Path)
    parser.add_argument('--out', required=True, type=Path)
    args = parser.parse_args()
    if (sys.platform != 'linux' or os.environ.get('GITHUB_ACTIONS') != 'true' or
            os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'):
        parser.error('Use a GitHub-hosted Linux runner')
    args.out.mkdir(parents=True, exist_ok=True)
    dest = args.out / 'layout.json'
    if dest.exists() or dest.is_symlink():
        parser.error('Choose a fresh output path')
    modules = {}
    for name, digest in HASHES.items():
        path = Path(__file__).resolve().with_name(name)
        if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            parser.error('Unexpected test library')
        modules[name] = runpy.run_path(str(path))
    lib, health = modules['installed.py'], modules['health.py']
    report = dict(started=datetime.now(timezone.utc).isoformat(), libraries=HASHES,
                  probe_sha256=lib['sha'](Path(__file__).read_bytes()), versions={}, verdict='FAILED')
    for version, package in [('0.28.6', args.control_dir), ('0.28.7', args.candidate_dir)]:
        rows = report['versions'][version] = {}
        try:
            if package.is_symlink():
                raise ValueError('Linked package')
            root = package.resolve(strict=True)
            listing = lib['inspect_install'](root, version)
            rows['studio_sha256'] = lib['verify_assets'](listing, version)
            for mode in MODES:
                rows[mode] = {}
                check_mode(lib, health, root, version, mode, rows[mode])
        except Exception as e:
            rows['error'] = type(e).__name__
    if not any('error' in r for r in report['versions'].values()):
        report['checks'] = compare(report['versions'])
        if all(v['healthy'] and v['same_codes'] and v['same_categories'] and
               (v['state_clear'] or not k.startswith('separate_state')) for k, v in report['checks'].items()):
            report['verdict'] = 'MATCH'
    report['finished'] = datetime.now(timezone.utc).isoformat()
    with dest.open('x', encoding='utf-8') as f:
        json.dump(report, f, indent=2)
        f.write('\n')
    print(json.dumps(report, sort_keys=True))
    return int(report['verdict'] != 'MATCH')


if __name__ == '__main__':
    sys.exit(main())
