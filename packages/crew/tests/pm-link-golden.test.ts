// crew#2011 P4 (DES-2011 §10): the PR title and body crew writes for the issues a run addresses, recorded on the code
// before P4 moved the Jira title key, the `Tracks:` line and the resolved `#N` into the profiles' `link`. Every
// title and body here must stay byte-identical after the move (and the issue references every intent names).

import { describe, expect, it } from 'vitest';

import { composeDeliverText, type DeliverTextFacts, issueRefs } from '../src/core/deliver-text.js';

type Refs = NonNullable<DeliverTextFacts['trackerRefs']>;

const INTENTS = [
  'Fix the export',
  'fixes #42',
  'PROJA-1 fix the export',
  'Fix the export for PROJA-1 and PROJB-2',
  'fixes #42 and refs #7, see owner/other#42',
  'Closes #42: the export drops rows',
  'fixes wicked-studio#214',
  `Fix ${'the very long export problem that keeps going '.repeat(4)}`,
  'Repository: r\nFix the export',
  'resolves owner/r#5 and #6; does not fix #9',
  '',
];

const REFS: Array<[string, Refs | undefined]> = [
  ['none', undefined],
  ['empty', []],
  ['jira one', [{ system: 'jira', ref: 'PROJA-1' }]],
  ['jira two', [{ system: 'jira', ref: 'PROJA-1' }, { system: 'jira', ref: 'PROJB-2', asked: 'jira:PROJB-2' }]],
  ['jira duplicate', [{ system: 'jira', ref: 'PROJA-1' }, { system: 'jira', ref: 'PROJA-1', asked: 'PROJA-1' }]],
  ['jira not a key', [{ system: 'jira', ref: 'proja-1' }, { system: 'jira', ref: 'PROJA-01' }, { system: 'jira', ref: 'PROJA-1 x' }]],
  ['github bare', [{ system: 'github', ref: 'owner/issues#42', asked: '#42' }]],
  ['github named', [{ system: 'github', ref: 'owner/other#42', asked: 'owner/other#42' }]],
  ['github both', [{ system: 'github', ref: 'owner/issues#42', asked: '#42' }, { system: 'github', ref: 'owner/other#42', asked: 'owner/other#42' }, { system: 'github', ref: 'owner/r#7', asked: '#7' }]],
  ['github unasked', [{ system: 'github', ref: 'owner/issues#42' }]],
  ['github odd ref', [{ system: 'github', ref: 'issues#42', asked: '#42' }, { system: 'github', ref: 'a/b/c#42', asked: '#42' }]],
  ['mixed', [{ system: 'jira', ref: 'PROJA-1' }, { system: 'github', ref: 'owner/issues#42', asked: '#42' }]],
  ['other systems', [{ system: 'gitlab', ref: 'grp/sub/app#3', asked: '#3' }, { system: 'ado', ref: 'AB#12', asked: 'AB#12' }, { system: 'gitlab', ref: 'KAN-1' }]],
];

function lines(): string[] {
  const out: string[] = [];
  for (const intent of INTENTS) {
    out.push(`issueRefs\t${JSON.stringify(intent)}\t${JSON.stringify(issueRefs(intent, 'r'))}`);
    for (const [label, trackerRefs] of REFS) {
      const f: DeliverTextFacts = { runId: 'r1', intent, workflowId: 'bug-fix', repoRef: 'r', runUrl: null, source: 'run', phases: [], checks: null, checksNote: null, verdicts: [], ...(trackerRefs !== undefined ? { trackerRefs } : {}) };
      const t = composeDeliverText(f);
      out.push(`${label}\t${JSON.stringify(intent)}\t${JSON.stringify(t)}`);
    }
  }
  return out;
}

describe('crew#2011 P4: the PR text for addressed issues is what it was before the move', () => {
  it('every title and body equals the golden recorded on the pre-change code', async () => {
    await expect(`${lines().join('\n')}\n`).toMatchFileSnapshot('./fixtures/pm/link-golden-3cb73ae6.txt');
  });

  it('the golden is not vacuous: a Jira key leads a title and rides a Tracks line; a resolved #N is named', () => {
    const all = lines();
    expect(all.some((l) => l.startsWith('jira two\t"Fix the export"') && l.includes('"title":"PROJA-1 PROJB-2 ') && l.includes('Tracks: PROJA-1, PROJB-2 (Jira)'))).toBe(true);
    expect(all.some((l) => l.startsWith('github bare\t"fixes #42"') && l.includes('Fixes owner/issues#42'))).toBe(true);
    expect(all.some((l) => l.startsWith('none\t"fixes #42"') && l.includes('Fixes #42'))).toBe(true);
  });
});
