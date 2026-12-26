import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeScratch } from './setup/scratch.js';
import { scaffold, type Scaffold } from './support/skills-fixture.js';
import { SkillsRuntime } from '../src/skills/runtime.js';
import { capabilityGuides } from '../src/skills/capabilities.js';
import { chatTurnStep, infrastructureBrief, resolveChatWorkflow, withGuidance } from '../src/api/chat-workflow.js';

const first = 'wicked-garden-lab-sample';
const doc = (name: string, provider = 'lab', note = 'Check the lab process ceiling.', ref = 'https://example.org/docs') =>
  ['---', 'name: ' + name, 'description: Local planning.', 'metadata:', '  role: module',
    '  capability: infrastructure', '  provider: ' + provider, '  label: Lab sample',
    '  reference: ' + ref, '---', note].join('\n');

describe('dynamic capabilities of the published Garden generation', () => {
  const saved = process.env['WICKED_SKILLS_SNAPSHOT'];
  let rig: Scaffold;
  let rt: SkillsRuntime;
  beforeEach(async () => {
    rig = scaffold();
    rt = new SkillsRuntime({ store: rig.store, log: () => undefined });
    await rt.apply();
  });
  afterEach(() => {
    removeScratch(rig.base);
    if (saved === undefined) delete process.env['WICKED_SKILLS_SNAPSHOT'];
    else process.env['WICKED_SKILLS_SNAPSHOT'] = saved;
  });
  const add = (name: string, body: string) => {
    expect(rig.store.add(name, { 'SKILL.md': body }, rig.store.manifest().revision).verdict).not.toBe('blocked');
  };
  const publish = async () => {
    await rig.store.publish(rig.store.manifest().revision);
    rt.afterPublish();
  };
  const list = () => capabilityGuides(rt, 'infrastructure');

  it('identifies a pending catalog without allowing a turn to read unfinished content', async () => {
    add(first, doc(first));
    await publish();
    expect(rt.preparingGuides).toBe(false);
    const boot = rt.startBoot();
    expect(rt.preparingGuides).toBe(true);
    const reading = list();
    await boot;
    expect(rt.preparingGuides).toBe(false);
    expect((await reading).choices[0]?.guide.provider).toBe('lab');
  });

  it('adds one skill without a registry or restart, tracks a new publication and retires it on disable', async () => {
    add(first, doc(first));
    expect((await list()).choices).toEqual([]);
    await publish();
    const v1 = (await list()).choices[0]!;
    expect(v1.guide).toMatchObject({ name: first, provider: 'lab', generation: 2, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(v1.body).toBe('Check the lab process ceiling.');
    expect((await capabilityGuides(rt, 'other')).choices).toEqual([]);
    const fresh = 'Look at the new capacity chart.';
    rig.store.writeFile(first, 'SKILL.md', doc(first, 'lab', fresh), rig.store.manifest().revision);
    expect((await list()).choices[0]).toEqual(v1);
    await publish();
    const v2 = (await list()).choices[0]!;
    expect(v2.body).toBe(fresh);
    expect(v2.guide.generation).toBe(3);
    expect(v2.guide.sha256).not.toBe(v1.guide.sha256);
    rig.store.disable(first, rig.store.manifest().revision);
    expect((await list()).choices[0]).toEqual(v2);
    await publish();
    expect((await list()).choices).toEqual([]);
  });

  it('rejects ambiguous keys, scripts, unsafe links and providers containing path segments', async () => {
    add(first, doc(first));
    for (const [id, key, url] of [
      ['two', 'lab', 'https://example.org/b'],
      ['local', 'local', 'file:///etc/passwd'],
      ['path', 'bad/path', 'https://example.org/'],
      ['url', 'url', 'https://hidden@example.org/'],
      ['script', 'script', 'javascript:alert(1)'],
      ['good', 'good', 'https://example.org/?topic=resources'],
    ] as const) {
      const name = 'wicked-garden-guide-' + id;
      add(name, doc(name, key, 'Read this guide.', url));
    }
    await publish();
    const catalog = await list();
    expect(catalog.state).toBe('ambiguous');
    expect(catalog.choices.map((x) => x.guide.provider)).toEqual(['good']);
  });

  it('injects just the named guide in a tool-free, gated step and ignores lookalike commands', async () => {
    add(first, doc(first));
    await publish();
    expect(infrastructureBrief('/infra @lab Check')).toEqual({ provider: 'lab', question: 'Check' });
    expect(infrastructureBrief('/infra')).toEqual({ provider: 'kubernetes', question: '' });
    for (const s of ['please /infra', '/infrastructure', '/infra-extra']) expect(infrastructureBrief(s)).toBeNull();
    const step = { catalog: 'understand', instructions: 'Plan only.', id: 'answer' };
    const preset = { name: 'infrastructure', created_by: 'builtin', scope: 'global', updated_at: 1, steps: [step] };
    expect(resolveChatWorkflow('infrastructure', [preset]).ok).toBe(false);
    const res = resolveChatWorkflow('infrastructure', [{ ...preset, steps: [{ ...step, prompt_only: true }] }]);
    if (!res.ok) throw new Error(res.error);
    const turn = chatTurnStep('answer-2', 'What now?', withGuidance(res.workflow, (await list()).choices[0]!), 120);
    expect(turn).toMatchObject({ id: 'answer-2', prompt_only: true, catalog: 'understand', gate: { human_confirm: { unconditional: true } } });
    expect(turn).not.toHaveProperty('skill_ref');
    expect(turn['instructions']).toContain('Check the lab process ceiling.');
    expect(turn['instructions']).toContain('Respect the requested length and number of checks.');
    expect(turn['instructions']).toContain('including the source');
    expect(String(turn['instructions']).indexOf('End of selected guidance.')).toBeGreaterThan(String(turn['instructions']).indexOf('Check the lab process ceiling.'));
    expect(chatTurnStep('answer-3', 'Next', undefined, 120)['instructions']).not.toContain('lab process');
  });
});
