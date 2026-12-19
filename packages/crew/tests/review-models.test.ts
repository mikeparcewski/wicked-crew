// Same CLI, different model: the pick, the pin and the author-model record (src/interactive/review-models.ts).

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { ModelCatalog } from '../src/interactive/model-catalog.js';
import { AuthorModelStore, pickReviewModel, pinSeatRecord } from '../src/interactive/review-models.js';
import { removeScratch } from './setup/scratch.js';

const ALIASES: Record<string, string> = { sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', 'claude-sonnet-5-5': 'claude-sonnet-5-5', 'claude-opus-5-5': 'claude-opus-5-5' };
const catalog: ModelCatalog = { models: () => ['claude-sonnet-5-5', 'claude-opus-5-5'], canonical: (_s, id) => ALIASES[id] ?? null };
const claude = { key: 'claude', headless_invocation: 'claude -p "{PROMPT}"', acp: { binary: 'claude-agent-acp' } };

describe('pickReviewModel', () => {
  it('picks a model that differs from the author\'s once aliases are resolved to canonical ids', () => {
    expect(pickReviewModel(claude, ['sonnet'], 'Claude Code', catalog)).toEqual({ ok: true, reviewerModel: 'claude-opus-5-5', authorModels: ['claude-sonnet-5-5'], authorSource: 'explicit_pin', reviewerSource: 'explicit_pin' });
    // The alias and the canonical id are ONE model: not "different".
    expect(pickReviewModel(claude, ['claude-opus-5-5', 'sonnet'], 'Claude Code', catalog)).toMatchObject({ ok: false });
  });

  it('stops with an actionable message, never the same model: author unknown, unresolvable, one model, no pin flag', () => {
    const blocker = (r: ReturnType<typeof pickReviewModel>) => (r.ok ? '' : r.blocker);
    expect(blocker(pickReviewModel(claude, null, 'Claude Code', catalog))).toMatch(/not recorded.*sign in a second helper/su);
    expect(blocker(pickReviewModel(claude, ['mystery-1'], 'Claude Code', catalog))).toMatch(/cannot identify \(mystery-1\)/u);
    expect(blocker(pickReviewModel({ ...claude, review_models: ['only-one'] }, ['only-one'], 'Claude Code', catalog))).toMatch(/only one model/u);
    expect(blocker(pickReviewModel(claude, ['sonnet'], 'Claude Code'))).toMatch(/only one model/u); // no catalog proves nothing
    expect(blocker(pickReviewModel({ key: 'agy', headless_invocation: 'agy -p "{PROMPT}"' }, ['x'], 'Antigravity', catalog))).toMatch(/cannot be told which model to use/u);
  });

  it('uses a record\'s declared review_models for a CLI the catalog does not cover', () => {
    const codex = { key: 'codex#2', headless_invocation: 'codex exec "{PROMPT}"', review_models: ['gpt-a', 'gpt-b', 'opus'] };
    const known: ModelCatalog = { models: () => null, canonical: (_s, id) => (['gpt-a', 'gpt-b'].includes(id) ? id : null) };
    expect(pickReviewModel(codex, ['gpt-a'], 'Codex', known)).toMatchObject({ ok: true, reviewerModel: 'gpt-b' });
    // A name the catalog cannot resolve is dropped, never compared raw (it could be the author's model spelled another way).
    expect(pickReviewModel({ ...codex, review_models: ['gpt-a', 'opus'] }, ['gpt-a'], 'Codex', known)).toMatchObject({ ok: false });
  });
});

describe('pinSeatRecord', () => {
  it('puts the pin flag before the prompt and drops the ACP bridge so the wrapped carrier applies it', () => {
    const pinned = pinSeatRecord(claude, 'claude-opus-5-5');
    expect(pinned.headless_invocation).toBe('claude -p --model claude-opus-5-5 "{PROMPT}"');
    expect('acp' in pinned).toBe(false);
    expect(claude.acp).toBeDefined(); // the input is not mutated
    expect(pinSeatRecord({ key: 'codex', headless_invocation: 'codex exec --skip-git-repo-check "{PROMPT}"' }, 'gpt-b').headless_invocation).toBe('codex exec --skip-git-repo-check -m gpt-b "{PROMPT}"');
  });

  it('is quote-aware: the pin is an argument of its own, before any `--`, and never inside the prompt argument', () => {
    expect(pinSeatRecord({ key: 'claude', headless_invocation: 'claude -p -- "{PROMPT}"' }, 'm1').headless_invocation).toBe('claude -p --model m1 -- "{PROMPT}"');
    expect(() => pinSeatRecord({ key: 'claude', headless_invocation: 'claude -p "Task: {PROMPT}"' }, 'm1')).toThrow(/embeds the prompt/u);
    expect(() => pinSeatRecord({ key: 'claude', headless_invocation: 'claude "--model" x -p "{PROMPT}"' }, 'm1')).toThrow(/already pins/u);
    expect(() => pinSeatRecord({ key: 'claude', headless_invocation: 'claude -p "{PROMPT}' }, 'm1')).toThrow(/unclosed quote/u);
  });

  it('refuses a template that already pins a model, a bad id, and a CLI it cannot pin', () => {
    expect(() => pinSeatRecord({ key: 'claude', headless_invocation: 'claude --model x -p "{PROMPT}"' }, 'y')).toThrow(/already pins/u);
    expect(() => pinSeatRecord(claude, 'bad id; rm')).toThrow(/not a model id/u);
    expect(() => pinSeatRecord({ key: 'agy', headless_invocation: 'agy -p "{PROMPT}"' }, 'm')).toThrow(/cannot be pinned/u);
  });
});

describe('AuthorModelStore', () => {
  it('answers the models a seat wrote on, and null when ANY of its runs is unrecorded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-amodels-'));
    const store = new AuthorModelStore(join(dir, 'sub', 'm.json'));
    expect(store.modelsOf(['r1'], 'claude')).toBeNull();
    store.record('r1', 'claude#2', 'claude-sonnet-5-5');
    expect(store.modelsOf(['r1'], 'claude')).toEqual(['claude-sonnet-5-5']);
    expect(store.modelsOf(['r1', 'r2'], 'claude')).toBeNull();
    writeFileSync(join(dir, 'sub', 'm.json'), JSON.stringify({ r1: { seat: 'claude', model: 'claude-sonnet-5-5' }, r2: { model: 'claude-opus-5-5' }, r3: null }));
    expect(store.modelsOf(['r1'], 'claude')).toEqual(['claude-sonnet-5-5']);
    expect(store.modelsOf(['r1', 'r2'], 'claude')).toBeNull(); // a partial record is unknown attribution
    expect(store.modelsOf(['r1', 'r3'], 'claude')).toBeNull();
    writeFileSync(join(dir, 'sub', 'm.json'), 'not json');
    expect(store.modelsOf(['r1'], 'claude')).toBeNull();
    removeScratch(dir);
  });
});

describe('one-seat card launch roster', () => {
  it('pins the one seat\'s writer to the card\'s model; two seats and unknown seats are unchanged or null', async () => {
    const { oneSeatClisJson, planSameSeatCheck } = await import('../src/interactive/review-models.js');
    const roster = [claude, { key: 'codex', headless_invocation: 'codex exec "{PROMPT}"' }];
    const one = JSON.parse(oneSeatClisJson(roster, ['claude'], { writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' })!) as Array<Record<string, unknown>>;
    expect(one).toEqual([{ key: 'claude', headless_invocation: 'claude -p --model claude-sonnet-5-5 "{PROMPT}"', review_models: ['claude-sonnet-5-5', 'claude-opus-5-5'] }]);
    expect(JSON.parse(oneSeatClisJson(roster, ['claude', 'codex'])!)).toHaveLength(2);
    expect(oneSeatClisJson(roster, ['pi'])).toBeNull();
    expect(planSameSeatCheck(claude, catalog)).toEqual({ ok: true, writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' });
    expect(planSameSeatCheck(claude, { ...catalog, models: () => ['claude-sonnet-5-5'] })).toMatchObject({ ok: false });
    // A template that cannot be pinned blocks the card instead of an enabled card that cannot launch.
    expect(planSameSeatCheck({ key: 'claude', headless_invocation: 'claude -p --model sonnet "{PROMPT}"' }, catalog)).toMatchObject({ ok: false, blocker: expect.stringMatching(/already pins/u) });
  });
});
