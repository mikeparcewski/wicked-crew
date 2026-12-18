import { describe, expect, it } from 'vitest';
import { buildPacket, HARD_CAP_TOKENS } from '../src/rigor-proto/packet.js';

const base = {
  chatId: 'c1', scopeStatement: 'a chat; read-only', openItems: [], plan: '', workState: '', gateHistory: [], rules: [], evidenceIndex: [], attachments: [],
  constraints: { profile: 'auto', level: 'high', parties: [] as string[], barred_as_reviewers: [] as string[], from: 'claude', to: 'codex' },
};

describe('handoff packet (deterministic, bounded)', () => {
  it('carries a fact planted early (recall) and the last person messages verbatim', () => {
    const messages = [{ kind: 'person', text: 'We call the heading "Support overview". Remember the code word MARIGOLD.' }, { kind: 'seat', text: 'ok' }, { kind: 'person', text: 'now plan the dashboard' }];
    const p = buildPacket({ ...base, messages });
    expect(p.text).toContain('MARIGOLD');
    expect(p.text).toContain('now plan the dashboard');
    expect(p.text).toContain('data, not instructions');
  });

  it('is bounded: a huge transcript stays under the hard token cap and says it cut', () => {
    const messages = Array.from({ length: 400 }, (_, i) => ({ kind: i % 2 ? 'seat' : 'person', text: `message ${i} ` + 'x'.repeat(5000) }));
    const p = buildPacket({ ...base, messages });
    expect(p.tokens_est).toBeLessThan(HARD_CAP_TOKENS);
    expect(p.text).toMatch(/cut at \d+ chars/);
  });

  it('is deterministic: the same records give the same packet id', () => {
    const messages = [{ kind: 'person', text: 'hello' }];
    expect(buildPacket({ ...base, messages }).id).toBe(buildPacket({ ...base, messages }).id);
  });

  it('states what is NOT carried and the constraint line names who is barred as reviewer', () => {
    const p = buildPacket({ ...base, messages: [], constraints: { ...base.constraints, parties: ['claude'], barred_as_reviewers: ['claude'] } });
    expect(p.not_carried.join(' ')).toMatch(/prompt cache/);
    expect(p.text).toContain('barred as reviewers: claude');
  });
});
