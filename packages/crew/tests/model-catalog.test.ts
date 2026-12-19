// The shared per-seat model catalog view (src/interactive/model-catalog.ts).

import { describe, expect, it } from 'vitest';

import { DiscoveredModelCatalog } from '../src/interactive/model-catalog.js';

describe('DiscoveredModelCatalog', () => {
  it('reads a seat once, resolves aliases and the default id to canonical ids, and never assumes an unknown id', async () => {
    let reads = 0;
    const cat = new DiscoveredModelCatalog(async () => {
      reads += 1;
      return { defaultModel: 'claude-sonnet-5-5', models: [{ id: 'claude-haiku-5-5', label: 'Haiku' }, { id: 'claude-opus-5-5', label: 'Opus', alias: 'opus' }] };
    });
    expect(cat.models('claude')).toBeNull(); // nothing read yet: no models, so a pick stops
    await cat.ensure('claude#2');
    await cat.ensure('claude');
    expect(reads).toBe(1);
    expect(cat.models('claude')).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
    expect(cat.canonical('claude', 'opus')).toBe('claude-opus-5-5');
    expect(cat.canonical('claude', 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(cat.canonical('claude', 'mystery')).toBeNull();
    const failing = new DiscoveredModelCatalog(async () => {
      throw new Error('CLI is missing');
    });
    await failing.ensure('codex');
    expect(failing.models('codex')).toBeNull();
  });

  it('does not cache an empty or alias-only answer, and never lists an alias-only row as a model', async () => {
    let answer: Array<{ id: string; label: string; alias?: string; unresolved?: boolean }> = [];
    let reads = 0;
    const cat = new DiscoveredModelCatalog(async () => {
      reads += 1;
      return { defaultModel: null, models: answer };
    });
    await cat.ensure('claude');
    answer = [{ id: 'opus', label: 'Opus', unresolved: true }];
    await cat.ensure('claude');
    expect(reads).toBe(2); // asked again: neither answer was kept
    expect(cat.models('claude')).toBeNull();
    answer = [{ id: 'opus', label: 'Opus', unresolved: true }, { id: 'claude-sonnet-5-5', label: 'Sonnet', alias: 'sonnet' }];
    await cat.ensure('claude');
    expect(cat.models('claude')).toEqual(['claude-sonnet-5-5']);
    expect(cat.canonical('claude', 'opus')).toBeNull(); // an unresolved alias is never assumed
  });
});
