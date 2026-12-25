// A demo run's video as an editable document (POST /runs/:id/demo/document): the run's recorded segments become a
// wicked-interactive document (one take per chapter), linked from crew's state home and shown on DemoView.document.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { demoDocumentLink, demoRootDir, makeDemoDocument, type BridgeCall } from '../src/api/recording.js';
import type { SessionView } from '../src/core/types.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { removeScratch } from './setup/scratch.js';
import { isRegisteredStateHomeEntry } from '../src/projects/state-home-registry.js';

const RUN = 'run-0f3a9c2e-77aa-4c1b-9d2e-000000000001';

function view(status: string, projectId?: string): SessionView {
  const steps = ['pa-scope', 'plan', 'record', 'review'];
  return {
    session: { id: RUN, status, unit_ix: 3, workflow_id: `${RUN}:plan-2`, problem: 'Make a demo', extra_write_roots: [], team_plan: { rev: 2, accepted_rev: 2, preset: 'demo' }, ...(projectId ? { project_id: projectId } : {}) },
    units: steps.map((s, i) => ({ id: `${RUN}:${s}`, session_id: RUN, ord: i + 1, status: status === 'completed' ? 'done' : i < 3 ? 'done' : 'pending', assigned_cli: null })),
  } as unknown as SessionView;
}

/** A fake bridge: records every call and answers like interactive does. */
function bridge(opts: { refuseImport?: boolean; cutExists?: boolean } = {}): { call: BridgeCall; calls: Array<{ method: string; path: string; bytes?: number; body?: Record<string, unknown> }> } {
  const calls: Array<{ method: string; path: string; bytes?: number; body?: Record<string, unknown> }> = [];
  const call: BridgeCall = async (method, path, body) => {
    calls.push({ method, path, ...(Buffer.isBuffer(body) ? { bytes: body.length } : { body }) });
    if (path === '/api/docs') return { status: 200, body: { name: (body as { name: string }).name, head: 0 } };
    if (method === 'PUT') return opts.cutExists ? { status: 409, body: { error: 'cut_exists', rev: 1 } } : { status: 200, body: { staged: true } };
    if (opts.refuseImport) return { status: 400, body: { error: 'invalid_body' } };
    return opts.cutExists ? { status: 409, body: { error: 'cut_exists', rev: 1 } } : { status: 200, body: { rev: 1, version: 1 } };
  };
  return { call, calls };
}

describe('a demo run becomes an editable document', () => {
  let scratch: string;
  let prevHome: string;
  const prevDemo = process.env.WICKED_DEMO_DIR;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'demo-doc-'));
    prevHome = crewStateHome();
    setCrewStateHome(join(scratch, 'home'));
    process.env.WICKED_DEMO_DIR = join(scratch, 'demos');
    const root = demoRootDir(RUN);
    mkdirSync(join(root, 'demo-video', 'segments', '01-open'), { recursive: true });
    mkdirSync(join(root, 'demo-video', 'segments', '02-close'), { recursive: true });
    writeFileSync(join(root, 'BRIEF.md'), '# Demo brief\n\n- **App:** http://127.0.0.1:5173/\n');
    writeFileSync(join(root, 'chapters.json'), JSON.stringify([{ key: '01-open', title: 'Open it', blurb: 'Where it starts.' }, { key: '02-close', title: 'Close it' }]));
    writeFileSync(join(root, 'demo-video', 'segments', '01-open', 'segment.mp4'), Buffer.alloc(10, 1));
    writeFileSync(join(root, 'demo-video', 'segments', '02-close', 'segment.mp4'), Buffer.alloc(20, 2));
  });
  afterEach(() => {
    setCrewStateHome(prevHome);
    if (prevDemo === undefined) delete process.env.WICKED_DEMO_DIR;
    else process.env.WICKED_DEMO_DIR = prevDemo;
    removeScratch(scratch);
  });

  function labsFixture(opts: { intro?: boolean; stale?: boolean; failed?: boolean; reorder?: boolean; handMade?: boolean } = {}): SessionView {
    const root = demoRootDir(RUN);
    const keys = ['01-open', '02-close'];
    const story = JSON.stringify({
      skin: 'wicked-labs', title: 'Ticket review', segments: keys.map((key) => ({ key })),
      ...(opts.intro === false ? {} : { intro: { title: 'Review one ticket', ms: 1900 } }), closing: { title: 'Ready', ms: 1800 },
    });
    mkdirSync(join(root, 'approved', '1'), { recursive: true });
    writeFileSync(join(root, 'approved', 'current.json'), JSON.stringify({ run: RUN, gen: 1 }));
    writeFileSync(join(root, 'approved', '1', 'storyline.json'), story);
    writeFileSync(join(root, 'approved', '1', 'chapters.json'), JSON.stringify(keys.map((key) => ({ key, title: key, blurb: 'Presenter notes' }))));
    mkdirSync(join(root, 'demo-video', 'segments', 'intro'), { recursive: true });
    writeFileSync(join(root, 'demo-video', 'segments', 'intro', 'segment.mp4'), Buffer.alloc(8, 3));
    const recorded = opts.intro === false ? keys : ['intro', ...keys];
    writeFileSync(join(root, 'demo-video', 'record.json'), JSON.stringify({
      overall: opts.failed ? 'FAIL' : 'PASS', storyline_sha: createHash('sha256').update(opts.stale ? 'earlier plan' : story).digest('hex'),
      chapters: (opts.reorder ? recorded.reverse() : recorded).map((key) => ({ key, status: 'ok' })),
    }));
    const session = view('completed');
    if (!opts.handMade) Object.assign(session.units.find((u) => u.id === RUN + ':record')!, { catalog: 'demo_record' });
    return session;
  }

  it('preserves the approved Labs intro as the first take and marks existing artwork once', async () => {
    const b = bridge();
    const result = await makeDemoDocument(labsFixture(), { bridgeFor: async () => b.call });
    expect(result.status).toBe(200);
    expect(b.calls.filter((c) => c.method === 'PUT').map((c) => [c.path.split('/').pop(), c.bytes])).toEqual([['intro', 8], ['01-open', 10], ['02-close', 20]]);
    expect(b.calls.at(-1)?.body).toMatchObject({
      sourceStyle: 'wicked-labs',
      chapters: [{ id: 'intro', title: 'Review one ticket' }, { id: '01-open', say: 'Presenter notes' }, { id: '02-close' }],
    });
  });

  it('imports a Labs take without an intro and ignores any intro on disk from an older recording', async () => {
    const b = bridge();
    expect((await makeDemoDocument(labsFixture({ intro: false }), { bridgeFor: async () => b.call })).status).toBe(200);
    expect(b.calls.at(-1)?.body).toMatchObject({ sourceStyle: 'wicked-labs', chapters: [{ id: '01-open' }, { id: '02-close' }] });
    expect(b.calls.some((c) => c.path.endsWith('/intro'))).toBe(false);
  });

  it('never takes the recording skin from a live, unapproved plan', async () => {
    writeFileSync(join(demoRootDir(RUN), 'storyline.json'), JSON.stringify({ skin: 'wicked-labs', intro: { title: 'Unapproved' } }));
    const b = bridge();
    expect((await makeDemoDocument(view('completed'), { bridgeFor: async () => b.call })).status).toBe(200);
    expect(b.calls.at(-1)?.body).not.toHaveProperty('sourceStyle');
    expect(b.calls.some((c) => c.path.endsWith('/intro'))).toBe(false);
  });

  it.each([{ stale: true }, { failed: true }, { reorder: true }, { handMade: true }])('refuses an unverified Labs recording before bridge calls %j', async (opts) => {
    const b = bridge();
    expect(await makeDemoDocument(labsFixture(opts), { bridgeFor: async () => b.call })).toMatchObject({ status: 409 });
    expect(b.calls).toHaveLength(0);
    expect(await demoDocumentLink(RUN)).toBeNull();
  });

  it('refuses to import a Labs intro through a symlink', async () => {
    const session = labsFixture();
    const root = demoRootDir(RUN);
    const intro = join(root, 'demo-video', 'segments', 'intro', 'segment.mp4');
    rmSync(intro);
    symlinkSync(join(root, 'demo-video', 'segments', '01-open', 'segment.mp4'), intro);
    const b = bridge();
    expect(await makeDemoDocument(session, { bridgeFor: async () => b.call })).toMatchObject({ status: 409 });
    expect(b.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(await demoDocumentLink(RUN)).toBeNull();
  });

  it('does not silently downgrade a Labs recording on an older renderer', async () => {
    const b = bridge();
    const refused: BridgeCall = (method, path, body) => path.endsWith('/api/demo/import')
      ? Promise.resolve({ status: 400, body: { error: 'invalid_body', field: 'body.sourceStyle' } }) : b.call(method, path, body);
    const result = await makeDemoDocument(labsFixture(), { bridgeFor: async () => refused });
    expect(result).toMatchObject({ status: 502, body: { error: expect.stringContaining('update Wicked Interactive') } });
    expect(await demoDocumentLink(RUN)).toBeNull();
  });

  it('creates the document, uploads each segment, imports the chapters and links it (once)', async () => {
    const b = bridge();
    const r = await makeDemoDocument(view('completed', 'proj_1'), { bridgeFor: async () => b.call });
    expect(r).toEqual({ status: 200, body: { projectId: 'proj_1', docId: 'demo-run0f3a9c2e7', created: true } });
    expect(b.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/docs',
      'PUT /d/demo-run0f3a9c2e7/api/demo/import/01-open',
      'PUT /d/demo-run0f3a9c2e7/api/demo/import/02-close',
      'POST /d/demo-run0f3a9c2e7/api/demo/import',
    ]);
    expect(b.calls[0]!.body).toMatchObject({ name: 'demo-run0f3a9c2e7', project: 'proj_1' });
    expect(b.calls.slice(1, 3).map((c) => c.bytes)).toEqual([10, 20]);
    expect(b.calls[3]!.body).toEqual({ title: 'Demo of http://127.0.0.1:5173/', url: 'http://127.0.0.1:5173/', chapters: [{ id: '01-open', title: 'Open it', say: 'Where it starts.' }, { id: '02-close', title: 'Close it' }] });
    expect(await demoDocumentLink(RUN)).toEqual({ projectId: 'proj_1', docId: 'demo-run0f3a9c2e7' });
    const again = bridge();
    expect(await makeDemoDocument(view('completed', 'proj_1'), { bridgeFor: async () => again.call })).toEqual({ status: 200, body: { projectId: 'proj_1', docId: 'demo-run0f3a9c2e7', created: false } });
    expect(again.calls).toEqual([]);
  });

  it('an unfiled run is made in the default project, without a project binding', async () => {
    const b = bridge();
    const r = await makeDemoDocument(view('completed'), { bridgeFor: async () => b.call });
    expect(r.body).toMatchObject({ projectId: 'default' });
    expect(b.calls[0]!.body).not.toHaveProperty('project');
  });

  it('a retry after a half-finished import links the cut interactive already has', async () => {
    const b = bridge({ cutExists: true });
    expect((await makeDemoDocument(view('completed'), { bridgeFor: async () => b.call })).status).toBe(200);
    expect(await demoDocumentLink(RUN)).not.toBeNull();
  });

  it('the link file is a registered state-home entry, so it never refuses a governed launch', async () => {
    await makeDemoDocument(view('completed'), { bridgeFor: async () => bridge().call });
    const entries = readdirSync(crewStateHome());
    expect(entries).toContain('daemon-demo-documents.json');
    expect(entries.every((e) => isRegisteredStateHomeEntry(e)), entries.join(',')).toBe(true);
    expect(isRegisteredStateHomeEntry('daemon-demo-documents.json.123.abc.tmp')).toBe(true);
  });

  it('a segment over the read cap is refused before anything is uploaded for it', async () => {
    const b = bridge();
    const r = await makeDemoDocument(view('completed'), { bridgeFor: async () => b.call, segmentMaxBytes: 15 });
    expect(r).toMatchObject({ status: 409, body: { error: expect.stringContaining('02-close') } });
    expect(b.calls.some((c) => c.path.endsWith('/import/02-close'))).toBe(false);
  });

  it('two runs made at once both keep their links', async () => {
    const other = { ...view('completed'), session: { ...view('completed').session, id: 'run-2' } } as unknown as SessionView;
    const root2 = demoRootDir('run-2');
    mkdirSync(join(root2, 'demo-video', 'segments', '01-open'), { recursive: true });
    writeFileSync(join(root2, 'chapters.json'), JSON.stringify([{ key: '01-open', title: 'Open it' }]));
    writeFileSync(join(root2, 'demo-video', 'segments', '01-open', 'segment.mp4'), Buffer.alloc(4));
    const [a, b] = await Promise.all([
      makeDemoDocument(view('completed'), { bridgeFor: async () => bridge().call }),
      makeDemoDocument(other, { bridgeFor: async () => bridge().call }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await demoDocumentLink(RUN)).not.toBeNull();
    expect(await demoDocumentLink('run-2')).not.toBeNull();
  });

  it('a segment directory the worker swapped for a link out of the root is refused, never read', async () => {
    const outside = join(scratch, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'segment.mp4'), Buffer.alloc(8, 9));
    const seg = join(demoRootDir(RUN), 'demo-video', 'segments', '02-close');
    rmSync(seg, { recursive: true });
    symlinkSync(outside, seg);
    const b = bridge();
    const r = await makeDemoDocument(view('completed'), { bridgeFor: async () => b.call });
    expect(r.status).toBe(409);
    expect(b.calls.filter((c) => c.method === 'PUT').map((c) => c.path)).not.toContain('/d/demo-run0f3a9c2e7/api/demo/import/02-close');
    expect(await demoDocumentLink(RUN)).toBeNull();
  });

  it('refuses before the review gate, without recorded segments, for an unknown project, or when interactive refuses', async () => {
    expect((await makeDemoDocument(view('running'), { bridgeFor: async () => bridge().call })).status).toBe(409);
    // At the review gate a send-back can resume the recorder: not yet.
    // A failed run can be resumed, so not from it either.
    expect((await makeDemoDocument(view('failed'), { bridgeFor: async () => bridge().call })).status).toBe(409);
    expect((await makeDemoDocument(view('awaiting_human'), { bridgeFor: async () => bridge().call })).status).toBe(409);
    writeFileSync(join(demoRootDir(RUN), 'demo-video', 'segments', '02-close', 'segment.mp4'), '');
    expect(await makeDemoDocument(view('completed'), { bridgeFor: async () => bridge().call })).toMatchObject({ status: 409, body: { error: expect.stringContaining('02-close') } });
    writeFileSync(join(demoRootDir(RUN), 'demo-video', 'segments', '02-close', 'segment.mp4'), Buffer.alloc(5));
    expect((await makeDemoDocument(view('completed', 'nope'), { bridgeFor: async () => null })).status).toBe(404);
    expect((await makeDemoDocument(view('completed'), { bridgeFor: async () => bridge({ refuseImport: true }).call })).status).toBe(502);
    expect(await demoDocumentLink(RUN)).toBeNull();
  });
});
