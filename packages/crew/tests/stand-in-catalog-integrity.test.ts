/** Synthetic provider replies. Never spawn a CLI and never read a real account. */
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { readStandInReviewModels, readModelCatalog } from '../src/api/model-catalog.js';
import { DiscoveredModelCatalog } from '../src/interactive/model-catalog.js';

const probe = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: probe.launch }));
vi.mock('../src/api/seat-version.js', () => ({ resolveOnPath: (cmd: string) => cmd }));
vi.mock('../src/api/seat-probe.js', () => ({ probeCommand: () => ({ env: {} }) }));
vi.mock('../src/core/governance-store.js', () => ({ childEnvWithBootEstateDb: () => ({}) }));

const current = 'claude-synthetic-a';
const other = 'claude-synthetic-b';
const base = { value: 'default', resolvedModel: current };
const first = { value: 'sonnet', resolvedModel: current };
const second = { value: 'opus', resolvedModel: other };
const unresolved = { value: 'sonnet' };
const profile = 'claude#studio_' + 'a'.repeat(32);
function review(...seats: string[]) {
  return readStandInReviewModels(JSON.stringify(seats.map((key) => ({ key, auth: 'signed_in', work_eligible: true }))));
}
let rows: Array<{ value: string; resolvedModel?: string }>;
beforeEach(() => {
  rows = [base, first, second];
  probe.launch.mockReset();
  probe.launch.mockImplementation((cmd: string) => {
    const stdout = Object.assign(new EventEmitter(), { setEncoding() { return this; } });
    const stdin = Object.assign(new EventEmitter(), {
      destroy() { /* no process */ },
      write(data: string) {
        const q = JSON.parse(data) as { id?: number; params?: { cursor?: string } };
        const frame = cmd === 'claude'
          ? { type: 'control_response', response: { request_id: 'models', response: { models: rows } } }
          : q.id === 1 ? { id: 1, result: {} } : q.id !== 2 ? null
            : q.params?.cursor === undefined ? { id: 2, result: { data: [{ model: 'writer', isDefault: true }, { model: 'hidden', hidden: true }], nextCursor: 'page2' } }
              : { id: 2, result: { data: [{ model: 'checker' }], nextCursor: null } };
        if (frame !== null) queueMicrotask(() => stdout.emit('data', JSON.stringify(frame) + '\n'));
      },
    });
    return Object.assign(new EventEmitter(), { stdout, stdin, kill() { /* no process */ } });
  });
});
it('an unresolved Claude alias does not establish a second model at launch', async () => {
  rows = [base, unresolved];
  expect(await review('claude')).toEqual({});
});
it('a known alias of the default contributes no different model', async () => {
  rows = [base, first, { value: 'another', resolvedModel: current }];
  expect(await review('claude')).toEqual({});
});
it('an unknown alias cannot outrank the only confirmed alternative', async () => {
  rows = [base, unresolved, second];
  const catalog = await review('claude');
  expect(catalog.claude?.models.filter((id) => id !== current)).toEqual([other]);
});
it('document review never compares unresolved aliases', async () => {
  rows = [base, unresolved, second];
  const catalog = new DiscoveredModelCatalog();
  await catalog.ensure('claude');
  expect(catalog.canonical('claude', 'sonnet')).toBeNull();
  expect(catalog.models('claude')).toEqual([other]);
});
it('a missing default never produces apparent independence', async () => {
  rows = [first, second];
  expect(await review('claude')).toEqual({});
});
it('the picker retains unresolved aliases for an explicit choice', async () => {
  rows = [base, unresolved];
  expect((await readModelCatalog('claude'))?.models.map((m) => m.id)).toEqual(['sonnet']);
});
it('two managed profiles use one provider read but retain routing keys', async () => {
  const mapped = await review('claude', profile);
  expect(probe.launch).toHaveBeenCalledTimes(1);
  expect(mapped['claude']).toEqual({ defaultModel: current, models: [current, other] });
  expect(mapped[profile]).toEqual(mapped['claude']);
});
it('signed-out and ineligible seats contribute no models or provider reads', async () => {
  const denied = [{ key: 'claude', auth: 'signed_out', work_eligible: true }, { key: 'codex', auth: 'signed_in', work_eligible: false }];
  expect(await readStandInReviewModels(JSON.stringify(denied))).toEqual({});
  expect(probe.launch).not.toHaveBeenCalled();
});
it('Codex retains pagination, omits hidden rows and selects the reported default', async () => {
  expect(await review('codex')).toEqual({ codex: { defaultModel: 'writer', models: ['writer', 'checker'] } });
});
function withLead(invocation: string) {
  return readStandInReviewModels(JSON.stringify([
    { key: profile, auth: 'signed_in', work_eligible: true, headless_invocation: invocation },
    { key: 'claude', auth: 'signed_in', work_eligible: true, headless_invocation: 'claude -p "{PROMPT}"' },
  ]));
}
it('an unresolved lead pin cannot use a fallback, even when two other model IDs resolve', async () => {
  rows = [base, { value: 'unresolved' }, first, second];
  for (const pin of ['--model=unresolved', '--model unresolved', '-m unresolved', '-m=unresolved', '--model=unknown']) {
    const models = await withLead('claude ' + pin + ' -p "{PROMPT}"');
    expect(models[profile]).toBeUndefined();
    expect(models['claude']).toEqual({ defaultModel: current, models: [current, other] });
  }
});
it('a resolved lead pin can still use the other model', async () => {
  const models = await withLead('claude --model=' + other + ' -p "{PROMPT}"');
  expect(models[profile]?.models).toEqual([current, other]);
});
it('a default with no resolved ID cannot support a different-model claim', async () => {
  rows = [{ value: 'default' }, first, second];
  expect(await review('claude')).toEqual({});
});
it('repeated aliases for the same resolved model retain only the canonical ID', async () => {
  rows = [base, first, { value: 'default-copy', resolvedModel: current }, second, { value: 'backup', resolvedModel: other }];
  expect(await review('claude')).toEqual({ claude: { defaultModel: current, models: [current, other] } });
});
it('a mixed alias and canonical listing does not create two distinct models', async () => {
  rows = [base, unresolved, first];
  expect(await review('claude')).toEqual({});
});
it('a model name differing only by case is not a second reviewer', async () => {
  rows = [base, first, { value: 'same', resolvedModel: current.toUpperCase() }];
  expect(await review('claude')).toEqual({});
});
it('unknown, unavailable and contradictory lead settings do not acquire review evidence', async () => {
  const make = (model: string, invocation: string) => JSON.stringify([{ key: profile, auth: 'signed_in', work_eligible: true,
    seat_defaults: { model }, headless_invocation: invocation }]);
  expect(await readStandInReviewModels(make('unverified', 'claude -p "{PROMPT}"'))).toEqual({});
  expect(await readStandInReviewModels(make(current, 'claude --model=' + other + ' -p "{PROMPT}"'))).toEqual({});
  expect(await readStandInReviewModels(make(current, 'claude --model=' + current + ' -m ' + other + ' -p "{PROMPT}"'))).toEqual({});
});
it('model-like text after the argument separator is not a lead pin', async () => {
  const models = await withLead('claude -p -- --model=fake');
  expect(models[profile]?.models).toEqual([current, other]);
});
it('interactive model IDs keep their stricter limit independently of the chooser', async () => {
  const long = 'a'.repeat(90);
  rows = [base, first, { value: 'extra', resolvedModel: long }];
  const catalog = new DiscoveredModelCatalog();
  await catalog.ensure('claude');
  expect(catalog.models('claude')).toEqual([current]);
  expect((await readModelCatalog('claude'))?.models.map((m) => m.id)).toContain(long);
});
