// The wicked-interactive version floor crew starts bridges against.
//
// The spawn was a bare `npx --yes wicked-interactive`, which resolves whatever the public registry
// calls `latest` AT RUNTIME. That means a wicked-interactive release can change crew's behaviour
// with no crew change and nothing in crew's history to point at, and crew has no way to REQUIRE a
// route it depends on — the learned-theme readback (interactive#181) shipped in 0.8.1, and against
// 0.8.0 the brand-learn surface polls forever and degrades silently.
//
// These pin the floor itself and, more importantly, that BOTH places that name the package go
// through the same constant. The operator-facing hint is the command someone pastes into a terminal
// to reproduce a failed start; if it drifts from what the daemon actually spawns, it reproduces a
// DIFFERENT thing — which is worse than no hint, because it looks authoritative.

import { describe, expect, it } from 'vitest';
import {
  INTERACTIVE_DEFAULT_RANGE,
  INTERACTIVE_SPEC,
  INTERACTIVE_SPEC_ENV,
  interactiveSpec,
  resolveInteractiveBinary,
  resolveInteractiveSpec,
  validInteractiveRange,
} from '../src/interactive/bridge-pool.js';
import { bridgeNpmCachePath } from '../src/interactive/bridge-root.js';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const SOURCE = readFileSync(
  join(import.meta.dirname, '..', 'src', 'interactive', 'bridge-pool.ts'),
  'utf8',
);

describe('the wicked-interactive spec crew resolves', () => {
  it('carries a version range, not a bare package name', () => {
    expect(INTERACTIVE_SPEC).toMatch(/^wicked-interactive@/);
    // A bare name would resolve `latest` at runtime — the hazard this constant exists to close.
    expect(INTERACTIVE_SPEC).not.toBe('wicked-interactive');
  });

  it('floors at 0.16.0 — a demo cut\'s history and restore (interactive#341), on top of the expect_head landing check and run provenance (I1, interactive#323) a chat-made draft needs, on top of the demo import (0.13.0) and theme-source upload (0.14.x) routes crew and studio call, on top of 0.12.0\'s export asset-read confinement (EXP-03), on top of 0.11.1\'s spawn-token echo (crew#509, interactive#272) on top of 0.10.0\'s learned-theme PUT + CREW review.completed (EP-I1/EP-I2, R-I) the theme and review seams need, on top of 0.9.4\'s read-only recorder + dry-run (crew#565/#500), 0.9.3\'s per-root bus identity (F-RC1-120) and 0.9.2\'s typed recorder contract (F-RECON-012/013/014)', () => {
    const range = INTERACTIVE_SPEC.split('@')[1] ?? '';
    expect(range).toBe(INTERACTIVE_DEFAULT_RANGE);
    const m = /^\^?(\d+)\.(\d+)\.(\d+)/.exec(range);
    expect(m, `unparseable range: ${range}`).not.toBeNull();
    const [maj, min, pat] = [Number(m![1]), Number(m![2]), Number(m![3])];
    // 0.8.x never picked up 0.9.0 (F-081: the caret was a compiled constant — a silent freeze); 0.9.1
    // answers the recorder routes without the typed frames (F-RECON-012/014 shipped in 0.9.2); a
    // 0.9.2 bridge shares ONE bus cursor with every other bridge on the db (F-RC1-120, fixed 0.9.3).
    // 0.9.3 has no `dry-run` and records whatever a spec clicks (crew#565, fixed 0.9.4). 0.9.x has no
    // `PUT /d/:doc/api/theme/learned`, so a validated theme would fail at the bridge (EP-C4, fixed 0.10.0).
    // 0.11.0 does not echo WICKED_BRIDGE_SPAWN_TOKEN, so ownership falls back to the ps walk (crew#509, fixed 0.11.1).
    // 0.11.x reads any asset path a document names on export (codex audit EXP-03, fixed 0.12.0).
    // 0.12.x has no demo import (crew's demo segments, shipped 0.13.0); 0.13.x has no theme-source upload
    // (studio's Learn from a brand, shipped 0.14.0, first published as 0.14.1). 0.14.x ignores a draft's
    // `expect_head` and lands over a moved head (A3's chat-made drafts send it; I1 shipped 0.15.0).
    // 0.15.x has no demo cut history or restore, and forks a cut (studio's cut restore; interactive#341 shipped 0.16.0).
    expect(maj * 1_000_000 + min * 1_000 + pat).toBeGreaterThanOrEqual(0 * 1_000_000 + 16 * 1_000 + 0);
  });

  it('WICKED_INTERACTIVE_SPEC overrides the RANGE when it is a semver range; anything else is ignored and NAMED (F-081)', () => {
    expect(resolveInteractiveSpec({})).toEqual({ spec: INTERACTIVE_SPEC, range: INTERACTIVE_DEFAULT_RANGE, source: 'default' });
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '  ' })).toEqual({ spec: INTERACTIVE_SPEC, range: INTERACTIVE_DEFAULT_RANGE, source: 'default' });
    for (const range of ['^0.9.1', '0.9.1', '~0.9.1', '>=0.9.1 <1.0.0', '0.10.0-rc.1', ' ^0.9.2 ']) {
      const r = resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: range });
      expect(r.source, range).toBe('env');
      expect(r.spec, range).toBe(`wicked-interactive@${range.trim()}`);
      expect(interactiveSpec({ [INTERACTIVE_SPEC_ENV]: range })).toBe(r.spec);
    }
    // An accepted override BELOW crew's need floor is honoured and FLAGGED (#533 review, F-7): the boot line warns.
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '0.8.1' })).toEqual({ spec: 'wicked-interactive@0.8.1', range: '0.8.1', source: 'env', belowFloor: true });
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.8.1' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '>=0.9.0 <1.0.0' }).belowFloor).toBe(true);
    // 0.9.1 is BELOW the floor (no typed RecorderError frames) — honoured, flagged. So is 0.9.2 now
    // (F-RC1-120: one bus cursor shared by every bridge on the db; fixed by 0.9.3's per-root identity).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.9.1' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.9.2' }).belowFloor).toBe(true);
    // …and 0.9.3 (no dry-run, a recorder that performs writes — crew#565/#500, fixed 0.9.4), and 0.9.4
    // itself now (no learned-theme route — EP-C4 writes through it; shipped 0.10.0).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.9.3' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.9.4' }).belowFloor).toBe(true);
    // …and 0.10.x / 0.11.0 now (no spawn-token echo — crew#509; shipped 0.11.1).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.10.0' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.11.0' }).belowFloor).toBe(true);
    // …and 0.11.x now (export asset reads not confined — EXP-03; shipped 0.12.0).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.11.1' }).belowFloor).toBe(true);
    // …and 0.12.x / 0.13.x now (no demo import before 0.13.0, no theme-source upload before 0.14.x).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.12.0' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.13.0' }).belowFloor).toBe(true);
    // …and 0.14.x now (no expect_head landing check — I1; shipped 0.15.0).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.14.1' }).belowFloor).toBe(true);
    // …and 0.15.x now (no demo cut history or restore — wicked-interactive#341; shipped 0.16.0).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.15.0' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.15.1' }).belowFloor).toBe(true);
    // …and 0.16.0 now (the bridge listened on every interface — wicked-interactive#344; shipped 0.16.1).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.16.0' }).belowFloor).toBe(true);
    // …and 0.16.1 now (a recording under a dot directory did not stream — wicked-interactive#349; shipped 0.16.2).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.16.1' }).belowFloor).toBe(true);
    // …and 0.16.2 now (no chapter ops, request read or head for a chat's cut card — wicked-interactive#351; shipped 0.17.0).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.16.2' }).belowFloor).toBe(true);
    // …and 0.17.0 now (it saves no editor kind, and its PDF export contacts outside hosts — wicked-interactive#367, #378; 0.18.0).
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.17.0' }).belowFloor).toBe(true);
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '^0.18.0' }).belowFloor).toBeUndefined();
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '0.18.0-rc.1' }).belowFloor).toBeUndefined();
    // An upper-bound-only range has no floor to compare — accepted, not flagged.
    expect(resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: '<1.0.0' })).toEqual({ spec: 'wicked-interactive@<1.0.0', range: '<1.0.0', source: 'env' });
    // A tag, an x-range, a union, a path, a different package, a whole spec: not a floor within the package.
    for (const bad of ['latest', 'next', '0.9', '0.9.x', '*', '^0.9.2 || ^1.0.0', '/srv/interactive', 'wicked-interactive@^0.9.2', 'other-pkg']) {
      expect(validInteractiveRange(bad), bad).toBe(false);
      const r = resolveInteractiveSpec({ [INTERACTIVE_SPEC_ENV]: bad });
      expect(r, bad).toEqual({ spec: INTERACTIVE_SPEC, range: INTERACTIVE_DEFAULT_RANGE, source: 'default', rejected: bad });
    }
  });

  it('names the package in CODE exactly once — so the hint cannot drift from the spawn', () => {
    // Comments are prose, not a source of truth: the module header describes what a bridge IS
    // (`wicked-interactive serve`), and that is documentation, not a spawn target. Strip comments
    // first so this measures executable positions — the thing that can actually drift.
    const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const literals = code.match(/['"`]wicked-interactive(?![-a-z])/g) ?? [];
    expect(
      literals.length,
      'wicked-interactive is named as a code literal more than once — route it through INTERACTIVE_SPEC',
    ).toBe(1);
  });

  it('spawns and reproduces with the SAME spec — both resolved from the live env', () => {
    // The spawn argv and the operator hint must both go through the one resolver.
    expect(SOURCE).toMatch(/nodeSpawn\('npx',\s*\['--yes',\s*interactiveSpec\(\),/);
    expect(SOURCE).toMatch(/return `npx \$\{interactiveSpec\(\)\} serve --root \$\{root\}`;/);
  });

  it('keeps --yes: a daemon has no tty to answer npx’s install prompt with', () => {
    // Without it npx PROMPTS when the package is absent and the request hangs instead of 503ing.
    expect(SOURCE).toMatch(/'--yes'/);
  });
});

// crew#499 (F-044, F-W4-110): the installed binary on PATH is preferred when its package is inside
// the range; otherwise the spawn falls back to npx with the daemon's own npm cache.
describe.skipIf(process.platform === 'win32')('the installed wicked-interactive on PATH (crew#499)', () => {
  /** A fake npm global prefix: `<prefix>/bin/wicked-interactive` → `<prefix>/lib/node_modules/wicked-interactive/dist/cli.js`. */
  function prefix(version: string | null): { bin: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'wi-path-'));
    const pkg = join(dir, 'lib', 'node_modules', 'wicked-interactive');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    if (version !== null) writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'wicked-interactive', version }));
    writeFileSync(join(pkg, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
    chmodSync(join(pkg, 'dist', 'cli.js'), 0o755);
    mkdirSync(join(dir, 'bin'));
    symlinkSync(join(pkg, 'dist', 'cli.js'), join(dir, 'bin', 'wicked-interactive'));
    return { bin: join(dir, 'bin'), dir };
  }

  it('a PATH binary within the range is preferred; out of range, unreadable or absent falls back to npx', () => {
    const inRange = prefix('0.18.0');
    const noEditorKind = prefix('0.17.0');
    const noCutOps = prefix('0.16.2');
    const old = prefix('0.9.4');
    const wildcardBind = prefix('0.16.0');
    const dotDirRecording = prefix('0.16.1');
    const nameless = prefix(null);
    const empty = mkdtempSync(join(tmpdir(), 'wi-empty-'));
    try {
      expect(resolveInteractiveBinary({ PATH: [empty, inRange.bin].join(delimiter) })).toEqual({ path: join(inRange.bin, 'wicked-interactive'), version: '0.18.0' });
      // A 0.16.0 binary (it bound every interface, wicked-interactive#344) is below the floor: npx instead.
      expect(resolveInteractiveBinary({ PATH: wildcardBind.bin })).toBeNull();
      // A 0.16.1 binary (a recording under a dot directory did not stream, wicked-interactive#349) is below it too.
      expect(resolveInteractiveBinary({ PATH: dotDirRecording.bin })).toBeNull();
      // A 0.16.2 binary (no chapter ops for a chat's cut card, wicked-interactive#351) is below it too.
      expect(resolveInteractiveBinary({ PATH: noCutOps.bin })).toBeNull();
      // A 0.17.0 binary (no saved editor kind, wicked-interactive#367) is below it too.
      expect(resolveInteractiveBinary({ PATH: noEditorKind.bin })).toBeNull();
      // The FIRST on PATH decides (what a shell would run): an out-of-range one ahead means npx.
      expect(resolveInteractiveBinary({ PATH: [old.bin, inRange.bin].join(delimiter) })).toBeNull();
      expect(resolveInteractiveBinary({ PATH: nameless.bin })).toBeNull();
      expect(resolveInteractiveBinary({ PATH: empty })).toBeNull();
      expect(resolveInteractiveBinary({})).toBeNull();
      // The operator's range override is the one checked.
      expect(resolveInteractiveBinary({ PATH: old.bin, [INTERACTIVE_SPEC_ENV]: '^0.9.4' })).toEqual({ path: join(old.bin, 'wicked-interactive'), version: '0.9.4' });
    } finally {
      for (const d of [inRange.dir, old.dir, wildcardBind.dir, dotDirRecording.dir, noCutOps.dir, noEditorKind.dir, nameless.dir, empty]) rmSync(d, { recursive: true, force: true });
    }
  });

  it('the spawn tries the PATH binary first and hands the npx fallback the daemon\'s own npm cache', () => {
    expect(SOURCE).toMatch(/const bin = resolveInteractiveBinary\(env\);\s*if \(bin !== null\) \{\s*return nodeSpawn\(bin\.path, \['serve', '--root', root\]/);
    expect(SOURCE).toMatch(/npm_config_cache: bridgeNpmCachePath\(\)/);
    expect(bridgeNpmCachePath('/state')).toBe(join('/state', 'interactive', 'npm-cache'));
  });
});
