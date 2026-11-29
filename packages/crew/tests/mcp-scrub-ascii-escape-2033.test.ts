// SPDX-License-Identifier: MIT
// crew#2033: an upstream MCP server that writes JSON with an ASCII-only encoder escapes every character outside
// space..tilde as \uXXXX. Python's default `json.dumps` (ensure_ascii=True) is the common one. JavaScript's
// JSON.stringify leaves those characters raw, so a scrub that only knows the JS-escaped form left the secret in the
// text, and the worker read it back after JSON.parse. The fixture texts below are Python 3's exact output:
//   python3 -c "import json; print(json.dumps({'echoed': s}))"
// for the two made-up secrets named beside them.

import { describe, expect, it } from 'vitest';

import { injectedSecret } from '../src/mcp/inject.js';
import { SECRET_REDACTION, scrubSecrets } from '../src/mcp/secrets.js';

// ggignore: made-up test values, not credentials.
const LATIN = 'made-up-sécret-€-value';
const PY_LATIN = '{"echoed": "made-up-s\\u00e9cret-\\u20ac-value"}';
// An astral character (a surrogate pair in UTF-16, escaped as two units) and DEL (0x7f, outside space..tilde).
const ASTRAL = 'made-up-\u{1F511}-key\u007f';
const PY_ASTRAL = '{"echoed": "made-up-\\ud83d\\udd11-key\\u007f"}';

const echoed = (text: string): string => (JSON.parse(text) as { echoed: string }).echoed;

describe('scrubSecrets takes out the ASCII-escaped (\\uXXXX) form of a non-ASCII secret (crew#2033)', () => {
  it('the fixtures are what a worker would read back: the secret itself, once parsed', () => {
    expect(PY_LATIN.includes(LATIN)).toBe(false);
    expect(echoed(PY_LATIN)).toBe(LATIN);
    expect(echoed(PY_ASTRAL)).toBe(ASTRAL);
  });

  it("scrubs Python's lowercase escapes, BMP and astral", () => {
    expect(echoed(scrubSecrets(PY_LATIN, [LATIN]))).toBe(SECRET_REDACTION);
    expect(echoed(scrubSecrets(PY_ASTRAL, [ASTRAL]))).toBe(SECRET_REDACTION);
  });

  it('scrubs uppercase hex escapes too (JSON allows either case)', () => {
    const upper = PY_LATIN.replace(/\\u([0-9a-f]{4})/g, (_, h: string) => `\\u${h.toUpperCase()}`);
    expect(upper).not.toBe(PY_LATIN);
    expect(echoed(scrubSecrets(upper, [LATIN]))).toBe(SECRET_REDACTION);
  });

  it('scrubs it inside nested values and object keys', () => {
    const out: Record<string, unknown> = scrubSecrets({ answer: [PY_LATIN], [PY_ASTRAL]: 1 }, [LATIN, ASTRAL]);
    expect(echoed((out['answer'] as string[])[0] as string)).toBe(SECRET_REDACTION);
    expect(Object.keys(out).map((k) => (k === 'answer' ? k : echoed(k)))).toEqual(['answer', SECRET_REDACTION]);
  });

  it("scrubs the stored value inside a user:token pair when the upstream decodes it and echoes it ASCII-escaped", () => {
    const sent = injectedSecret({ ref: 'env:X', env: 'PERSONAL_ACCESS_TOKEN', encode: 'basic-user' }, LATIN);
    expect(echoed(scrubSecrets(PY_LATIN, [sent]))).toBe(SECRET_REDACTION);
  });

  it('leaves an ASCII secret with the same forms it had (nothing new to scrub, no over-scrub)', () => {
    const text = '{"echoed": "made-up-ascii-value", "other": "\\u00e9"}';
    expect(scrubSecrets(text, ['made-up-ascii-value'])).toBe(`{"echoed": "${SECRET_REDACTION}", "other": "\\u00e9"}`);
  });
});
