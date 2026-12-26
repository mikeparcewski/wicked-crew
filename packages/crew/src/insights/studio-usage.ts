/**
 * Optional Studio usage. Count daily totals on this installation only.
 * A browser can name a view or a component from the served bundle. It cannot
 * supply identifiers, dates, counts, URLs, selector values or arbitrary labels.
 * This is a best-effort product signal, never a job record or an audit trail.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from '../zod.js';
import { LOCAL_ACTOR } from '../api/auth.js';
import { API_PREFIX } from '../api/api-prefix.js';
import { isHumanOperator } from '../api/watch-routes.js';
import type { Actor } from '../core/types.js';

const DAYS = 30;
const DAY = 86_400_000;
const LIMIT = 12000;
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,79}$/u);
const entry = z.enum(['direct', 'sidebar', 'recents', 'search', 'history', 'internal', 'redirect']);
const sample = z.enum(['browser', 'automated']);
const event = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('view'), view: name, entry, previous: name.optional() }),
  z.strictObject({ kind: z.literal('redirect'), view: name }),
  z.strictObject({ kind: z.literal('shown'), view: name, component: name }),
  z.strictObject({ kind: z.literal('used'), view: name, component: name }),
  z.strictObject({ kind: z.literal('accepted'), view: name, action: name }),
  z.strictObject({ kind: z.literal('failed'), view: name, action: name }),
]);
const batch = z.strictObject({ traffic: sample, events: z.array(event).min(1).max(96) });
type Batch = z.infer<typeof batch>;
type Event = Batch['events'][number];
type Totals = { bins: Record<string, number>; dropped: number };
type Catalog = { views: Set<string>; components: Set<string>; actions: Set<string> };

export function studioUsageCatalog(root: string): Catalog | null {
  try {
    const data = JSON.parse(readFileSync(join(root, 'usage-catalog.json'), 'utf8')) as Record<string, unknown>;
    const list = (key: string): Set<string> => new Set(z.array(name).min(1).max(2000).parse(data[key]));
    return { views: list('views'), components: list('components'), actions: list('actions') };
  } catch {
    // A headless or older installation has no catalog. Never accept free-form names.
    return null;
  }
}

function allowed(e: Event, catalog: Catalog): boolean {
  if (!catalog.views.has(e.view)) return false;
  if ('component' in e) return catalog.components.has(e.component);
  if ('action' in e) return catalog.actions.has(e.action);
  return e.kind !== 'view' || e.previous === undefined || catalog.views.has(e.previous);
}

// Use a canonical key regardless of the ordering of fields in a request.
function key(e: Event): string {
  const item = 'component' in e ? e.component : 'action' in e ? e.action : e.kind === 'view' ? e.entry : '';
  return [e.kind, e.view, item, e.kind === 'view' ? e.previous ?? '' : ''].join('|');
}
function decode(k: string): Event {
  const [kind, view, item, previous] = k.split('|');
  return event.parse(kind === 'view' ? { kind, view, entry: item, ...(previous ? { previous } : {}) }
    : kind === 'redirect' ? { kind, view }
      : kind === 'shown' || kind === 'used' ? { kind, view, component: item } : { kind, view, action: item });
}
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const fileName = /^(\d{4}-\d\d-\d\d)\.(browser|automated)\.json$/u;

export class StudioUsage {
  private lastPrune = '';
  private readonly prefix: string;
  private readonly dir: string;

  // Daily counts are private daemon files. Older workers already deny all
  // daemon-* files. An unknown top-level directory would block every launch.
  constructor(crewStateDir: string, private readonly now: () => number = Date.now) {
    this.dir = crewStateDir;
    this.prefix = basename(join(crewStateDir, 'daemon-studio-usage-'));
  }

  // Only these daily files belong to this store. Never remove anything outside them.
  private files(ms: number): string[] {
    if (!existsSync(this.dir)) return [];
    const since = dayOf(ms - (DAYS - 1) * DAY);
    const today = dayOf(ms);
    const out: string[] = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.startsWith(this.prefix)) continue;
      const dateAndGroup = file.slice(this.prefix.length);
      if (!fileName.test(dateAndGroup) || !lstatSync(join(this.dir, file)).isFile()) continue;
      const day = dateAndGroup.slice(0, 10);
      if (day < since) rmSync(join(this.dir, file), { force: true });
      else if (day <= today) out.push(file);
    }
    this.lastPrune = today;
    return out.sort();
  }

  /** Remove the daily files past the limit. */
  prune(): void {
    this.files(this.now());
  }

  private read(file: string): Totals {
    const path = join(this.dir, file);
    if (!existsSync(path)) return { bins: {}, dropped: 0 };
    if (!lstatSync(path).isFile()) throw new Error('Invalid usage file');
    const value = JSON.parse(readFileSync(path, 'utf8')) as Totals;
    if (!Number.isSafeInteger(value.dropped) || !value.bins || typeof value.bins !== 'object') throw new Error('Invalid usage totals');
    return value;
  }

  // The daemon is the single writer. One short read-modify-rename per browser
  // batch, sharded by UTC day and traffic. No append-only stream of visits.
  record(b: Batch): void {
    const ms = this.now();
    const today = dayOf(ms);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (this.lastPrune !== today) this.files(ms);
    const file = this.prefix + today + '.' + b.traffic + '.json';
    const snapshot = this.read(file);
    let size = Object.keys(snapshot.bins).length;
    for (const e of b.events) {
      const k = key(e);
      const count = snapshot.bins[k] ?? 0;
      if (count === 0 && size >= LIMIT) { snapshot.dropped++; continue; }
      if (count === 0) size++;
      snapshot.bins[k] = count + 1;
    }
    const tmp = join(this.dir, file + '.' + randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx' });
    try {
      renameSync(tmp, join(this.dir, file));
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  report(traffic: Batch['traffic']): { today: string; retentionDays: number; dropped: number; rows: (Event & { date: string; count: number })[] } {
    const ms = this.now();
    const rows: (Event & { date: string; count: number })[] = [];
    let dropped = 0;
    for (const file of this.files(ms)) {
      if (!file.endsWith('.' + traffic + '.json')) continue;
      const totals = this.read(file);
      dropped += totals.dropped;
      for (const [k, count] of Object.entries(totals.bins)) {
        if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid usage count');
        rows.push({ date: file.slice(this.prefix.length, this.prefix.length + 10), ...decode(k), count });
      }
    }
    return { today: dayOf(ms), retentionDays: DAYS, dropped, rows };
  }
}

export function registerStudioUsage(app: FastifyInstance, catalog: Catalog | null, store: StudioUsage): void {
  const path = API_PREFIX + '/insights/usage';
  const canUse = (req: { actor?: Actor }): boolean => isHumanOperator(req.actor ?? LOCAL_ACTOR);
  const enabled = catalog !== null && process.env['WICKED_STUDIO_USAGE'] !== 'off';
  // The 30-day limit holds with counting off too, and when nobody uses Studio (crew#2372). Never stops the start.
  try { store.prune(); } catch { /* tried again at the next start */ }
  if (enabled) app.decorate('studioUsageEnabled', true);
  app.get(path, { config: { manifest: { responseType: 'StudioUsageResponse', statusCodes: [200, 400, 403, 503] } } },
    async (req, reply) => {
      if (!canUse(req)) return reply.code(403).send({ error: 'Usage requires operator access' });
      const query = z.strictObject({ traffic: sample.default('browser') }).safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: 'Unknown traffic group' });
      reply.header('Cache-Control', 'no-store');
      if (!enabled) return reply.code(503).send({ error: 'Studio usage is off' });
      try { return { traffic: query.data.traffic, ...store.report(query.data.traffic) }; }
      catch { return reply.code(503).send({ error: 'Could not read Studio usage' }); }
    });
  app.post(path, { bodyLimit: 32768, config: { manifest: {
    requestType: 'StudioUsageBatch', responseType: 'StudioUsageReceipt', statusCodes: [200, 400, 403, 413, 503],
  } } }, async (req, reply) => {
    if (!canUse(req)) return reply.code(403).send({ error: 'Usage requires operator access' });
    if (!enabled || catalog === null) return reply.code(503).send({ error: 'Studio usage is off' });
    const parsed = batch.safeParse(req.body);
    if (!parsed.success || !parsed.data.events.every((e) => allowed(e, catalog))) {
      return reply.code(400).send({ error: 'Unknown Studio usage event' });
    }
    try { store.record(parsed.data); return { received: parsed.data.events.length }; }
    catch { return reply.code(503).send({ error: 'Could not record Studio usage' }); }
  });
}
