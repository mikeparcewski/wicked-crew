// GET /api/v1/team-audit/:kind (crew#2155 slice C): the team's audit, decision and broker records read back from the shared
// store. Over the REAL server assembly (as audit-since-route) with the engine's read stubbed; WHO may call it (admin only,
// GET included) is asserted in auth-matched-route.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { CoreAdapter } from '../src/core/adapter.js';
import { requiredTrust } from '../src/api/auth.js';
import { createServer } from '../src/api/server.js';
import { removeScratch } from './setup/scratch.js';

let scratch: string;
let app: FastifyInstance;
const saved = { rt: process.env['WICKED_RUNTIME'], url: process.env['WICKED_STORE_URL'], ll: process.env['LOG_LEVEL'] };

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'crew-team-audit-'));
  process.env['LOG_LEVEL'] = 'error';
  const adapter = {
    stub: true,
    projectsSupported: () => false,
    getSettings: async () => ({}),
    onLaunch: (): (() => void) => () => undefined,
    onEvent: () => () => {},
  } as unknown as CoreAdapter;
  app = await createServer(adapter, {
    auth: { mode: 'off' },
    auditPath: join(scratch, 'audit.log'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    studioRoot: join(scratch, 'no-studio'),
  });
  await app.ready();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of [['WICKED_RUNTIME', saved.rt], ['WICKED_STORE_URL', saved.url]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

afterAll(async () => {
  await app.close();
  if (saved.ll === undefined) delete process.env['LOG_LEVEL'];
  else process.env['LOG_LEVEL'] = saved.ll;
  removeScratch(scratch);
});

const get = async (url: string): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await app.inject({ method: 'GET', url });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const team = (): void => {
  process.env['WICKED_RUNTIME'] = 'team';
  process.env['WICKED_STORE_URL'] = 'postgres://u:pw@db.example:5432/wicked?schema=team_x';
  vi.spyOn(CoreAdapter, 'listTeamRecordsSupported').mockReturnValue(true);
};

describe('GET /api/v1/team-audit/:kind', () => {
  it('is an admin path for GET', () => {
    expect(requiredTrust('GET', '/api/v1/team-audit/audit', undefined)).toBe('admin');
    expect(requiredTrust('GET', '/api/v1/team-audit/decisions', undefined)).toBe('admin');
  });

  it('answers 409 outside the team profile, and 404 for an unknown kind', async () => {
    delete process.env['WICKED_RUNTIME'];
    expect((await get('/api/v1/team-audit/audit')).status).toBe(409);
    team();
    expect((await get('/api/v1/team-audit/secrets')).status).toBe(404);
  });

  it('maps the query to the engine filter and the page cursor both ways, against the audit schema', async () => {
    team();
    const list = vi.spyOn(CoreAdapter, 'listTeamRecords').mockResolvedValue({ records: [{ id: 'a' }], next: [42, 'id-9'] });
    const { status, body } = await get('/api/v1/team-audit/decisions?since=10&until=99&actor=ann&run=r1&limit=5&cursor=7:abc');
    expect(status).toBe(200);
    expect(body).toEqual({ kind: 'decisions', records: [{ id: 'a' }], next_cursor: '42:id-9' });
    const [spec, kind, filter] = list.mock.calls[0]!;
    expect(spec).toMatch(/schema=team_x_audit/);
    expect(kind).toBe('decision_line'); // the ENGINE's kind (its valid_kind), not the URL's short name
    expect(filter).toEqual({ since_ms: 10, until_ms: 99, actor: 'ann', run_id: 'r1', limit: 5, after: [7, 'abc'] });
  });

  it('sends each short name to the engine as its own kind (the one table the CLI proof also uses)', async () => {
    team();
    const list = vi.spyOn(CoreAdapter, 'listTeamRecords').mockResolvedValue({ records: [] });
    for (const name of ['audit', 'decisions', 'broker']) expect((await get(`/api/v1/team-audit/${name}`)).status).toBe(200);
    expect(list.mock.calls.map((c) => c[1])).toEqual(['audit_record', 'decision_line', 'broker_call']);
    expect((await get('/api/v1/team-audit/audit_record')).status).toBe(404); // an engine kind is not a URL kind
    expect((await get('/api/v1/team-audit/constructor')).status).toBe(404);
  });

  it('an unreachable store is 503 with a fixed message (no engine text, no libpq password); a request the engine refuses is 400', async () => {
    team();
    const list = vi.spyOn(CoreAdapter, 'listTeamRecords');
    list.mockRejectedValue(new Error('connection refused: host=db.example user=u password=hunter2 dbname=w'));
    const down = await get('/api/v1/team-audit/audit');
    expect(down.status).toBe(503);
    expect(JSON.stringify(down.body)).not.toMatch(/hunter2|db\.example/);
    list.mockRejectedValue(new Error('the window is longer than 400 days'));
    const bad = await get('/api/v1/team-audit/audit?since=1');
    expect(bad.status).toBe(400);
    expect(String(bad.body['error'])).toMatch(/400 days/);
  });

  it('refuses a bad parameter (400) and never echoes a store URL from an engine error', async () => {
    team();
    expect((await get('/api/v1/team-audit/audit?limit=9999')).status).toBe(400);
    expect((await get('/api/v1/team-audit/audit?bogus=1')).status).toBe(400);
    vi.spyOn(CoreAdapter, 'listTeamRecords').mockRejectedValue(new Error('window too long; see postgres://u:pw@db.example/x'));
    const r = await get('/api/v1/team-audit/audit');
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain('pw@');
  });
});
