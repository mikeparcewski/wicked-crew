import Fastify, { type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerStudioUsage, studioUsageCatalog, StudioUsage } from '../src/insights/studio-usage.js';
import { isRegisteredStateHomeEntry } from '../src/projects/state-home-registry.js';
import { ENTRY_GRANT_ACTOR } from '../src/api/auth.js';

const day = 86_400_000;
const path = '/api/v1/insights/usage';
const view = { view: 'conversation', kind: 'view', entry: 'direct' };
const shown = { view: 'conversation', kind: 'shown', component: 'Composer' };
const active = { ...shown, kind: 'used' };
const catalog = { views: new Set(['conversation', 'jobs']), components: new Set(['Composer']), actions: new Set(['message']) };
let dir: string;
let time: number;
let app: ReturnType<typeof Fastify>;
let store: StudioUsage;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-usage-'));
  time = Date.UTC(2026, 11, 1);
  app = Fastify();
  store = new StudioUsage(dir, () => time);
  vi.stubEnv('WICKED_STUDIO_USAGE', 'on');
});
afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
  rmSync(dir, { force: true, recursive: true });
});
function send(events: unknown[], traffic = 'browser') {
  return app.inject({ method: 'POST', url: path, payload: { events, traffic } });
}
describe('local usage', () => {
  it('adds canonical daily totals, preserves no request data, and separates automation on disk and on read', async () => {
    registerStudioUsage(app, catalog, store);
    expect((await send([view, shown, active])).statusCode).toBe(200);
    await send([{ kind: 'view', entry: 'direct', view: 'conversation' }, { ...view, previous: 'jobs' }]);
    await send([shown], 'automated');
    const first = await app.inject(path);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json().rows).toEqual([
      { ...view, count: 2, date: '2026-12-01' },
      { ...shown, count: 1, date: '2026-12-01' },
      { ...active, count: 1, date: '2026-12-01' },
      { ...view, previous: 'jobs', count: 1, date: '2026-12-01' },
    ]);
    expect((await app.inject(path + '?traffic=automated')).json().rows).toEqual([{ ...shown, date: '2026-12-01', count: 1 }]);
    expect((await app.inject(path + '?traffic=other')).statusCode).toBe(400);
    expect(readdirSync(dir)).toHaveLength(2);
    for (const file of readdirSync(dir)) {
      expect(isRegisteredStateHomeEntry(file)).toBe(true);
      expect(isRegisteredStateHomeEntry(file + '.example.tmp')).toBe(true);
      expect(statSync(join(dir, file)).isFile()).toBe(true);
    }
    const file = join(dir, 'daemon-studio-usage-2026-12-01.browser.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).not.toMatch(/address|agent|host|identifier|timestamp|session|user|cookie|ip:/iu);
    expect(new StudioUsage(dir, () => time).report('browser').rows).toEqual(first.json().rows);
  });
  it('refuses extra fields, dynamic names, raw URLs, untrusted counts, dates and oversized batches without partial writes', async () => {
    registerStudioUsage(app, catalog, store);
    for (const bad of [
      { ...view, url: '/s/a-private-id' }, { ...view, view: '/jobs' }, { ...view, view: 'Private' },
      { ...view, previous: 'Unknown' }, { ...view, count: 9000 }, { ...view, date: '2026-10-02' },
      { ...active, component: 'private-message' }, { ...view, kind: 'keypress' },
      { kind: 'failed', action: 'anything', view: 'conversation' }, { ...shown, text: 'private' },
      { ...view, entry: 'query' }, { ...view, view: 'constructor' },
    ]) {
      const res = await send([view, bad]);
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toMatch(/private/iu);
    }
    expect((await send([view], 'other')).statusCode).toBe(400);
    expect((await send(Array(97).fill(view))).statusCode).toBe(400);
    expect((await send([{ content: 'x'.repeat(34000) }])).statusCode).toBe(413);
    expect(readdirSync(dir)).toEqual([]);
  });
  it('retains exactly 30 UTC dates across restarts and leaves other state alone', async () => {
    registerStudioUsage(app, catalog, store);
    await send([view]);
    await send([view], 'automated');
    writeFileSync(join(dir, '2024-01-02.other.json'), 'keep');
    time += day;
    await send([shown]);
    time += 28 * day;
    expect(store.report('browser').rows).toHaveLength(2);
    time += day;
    expect(new StudioUsage(dir, () => time).report('browser').rows).toEqual([{ ...shown, count: 1, date: '2026-12-02' }]);
    expect(readdirSync(dir).sort()).toEqual(['2024-01-02.other.json', 'daemon-studio-usage-2026-12-02.browser.json']);
  });
  it('ignores unrelated daily files and refuses to follow links in the state home', async () => {
    registerStudioUsage(app, catalog, store);
    const other = join(dir, '2023-01-01.browser.json');
    writeFileSync(other, 'unrelated');
    symlinkSync(other, join(dir, 'daemon-studio-usage-2026-12-01.browser.json'));
    expect((await send([shown])).statusCode).toBe(503);
    expect(store.report('browser').rows).toEqual([]);
    expect(readFileSync(other, 'utf8')).toBe('unrelated');
  });
  it('does not authorize observer or unit traffic as operator traffic', async () => {
    app.addHook('onRequest', async (req: FastifyRequest) => { req.actor = ENTRY_GRANT_ACTOR; });
    registerStudioUsage(app, catalog, store);
    expect((await send([view])).statusCode).toBe(403);
    expect((await app.inject(path)).statusCode).toBe(403);
  });
  it('requires an actual catalog from the installed bundle', async () => {
    expect(studioUsageCatalog(dir)).toBeNull();
    writeFileSync(join(dir, 'usage-catalog.json'), JSON.stringify({ views: ['jobs'], components: ['Composer'], actions: ['message'] }));
    expect(studioUsageCatalog(dir)?.views.has('jobs')).toBe(true);
    writeFileSync(join(dir, 'usage-catalog.json'), JSON.stringify({ views: ['/s/id'], components: ['Composer'], actions: ['message'] }));
    expect(studioUsageCatalog(dir)).toBeNull();
    registerStudioUsage(app, null, store);
    expect((await send([view])).statusCode).toBe(503);
    expect(app.hasDecorator('studioUsageEnabled')).toBe(false);
  });
  it('can be disabled installation-wide', async () => {
    vi.stubEnv('WICKED_STUDIO_USAGE', 'off');
    registerStudioUsage(app, catalog, store);
    expect((await send([view])).statusCode).toBe(503);
    expect((await app.inject(path)).statusCode).toBe(503);
    expect(readdirSync(dir)).toEqual([]);
  });
  it.each(['off', 'on'])('removes daily totals older than 30 days at start with counting %s, and nothing else (crew#2372)', async (setting) => {
    vi.stubEnv('WICKED_STUDIO_USAGE', setting);
    const kept = ['daemon-studio-usage-2026-11-02.browser.json', 'daemon-studio-usage-notes.json', 'other-2026-10-01.browser.json'];
    for (const f of ['daemon-studio-usage-2026-11-01.browser.json', 'daemon-studio-usage-2026-10-01.automated.json', ...kept]) writeFileSync(join(dir, f), '{}');
    registerStudioUsage(app, catalog, store);
    expect(readdirSync(dir).sort()).toEqual(kept);
  });
  it('starts when the clean-up fails (crew#2372)', () => {
    const file = join(dir, 'not-a-folder');
    writeFileSync(file, 'x');
    expect(() => registerStudioUsage(app, catalog, new StudioUsage(file, () => time))).not.toThrow();
  });
  it('keeps a corrupt total file intact and reports unavailability', async () => {
    registerStudioUsage(app, catalog, store);
    const f = join(dir, 'daemon-studio-usage-2026-12-01.browser.json');
    writeFileSync(f, 'not json');
    expect((await send([view])).statusCode).toBe(503);
    expect((await app.inject(path)).statusCode).toBe(503);
    expect(readFileSync(f, 'utf8')).toBe('not json');
  });
});
