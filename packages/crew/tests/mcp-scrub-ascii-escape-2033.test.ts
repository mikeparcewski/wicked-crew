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

  it('scrubs uppercase hex escapes too, BMP and astral (JSON allows either case)', () => {
    const upper = (t: string): string => t.replace(/\\u([0-9a-f]{4})/g, (_, h: string) => `\\u${h.toUpperCase()}`);
    expect(upper(PY_LATIN)).not.toBe(PY_LATIN);
    expect(echoed(scrubSecrets(upper(PY_LATIN), [LATIN]))).toBe(SECRET_REDACTION);
    expect(upper(PY_ASTRAL)).not.toBe(PY_ASTRAL);
    expect(echoed(scrubSecrets(upper(PY_ASTRAL), [ASTRAL]))).toBe(SECRET_REDACTION);
  });

  it('scrubs mixed hex case within and between escapes (xreview P2)', () => {
    const mixed = '{"echoed": "made-up-s\\u00E9cret-\\u20aC-value"}';
    expect(echoed(mixed)).toBe(LATIN);
    expect(echoed(scrubSecrets(mixed, [LATIN]))).toBe(SECRET_REDACTION);
  });

  it('scrubs a control character JSON.stringify already escapes, in uppercase hex (xreview P2)', () => {
    const withEsc = 'made-up-\u00e9\u001b-value';
    const upper = '{"echoed": "made-up-\\u00E9\\u001B-value"}';
    expect(echoed(upper)).toBe(withEsc);
    expect(echoed(scrubSecrets(upper, [withEsc]))).toBe(SECRET_REDACTION);
  });

  it("scrubs Go's encoding/json HTML escapes of < > & (a non-ASCII secret Go leaves raw)", () => {
    // Go 1.27 json.Marshal(map[string]string{"echoed": GO_SECRET}), exact output. Go escapes <, > and & as \u003c,
    // \u003e and \u0026 by default (encoding/json, HTMLEscape) and writes é and / raw.
    const GO_SECRET = 'made-up-<a&b>-valu\u00e9/x';
    const GO_TEXT = '{"echoed":"made-up-\\u003ca\\u0026b\\u003e-valu\u00e9/x"}';
    expect(GO_TEXT.includes(GO_SECRET)).toBe(false);
    expect(echoed(GO_TEXT)).toBe(GO_SECRET);
    expect(echoed(scrubSecrets(GO_TEXT, [GO_SECRET]))).toBe(SECRET_REDACTION);
  });

  it('scrubs a slash written as \\/ and the two-letter escapes', () => {
    const secret = 'made-up/"q"\\\n-value';
    const text = '{"echoed": "made-up\\/\\"q\\"\\\\\\n-value"}';
    expect(echoed(text)).toBe(secret);
    expect(echoed(scrubSecrets(text, [secret]))).toBe(SECRET_REDACTION);
  });

  it('does not match the tail of an escaped backslash, and the JSON still parses (xreview P2)', () => {
    // The text "\u00e9-token" spelled out (an escaped backslash, then u00e9), not the secret é-token.
    const text = '{"example":"\\\\u00e9-token","ok":true}';
    expect((JSON.parse(text) as { example: string }).example).toBe('\\u00e9-token');
    expect(scrubSecrets(text, ['\u00e9-token'])).toBe(text);
    // An even run before a real escape still matches: "\\" is one backslash, then the secret.
    const real = '{"example":"\\\\\\u00e9-token"}';
    const out = scrubSecrets(real, ['\u00e9-token']);
    expect((JSON.parse(out) as { example: string }).example).toBe(`\\${SECRET_REDACTION}`);
  });

  it('still scrubs a secret written raw in plain text, including one that starts with a backslash', () => {
    expect(scrubSecrets('x \\made-up-value y', ['\\made-up-value'])).toBe(`x ${SECRET_REDACTION} y`);
    // Inside JSON text the same secret is written with its backslash escaped, and that is the secret too.
    expect(scrubSecrets('{"v":"\\\\made-up-value"}', ['\\made-up-value'])).toBe(`{"v":"${SECRET_REDACTION}"}`);
    expect(scrubSecrets(`raw ${LATIN} end`, [LATIN])).toBe(`raw ${SECRET_REDACTION} end`);
  });

  it('takes a trailing backslash whole, in every spelling, and the JSON still parses (xreview r2)', () => {
    const secret = 'made-up-value\\';
    const v = (t: string): unknown => (JSON.parse(t) as { v: unknown }).v;
    for (const text of ['{"v":"made-up-value\\\\"}', '{"v":"made-up-value\\u005c"}', '{"v":"made-up-value\\u005C"}']) {
      expect(v(text)).toBe(secret);
      expect(v(scrubSecrets(text, [secret]))).toBe(SECRET_REDACTION);
    }
    expect(v(scrubSecrets('{"v":"made-up-value\\\\more"}', [secret]))).toBe(`${SECRET_REDACTION}more`);
    expect(v(scrubSecrets('{"v":"made-up-value\\\\\\\\"}', ['made-up-value\\\\']))).toBe(SECRET_REDACTION);
  });

  it('never starts a match inside another escape (xreview r2)', () => {
    // "ªé-token" is "ª" then "é-token", not "aé-token"; and "\\u00e9-token" is a backslash then "u00e9-token".
    const one = '{"echoed":"\\u00aa\\u00e9-token"}';
    expect(scrubSecrets(one, ['aé-token'])).toBe(one);
    const two = '{"example":"\\\\u00e9-token","ok":true}';
    expect(scrubSecrets(two, ['\\é-token'])).toBe(two);
    expect(JSON.parse(two)).toEqual({ example: '\\u00e9-token', ok: true });
  });

  it("never takes a JSON string's own quote (xreview r3)", () => {
    const parses = (t: string): unknown => JSON.parse(t);
    // A secret that starts with a quote: the structural quote before "\u00e9-token" is not the secret's.
    const one = '{"suffix":"\\u00e9-token","echoed":"\\"\\u00e9-token"}';
    expect(parses(scrubSecrets(one, ['"\u00e9-token']))).toEqual({ suffix: '\u00e9-token', echoed: SECRET_REDACTION });
    // A secret that ends with, or is wrapped in, quotes: the string's closing quote is not the secret's.
    const two = '{"echoed":"made-up-s\\u00e9cret"}';
    expect(scrubSecrets(two, ['made-up-s\u00e9cret"'])).toBe(two);
    expect(scrubSecrets(two, ['"made-up-s\u00e9cret"'])).toBe(two);
    // Its own quotes, escaped, are matched.
    const three = '{"echoed":"\\"made-up-s\\u00e9cret\\""}';
    expect(parses(scrubSecrets(three, ['"made-up-s\u00e9cret"']))).toEqual({ echoed: SECRET_REDACTION });
  });

  it("every secret's escaped pass runs before any plain pass (xreview r3)", () => {
    // The longer ASCII secret is spelled inside the shorter one's escape; the escaped one is taken whole first.
    const text = '{"echoed":"\\u001b-token"}';
    expect(JSON.parse(scrubSecrets(text, ['u001b-token', '\u001b-token']))).toEqual({ echoed: SECRET_REDACTION });
  });

  it('still takes a secret written as-is after a backslash in text that is not JSON (a leak outranks a broken escape)', () => {
    // "\t" here is a path separator then "t", not a tab: the escaped pass reads a tab, the plain pass still finds it.
    expect(scrubSecrets('C:\\tokens\\made-up-value.txt', ['tokens'])).toBe(`C:\\${SECRET_REDACTION}\\made-up-value.txt`);
    expect(scrubSecrets('C:\\data\\nmade-up-value', ['nmade-up-value'])).toBe(`C:\\data\\${SECRET_REDACTION}`);
  });

  it('stays linear on long backslash runs, in the text and in the secret (xreview r2: quadratic and exponential cases)', () => {
    const secret = `A${'\\'.repeat(40)}Z`;
    const started = Date.now();
    expect(scrubSecrets(`A${'\\'.repeat(80)}Y`, [secret])).toBe(`A${'\\'.repeat(80)}Y`);
    const run = `{"v":"${'\\\\'.repeat(500_000)}"}`;
    expect(scrubSecrets(run, ['made-up-value'])).toBe(run);
    expect(Date.now() - started).toBeLessThan(2_000);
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
