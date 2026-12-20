// c-weekly-review W-PR2: `checkToolArgs` lets crew supply the one argument it fills itself at prepare (the mapped
// Idempotency-Key header), and nothing else.
import { describe, expect, it } from 'vitest';
import { ArgTypeError, checkToolArgs, type Provider } from '../src/apps/exec/arg-types.js';

const schema = { type: 'object', properties: { title: { type: 'string' }, 'Idempotency-Key': { type: 'string' } }, required: ['title', 'Idempotency-Key'] };
const title: Record<string, Provider> = { title: { kind: 'literal', value: 'x' } };

describe('checkToolArgs: the argument crew supplies itself', () => {
  it('a required Idempotency-Key the app does not declare is accepted only when crew names it as the one it fills', () => {
    expect(() => checkToolArgs(title, schema)).toThrow(ArgTypeError);
    expect(() => checkToolArgs(title, schema, 'Idempotency-Key')).not.toThrow();
  });
  it('it exempts that one name only: another missing required argument is still refused', () => {
    const two = { ...schema, required: ['title', 'owner', 'Idempotency-Key'], properties: { ...schema.properties, owner: { type: 'string' } } };
    expect(() => checkToolArgs(title, two, 'Idempotency-Key')).toThrow(/owner/);
  });
  it('an app that declares the argument itself is checked as before', () => {
    expect(() => checkToolArgs({ ...title, 'Idempotency-Key': { kind: 'literal', value: 'k' } }, schema, 'Idempotency-Key')).not.toThrow();
  });
});
