import * as childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runDraftFloor } from '../src/interactive/draft-skill.js';
import { buildSourcePacket, packetDirOf } from '../src/interactive/source-packet.js';
import type { ArtifactProposal, SessionView } from '../src/core/types.js';

// Observe the real child process without replacing the launcher or its report.
vi.mock('node:child_process', { spy: true });

const garden = process.env['WICKED_GARDEN_ROOT'];
const REQUIRED = process.env['WICKED_CLAIMS_FLOOR'] === 'required';
it.skipIf(!REQUIRED && !garden)('the real Crew claims floor accepts a packet citation and refuses an uncited figure', async () => {
  if (!garden) throw new Error('WICKED_CLAIMS_FLOOR=required but WICKED_GARDEN_ROOT is missing (expected a wicked-garden checkout)');
  const attempt = mkdtempSync(join(tmpdir(), 'crew-claims-floor-'));
  const spawn = vi.spyOn(childProcess, 'spawn');
  try {
    const packet = await buildSourcePacket({
      runId: 'draft', chatId: 'chat', pid: 'chat:turn', cutoffTurnId: 'turn', records: [
        { at: 1, kind: 'user', turnId: 'turn', owner: true, text: 'The rehearsal begins at 4:25 PM.', seats: [] },
      ],
      resolution: { what: { title: 'Coverage', label: 'Document' }, brief: 'coverage report',
        sources: [{ token: 'chat', status: 'ok' }, { token: 'run:evidence', status: 'ok' }] } as ArtifactProposal,
    }, {
      runs: async () => [{ session: { id: 'evidence' } } as SessionView],
      brief: async () => ({ runId: 'evidence', title: 'Coverage', status: 'completed', markdown: 'Coverage reached 80%.\n', sha256: 'unused' }),
      docsRoot: async () => null, attachment: () => null,
    });
    const records = join(attempt, 'records');
    mkdirSync(records);
    for (const file of packet.canonical.filter((f) => packetDirOf(f.name) === 'records')) writeFileSync(join(records, file.name), file.bytes);
    const source = packet.canonical.find((f) => f.name.startsWith('run-'))!;
    const html = join(attempt, 'report.html');
    for (const cited of [true, false]) {
      writeFileSync(html, `<html><body><p${cited ? ` data-source="${source.name}:1"` : ''}>Coverage reached 80%.</p></body></html>`);
      const result = await runDraftFloor(html, { pages: null, exact: false, source: 'unknown' }, [records], {}, { gardenRoot: () => garden });
      expect(result.verdict, result.summary).toBe(cited ? 'pass' : 'fail');
      if (cited) expect(result.breaches).toEqual([]);
      else expect(result.breaches).toContainEqual(expect.stringMatching(/^claims:/));
    }
    const person = packet.canonical.find((f) => f.name.startsWith('person-'))!;
    const line = person.bytes.toString().split('\n').findIndex((text) => text.includes('4:25 PM')) + 1;
    expect(line).toBeGreaterThan(0);
    for (const time of ['4:25', '5:29']) {
      writeFileSync(html, `<html><body><p data-source="${person.name}:${line}">The rehearsal begins at ${time} PM.</p></body></html>`);
      const result = await runDraftFloor(html, { pages: null, exact: false, source: 'unknown' }, [records], {}, { gardenRoot: () => garden });
      expect(result.verdict, result.summary).toBe(time === '4:25' ? 'pass' : 'fail');
    }
    expect(spawn).toHaveBeenCalledWith(process.execPath, expect.arrayContaining([join(garden, 'scripts', 'wicked-garden.mjs'), 'run', 'scripts/draft/self_check.py', '--repo', records]), expect.any(Object));
  } finally {
    spawn.mockRestore();
    rmSync(attempt, { recursive: true, force: true });
  }
});

it.skipIf(!REQUIRED && !garden)('requires a cited line stating a total even when the direct command gives the inputs', async () => {
  if (!garden) throw new Error('Set WICKED_GARDEN_ROOT to the Garden checkout.');
  const dir = mkdtempSync(join(tmpdir(), 'direct-claims-floor-'));
  try {
    const pid = 'chat:p:1234567890abcdef0123';
    const inputs = 'The workshop has 12 places and 9 signups.';
    const total = 'The afternoon session has 6 places left.';
    const words = `${inputs}\n${total}`;
    const resolution: ArtifactProposal = {
      chatId: 'chat', turnId: null, pid, kind: 'create', seat: 'claude', words,
      shape: { card: 'communicate', option: 'meeting-prep', depth: null, by: 'person', source: 'command' },
      what: { title: 'Workshop', label: 'Document', entry: 'document-static', outcome: null },
      brief: 'The generated summary says 15 places.', reason: null,
      sources: [{ token: 'chat', status: 'ok', label: 'this conversation' }],
      repos: [], helpers: { seats: ['claude'], label: 'Claude' }, time: null, stops: null,
      filedIn: { projectId: null, label: 'this conversation' }, blocked: null,
    };
    const packet = await buildSourcePacket({
      runId: 'r-direct', chatId: 'chat', pid, cutoffTurnId: null, resolution,
      records: [{ at: 1, turnId: 'person:1234567890abcdef0123', kind: 'proposal', proposal: resolution }],
    }, {
      runs: async () => [], brief: async () => { throw new Error('unexpected run'); },
      docsRoot: async () => null, attachment: () => null,
    });
    const record = packet.canonical.find((f) => f.name.startsWith('person-request-'))!;
    const lines = record.bytes.toString().split('\n');
    const line = lines.indexOf(inputs) + 1;
    expect(line).toBeGreaterThan(0);
    expect(lines[line]).toBe(total);
    const records = join(dir, 'records');
    mkdirSync(records);
    writeFileSync(join(records, record.name), record.bytes);
    const html = join(dir, 'meeting.html');
    for (const [claim, citedLine, expected] of [
      [inputs, line, 'pass'],
      ['The workshop has 15 places and 9 signups.', line, 'fail'],
      ['Places left: 12 - 9 = 3 places', line, 'fail'],
      ['Places left: 12 - 9 = 4 places', line, 'fail'],
      ['The workshop has 3 places left.', line, 'fail'],
      [total, line + 1, 'pass'],
      [total, line, 'fail'],
      ['The afternoon session has 7 places left.', line + 1, 'fail'],
    ] as const) {
      writeFileSync(html, `<html><body><p data-source="${record.name}:${citedLine}">${claim}</p></body></html>`);
      const result = await runDraftFloor(html, { pages: null, exact: false, source: 'unknown' }, [records], {}, { gardenRoot: () => garden });
      expect(result.verdict, result.summary).toBe(expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
