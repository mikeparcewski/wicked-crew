// crew#2011 C2 (coord ruling on the C2 design check, condition 3): a GitLab adapter must leave every other delivery's
// script byte-for-byte as it was. The goldens under fixtures/deliver-golden were written by the code BEFORE C2 (the
// C1 + crew#2032 head) and are compared here as bytes. Only the node path the Azure DevOps arm bakes in (the running
// node, `process.execPath`) is machine-specific, so it is replaced by a placeholder on both sides.
//
// Regenerate only on purpose, when a change to a non-GitLab script is intended: UPDATE_DELIVER_GOLDEN=1.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { deliverGateInstructions, deliverPrScript, type DeliverScriptOptions } from '../src/core/deliver.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'deliver-golden');
const RUN_ID = 'c2c2c2c2-0000-4000-8000-0000000c2c2c';
const NONCE = 'fedcba9876543210fedcba9876543210';
const GHES = [{ host: 'ghe.example.test', kind: 'github' as const }];

const CASES: Record<string, DeliverScriptOptions> = {
  'github-https': { originUrl: 'https://github.com/o/r.git' },
  'github-ssh-identity': { originUrl: 'git@github.com:o/r.git', deliverIdentity: 'octo-cat', deliverIdentitySource: 'repo' },
  'github-revision': { originUrl: 'https://github.com/o/r.git', revisesPr: { number: 4, headRef: 'feat/x', url: 'https://github.com/o/r/pull/4' } },
  'github-unread-origin': { originUrl: null },
  'ado-https': { originUrl: 'https://dev.azure.com/org/proj/_git/repo' },
  'ado-revision': { originUrl: 'https://dev.azure.com/org/proj/_git/repo', revisesPr: { number: 7, headRef: 'feat/y', url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7' } },
  'local-path': { originUrl: '/srv/git/r.git' },
  'other-host': { originUrl: 'git@git.example.test:team/r.git' },
  'ghes-declared': { originUrl: 'git@ghe.example.test:o/r.git', forgeHosts: GHES },
  'ghes-declared-revision': { originUrl: 'https://ghe.example.test/o/r.git', forgeHosts: GHES, revisesPr: { number: 9, headRef: 'feat/z', url: 'https://ghe.example.test/o/r/pull/9' } },
};

const normalise = (s: string): string => s.split(process.execPath).join('<NODE>');

describe('crew#2011 C2: every non-GitLab deliver script and card is byte-for-byte the pre-C2 golden', () => {
  for (const [name, opts] of Object.entries(CASES)) {
    it(name, () => {
      const full: DeliverScriptOptions = { runId: RUN_ID, nonce: NONCE, ...opts };
      const got = `${normalise(deliverPrScript('feat: golden', full))}\n----- card -----\n${normalise(deliverGateInstructions(full))}\n`;
      const file = join(DIR, `${name}.txt`);
      if (process.env['UPDATE_DELIVER_GOLDEN'] === '1') {
        mkdirSync(DIR, { recursive: true });
        writeFileSync(file, got);
      }
      expect(existsSync(file), `${file} missing: generate with UPDATE_DELIVER_GOLDEN=1 on the pre-change code`).toBe(true);
      expect(got).toBe(readFileSync(file, 'utf8'));
    });
  }
});
