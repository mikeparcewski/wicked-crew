import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { RigorProto } from '../src/rigor-proto/index.js';
import type { EvEvent } from '../src/rigor-proto/evidence.js';

// REAL SHAPE: the run events are a published 0.28.2 daemon's own (a reviewer FAIL that cancelled the turn); the roster rows keep the real keys.
const failed = JSON.parse(readFileSync(new URL('./fixtures/rigor-proto-apps-turn-events.json', import.meta.url), 'utf8')) as EvEvent[];
const roster = [{ key: 'claude', auth: 'signed_in', work_eligible: true }, { key: 'codex', auth: 'signed_in', work_eligible: true }, { key: 'agy', auth: 'unknown', work_eligible: false }];

async function service(status: string, events: EvEvent[]) {
  const app = Fastify();
  app.get('/api/v1/roster', async () => ({ roster }));
  app.get('/api/v1/settings', async () => ({ settings: {} }));
  app.get('/api/v1/runs/:id', async () => ({ run: { session: { status } } }));
  app.get('/api/v1/runs/:id/events', async () => ({ events }));
  await app.ready();
  const dir = mkdtempSync(join(tmpdir(), 'rigor-proto-'));
  return new RigorProto(app, join(dir, 'r.json'), join(dir, 'policy.json'));
}

describe('Auto escalation DERIVED BY THE SERVICE from a real failed check', () => {
  it('a finished run whose review failed raises Auto one band, names the finding, and the next turn carries it as acceptance work; the floor is unchanged', async () => {
    const rp = await service('cancelled', failed);
    const j = await rp.job('app:b2');
    expect(j.level).toBe('light');
    rp.noteLaunch('app:b2', 'apps-turn', 'run-1');
    const extrasBefore = await rp.problemExtras('app:b2');
    expect(extrasBefore).not.toBeNull();
    const after = await rp.job('app:b2');
    expect(after.level).toBe('standard');
    expect(after.escalations.map((e) => e.trigger)).toEqual(['failing_check']);
    expect(after.escalations[0]!.why).toMatch(/not a pass/);
    expect(extrasBefore).toMatch(/ESCALATION \(failing_check; level standard\)/);
    expect(extrasBefore).toMatch(/FAIL/);
    // the floor is intact: the reviewer is still required independent at the escalated level
    const r = await rp.readiness('app:b2');
    expect(r.roles.find((x) => x.role === 'reviewer')?.required).toBe('independent');
    // folding is once per run: asking again does not escalate again
    await rp.problemExtras('app:b2');
    expect((await rp.job('app:b2')).escalations).toHaveLength(1);
  });

  it('the escalation applies to LATER units only: run 1 units keep their level, run 2 units carry the raised one', async () => {
    const rp = await service('cancelled', failed);
    await rp.job('app:lvl');
    rp.noteLaunch('app:lvl', 'apps-turn', 'run-1');
    await rp.problemExtras('app:lvl'); // folds run 1 (a real failing review): escalation after its last unit
    rp.noteLaunch('app:lvl', 'apps-turn', 'run-2');
    const rep = await rp.evidence('app:lvl');
    const r1 = rep.actual.units.filter((u) => u.run === 'run-1').map((u) => u.level);
    const r2 = rep.actual.units.filter((u) => u.run === 'run-2').map((u) => u.level);
    expect(new Set(r1)).toEqual(new Set(['light']));
    expect(new Set(r2)).toEqual(new Set(['standard']));
    expect(rep.escalations[0]!.at_unit).toBeGreaterThan(Math.max(...rep.actual.units.filter((u) => u.run === 'run-1').map((u) => u.unit)));
  });

  it('a passing finished run escalates nothing and adds no work', async () => {
    const pass = failed.filter((e) => e.type !== 'gateEscalated' && e.type !== 'awaitingHuman').map((e) => (e.type === 'gateEvaluated' ? { ...e, agentVerdict: 'pass', deterministicPass: true } : e));
    const rp = await service('completed', pass);
    await rp.job('app:ok');
    rp.noteLaunch('app:ok', 'apps-turn', 'run-1');
    expect(await rp.problemExtras('app:ok')).toBeNull();
    expect((await rp.job('app:ok')).escalations).toEqual([]);
  });

  it('a run still executing is not folded (no trigger from a half-finished run)', async () => {
    const rp = await service('executing', failed);
    await rp.job('app:run');
    rp.noteLaunch('app:run', 'apps-turn', 'run-1');
    await rp.problemExtras('app:run');
    expect((await rp.job('app:run')).escalations).toEqual([]);
  });
});

describe('client-recorded evidence is self or machine only', () => {
  it('refuses to record E2/E3 and never counts a recorded self review as independent', async () => {
    const rp = await service('completed', []);
    expect((await rp.addRecord('app:solo', { class: 'E3', role: 'review', seat: 'codex', what: 'x' })).http).toBe(400);
    expect((await rp.addRecord('app:solo', { class: 'E2', role: 'judge', seat: 'claude', what: 'x' })).http).toBe(400);
    expect((await rp.addRecord('app:solo', { class: 'E1', role: 'review', seat: 'claude', what: 'my own review of my own spec' })).http).toBe(200);
    const rep = await rp.evidence('app:solo');
    expect(rep.counts.counted_as_independent).toBe(0);
    expect(rep.counts.self).toBe(1);
  });
});

describe('review-driven hardening of the service', () => {
  it('an unreadable policy file fails CLOSED: no launch is allowed, it does not read as "no policy"', async () => {
    const app = Fastify();
    app.get('/api/v1/roster', async () => ({ roster }));
    app.get('/api/v1/settings', async () => ({ settings: {} }));
    await app.ready();
    const dir = mkdtempSync(join(tmpdir(), 'rigor-proto-'));
    writeFileSync(join(dir, 'policy.json'), '{ "workflow": {');
    const rp = new RigorProto(app, join(dir, 'r.json'), join(dir, 'policy.json'));
    await expect(rp.beforeLaunch('apps-turn', 'app:z')).rejects.toThrow(/fail closed/);
  });

  it('concurrent refreshes fold a failed run ONCE (one escalation, not two)', async () => {
    const rp = await service('cancelled', failed);
    await rp.job('app:race');
    rp.noteLaunch('app:race', 'apps-turn', 'run-1');
    await Promise.all([rp.refresh('app:race'), rp.refresh('app:race'), rp.refresh('app:race')]);
    expect((await rp.job('app:race')).escalations).toHaveLength(1);
  });

  it('a run whose history cannot be read is NOT folded (a failed read is not a finished run) and the checkpoint is unsafe', async () => {
    const app = Fastify();
    app.get('/api/v1/roster', async () => ({ roster }));
    app.get('/api/v1/settings', async () => ({ settings: {} }));
    app.get('/api/v1/runs/:id', async () => ({ run: { session: { status: 'cancelled' } } }));
    app.get('/api/v1/runs/:id/events', async (_req, reply) => reply.code(503).send({ error: 'busy' }));
    await app.ready();
    const dir = mkdtempSync(join(tmpdir(), 'rigor-proto-'));
    const rp = new RigorProto(app, join(dir, 'r.json'), join(dir, 'policy.json'));
    await rp.job('app:flaky');
    rp.noteLaunch('app:flaky', 'apps-turn', 'run-1');
    await rp.refresh('app:flaky');
    expect((await rp.job('app:flaky')).runs[0]!.units).toBeUndefined();
    const cps = await rp.checkpoints('app:flaky');
    expect(cps[0]!.safe).toBe(false);
    expect(cps[0]!.why_not).toMatch(/could not be read/);
  });

  it('the evidence report adds the publish minimum once a publish was attempted, and unmet evidence is listed apart from seat availability', async () => {
    const rp = await service('cancelled', failed);
    await rp.job('app:pubmin');
    rp.noteLaunch('app:pubmin', 'apps-turn', 'run-1');
    rp.noteLaunch('app:pubmin', 'apps-publish', 'run-2');
    const rep = await rp.evidence('app:pubmin');
    expect(rep.minimum.some((m) => m.workflow === 'apps-publish' && m.role === 'qe' && m.class === 'independent')).toBe(true);
    expect(rep.unmet_evidence.some((u) => u.role === 'qe')).toBe(true);
  });

  it('authors come from the engine receipts: a builder that ran is barred even if it was not the recorded lead', async () => {
    const rp = await service('completed', failed);
    const j = await rp.job('app:authors');
    j.authored.length = 0; // the sidecar knows nothing
    rp.noteLaunch('app:authors', 'apps-turn', 'run-1');
    j.authored.length = 0;
    const rep = await rp.evidence('app:authors');
    expect(rep.actual.parties).toContain('claude'); // the build unit's seat, read from unitDistributed
  });
});
