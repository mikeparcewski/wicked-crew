// (crew#2257) The publish check CLI prints the fix of a page renderer that could not be prepared: the message starts with
// the installer's error and its long paths, and ends with the commands to run.

import { tmpdir } from 'node:os';

import { expect, it } from 'vitest';

import { prepareRenderer } from '../src/apps/publish/render.js';
import { runAppsCheck, type AppsCheckIo } from '../src/cli/apps-check.js';
import { CONFORMANCE_RUNTIME_DIR_ENV } from '../src/editors/conformance-runtime.js';

const printed = async (answer: unknown): Promise<string> => {
  const out: string[] = [];
  const io: AppsCheckIo = {
    env: { WICKED_MCP_TOKEN: 't', WICKED_CREW_URL: 'http://127.0.0.1:1', WICKED_TREE: 'a'.repeat(40) },
    cwd: tmpdir(),
    fetch: (async () => new Response(JSON.stringify(answer), { status: 200 })) as typeof fetch,
    out: (l) => out.push(l),
    err: (l) => out.push(l),
  };
  expect(await runAppsCheck(['--publish'], io)).toBe(1);
  return out.join('\n');
};

it('a renderer that cannot be downloaded: the unit prints the error and the whole fix', async () => {
  const venv = `/somewhere/${'deep/'.repeat(30)}venv`;
  const failed = await prepareRenderer({ [CONFORMANCE_RUNTIME_DIR_ENV]: venv }, async () => ({
    ok: false, error: `crew could not provision the conformance browser: installing playwright failed: Command failed: ${venv}/bin/python -m pip install (ERROR: no matching distribution)`,
  }));
  if (failed.ok) throw new Error('the provisioner failed, so this cannot be ok');
  const text = await printed({ ok: false, code: 'render_unavailable', findings: [{ code: 'render_unavailable', message: `the page renderer could not be prepared: ${failed.error}` }] });
  expect(text).toContain('ERROR: no matching distribution');
  expect(text).toContain(failed.error.slice(failed.error.indexOf('To fix it')));
});

it('any other finding is still cut at 300 characters', async () => {
  const text = await printed({ ok: false, code: 'check_failed', findings: [{ code: 'other', message: `${'x'.repeat(300)}CUT` }] });
  expect(text).toContain('x'.repeat(300));
  expect(text).not.toContain('CUT');
});
