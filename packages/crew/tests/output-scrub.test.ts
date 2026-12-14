// What a privileged subprocess prints is scrubbed as a whole stream before it is kept on a row every observer reads:
// PEM blocks and kubeconfig fields across lines, a line the runner cut, a chunk split mid-token.

import { describe, expect, it } from 'vitest';

import { OutputScrubber } from '../src/api/output-scrub.js';
import { ClusterInstaller } from '../src/api/system-actions.js';
import { SeatImageRebuilder, spawnLines, type SpawnLines } from '../src/api/seat-images.js';

const KEY_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj';

describe('OutputScrubber', () => {
  it('drops a multi-line PEM block whole, and keeps what follows', () => {
    const s = new OutputScrubber();
    const out = ['applying', '-----BEGIN RSA PRIVATE KEY-----', KEY_BODY, KEY_BODY, '-----END RSA PRIVATE KEY-----', 'done'].map((l) => s.line(l));
    expect(out).toEqual(['applying', '[key or certificate block redacted]', null, null, null, 'done']);
    expect(JSON.stringify(out)).not.toContain(KEY_BODY);
  });
  it('redacts kubeconfig credential fields', () => {
    const s = new OutputScrubber();
    for (const l of [`client-key-data: ${KEY_BODY}`, `client-certificate-data: ${KEY_BODY}`, `certificate-authority-data: ${KEY_BODY}`, 'token: eyJhbGciOiJSUzI1NiJ9abcdef', '"client-key-data": "' + KEY_BODY + '"']) {
      const k = s.line(l);
      expect(k).not.toContain(KEY_BODY);
      expect(k).not.toContain('eyJhbGciOiJSUzI1NiJ9abcdef');
      expect(k).toContain('[REDACTED]');
    }
  });
  it('a line the runner cut is cut again at a space before scrubbing, so no credential fragment survives', () => {
    const s = new OutputScrubber();
    const secret = 'Bearer ' + 'a'.repeat(60);
    const cutLine = `${'x'.repeat(200)} Authorization: ${secret}`.slice(0, 240); // the runner's cap splits the token
    const k = s.line(cutLine);
    expect(k).not.toMatch(/a{8}/);
    expect(s.line('y'.repeat(240))).toBe('[long line omitted]');
  });
});

describe('through the runners', () => {
  it('a chunk split mid-token is one line to the scrubber (the runner buffers to the newline)', async () => {
    const lines: string[] = [];
    const script = `printf 'error: Authorization: Bearer abcdefghijkl'; sleep 0.3; printf 'mnopqrstuvwxyz0123456789\\n'`;
    const h = spawnLines('/bin/sh', ['-c', script], { timeout: 10_000, onLine: (l) => lines.push(l) });
    await h.started;
    await h.done;
    expect(lines).toEqual(['error: Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789']);
    expect(new OutputScrubber().line(lines[0]!)).not.toMatch(/abcdefghijkl/);
  });
  it('the install and the rebuild keep no key block or kubeconfig credential in their state', async () => {
    const lines: Array<(l: string) => void> = [];
    const run: SpawnLines = (_f, _a, opts) => {
      lines.push(opts.onLine);
      return { started: Promise.resolve(), done: new Promise<number>(() => {}) };
    };
    const inst = new ClusterInstaller(run);
    const reb = new SeatImageRebuilder(() => '/x', run);
    await inst.start('/x', '/h', 'ctx');
    await reb.start(['claude']);
    for (const emit of lines) {
      for (const l of ['-----BEGIN PRIVATE KEY-----', KEY_BODY, '-----END PRIVATE KEY-----', `client-key-data: ${KEY_BODY}`, 'failed: token: s3cr3tvaluevalue']) emit(l);
    }
    const kept = JSON.stringify([inst.current(), reb.current()]);
    expect(kept).not.toContain(KEY_BODY);
    expect(kept).not.toContain('s3cr3tvaluevalue');
  });
});
