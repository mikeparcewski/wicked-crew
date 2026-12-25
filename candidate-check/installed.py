"""Compare installed Crew and Studio on an isolated hosted Linux runner."""
from datetime import datetime, timezone
from pathlib import Path
import argparse
import hashlib
import http.client
import json
import os
import runpy
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

BUILD = {
    '0.28.6': ('0.24.3', '156bbd43b672a82e866fe17f9390088b7e52c065db291b03f4d9a6e5ebe21838'),
    '0.28.7': ('0.24.4', 'bb2b3163c70d45672d0c0380747411753486074ba6f14392d08e91cbadced15f'),
}
FIXTURE = 'c6bd7634292195b8ad585d2f6fa2a6f371c9cfc3da162ada94260afafcbb8271'


class CheckFailed(Exception):
    pass


def check(ok, message):
    if not ok:
        raise CheckFailed(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def verify_assets(files, version):
    _, expected = BUILD[version]
    digest = sha(json.dumps(files, sort_keys=True, separators=(',', ':')).encode())
    check(len(files) == 48 and digest == expected, 'Studio files differ from the checked distribution')
    return digest


def verify_package(data, version):
    record = json.loads(data)
    studio, _ = BUILD[version]
    check(record['name'] == 'wicked-crew' and record['version'] == version, 'Unexpected package')
    check(record['dependencies']['wicked-core-ts'] == '0.19.2', 'Changed engine')
    check(record['devDependencies']['wicked-crew-api-types'] == '^0.246.0', 'Changed API contract')
    check(record['devDependencies']['wicked-studio'] == studio, 'Changed Studio pin')


def inspect_install(root, version):
    check(root.is_dir() and not root.is_symlink(), 'Expected a physical installed Crew directory')
    verify_package((root / 'package.json').read_bytes(), version)
    needed = ('dist/cli/index.js', 'dist/api/server.js', 'endpoint-manifest.json',
              'dist/studio/index.html', 'dist/studio/testid-inventory.json')
    for name in needed:
        file = root / name
        check(file.is_file() and file.resolve() == file, 'Missing or linked package file')
    endpoints = json.loads((root / 'endpoint-manifest.json').read_bytes())
    check(endpoints['apiTypesVersion'] == '0.246.0' and len(endpoints['endpoints']) == 391,
          'Endpoint manifest changed')
    studio = root / 'dist' / 'studio'
    listing = {}
    for path in studio.rglob('*'):
        check(not path.is_symlink(), 'Unexpected link in Studio')
        if not path.is_dir():
            check(path.is_file(), 'Unexpected asset type')
            listing[path.relative_to(studio).as_posix()] = sha(path.read_bytes())
    verify_assets(listing, version)
    return listing


def isolated_env(home):
    return dict(PATH=os.environ['PATH'], HOME=str(home), TMPDIR=str(home), LANG='C.UTF-8',
                CI='true', npm_config_offline='true', npm_config_update_notifier='false',
                PIP_NO_INDEX='1', UV_OFFLINE='1', GIT_TERMINAL_PROMPT='0')


def command(root, db):
    node = shutil.which('node')
    check(node is not None, 'Node is required')
    return [str(Path(node).resolve()), str(root / 'dist/cli/index.js'), 'serve',
            '--stub', '--db', str(db), '--host', '127.0.0.1', '--port', '0',
            '--no-interactive-draft-events', '--no-interactive-edit-events',
            '--no-interactive-theme-events', '--no-interactive-review-events',
            '--no-interactive-chat-events']


def check_ready(info, db):
    check(info.get('mode') == 'serve' and info.get('db') == str(db), 'Unexpected service or state')
    check(info.get('stub') is True and info.get('engineExec') is False and info.get('auth') == 'off',
          'Expected a local stub with no execution provider')
    check(not any(v for k, v in info.items() if k.startswith('interactive') and k.endswith('Events')),
          'Unexpected interactive service')
    port = info.get('port')
    check(type(port) is int and 1024 <= port <= 65535, 'No usable ephemeral port')
    return port


def wait_ready(proc, output, db):
    deadline = time.monotonic() + 120
    # Read only our child's readiness event, never a shared port or an existing service.
    with output.open('rb') as inp:
        pending = b''
        while time.monotonic() < deadline:
            check(proc.poll() is None, 'Crew exited before readiness')
            pending += inp.read(65536)
            lines = pending.split(b'\n')
            pending = lines.pop()
            for line in lines:
                if line.startswith(b'WICKED_CREW_READY '):
                    return check_ready(json.loads(line.split(b' ', 1)[1]), db)
            check(len(pending) <= 1024 * 1024, 'Unexpected service output')
            time.sleep(0.1)
    raise CheckFailed('Crew readiness timed out')


def stop(proc, port, record, output):
    t = time.monotonic()
    alive = proc.poll() is None
    forced = False
    if alive:
        proc.terminate()
        try:
            proc.wait(timeout=22)
        except subprocess.TimeoutExpired:
            forced = True
            proc.kill()
            proc.wait(timeout=8)
    closed = False
    if port is not None:
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=2):
                pass
        except ConnectionRefusedError:
            closed = True
    with output.open('rb') as f:
        warning = any(any(text in line for text in (b'shutdown steps still running',
                      b'the engine did not confirm its last output', b"the engine's stop failed")) for line in f)
    record['stop'] = dict(requested=alive, exit_code=proc.returncode, forced=forced, warning=warning,
                          port_closed=closed, duration_ms=round(1000 * (time.monotonic() - t)))
    if port is not None:
        check(alive and not forced and proc.returncode == 0 and closed and not warning, 'Crew did not stop cleanly')


def serve_check(port, listing, version):
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=12)
    try:
        def get(path):
            client.request('GET', path, headers={'Accept-Encoding': 'identity'})
            reply = client.getresponse()
            return reply.status, reply.getheader('Cache-Control', ''), reply.read()
        status, _, payload = get('/api/v1/health')
        health = json.loads(payload)
        check(status == 200 and health.get('status') == 'ok' and health.get('version') == version,
              'Expected the installed Crew version to be running')
        check(health.get('capabilities', {}).get('voice') is True, 'Voice routes absent')
        summary = dict(route='/api/v1/health', http=status, status=health['status'],
                       version=health['version'], voice=True,
                       engine_pong=health.get('ping') == 'pong', warning_count=len(health.get('warnings') or []))
        status, _, payload = get('/api/v1/no-such-voice-check')
        check(status == 404 and isinstance(json.loads(payload), dict), 'API fell through to the UI')
        for path in ['/', '/projects/voice-check']:
            status, cache, payload = get(path)
            check(status == 200 and sha(payload) == listing['index.html'] and 'no-cache' in cache, 'Wrong shell')
        served = {}
        for name, expected in listing.items():
            status, cache, payload = get('/' + quote(name))
            check(status == 200 and sha(payload) == expected, 'Served asset mismatch')
            served[name] = sha(payload)
            if name.startswith('assets/'):
                check('immutable' in cache, 'Unexpected asset caching')
        return summary, served
    finally:
        client.close()


def check_rows(api, rows, control):
    expected = api['cases']()['control' if control else 'installed']
    check([r['name'] for r in rows] == expected and len(rows) == (2 if control else 16), 'Incomplete matrix')
    check(all(r['ok'] and not r['errors'] and not r['unexpected'] for r in rows), 'Browser failure')
    check(sum(len(r['actions']) for r in rows) == (2 if control else 3), 'Action count mismatch')
    if control:
        check(all(r.get('unexpected_approval_reproduced') is True for r in rows), 'Control did not reproduce')


def run(root, version, record):
    record['stage'] = 'install'
    listing = inspect_install(root, version)
    record.update(studio_files=len(listing), dist_sha256=verify_assets(listing, version),
                  manifest_endpoints=391, cli_sha256=sha((root / 'dist/cli/index.js').read_bytes()))
    fixture = Path(__file__).resolve().with_name('voice-browser.py')
    check(not fixture.is_symlink() and sha(fixture.read_bytes()) == FIXTURE, 'Unexpected test fixture')
    api = runpy.run_path(str(fixture))
    record['fixture_sha256'] = FIXTURE
    record['stage'] = 'fixture'
    record['fixture_checks'] = api['selftest'](root / 'dist' / 'studio')
    check(len(set(record['fixture_checks'])) == 27, 'Incomplete fixture checks')
    control = version == '0.28.6'
    with tempfile.TemporaryDirectory(prefix='crew-test-') as tmp:
        home = Path(tmp).resolve()
        db = home / 'core.db'
        output = home / 'service.log'
        browser = home / 'browser'
        browser.mkdir(mode=0o700)
        port = None
        record['stage'] = 'startup'
        t = time.monotonic()
        with output.open('xb') as log:
            proc = subprocess.Popen(command(root, db), cwd=home, env=isolated_env(home),
                                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            try:
                port = wait_ready(proc, output, db)
                record['ready'] = dict(loopback=True, stub=True, ephemeral=True, auth='off',
                                       duration_ms=round(1000 * (time.monotonic() - t)))
                record['stage'] = 'service'
                health, served = serve_check(port, listing, version)
                record.update(health=health, served_files=len(served), served_sha256=verify_assets(served, version),
                              assets=served, spa=True, api_boundary=True)
                print('Verified', version, 'health and', len(served), 'served Studio files', flush=True)
                record['stage'] = 'browser'
                api['exercise']('http://127.0.0.1:' + str(port), control, isolated_env(browser), browser, record)
                check_rows(api, record['results'], control)
                record['stage'] = 'shutdown'
            finally:
                stop(proc, port, record, output)
    record['stage'] = 'complete'
    record['verdict'] = 'REPRODUCED' if control else 'PASS'


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--crew-dir', required=True, type=Path)
    p.add_argument('--expect', required=True, choices=tuple(BUILD))
    p.add_argument('--out', required=True, type=Path)
    args = p.parse_args()
    if (sys.platform != 'linux' or os.environ.get('GITHUB_ACTIONS') != 'true' or
            os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'):
        p.error('Use an isolated GitHub-hosted Linux runner')
    args.out.mkdir(parents=True, exist_ok=True)
    result = args.out / 'result.json'
    if result.exists() or result.is_symlink():
        p.error('Choose a fresh output directory')
    record = {'started': datetime.now(timezone.utc).isoformat(), 'crew': args.expect,
              'studio': BUILD[args.expect][0], 'verdict': 'FAILED', 'results': [],
              'driver_sha256': sha(Path(__file__).read_bytes())}
    try:
        check(not args.crew_dir.is_symlink(), 'The package cannot be a linked checkout')
        run(args.crew_dir.resolve(strict=True), args.expect, record)
    except Exception as exc:
        record['error'] = type(exc).__name__
        if isinstance(exc, CheckFailed):
            record['reason'] = str(exc)
    finally:
        record['finished'] = datetime.now(timezone.utc).isoformat()
        with result.open('x', encoding='utf-8') as f:
            json.dump(record, f, indent=2, ensure_ascii=False)
            f.write('\n')
        print(record['crew'], record['verdict'], record.get('stage'), len(record['results']), record.get('reason', ''))
    return int(record['verdict'] == 'FAILED')


if __name__ == '__main__':
    sys.exit(main())
