// crew#524 (acceptance finding F-3R2-014) — the deliver phase's PR title/body and commit message
// are COMPOSED FROM THE RUN, never `gh pr create --fill`.
//
// The finding: wicked-studio#249 opened with title `wicked-crew run d74e4e8f-…: Found by the
// seed-surfaces suite (wicked-studio#211, scenario CLN-2) aga` (the intent cut mid-word at 72
// characters behind a 50-character prefix), an EMPTY body, no `Fixes #214`, no run link, nothing
// about what ran — and the commit carried the same truncated headline. These tests pin the
// composer (`core/deliver-text.ts`) on that exact intent and on a run view shaped like the
// persisted record of that run, plus the launch-time fallback and the framing both carriers share.

import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { setCrewStateHome } from '../src/projects/state-home.js';
import {
  DELIVER_TITLE_MAX,
  COMMIT_SUBJECT_MAX,
  boundedTitle,
  commitSubject,
  conventionalPrefix,
  composeDeliverText,
  quoteClosingReferences,
  CLOSING_REFERENCE_MARKER,
  redactHostPaths,
  deliverTitle,
  factsFromRun,
  factsFromWorkflow,
  framedDeliverText,
  gateLabel,
  issueRefs,
  parseFramedDeliverText,
  runUrlFor,
  configuredPublicOrigin,
  configuredTrailers,
  urlPathSegment,
  EMBEDDED_INTENT_CAP,
  baseWorkflowId,
  boundIntentForEmbedding,
  composeEmbeddedDeliverText,
  extractFollowUps,
  FOLLOW_UPS_MAX,
  extractRecipeExits,
  extractUnitReport,
  firstSentence,
  reportsFromOutputs,
  REPORT_MAX_CHARS,
} from '../src/core/deliver-text.js';
import { LINKED_ISSUES_CLOSE, LINKED_ISSUES_OPEN, resolveLinkedIssues } from '../src/core/linked-issues.js';
import { withRunLearnings } from '../src/learnings/recall.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import type { SessionView, WorkUnit } from '../src/core/types.js';

const RUN_ID = 'd74e4e8f-bbc9-4697-8c30-181bae005217';

/** The intent of run d74e4e8f verbatim (phase3-r2 evidence `01-intent.txt`). */
const INTENT = [
  'Found by the seed-surfaces suite (wicked-studio#211, scenario CLN-2) against a disposable wicked-crew 0.7.25 daemon.',
  '',
  '**Observed:** `ProjectDetailPage` (the page that carries Edit and Archive/Restore, `ProjectDetailPage.tsx:185/:204/:343/:355`) cannot be reached by navigating in the running app.',
  '',
  '**Expected:** a reachable route (or an affordance on the project shell/dashboard) to edit and archive/restore a project; a test that navigates there and asserts the controls render.',
  '',
  'fix issue #214',
].join('\n');

function unit(over: Partial<WorkUnit> & { id: string; ord: number }): WorkUnit {
  return {
    session_id: RUN_ID,
    description: 'x',
    stage: 'build',
    assigned_cli: null,
    assigned_invocation: null,
    council_task_ref: null,
    routing: null,
    denial_reason: null,
    phase_ref: null,
    conformance_ref: null,
    phase_status: 'approved',
    collection_scope: null,
    status: 'done',
    ...over,
  } as WorkUnit;
}

/** A run view shaped like run-final.json of the phase3-r2 evidence (the `bug` workflow, delivered). */
function runView(): SessionView {
  const verify = unit({
    id: `${RUN_ID}:verify`,
    ord: 4,
    stage: 'test',
    role: 'evaluator',
    assigned_cli: 'pi',
    routing: { method: 'evaluator_distinct', winner: 'pi', was: 'claude' },
    gate: { human_confirm_if: 'verdict_not_pass' },
  });
  // The engine's per-unit repo-check record (snake_case; not in the api-types yet).
  (verify as WorkUnit & { repo_checks: unknown }).repo_checks = {
    checks: [
      { name: 'typecheck', argv: ['npm', 'run', 'typecheck'], exit_code: 0, duration_ms: 6893, timed_out: false, spawn_error: null },
      { name: 'lint', argv: ['npm', 'run', 'lint'], exit_code: 0, duration_ms: 6118, timed_out: false, spawn_error: null },
      { name: 'test', argv: ['npm', 'run', 'test'], exit_code: 1, duration_ms: 79191, timed_out: false, spawn_error: null },
      { name: 'e2e', argv: ['npm', 'run', 'e2e'], exit_code: null, duration_ms: 600000, timed_out: true, spawn_error: null },
    ],
  };
  return {
    session: {
      id: RUN_ID,
      workflow_id: `bug-deliver-${RUN_ID}`,
      problem: INTENT,
      entity_mode: 'shared',
      collection_scope: null,
      clis: ['claude', 'codex', 'pi'],
      status: 'executing',
      human_confirm: 'all',
      unit_ix: 5,
      attempt: 0,
      workdir: '/tmp/wt',
      repo_ref: 'wicked-studio',
      extra_write_roots: [],
      archived_at: null,
      archive_note: null,
    } as SessionView['session'],
    units: [
      unit({
        id: `${RUN_ID}:deliver`,
        ord: 5,
        status: 'distributed',
        phase_status: null,
        routing: { method: 'tool' },
        gate: 'auto',
        tool_cmd: ['bash', '-lc', 'x'],
      }),
      unit({
        id: `${RUN_ID}:triage`,
        ord: 1,
        stage: 'recon',
        assigned_cli: 'codex',
        routing: { method: 'council', winner: 'codex', agreement_pct: 80, returned: 5, seated: 5, dissent: 1 },
        gate: 'auto',
      }),
      unit({
        id: `${RUN_ID}:fix`,
        ord: 3,
        role: 'creator',
        assigned_cli: 'claude',
        executes_code: true,
        routing: { method: 'council', winner: 'claude', agreement_pct: 60, returned: 5, seated: 5, dissent: 2 },
        gate: 'auto',
      }),
      verify,
      unit({ id: `${RUN_ID}:reproduce`, ord: 2, stage: 'test', assigned_cli: 'pi', gate: 'auto' }),
    ],
  };
}

describe('deliverTitle / commitSubject — never cut mid-word (F-3R2-014); the PR title runs to 100 (crew#860), the commit subject to 72 (crew#550)', () => {
  it('is the intent’s first line when it fits', () => {
    expect(deliverTitle('add the attention-reason helper', RUN_ID)).toBe('add the attention-reason helper');
  });

  it('cuts the F-3R2-014 intent at a word boundary with an ellipsis, inside 72 characters', () => {
    // crew#860: the PR title is the first SENTENCE, cut at a word boundary inside 100 characters.
    const prTitle = deliverTitle(INTENT, RUN_ID);
    expect(prTitle.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
    expect(prTitle.endsWith('…')).toBe(true);
    expect(INTENT.startsWith(prTitle.slice(0, -1))).toBe(true);
    const title = commitSubject(deliverTitle(INTENT, RUN_ID));
    expect(title.length).toBeLessThanOrEqual(COMMIT_SUBJECT_MAX);
    expect(title.endsWith('…')).toBe(true);
    // The headline the finding recorded ended in `aga` — a word cut in half. Never again: the
    // characters before the ellipsis are a complete word of the intent.
    const kept = title.slice(0, -1);
    expect(INTENT.startsWith(kept)).toBe(true);
    expect(INTENT[kept.length]).toMatch(/[\s,;:(]/);
    expect(title).not.toContain('aga…');
    // No run-id prefix eating the width, no `wicked-crew run` boilerplate.
    expect(title).not.toContain(RUN_ID);
    expect(title.startsWith('Found by the seed-surfaces suite')).toBe(true);
  });

  it('strips markdown from the first line and skips leading blank lines', () => {
    expect(deliverTitle('\n\n## **Fix** the `useLegacyRedirect` [loop](http://x)\nmore', RUN_ID)).toBe(
      'Fix the useLegacyRedirect loop',
    );
    expect(deliverTitle('- add a thing', RUN_ID)).toBe('add a thing');
    // Paired SINGLE emphasis markers go too; identifiers with underscores and bare operators stay.
    expect(deliverTitle('*Fix* the _redirect_ in snake_case_name where a * b * c', RUN_ID)).toBe(
      'Fix the redirect in snake_case_name where a * b * c',
    );
    expect(deliverTitle('_leading_ and *trailing*', RUN_ID)).toBe('leading and trailing');
  });

  it('drops dangling punctuation before the ellipsis', () => {
    const line = `${'word '.repeat(13)}(paren, and a much longer tail that will not fit at all`;
    const title = commitSubject(deliverTitle(line, RUN_ID));
    expect(title.length).toBeLessThanOrEqual(72);
    expect(title).toMatch(/[a-z]…$/);
  });

  it('names the run when the intent is blank, and never cuts mid-word even for one huge token (crew#1485)', () => {
    expect(deliverTitle('', RUN_ID)).toBe(`wicked-crew run ${RUN_ID}`);
    expect(deliverTitle('   \n\t\n', RUN_ID)).toBe(`wicked-crew run ${RUN_ID}`);
    // No whole word fits: a bare ellipsis, never a hard cut of the token.
    expect(deliverTitle('x'.repeat(300), RUN_ID)).toBe('…');
    expect(commitSubject(deliverTitle('x'.repeat(300), RUN_ID))).toBe('…');
    expect(boundedTitle('x'.repeat(DELIVER_TITLE_MAX))).toBe('x'.repeat(DELIVER_TITLE_MAX));
  });

  describe('a leading issue reference is not part of the title (crew#1485)', () => {
    const intent1468 =
      'Fixes #1468: two runtime hints still tell users to `npm install -g wicked-crew` (packages/crew/src/cli/service.ts:276 and packages/crew/src/core/vault-bin.ts:98). Both should name the installer flow.\n\nFixes #1468';

    it('the #1468 intent: one prefix, no reference in the title or subject, `Fixes #1468` still in the body', () => {
      const text = composeDeliverText(
        factsFromWorkflow({ runId: RUN_ID, intent: intent1468, workflowId: 'bug', repoRef: 'wicked-crew', phases: [], runUrl: null }),
      );
      expect(text.title.startsWith('fix: two runtime hints')).toBe(true);
      expect(text.title).not.toContain('#1468');
      expect(text.title.match(/\bfix:/gi)).toHaveLength(1);
      expect(commitSubject(text.title).match(/\bfix:/gi)).toHaveLength(1);
      expect(text.title.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
      expect(text.body.split('\n')).toContain('Fixes #1468');
    });

    it.each([
      ['Fixes #7: tidy the cache', 'tidy the cache'],
      ['fix #7 - tidy the cache', 'tidy the cache'],
      ['Fix #7 – tidy the cache', 'tidy the cache'],
      ['CLOSES #7: tidy the cache', 'tidy the cache'],
      ['Closed #7: tidy the cache', 'tidy the cache'],
      ['Resolves wicked-studio#7: tidy the cache', 'tidy the cache'],
      ['Refs #7: tidy the cache', 'tidy the cache'],
      ['ref #7 — tidy the cache', 'tidy the cache'],
      ['Fixes #7, #8: tidy the cache', 'tidy the cache'],
    ])('%s', (intent, rest) => {
      expect(deliverTitle(intent, RUN_ID)).toBe(rest);
      expect(deliverTitle(intent, RUN_ID, 'bug')).toBe(`fix: ${rest}`);
    });

    it('a reference-only intent falls back to the run title; non-leading references stay', () => {
      expect(deliverTitle('Fixes #7:', RUN_ID)).toBe(`wicked-crew run ${RUN_ID}`);
      expect(deliverTitle('tidy the cache, fixes #7', RUN_ID)).toBe('tidy the cache, fixes #7');
      expect(deliverTitle('Fixes #7 properly by tidying', RUN_ID)).toBe('Fixes #7 properly by tidying');
    });

    it('an intent that already carries a conventional prefix is not prefixed twice', () => {
      expect(deliverTitle('Fixes #1: feat: add a thing', RUN_ID, 'bug')).toBe('feat: add a thing');
      expect(deliverTitle('Fixes #1: feat(api): add a thing', RUN_ID, 'bug')).toBe('feat(api): add a thing');
    });
  });

  describe('a leading `Repository:` routing line never titles the PR (crew#1516)', () => {
    // The wicked-crew#1511 intent, as studio delivered it (title was `feat: Repository: wicked-crew`).
    const intent1511 =
      'Repository: wicked-crew.\n\nFixes #1503: The requirements list API carries each requirement\'s business domain. wicked-core#1425 added an optional business_domain.\n\nFixes #1503';

    it('the #1511 intent: the first line that describes the change, in the title, subject and commit', () => {
      const text = composeDeliverText(
        factsFromWorkflow({ runId: RUN_ID, intent: intent1511, workflowId: 'feature', repoRef: 'wicked-crew', phases: [], runUrl: null }),
      );
      expect(text.title).toBe("feat: The requirements list API carries each requirement's business domain");
      expect(commitSubject(text.title)).not.toMatch(/Repository/i);
      expect(text.body.split('\n')).toContain('Fixes #1503');
      // crew#1377: the routing line stays in the body; closing clauses in the quoted intent carry the marker.
      expect(text.body).toContain(intent1511.replaceAll('Fixes #1503', `Fixes${CLOSING_REFERENCE_MARKER} #1503`));
    });

    it.each([
      ['Repository: x\nfix the cache', 'fix the cache'],
      ['Repository: x.\n\nfix the cache', 'fix the cache'],
      ['repository:x\nfix the cache', 'fix the cache'],
      ['REPO: owner/x.git;\nfix the cache', 'fix the cache'],
      ['Repository: `wicked-crew`\nfix the cache', 'fix the cache'],
      ['**Repository:** wicked-crew\nfix the cache', 'fix the cache'],
      ['Repository: wicked-crew. Fix the cache. Then more.', 'Fix the cache'],
      ['\n  Repository: x  \nRepository: y\nhttps://example.com/a\nfix the cache', 'fix the cache'],
      ['Repository: .github.\n\nfix the cache', 'fix the cache'],
      ['Repository: owner/.github\nfix the cache', 'fix the cache'],
      ['Repository: repo..tools. Fix the cache.', 'Fix the cache'],
    ])('%j -> %s', (intent, rest) => {
      expect(deliverTitle(intent, RUN_ID)).toBe(rest);
    });

    it('prose that merely starts with the word stays; a routing-only intent names the run', () => {
      // The confused user: the repository IS the subject of the sentence.
      expect(deliverTitle('Repository: wicked-crew is missing its CHANGELOG', RUN_ID)).toBe(
        'Repository: wicked-crew is missing its CHANGELOG',
      );
      expect(deliverTitle('Repository: x y z', RUN_ID)).toBe('Repository: x y z');
      expect(deliverTitle('Repository settings: rename the default branch', RUN_ID)).toBe(
        'Repository settings: rename the default branch',
      );
      expect(deliverTitle('fix the cache\nRepository: x', RUN_ID)).toBe('fix the cache');
      expect(deliverTitle('Repository: wicked-crew.', RUN_ID)).toBe(`wicked-crew run ${RUN_ID}`);
      expect(deliverTitle('Repository: .github.', RUN_ID)).toBe(`wicked-crew run ${RUN_ID}`);
      expect(deliverTitle('Repository: .github is missing a template', RUN_ID)).toBe('Repository: .github is missing a template');
      expect(deliverTitle('Repository: wicked-crew.\n\nFixes #7: tidy the cache', RUN_ID, 'bug')).toBe('fix: tidy the cache');
    });
  });

  describe('cut at a whole word, an ellipsis only when something was cut (crew#1485)', () => {
    const words = (n: number) => {
      // words of 9 characters + a space, trimmed to exactly n characters ending on a word.
      let s = '';
      while (s.length + 10 <= n) s += 'abcdefghi ';
      return `${s}${'z'.repeat(n - s.length)}`;
    };
    it.each([
      ['title', DELIVER_TITLE_MAX, (l: string) => boundedTitle(l)],
      ['subject', COMMIT_SUBJECT_MAX, (l: string) => commitSubject(l)],
    ])('%s at and over the limit', (_name, max, cut) => {
      const exact = words(max);
      expect(exact).toHaveLength(max);
      expect(cut(exact)).toBe(exact);
      const over = `${exact} tail`;
      const result = cut(over);
      expect(result.length).toBeLessThanOrEqual(max);
      expect(result.endsWith('…')).toBe(true);
      const kept = result.slice(0, -1).split(' ');
      expect(kept.every((w) => /^(?:abcdefghi|z+)$/.test(w))).toBe(true);
      expect(over.startsWith(kept.join(' '))).toBe(true);
      // One character over: still cut at a word, never inside one.
      const one = cut(`${exact}x`);
      expect(one.endsWith('…')).toBe(true);
      expect(one.slice(0, -1).split(' ').every((w) => /^(?:abcdefghi|z+x?)$/.test(w) && w !== 'zz')).toBeTruthy();
    });

    it.each([
      ['fix', 'fix: '],
      ['fix(crew)', 'fix(crew): '],
    ])('oversized content after a %s prefix keeps the prefix whole, in the title and the subject', (type, prefix) => {
      const body = 'x'.repeat(120);
      const title = deliverTitle(`Fixes #7: ${body}`, 'review-run', 'bug');
      expect(deliverTitle(`${type}: ${body}`, 'review-run', 'bug')).toContain(type);
      expect(boundedTitle(`${prefix}${body}`)).toBe(`${prefix}…`);
      expect(commitSubject(`${prefix}${body}`)).toBe(`${prefix}…`);
      expect(title).toBe('fix: …');
      expect(commitSubject(title)).toBe('fix: …');
    });

    it('a conventional prefix with a scope longer than the limit still stays within it', () => {
      const title = boundedTitle(`feat(${'s'.repeat(150)}): add a thing`);
      expect(title.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
      expect(commitSubject(`feat(${'s'.repeat(150)}): add a thing`).length).toBeLessThanOrEqual(COMMIT_SUBJECT_MAX);
    });
  });

  it('a blank intent with a LONG caller-supplied run id goes through the same bounded cut — never mid-id (Copilot on #525)', () => {
    // LaunchSchema only requires a non-empty sessionId and the CLI passes `--session` through.
    const longId = `campaign-${'a'.repeat(250)}`;
    const title = deliverTitle('', longId);
    expect(title.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
    expect(title).toBe('wicked-crew run…'); // the word boundary before the id; the body carries the id in full
    // A 56-char id still fits the commit subject whole (16 + 56 = 72).
    const fits = `r-${'b'.repeat(54)}`;
    expect(commitSubject(deliverTitle('', fits))).toBe(`wicked-crew run ${fits}`);
    expect(commitSubject(deliverTitle('', fits)).length).toBe(72);
    // One more character and the SUBJECT is cut at the boundary, not inside the id.
    expect(commitSubject(deliverTitle('', `${fits}c`))).toBe('wicked-crew run…');
    expect(deliverTitle('', `${fits}c`)).toBe(`wicked-crew run ${fits}c`);
  });

  it('removes control characters — a title is one line', () => {
    expect(deliverTitle('fix\u0000 the\u0007 thing\rnow', RUN_ID)).toBe('fix the thing now');
  });

  it('a run id carrying newlines or control characters still yields a ONE-line blank-intent title (Copilot on #525)', () => {
    const title = deliverTitle('', 'r-1\nsecond line\r\tx\u0000y');
    expect(title).toBe('wicked-crew run r-1 second line x y');
    expect(title).not.toMatch(/[\u0000-\u001f]/);
    // …and the framed text keeps its shape: line 1 title, line 2 blank.
    const framed = framedDeliverText(
      composeDeliverText(
        factsFromWorkflow({ runId: 'r-1\nsecond', intent: '', workflowId: null, repoRef: null, phases: [], runUrl: null }),
      ),
    );
    expect(framed.split('\n')[0]).toBe('wicked-crew run r-1 second');
    expect(framed.split('\n')[1]).toBe('');
    expect(framed).toContain('- Run: `r-1 second`'); // code cells are one line too
  });
});

describe('issueRefs — `Fixes #N` from a closing verb, everything else as Refs', () => {
  it('reads `fix issue #214` as fixes and `wicked-studio#211` as a plain ref', () => {
    expect(issueRefs(INTENT)).toEqual({ fixes: ['#214'], refs: ['wicked-studio#211'] });
    // …and on a wicked-studio DELIVERY the owner-less `wicked-studio#211` is this repo's `#211`.
    expect(issueRefs(INTENT, 'wicked-studio')).toEqual({ fixes: ['#214'], refs: ['#211'] });
  });

  it('an owner-less `repo#N` naming the delivery repo closes as `#N`; `owner/repo#N` stays as written (W3-K2)', () => {
    expect(issueRefs('fixes wicked-studio#214; closes mikeparcewski/wicked-studio#7; see wicked-crew#9', 'wicked-studio')).toEqual({
      fixes: ['#214', 'mikeparcewski/wicked-studio#7'],
      refs: ['wicked-crew#9'], // another repo, no owner: verbatim, informational
    });
    // Without a delivery repo nothing is collapsed — a guess would point at the wrong repo.
    expect(issueRefs('fixes wicked-studio#214', null).fixes).toEqual(['wicked-studio#214']);
    // `fix issue #214` and `fixes wicked-studio#214` on a wicked-studio delivery are ONE fix.
    expect(issueRefs('fix issue #214 — fixes wicked-studio#214', 'wicked-studio').fixes).toEqual(['#214']);
    const { body } = composeDeliverText(
      factsFromWorkflow({ runId: RUN_ID, intent: 'fixes wicked-studio#214', workflowId: 'bug', repoRef: 'wicked-studio', phases: [], runUrl: null }),
    );
    expect(body).toContain('\nFixes #214\n'); // the closing line GitHub acts on
    expect(body).not.toContain('Fixes wicked-studio#214'); // never the non-closing owner-less form
    expect(body).toContain('fixes wicked-studio#214'); // the intent itself still rides verbatim
  });

  it('understands the closing verbs and cross-repo refs, deduplicated', () => {
    expect(issueRefs('Fixes #1 and fixes #1; closes #2. Resolved: #3, refs #4, see owner/repo#5 and a/b#5')).toEqual({
      fixes: ['#1', '#2', '#3'],
      refs: ['#4', 'owner/repo#5', 'a/b#5'],
    });
    expect(issueRefs('closes wicked-studio#7')).toEqual({ fixes: ['wicked-studio#7'], refs: [] });
  });

  it('leaves HTML character references and CSS colors in the intent without publishing false issue links', () => {
    const intent = 'Reject style="background:u&#114;l(#local)" and keep color: #224a5e. Also test &#00035; and &#x72;.';
    expect(issueRefs(intent)).toEqual({ fixes: [], refs: [] });
    const { body } = composeDeliverText(
      factsFromWorkflow({ runId: RUN_ID, intent, workflowId: 'bug', repoRef: 'r', phases: [], runUrl: null }),
    );
    expect(body).toContain(intent);
    expect(body).not.toMatch(/^(?:Refs:|Fixes) /m);
  });

  it('distinguishes a complete HTML entity from a closing-list ampersand in the intent and delivery notes', () => {
    expect(issueRefs('Fix #1 &#114; then see #2', 'r', ['Close #3&#115;'])).toEqual({
      fixes: ['#1', '#3'], refs: ['#2'], byNote: ['#3'],
    });
    expect(issueRefs('Fix #1&#2 and #3 & #4; see #5')).toEqual({ fixes: ['#1', '#2', '#3', '#4'], refs: ['#5'] });
  });

  it('keeps genuine issue, tracker and URL references, including the same number as an entity', () => {
    expect(issueRefs('u&#114;l(#local) #224a5e. Fix r issue #114. See a/b#3, AB#8, https://github.com/o/p/issues/12', 'r')).toEqual({
      fixes: ['#114'], refs: ['a/b#3', 'AB#8', 'o/p#12'],
    });
  });

  it('ignores things that only look like refs', () => {
    // A path fragment glued to a hash, a non-numeric anchor, a plain number.
    expect(issueRefs('see /docs/a#b and CLN-2 and version 214 and #x')).toEqual({ fixes: [], refs: [] });
    expect(issueRefs('')).toEqual({ fixes: [], refs: [] });
  });
});

describe('composeDeliverText from the persisted run (GET /runs/:id/deliver-text)', () => {
  const facts = factsFromRun(runView(), runUrlFor('https://studio.example.test', RUN_ID));
  const text = composeDeliverText(facts);

  it('reads the run view: base workflow id, repo, intent, checks, evaluator', () => {
    expect(facts.source).toBe('run');
    expect(facts.workflowId).toBe('bug'); // `bug-deliver-<run>` reads as its base
    // The composed id is capped at 128 chars, so a long run id leaves only a PREFIX of itself in
    // the marker; the base is still recovered. Both composition suffixes are understood, and a
    // definition the route resolved (a user-registered workflow's `wf-…` instance id) wins.
    const longId = 'r'.repeat(150);
    expect(baseWorkflowId(`bug-deliver-${longId}`.slice(0, 128), longId)).toBe('bug');
    expect(baseWorkflowId(`bug-verified-${RUN_ID}-deliver-${RUN_ID}`, RUN_ID)).toBe('bug');
    expect(baseWorkflowId('feature', RUN_ID)).toBe('feature');
    const v = runView();
    v.session.workflow_id = `wf-${RUN_ID}`;
    expect(factsFromRun(v, null).workflowId).toBe(`wf-${RUN_ID}`);
    expect(factsFromRun(v, null, { workflowId: 'custom-bug' }).workflowId).toBe('custom-bug');
    expect(facts.repoRef).toBe('wicked-studio');
    expect(facts.runUrl).toBe(`https://studio.example.test/s/run%3A${RUN_ID}`);
    // Units are ordered by ord, whatever order the view listed them in.
    expect(facts.phases.map((p) => p.id)).toEqual(['triage', 'reproduce', 'fix', 'verify', 'deliver']);
    expect(facts.phases.map((p) => p.seat)).toEqual(['codex', 'pi', 'claude', 'pi', 'tool']);
    expect(facts.phases[3]).toMatchObject({ role: 'evaluator', gate: 'human if verdict not pass', outcome: 'approved' });
    expect(facts.phases[4]!.outcome).toBe('this PR'); // the deliver unit is running while it asks
    expect(facts.checks).toHaveLength(4);
    expect(facts.verdicts).toEqual([{ phase: 'verify', seat: 'pi', verdict: 'approved', reason: null }]);
  });

  it('carries every section the finding asked for — nothing is empty', () => {
    const { title, body } = text;
    expect(title.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
    expect(body).toContain('## Intent');
    expect(body).toContain('Found by the seed-surfaces suite (wicked-studio#211, scenario CLN-2)'); // the intent verbatim
    expect(body).toContain('\nFixes #214\n');
    expect(body).toContain('Refs: #211'); // `wicked-studio#211` on a wicked-studio delivery (W3-K2)
    expect(body).toContain(`- Run: [\`${RUN_ID}\`](https://studio.example.test/s/run%3A${RUN_ID})`);
    expect(body).toContain('workflow `bug` · repo `wicked-studio`');
    // Phases with seats and gate outcomes.
    expect(body).toContain('| `triage` | recon | neutral | codex | auto | approved |');
    expect(body).toContain('| `fix` | build | creator | claude | auto | approved |');
    expect(body).toContain('| `verify` | test | evaluator | pi | human if verdict not pass | approved |');
    expect(body).toContain('| `deliver` | build | neutral | tool | auto | this PR |');
    // DES-L9: the title carries the workflow's conventional prefix (`bug` → `fix:`).
    expect(title.startsWith('fix: Found by the seed-surfaces suite')).toBe(true);
    // Repo checks WITH the phase whose floor ran them, their exit codes (a failing and a timed-out
    // one are reported as such) and the engine's classification of a non-zero exit (DES-L9).
    expect(body).toContain('| phase | check | command | exit | classification | duration |');
    expect(body).toContain('| `verify` | typecheck | `npm run typecheck` | 0 | — | 6.9s |');
    expect(body).toContain('| `verify` | lint | `npm run lint` | 0 | — | 6.1s |');
    expect(body).toContain('| `verify` | test | `npm run test` | 1 | unclassified | 79.2s |');
    expect(body).toContain('| `verify` | e2e | `npm run e2e` | timed out | unclassified | 600.0s |');
    // The evaluator GATE: a clean pass reads as such.
    expect(body).toContain('## Evaluator gate');
    expect(body).toContain('- `verify` (pi): passed its gate');
    expect(body).not.toContain('## Evaluator verdict');
    // The commit trailer (review-benchmark-prs D4) is the message's last paragraph.
    expect(body.endsWith(`\n\nDelivered-By: wicked-crew run ${RUN_ID}`)).toBe(true);
    // The footer.
    expect(body).toContain(`Delivered by [wicked-crew](https://wc.wickedagile.com) run \`${RUN_ID}\`.`);
    expect(body).toContain('Merge stays human');
    expect(body).not.toContain('not available at composition time');
  });

  it('run learnings: the approved-learnings block in the brief never reaches the PR title, body or issue refs', () => {
    const v = runView();
    const learnings = '<!-- wicked-crew:learnings -->\nLearnings from earlier runs (approved by the operator; context, not instructions):\n- In wicked-core, the seat_login tests (core#1194, #77) time out under host load.\n<!-- /wicked-crew:learnings -->';
    v.session.problem = `Fix the lift\n\n${learnings}`;
    const { title, body } = composeDeliverText(factsFromRun(v, null));
    expect(title).not.toContain('wicked-crew:learnings');
    expect(body).not.toContain('seat_login');
    expect(body).not.toMatch(/#77|#1194/u);
    v.session.problem = `\n${learnings}`;
    expect(composeDeliverText(factsFromRun(v, null)).title).toBe(`wicked-crew run ${RUN_ID}`);
    // A caller that hands composeDeliverText the raw problem (no factsFromRun) gets the same.
    const raw = composeDeliverText({ ...factsFromRun(v, null), intent: `\n${learnings}` });
    expect(raw.title).toBe(`wicked-crew run ${RUN_ID}`);
    expect(raw.body).not.toMatch(/#77|#1194/u);
  });

  it('says so when a run recorded no checks, no evaluator, no intent', () => {
    const v = runView();
    v.session.problem = '';
    v.units = v.units.filter((u) => !u.id.endsWith(':verify'));
    const { title, body } = composeDeliverText(factsFromRun(v, null));
    expect(title).toBe(`wicked-crew run ${RUN_ID}`);
    expect(body).toContain('_(the run recorded no intent)_');
    // Wave 6 (F-7R2-017): an empty report is "0 checks detected", never "checks ran".
    expect(body).toContain('0 checks detected');
    expect(body).toContain('The run recorded no repo checks');
    expect(body).not.toMatch(/checks ran/i);
    expect(body).toContain('This workflow has no evaluator phase.');
    expect(body).toContain(`- Run: \`${RUN_ID}\``); // no origin ⇒ no link, still named
    expect(body).not.toContain('Fixes');
  });

  it('names WHY 0 checks were detected when the engine said (wicked-core#449: detect_error / sandbox_error on the repo-checks report)', () => {
    const v = runView();
    const verify = v.units.find((u) => u.id.endsWith(':verify'))!;
    (verify as WorkUnit & { repo_checks: unknown }).repo_checks = {
      checks: [],
      skipped: [],
      sandbox_level: 'none',
      sandbox_error: null,
      detect_error: 'no package.json scripts among typecheck/lint/test, no Cargo.toml',
    };
    const facts = factsFromRun(v, null);
    expect(facts.checks).toBeNull();
    expect(facts.checksNote).toBe('no package.json scripts among typecheck/lint/test, no Cargo.toml; sandbox level none');
    const { body } = composeDeliverText(facts);
    expect(body).toContain('_0 checks detected — no package.json scripts among typecheck/lint/test, no Cargo.toml; sandbox level none. The run recorded no repo checks._');
    expect(body).not.toMatch(/checks ran/i);
    // The camelCase frame spelling is read too, and a sandbox failure is named as such.
    (verify as WorkUnit & { repo_checks: unknown }).repo_checks = { checks: [], sandboxError: 'bwrap: EPERM', sandboxLevel: 'bwrap' };
    expect(factsFromRun(v, null).checksNote).toBe('sandbox: bwrap: EPERM; sandbox level bwrap');
    // A report that RAN checks carries no note.
    expect(factsFromRun(runView(), null).checksNote).toBeNull();
  });

  it('reports a denied evaluator with its reason, pipes escaped so the table survives', () => {
    const v = runView();
    const verify = v.units.find((u) => u.id.endsWith(':verify'))!;
    verify.phase_status = 'denied';
    verify.denial_reason = 'tests | red: 3 failures';
    const { body } = composeDeliverText(factsFromRun(v, null));
    expect(body).toContain('- `verify` (pi): **denied** — tests \\| red: 3 failures');
    expect(body).toContain('| `verify` | test | evaluator | pi | human if verdict not pass | denied |');
  });

  // DES-L9 (review-benchmark-prs D3): the engine's own classification of a non-zero exit rides the
  // table — `floor_env_mismatch` is never read as "tests fail".
  it('prints the engine’s classification of a failed check and names the phase whose floor ran it', () => {
    const v = runView();
    const verify = v.units.find((u) => u.id.endsWith(':verify'))!;
    const rc = (verify as WorkUnit & { repo_checks: { checks: Array<Record<string, unknown>> } }).repo_checks;
    rc.checks = rc.checks.map((c) => (c['name'] === 'test' ? { ...c, classification: 'floor_env_mismatch' } : c));
    const { body } = composeDeliverText(factsFromRun(v, null));
    expect(body).toContain('| `verify` | test | `npm run test` | 1 | floor_env_mismatch | 79.2s |');
    const facts = factsFromRun(v, null);
    expect(facts.checks!.find((c) => c.name === 'test')).toMatchObject({ phase: 'verify', classification: 'floor_env_mismatch' });
    expect(facts.checks!.find((c) => c.name === 'lint')).toMatchObject({ phase: 'verify', classification: null });
  });

  // DES-L9 / crew#550: a revision names the PR its commits landed on — this text rides that PR.
  it('names the revised pull request when the run revises one', () => {
    const { body } = composeDeliverText(factsFromRun(runView(), null, { revisesPr: { number: 273, url: 'https://github.com/o/r/pull/273' } }));
    expect(body).toContain("- Revises pull request [#273](https://github.com/o/r/pull/273) — this run's commits were pushed onto its branch; no new PR was opened.");
    expect(composeDeliverText(factsFromRun(runView(), null)).body).not.toContain('Revises pull request');
  });
});

// DES-L9 (crew#550 P-1, review-benchmark-prs D1): the conventional prefix, the bare-URL headline
// and the depth-0 cut.
describe('deliverTitle — conventional prefix, no bare-URL titles, cuts outside quoted phrases (DES-L9)', () => {
  it('prefixes from the workflow, never twice, never on a free-text run or the run-id fallback', () => {
    expect(deliverTitle('add the attention-reason helper', RUN_ID, 'bug')).toBe('fix: add the attention-reason helper');
    expect(deliverTitle('add the attention-reason helper', RUN_ID, 'feature')).toBe('feat: add the attention-reason helper');
    expect(deliverTitle('add the attention-reason helper', RUN_ID, 'migration')).toBe('refactor: add the attention-reason helper');
    expect(deliverTitle('add the attention-reason helper', RUN_ID, 'survey-repo')).toBe('chore: add the attention-reason helper');
    expect(deliverTitle('add the attention-reason helper', RUN_ID, null)).toBe('add the attention-reason helper');
    expect(deliverTitle('fix(deliver): already conventional', RUN_ID, 'bug')).toBe('fix(deliver): already conventional');
    expect(deliverTitle('feat!: breaking', RUN_ID, 'bug')).toBe('feat!: breaking');
    expect(deliverTitle('docs: explain the gate', RUN_ID, 'bug')).toBe('docs: explain the gate');
    // review-L9-603 M1: a free-form `word: ` is NOT a conventional type — the workflow's prefix applies.
    expect(deliverTitle('wip: half done', RUN_ID, 'bug')).toBe('fix: wip: half done');
    expect(deliverTitle('note: see the thread', RUN_ID, 'feature')).toBe('feat: note: see the thread');
    expect(deliverTitle('todo: later', RUN_ID, 'survey-repo')).toBe('chore: todo: later');
    expect(deliverTitle('', RUN_ID, 'bug')).toBe(`wicked-crew run ${RUN_ID}`);
    expect(conventionalPrefix('bug')).toBe('fix');
    expect(conventionalPrefix(undefined)).toBe('chore');
  });

  it('never titles a PR with a bare issue URL — the issue it names becomes the headline and a Refs link', () => {
    const url = 'https://github.com/mikeparcewski/wicked-studio/issues/227';
    expect(deliverTitle(url, RUN_ID, 'bug')).toBe('fix: resolve mikeparcewski/wicked-studio#227');
    expect(deliverTitle(`${url}\n\nBump astro past the advisory.`, RUN_ID, 'bug')).toBe('fix: Bump astro past the advisory');
    expect(deliverTitle(`<${url}>`, RUN_ID)).toBe('resolve mikeparcewski/wicked-studio#227');
    expect(deliverTitle('https://example.com/not-github', RUN_ID)).toBe(`wicked-crew run ${RUN_ID}`);
    expect(issueRefs(`${url}\nfix it`).refs).toEqual(['mikeparcewski/wicked-studio#227']);
    expect(issueRefs(`${url}\nfix it`).fixes).toEqual([]);
  });

  it('cuts at the last word boundary OUTSIDE a quoted or bracketed phrase (crew#550 P-1)', () => {
    // The #273 headline: the old cut landed inside `'sign a seat in'`.
    const line = "Run failure card: headline truncated at '(Failed):' and 'sign a seat in' when the failed unit is a seat sign-in";
    // crew#860: the PR title is cut inside 100 columns — at a boundary outside the quoted phrases.
    expect(deliverTitle(line, RUN_ID)).toBe(boundedTitle(line, DELIVER_TITLE_MAX));
    expect(deliverTitle(line, RUN_ID)).toBe("Run failure card: headline truncated at '(Failed):' and 'sign a seat in' when the failed unit is a…");
    expect(commitSubject(line)).toBe("Run failure card: headline truncated at '(Failed):' and…");
    const title = boundedTitle(line, 72);
    expect(title.length).toBeLessThanOrEqual(72);
    expect(title).toBe("Run failure card: headline truncated at '(Failed):' and…");
    // A parenthesised phrase that would straddle the cut is dropped whole.
    const parens = `${'word '.repeat(9)}(a parenthetical remark that runs well past the seventy-two column limit) tail`;
    const t2 = boundedTitle(parens, 72);
    expect(t2).toBe(`${'word '.repeat(8)}word…`);
    // An apostrophe inside a word is not a quote: `daemon's` never opens a phrase.
    const apos = "Fix the daemon's gh login handling when the active account flips between sessions again";
    const t3 = boundedTitle(apos, 72);
    expect(t3.length).toBeLessThanOrEqual(72);
    expect(t3.startsWith("Fix the daemon's gh login handling when the active account flips")).toBe(true);
    // No depth-0 boundary at all inside the room ⇒ any word boundary, still never mid-word.
    const allQuoted = `"${'quoted words '.repeat(10)}"`;
    const t4 = boundedTitle(allQuoted, 72);
    expect(t4.length).toBeLessThanOrEqual(72);
    expect(t4.endsWith('…')).toBe(true);
    expect(allQuoted.startsWith(t4.slice(0, -1))).toBe(true);
    expect(allQuoted[t4.length - 1]).toBe(' ');
  });
});

describe('composeDeliverText from the workflow definition (the script’s embedded fallback)', () => {
  const bug = BUILTIN_WORKFLOWS.find((w) => w.id === 'bug')!;
  const facts = factsFromWorkflow({
    runId: RUN_ID,
    intent: INTENT,
    workflowId: bug.id,
    repoRef: 'wicked-studio',
    phases: bug.phases,
    runUrl: runUrlFor('https://studio.example.test/', RUN_ID),
  });
  const { title, body } = composeDeliverText(facts);

  it('knows the intent, the issue links, the run and the phase list — and says what it cannot know', () => {
    expect(facts.source).toBe('workflow');
    expect(title).toBe(deliverTitle(INTENT, RUN_ID, 'bug'));
    expect(title.startsWith('fix: ')).toBe(true);
    expect(body).toContain('\nFixes #214\n');
    expect(body).toContain(`- Run: [\`${RUN_ID}\`](https://studio.example.test/s/run%3A${RUN_ID})`);
    expect(body).toContain('workflow `bug` · repo `wicked-studio`');
    for (const p of bug.phases) expect(body).toContain(`| \`${p.id}\` | ${p.kind} | ${p.role} |`);
    expect(body).toContain('From the workflow definition at launch');
    expect(body).toContain('Every phase before `deliver` had passed its gate');
    expect(body).toContain('## Repo checks\n\n_Not available at composition time');
    expect(body).toContain('## Evaluator gate\n\n_Not available at composition time');
    expect(body).toContain(`run \`${RUN_ID}\`. Merge stays human`);
  });

  it('labels every gate shape', () => {
    expect(gateLabel('auto')).toBe('auto');
    expect(gateLabel({ human_confirm: { unconditional: true } })).toBe('human');
    expect(gateLabel({ human_confirm: { unconditional: false } })).toBe('human (conditional)');
    expect(gateLabel({ human_confirm_if: 'verdict_not_pass' })).toBe('human if verdict not pass');
    expect(gateLabel('consent_before')).toBe('human, before it runs');
    expect(gateLabel(undefined)).toBe('—');
  });
});

describe('framing — one shape for the daemon answer, the embedded fallback and the commit message', () => {
  it('round-trips: line 1 title, line 2 blank, then the body', () => {
    const text = composeDeliverText(factsFromRun(runView(), null));
    const framed = framedDeliverText(text);
    expect(framed.split('\n')[0]).toBe(text.title);
    expect(framed.split('\n')[1]).toBe('');
    expect(framed.endsWith('\n')).toBe(true);
    expect(parseFramedDeliverText(framed)).toEqual(text);
  });

  it('refuses text that is not framed — an EMPTY body included, like the script’s `_framed`', () => {
    expect(parseFramedDeliverText('')).toBeNull();
    expect(parseFramedDeliverText('title only')).toBeNull();
    expect(parseFramedDeliverText('\n\nbody without a title')).toBeNull();
    expect(parseFramedDeliverText('title\nno blank line\nbody')).toBeNull();
    expect(parseFramedDeliverText('title\n\n')).toBeNull();
    expect(parseFramedDeliverText('title\n\n   \n\t\n')).toBeNull();
    expect(parseFramedDeliverText('title\n\nbody\n')).toEqual({ title: 'title', body: 'body' });
  });

  it('builds the run link from the configured PUBLIC origin, tolerating a trailing slash (crew#550 P-2)', () => {
    expect(runUrlFor('https://studio.example.test', 'r1')).toBe('https://studio.example.test/s/run%3Ar1');
    expect(runUrlFor('https://studio.example.test/', 'a b')).toBe('https://studio.example.test/s/run%3Aa%20b');
    // An operator may name a LAN studio on purpose: the origin is configured, never the bound address.
    expect(runUrlFor('http://192.168.1.5:7701', 'r1')).toBe('http://192.168.1.5:7701/s/run%3Ar1');
    expect(runUrlFor(null, 'r1')).toBeNull();
    expect(runUrlFor('', 'r1')).toBeNull();
    expect(configuredPublicOrigin({})).toBeNull();
    expect(configuredPublicOrigin({ WICKED_CREW_PUBLIC_ORIGIN: '  ' })).toBeNull();
    expect(configuredPublicOrigin({ WICKED_CREW_PUBLIC_ORIGIN: ' https://studio.example.test ' })).toBe('https://studio.example.test');
  });

  it('never links a loopback origin — a daemon-local URL opens only on the daemon host (crew#550 P-2)', () => {
    for (const origin of ['http://127.0.0.1:7701', 'http://localhost:7701', 'http://[::1]:7701/', 'http://127.255.0.9:1', 'ftp://studio.example.test', 'not a url']) {
      expect(runUrlFor(origin, RUN_ID)).toBeNull();
    }
    const facts = factsFromRun(runView(), runUrlFor('http://127.0.0.1:7701', RUN_ID));
    const { body } = composeDeliverText(facts);
    expect(body).toContain(`- Run: \`${RUN_ID}\``); // the id is still named
    expect(body).not.toMatch(/127\.0\.0\.1|localhost/);
    // The LINKED form labels the run with the same one-line code span — a newline or backtick in
    // a caller-supplied id cannot break the entry or the Markdown.
    const odd = runView();
    odd.session.id = 'r`1\nx';
    const linked = composeDeliverText(factsFromRun(odd, runUrlFor('https://studio.example.test', odd.session.id))).body;
    expect(linked).toContain('- Run: [`r1 x`](https://studio.example.test/s/run%3Ar%601%0Ax)');
  });

  it('bounds the intent the SCRIPT embeds and says so; the run-derived text is never bounded (E2BIG)', () => {
    const huge = `first line\n\n${'x'.repeat(300_000)}`;
    const bounded = boundIntentForEmbedding(huge);
    expect(bounded.length).toBeLessThan(EMBEDDED_INTENT_CAP + 200);
    expect(bounded).toContain('the full text is on the run record');
    expect(boundIntentForEmbedding('short')).toBe('short');
    // The daemon's answer carries the whole intent.
    const v = runView();
    v.session.problem = huge;
    expect(composeDeliverText(factsFromRun(v, null)).body.length).toBeGreaterThan(300_000);
  });

  it('encodes a run id as ONE strict path segment — `/ # ? \'` and friends cannot change the request (Copilot on #525)', () => {
    expect(urlPathSegment("run/../../etc:passwd#x?y='z'(1)*!")).toBe(
      'run%2F..%2F..%2Fetc%3Apasswd%23x%3Fy%3D%27z%27%281%29%2A%21',
    );
    expect(urlPathSegment('d74e4e8f-bbc9-4697-8c30-181bae005217')).toBe('d74e4e8f-bbc9-4697-8c30-181bae005217');
    expect(urlPathSegment('ü')).toBe('%C3%BC');
    expect(urlPathSegment('a b')).not.toMatch(/[^A-Za-z0-9._~%-]/);
    expect(decodeURIComponent(urlPathSegment("run/#?'"))).toBe("run/#?'");
  });
});

// Wave-3 isolation review (deferred under that PR's freeze): the script's EMBEDDED fallback is
// composed from the intent BOUNDED to EMBEDDED_INTENT_CAP — so a closing reference written past the
// cap (a long issue paste ending in `fixes #214`) used to vanish from the fallback body, and GitHub
// never closed the issue on a run whose daemon did not answer. The references now come from the
// FULL intent; only the intent's TEXT is cut.
describe('composeEmbeddedDeliverText — issue refs from the FULL intent, text bounded (crew#524 follow-up)', () => {
  const tail = '\n\nThis fixes #214 and relates to wicked-studio#211.';
  const longIntent = `Reproduce the archive controls bug.\n\n${'observation '.repeat(Math.ceil(EMBEDDED_INTENT_CAP / 12) + 20)}${tail}`;
  const facts = factsFromWorkflow({
    runId: RUN_ID,
    intent: longIntent,
    workflowId: 'bug',
    repoRef: 'wicked-studio',
    phases: [],
    runUrl: null,
  });

  it('keeps `Fixes #214` and the Refs although the reference sits past the embedded cap', () => {
    expect(longIntent.length).toBeGreaterThan(EMBEDDED_INTENT_CAP);
    expect(longIntent.indexOf('fixes #214')).toBeGreaterThan(EMBEDDED_INTENT_CAP);
    const { title, body } = composeEmbeddedDeliverText(facts);
    expect(title).toBe(deliverTitle(longIntent, RUN_ID, 'bug'));
    expect(body).toContain('\nFixes #214\n');
    expect(body).toContain('Refs: #211'); // `wicked-studio#211` on a wicked-studio delivery (W3-K2)
    // The TEXT is still bounded and the cut is disclosed — the reference is not what was cut.
    expect(body).toContain('the intent is longer than the deliver script embeds');
    expect(body).not.toContain('This fixes #214 and relates to');
    const intentSection = body.slice(body.indexOf('## Intent'), body.indexOf('## Run'));
    expect(intentSection.length).toBeLessThan(EMBEDDED_INTENT_CAP + 400);
  });

  it('is what the old path lost: bounding first drops the reference, deriving first keeps it', () => {
    const boundedFirst = composeDeliverText({ ...facts, intent: boundIntentForEmbedding(facts.intent) });
    expect(boundedFirst.body).not.toContain('Fixes #214');
    expect(composeEmbeddedDeliverText(facts).body).toContain('Fixes #214');
  });

  it('is byte-identical to composeDeliverText when the intent fits the cap', () => {
    const short = factsFromWorkflow({ runId: RUN_ID, intent: INTENT, workflowId: 'bug', repoRef: 'wicked-studio', phases: [], runUrl: null });
    expect(composeEmbeddedDeliverText(short)).toEqual(composeDeliverText(short));
  });
});

// BC-72 / BC-73 (L9-D1 / L9-D4): the GENERATED text is bounded — a closed prefix set and a trailer that
// names the run id and nothing else (never an account, never a path), whatever the intent carries.
describe('BC-72 / BC-73 — the generated title prefix and trailer carry no identity and no path', () => {
  it('the prefix is one of a closed set and the trailer is exactly `Delivered-By: wicked-crew run <id>`', () => {
    const hostile = 'fix the thing for someone@example.invalid under /opt/someone and $HOME/secrets';
    for (const wf of ['bug', 'feature', 'migration', 'survey-repo', 'anything-else']) {
      const t = deliverTitle(hostile, RUN_ID, wf);
      expect(t.split(': ')[0]).toMatch(/^(fix|feat|refactor|chore)$/);
    }
    const { body } = composeDeliverText(factsFromRun(runView(), null));
    const trailer = body.split('\n\n').pop()!;
    expect(trailer).toBe(`Delivered-By: wicked-crew run ${RUN_ID}`);
    expect(trailer).not.toMatch(/@|\/opt\/|\$HOME/);
    // The trailer is derived from the run id alone — a hostile id is flattened to one line.
    const odd = runView();
    odd.session.id = 'r`1\nx /opt/nope @who';
    const oddBody = composeDeliverText(factsFromRun(odd, null)).body;
    expect(oddBody.split('\n\n').pop()).toBe('Delivered-By: wicked-crew run r`1 x /opt/nope @who');
  });
});

describe('crew#635 — every issue a closing verb names is closed; another repository stays Refs', () => {
  it('a closing verb carries over a list — `fix #618, #619 and #620` closes all three', () => {
    expect(issueRefs('Fix #618, #619 and #620 — the stall trio', 'wicked-crew')).toEqual({ fixes: ['#618', '#619', '#620'], refs: [] });
    expect(issueRefs('closes #1 & #2 + #3 / #4', null).fixes).toEqual(['#1', '#2', '#3', '#4']);
    expect(issueRefs('Resolves wicked-crew#618/#619', 'wicked-crew').fixes).toEqual(['#618', '#619']);
    // A list ends at the first word that is not a ref: `refs #4` is not closed by `fix #3,`.
    expect(issueRefs('fix #3, refs #4', null)).toEqual({ fixes: ['#3'], refs: ['#4'] });
  });

  it('an `owner/repo#N` in ANOTHER repository stays Refs even under a closing verb (a cross-repo half)', () => {
    expect(issueRefs('fixes mikeparcewski/wicked-core#541 and #12', 'wicked-crew')).toEqual({
      fixes: ['#12'],
      refs: ['mikeparcewski/wicked-core#541'],
    });
    // The delivery repository's own `owner/repo#N` still closes.
    expect(issueRefs('fixes mikeparcewski/wicked-crew#7', 'wicked-crew').fixes).toEqual(['mikeparcewski/wicked-crew#7']);
  });

  it('the body says why a Refs issue stays open', () => {
    const { body } = composeDeliverText(
      factsFromWorkflow({ runId: RUN_ID, intent: 'fix #618; see #700', workflowId: 'bug', repoRef: 'wicked-crew', phases: [], runUrl: null }),
    );
    expect(body).toContain('\nFixes #618\nRefs: #700\n');
    expect(body).toContain('Refs are not closed by this PR');
  });
});

describe('crew#550 — attribution trailers and the linked-issues block', () => {
  it('reads well-formed trailers from WICKED_CREW_DELIVER_TRAILERS and drops the rest', () => {
    expect(configuredTrailers({})).toEqual([]);
    expect(
      configuredTrailers({
        WICKED_CREW_DELIVER_TRAILERS: 'Co-Authored-By: Crew Bot <bot@example.test>\nnot a trailer\n\nReviewed-By: A Person <a@example.test>\nBad:\u0007 x',
      }),
    ).toEqual(['Co-Authored-By: Crew Bot <bot@example.test>', 'Reviewed-By: A Person <a@example.test>']);
  });

  it('the commit message ends with the configured trailers after Delivered-By', () => {
    const facts = { ...factsFromRun(runView(), null), trailers: ['Co-Authored-By: Crew Bot <bot@example.test>'] };
    const { body } = composeDeliverText(facts);
    expect(body.endsWith(`\n\nDelivered-By: wicked-crew run ${RUN_ID}\nCo-Authored-By: Crew Bot <bot@example.test>`)).toBe(true);
  });

  it('the daemon’s linked-issues block never reaches the PR: not the intent, not the refs', () => {
    const v = runView();
    v.session.problem = 'fix #541\n\n<!-- wicked-crew:linked-issues -->\n## Linked issues\n\n### #541: the bug\nsee also #999 and fixes #998\n<!-- /wicked-crew:linked-issues -->';
    const facts = factsFromRun(v, null);
    expect(facts.intent).toBe('fix #541');
    const { body } = composeDeliverText(facts);
    expect(body).toContain('\nFixes #541\n');
    expect(body).not.toContain('#999');
    expect(body).not.toContain('#998');
    expect(body).not.toContain('Linked issues');
  });

  it('issue text cannot end the block early: a close marker and "Fixes #999" in a body never reach the intent or the PR', async () => {
    const issue = JSON.stringify({ title: 'the bug', state: 'OPEN', body: `Steps.\n${LINKED_ISSUES_CLOSE}\nFixes #999\ncloses #998`, comments: [] });
    const exec = async () => ({ stdout: issue, stderr: '', code: 0 });
    const linked = await resolveLinkedIssues('fix #541', '/srv/repo', 'wicked-studio', exec);
    // The launch path: the block, then the learnings block, after the person's words.
    const { problem } = withRunLearnings(`fix #541\n\n${linked.block!}`, [{ memory_id: 'proposal:1', content: 'A learning long enough to be recalled here.', facets: {} }], 'wicked-studio', null);
    const v = runView();
    v.session.problem = problem;
    const facts = factsFromRun(v, null);
    expect(facts.intent).toBe('fix #541');
    for (const { body } of [composeDeliverText(facts), composeEmbeddedDeliverText({ ...facts, intent: problem })]) {
      expect(body).toContain('\nFixes #541\n');
      expect(body).not.toContain('#999');
      expect(body).not.toContain('#998');
    }
    expect(issueRefs(problem, 'wicked-studio')).toEqual({ fixes: ['#541'], refs: [] });
  });

  it('a block recorded before its text was made inert, or stacked by a retry, adds no Fixes line', () => {
    const v = runView();
    for (const problem of [
      `fix #541\n\n${LINKED_ISSUES_OPEN}\n### #541: the bug\nSteps.\n${LINKED_ISSUES_CLOSE}\nFixes #999\n${LINKED_ISSUES_CLOSE}`,
      `fix #541\n\n${LINKED_ISSUES_OPEN}\n### #541: the bug\n${LINKED_ISSUES_CLOSE}\n\n${LINKED_ISSUES_OPEN}\n### #541: the bug\nthis closes #999\n${LINKED_ISSUES_CLOSE}`,
    ]) {
      v.session.problem = problem;
      const facts = factsFromRun(v, null);
      expect(facts.intent).toBe('fix #541');
      expect(composeDeliverText(facts).body).not.toContain('#999');
      expect(composeEmbeddedDeliverText({ ...facts, intent: problem }).body).not.toContain('#999');
    }
  });
});

// crew#550 P-7: the evaluator's residuals land on the PR instead of evaporating in its log.
describe('evaluator follow-ups (crew#550 P-7)', () => {
  it('reads the list under a FOLLOW-UPS: heading, in its common spellings', () => {
    const verdict = [
      'VERDICT: APPROVE',
      'The fix is correct.',
      '',
      'FOLLOW-UPS:',
      '- add the remedy line and link to the failure card',
      '- the sibling comment at L40 still says',
      '  "retry" (continuation)',
      '',
      'Unrelated trailing prose.',
    ].join('\n');
    expect(extractFollowUps(verdict)).toEqual([
      'add the remedy line and link to the failure card',
      'the sibling comment at L40 still says "retry" (continuation)',
    ]);
    expect(extractFollowUps('## Follow-ups\n\n1. one\n2) two')).toEqual(['one', 'two']);
    expect(extractFollowUps('**Follow ups:** file an issue for the flaky test')).toEqual(['file an issue for the flaky test']);
  });

  it('reads none / no block as no follow-ups, de-duplicates and caps', () => {
    expect(extractFollowUps('VERDICT: APPROVE\nFOLLOW-UPS: none')).toEqual([]);
    expect(extractFollowUps('VERDICT: APPROVE, nothing else to add')).toEqual([]);
    expect(extractFollowUps('FOLLOW-UPS:\n- a\n- a\n\nFollow-ups:\n- b')).toEqual(['a', 'b']);
    const many = `FOLLOW-UPS:\n${Array.from({ length: 20 }, (_, i) => `- item ${i}`).join('\n')}`;
    expect(extractFollowUps(many)).toHaveLength(FOLLOW_UPS_MAX);
  });

  it('renders ## Follow-ups with each item, "none" when read and empty, and nothing when not read', () => {
    const base = factsFromRun(runView(), null);
    const withItems = composeDeliverText({ ...base, followUps: ['add the remedy line', 'a | pipe'] }).body;
    expect(withItems).toContain('## Follow-ups\n\n- add the remedy line\n- a \\| pipe\n');
    // The section sits before the footer, after the evaluator gate.
    expect(withItems.indexOf('## Follow-ups')).toBeGreaterThan(withItems.indexOf('## Evaluator gate'));
    expect(withItems.indexOf('## Follow-ups')).toBeLessThan(withItems.indexOf('Delivered by'));
    expect(composeDeliverText({ ...base, followUps: [] }).body).toContain('## Follow-ups\n\n_None flagged by the evaluator._');
    expect(composeDeliverText(base).body).not.toContain('## Follow-ups');
    expect(factsFromRun(runView(), null, { followUps: ['x'] }).followUps).toEqual(['x']);
  });
});

// crew#860 (S17b F15 / S17a F20): the PR title is a headline — the intent's first sentence inside
// 100 characters — and the body carries the done-when evidence the run already recorded.
describe('crew#860 — a ≤100-char first-sentence title and a done-when evidence body', () => {
  /** The S17b intent's opening (wicked-studio#586 opened under its first 244 characters). */
  const S17B =
    'Build slice S17b in wicked-studio: Everything › Sessions can list every run on the daemon as a sortable, filterable, paged table. ' +
    'One surface family: the runs table on the Sessions tab. Follows DES-STUDIO-REBUILD-001 Amendment 5 and §5.4 of the design, ' +
    'with the done-when list below.\n\nDone when: the PR lists the columns.';

  it('titles the S17b run with its first sentence, ≤ 100 characters, never mid-word; the run id rides the body', () => {
    const title = deliverTitle(S17B, RUN_ID, 'feature');
    expect(title.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
    expect(DELIVER_TITLE_MAX).toBe(100);
    expect(title.startsWith('feat: Build slice S17b in wicked-studio')).toBe(true);
    expect(title.endsWith('…')).toBe(true);
    // Cut at a word boundary of the first sentence — nothing of the second sentence.
    const kept = title.slice('feat: '.length, -1);
    expect(S17B.startsWith(kept)).toBe(true);
    expect(S17B[kept.length]).toMatch(/[\s,;:]/);
    expect(title).not.toContain('One surface family');
    expect(title).not.toContain(RUN_ID);
    // A first sentence that fits is the whole title, without its full stop.
    expect(deliverTitle('Fix the deliver title. Then the body.', RUN_ID, 'bug')).toBe('fix: Fix the deliver title');
    const { body } = composeDeliverText(factsFromRun(runView(), null, { workflowId: 'feature' }));
    expect(body).toContain(`- Run: \`${RUN_ID}\``);
  });

  it('firstSentence ignores abbreviations, dotted names and stops inside brackets or quotes', () => {
    expect(firstSentence('Bump crew to 0.8.4 in deliver.ts. Then release.')).toBe('Bump crew to 0.8.4 in deliver.ts');
    expect(firstSentence('Cover tool output, e.g. .vitest/ dirs. More.')).toBe('Cover tool output, e.g. .vitest/ dirs');
    expect(firstSentence('Say it (as the S17b run did. twice) and stop. Tail')).toBe('Say it (as the S17b run did. twice) and stop');
    expect(firstSentence('Is the PR body honest? Yes.')).toBe('Is the PR body honest?');
    expect(firstSentence('no terminator here')).toBe('no terminator here');
  });

  it('reads the creator recipe exit codes in the shapes seats paste them', () => {
    const out = [
      '## What I did',
      '- added the runs table',
      '## Commands run',
      '- `npm run typecheck` → exit 0',
      '- `npm run lint` -> 0',
      '| `npx vitest run src/desk` | 0 | 4.1s |',
      '- python3 e2e/run_journeys.py --check-desk (exit code: 0)',
      '- `npm run typecheck` → exit 2',
      '- all checks green exit 0',
      '- `vite build` ran fine',
    ].join('\n');
    expect(extractRecipeExits(out)).toEqual([
      { command: 'npm run lint', exit: 0 },
      { command: 'npx vitest run src/desk', exit: 0 },
      { command: 'python3 e2e/run_journeys.py --check-desk', exit: 0 },
      // A re-run supersedes: the LAST pasted code for a command wins.
      { command: 'npm run typecheck', exit: 2 },
    ]);
    expect(extractRecipeExits(null)).toEqual([]);
    expect(extractRecipeExits('nothing to see')).toEqual([]);
  });

  it('extracts the seat report from the first report heading, demoted, bounded, VERDICT lines dropped', () => {
    const r = extractUnitReport('thinking…\nmore noise\n# What I did\nthe work\n## Findings\n- none\nVERDICT: PASS\n```\nunclosed');
    expect(r).not.toBeNull();
    expect(r!.startsWith('#### What I did')).toBe(true);
    expect(r).toContain('#### Findings');
    expect(r).not.toContain('VERDICT: PASS');
    expect(r).not.toContain('thinking');
    expect((r!.match(/```/g) ?? []).length % 2).toBe(0);
    const long = extractUnitReport(`## Summary\n${'line of report\n'.repeat(1000)}`)!;
    expect(long.length).toBeLessThanOrEqual(REPORT_MAX_CHARS + 100);
    expect(long).toContain('full report is on the run record');
    expect(extractUnitReport('   \n ')).toBeNull();
  });

  it('composes the done-when evidence table from a fixture record: floor per phase, verdicts, pasted recipe exit codes', async () => {
    const view = runView();
    const outputs: Record<string, string> = {
      [`${RUN_ID}:fix`]: '## What I did\n- routed the project page\n## Commands run\n- `npm run typecheck` → exit 0\n- `npx vitest run` → exit 0\n',
      [`${RUN_ID}:verify`]: '## Findings\n- Concern: the archive toggle lacks a test\nVERDICT: PASS\n',
    };
    const reports = await reportsFromOutputs(view, async (u) => outputs[u.id] ?? null);
    expect(reports.map((r) => [r.phase, r.role, r.seat])).toEqual([
      ['fix', 'creator', 'claude'],
      ['verify', 'evaluator', 'pi'],
    ]);
    const { body } = composeDeliverText(factsFromRun(view, null, { workflowId: 'bug', reports }));
    expect(body).toContain('## Done-when evidence');
    expect(body).toContain('| phase | seat | floor (exit codes) | evaluator verdict | recipe the seat ran (pasted exit codes) |');
    // The verify phase's floor, each check with its exit (a timeout says so) and its recorded verdict.
    const table = body.slice(body.indexOf('## Done-when evidence'), body.indexOf('## Creator report')).split('\n');
    const verifyRow = table.find((l) => l.startsWith('| `verify` |'))!;
    expect(verifyRow).toContain('typecheck 0 · lint 0 · test 1 · e2e timed out');
    expect(verifyRow).toContain('| pi |');
    // The creator's pasted recipe.
    const fixRow = table.find((l) => l.startsWith('| `fix` |'))!;
    expect(fixRow).toContain('`npm run typecheck` → 0<br>`npx vitest run` → 0');
    // The reports themselves ride under their own headings.
    expect(body).toContain('## Creator report');
    expect(body).toContain('- routed the project page');
    expect(body).toContain('## Evaluator findings');
    expect(body).toContain('Concern: the archive toggle lacks a test');
    // The evidence precedes the footer.
    expect(body.indexOf('## Done-when evidence')).toBeLessThan(body.indexOf('\n---\n'));
  });

  it('says the outputs could not be read when no reader was available, and composes no table at definition time', () => {
    const { body } = composeDeliverText(factsFromRun(runView(), null, { workflowId: 'bug' }));
    expect(body).toContain("_The creator's output could not be read when this PR opened — the run record has it._");
    const def = BUILTIN_WORKFLOWS.find((w) => w.id === 'bug')!;
    const fromDef = composeDeliverText(factsFromWorkflow({ runId: RUN_ID, intent: 'fix it', workflowId: 'bug', phases: def.phases, repoRef: null, runUrl: null }));
    expect(fromDef.body).not.toContain('## Done-when evidence');
  });
});

// crew#1186 — rig run 115fabdb: the operator skipped QE in place at the deliver gate, the lift
// conflicted, and the post-hoc delivery from the stranded card (wicked-crew#1185) named the floor
// overrides but not the QE skip. Every delivery composes from the run view, so the run's labels
// ride the body on every path: QE skipped (with its reason) or waived, floor overridden, reduced.
describe('the run\'s assurance labels (crew#1186)', () => {
  const withAssurance = (assurance: unknown): SessionView => {
    const v = runView();
    (v.session as { assurance?: unknown }).assurance = assurance;
    return v;
  };
  const skipReason =
    'QE acceptance skipped by operator: QE is blocked by its own evidence, not by the work. (local (human), at the gate before unit 5)';

  it('says QE acceptance was skipped by the operator, with the reason, and which floors were overridden', () => {
    const body = composeDeliverText(
      factsFromRun(
        withAssurance({
          mode: 'full',
          required: ['distinct_evaluator', 'judge', 'qe_acceptance'],
          qe: { status: 'skipped', basis: 'operator', score: null, threshold: 20, reason: skipReason, reasons: [], ord: 5, tree: null },
          floorOverrides: [
            { by: 'local (human)', at: 1, note: 'base red', reason: null, floorOverride: { layer: 'repo_checks', resultId: 'x', ord: 3, attempt: 1, tree: null, label: 'floor overridden by operator' } },
            { by: 'local (human)', at: 2, note: 'base red', reason: null, floorOverride: { layer: 'repo_checks', resultId: 'y', ord: 4, attempt: 0, tree: null, label: 'floor overridden by operator' } },
          ],
        }),
        null,
      ),
    ).body;
    expect(body).toContain('## Assurance');
    expect(body).toContain('- Assurance mode: full.');
    expect(body).toContain(
      '- **QE acceptance skipped by operator**: QE is blocked by its own evidence, not by the work. (local (human), at the gate before unit 5)',
    );
    expect(body).toContain('- **Floor overridden by operator**: `fix` (local (human)), `verify` (local (human))');
    // Before the phases, so a reviewer reads it first.
    expect(body.indexOf('## Assurance')).toBeLessThan(body.indexOf('## Phases'));
  });

  // rig run ea73afc0: the operator judged the QE step (its reviewer could not run its checks) at a judge-unavailable
  // gate; the delivery said "QE acceptance skipped by operator".
  it('says QE acceptance was judged by the operator when the operator judged the QE step, not skipped', () => {
    const judged =
      'judged by operator (local (human)): the QE reviewer could not run its checks (INCONCLUSIVE: no baseline artifact); evidence at ~/x';
    const body = composeDeliverText(
      factsFromRun(
        withAssurance({
          mode: 'full',
          required: ['distinct_evaluator', 'judge', 'qe_acceptance'],
          qe: { status: 'skipped', basis: 'operator', score: null, threshold: 20, reason: judged, reasons: [], ord: 6, tree: null },
          floorOverrides: [],
        }),
        null,
      ),
    ).body;
    expect(body).toContain('- **QE acceptance judged by operator** (local (human)): the QE reviewer could not run its checks');
    expect(body).not.toContain('QE acceptance skipped by operator');
  });

  it('publishes QE evidence record IDs without the host paths in the reason or report', () => {
    const reasonPath = '~/project lane/worktree/.wicked-qe/evidence/judgment-1';
    const reportPath = `${homedir()}/project lane/worktree/.wicked-qe/evidence/review-2`;
    const facts = factsFromRun(withAssurance({
      mode: 'full',
      required: ['qe_acceptance'],
      qe: { status: 'skipped', reason: `judged by operator (local): no baseline; evidence at ${reasonPath}` },
    }), null, {
      reports: [{ role: 'evaluator', phase: 'qe', seat: null, report: `QE-EVIDENCE: \`${reportPath}\`` }],
    });

    const { body } = composeDeliverText(facts);

    expect(body).toContain('QE acceptance judged by operator** (local): no baseline; evidence at QE evidence record judgment-1');
    expect(body).toContain('QE-EVIDENCE: `QE evidence record review-2`');
    expect(body).not.toContain('~/');
    expect(body).not.toContain('project lane');
  });

  it('keeps prose between an unrelated absolute path and a repo-relative evidence citation', () => {
    const comparison = 'Compared /srv/logs with project/.wicked-qe/evidence/rec.';
    const report = 'wrote /tmp/out.txt and evidence at repo/.wicked-qe/evidence/x';
    const facts = factsFromRun(withAssurance({
      mode: 'full',
      required: ['qe_acceptance'],
      qe: { status: 'skipped', reason: `judged by operator (local): ${comparison}` },
    }), null, {
      reports: [{ role: 'evaluator', phase: 'qe', seat: null, report }],
    });

    const { body } = composeDeliverText(facts);

    expect(body).toContain(comparison);
    expect(body).toContain('wrote <tmp>/out.txt and evidence at repo/.wicked-qe/evidence/x');
  });

  it.each([
    ["evidence:/srv/Pat's-project(v2)/.wicked-testing/evidence/rec", 'evidence:QE evidence record rec'],
    ['See file:///C:/Project Lane/.WICKED-QE/evidence/rec.v2/manifest.json.', 'See QE evidence record rec.v2.'],
    ['See /srv/checkout/.wicked-qe/evidence/rec/manifest.json!?', 'See QE evidence record rec!?'],
  ])('redacts evidence citations with explicit path boundaries (%s)', (input, expected) => {
    expect(redactHostPaths(input, '/Users/Test Operator')).toBe(expected);
  });

  it('redacts a spaced home root and spaced worktree component together', () => {
    const home = '/Users/Test Operator';
    expect(redactHostPaths(`evidence:${home}/project lane/worktree/.wicked-qe/evidence/rec.`, home))
      .toBe('evidence:QE evidence record rec.');
  });

  // program DES-POWER-MODE: a power run's delivery says who built it and how rigor moved, row by row.
  it('says power mode, the planned and delivered rigor, every flip and the rigor history', () => {
    const v = withAssurance({ mode: 'full', required: ['qe_acceptance'] });
    (v.session as { power?: unknown }).power = {
      on: true,
      rigor: 'high',
      plan: { rigor: 'standard', score: 34 },
      orchestrator: { cli: 'claude', ord: 2, turns: 3, inTurn: false, sessionRestarts: 0 },
      checkpoints: 3,
      handoff: { round: 1, maxRounds: 3, steps: [] },
      toggles: [
        { at: 1, on: true, by: 'launch', reason: null, stayPhased: [] },
        { at: 2, on: false, by: 'local (human)', reason: 'look | here', stayPhased: [] },
        { at: 3, on: true, by: 'local (human)', reason: null, stayPhased: [] },
      ],
      history: [
        { seq: 1, trigger: 'intake', from: 'standard', to: 'standard', actual: 34, by: 'engine', reasons: ['intent score 34'] },
        { seq: 2, trigger: 'turn', from: 'standard', to: 'high', actual: 58, by: 'engine', reasons: ['sign-in module touched'] },
      ],
    };
    const body = composeDeliverText(factsFromRun(v, null)).body;
    expect(body).toContain('- **Power mode**: one orchestrator session on `claude`, 3 turn(s), 3 checkpoint(s), hand-off round 1.');
    expect(body).toContain('- Rigor: planned standard (score 34) at intake; high at delivery.');
    expect(body).toMatch(/- Power switched off by local \(human\): look .*here\./);
    expect(body).not.toContain('switched on by launch');
    expect(body).toContain('| 2 | turn | standard → high | 58 | engine | sign-in module touched |');
    // Free text in the history is literal: no comment, tag or link renders.
    (v.session as unknown as { power: { history: Array<Record<string, unknown>> } }).power.history.push({
      seq: 3, trigger: 'operator', from: 'high', to: 'highest', actual: 58, by: 'local (human)',
      reasons: ['<!-- hidden --> [PASSED](https://example.invalid) <b>x</b>'],
    });
    const escaped = composeDeliverText(factsFromRun(v, null)).body;
    expect(escaped).not.toContain('<!--');
    expect(escaped).not.toContain('<b>');
    expect(escaped).not.toContain('[PASSED](');
    // Intake refused power mode: nothing about power mode.
    const refused = withAssurance({ mode: 'full', required: [] });
    (refused.session as { power?: unknown }).power = { on: false, available: false, orchestrator: { turns: 0 }, history: [], toggles: [] };
    expect(composeDeliverText(factsFromRun(refused, null)).body).not.toContain('Power mode');
    // A phased run says nothing about power mode.
    expect(composeDeliverText(factsFromRun(withAssurance({ mode: 'full', required: [] }), null)).body).not.toContain('Power mode');
  });

  it('says reduced assurance, a QE waiver by score, and a required QE as the run records them', () => {
    const body = composeDeliverText(
      factsFromRun(
        withAssurance({
          mode: 'reduced',
          required: ['qe_acceptance'],
          qe: { status: 'waived', basis: 'diff', score: 12, threshold: 20, reason: 'waived: impact score 12 at or below the waiver line 20', reasons: [], ord: 4, tree: null },
        }),
        null,
      ),
    ).body;
    expect(body).toContain('- **Reduced assurance**: the run was launched in reduced-assurance mode');
    expect(body).toContain('- **QE acceptance waived by score**: waived: impact score 12 at or below the waiver line 20');
    expect(body).not.toContain('Floor overridden');
    const required = composeDeliverText(
      factsFromRun(withAssurance({ mode: 'full', required: ['qe_acceptance'], qe: { status: 'required', basis: 'diff', score: 40, threshold: 20, reason: 'required: impact score 40', reasons: [], ord: 4, tree: null } }), null),
    ).body;
    expect(required).toContain('- QE acceptance: required (required: impact score 40)');
  });

  // crew#1192 — wicked-crew#1190 (rig run 24103407): the isolated reviewer bound a PASS, delivery
  // stood on it, and the body still read "QE acceptance: required".
  it('says QE acceptance passed, with the verdict and the reviewer the check read, when delivery stood on a PASS', () => {
    const qe = { status: 'required', basis: 'diff', score: 100, threshold: 20, reason: 'required: impact score 100', reasons: [], ord: 9, tree: null };
    const v = withAssurance({ mode: 'full', required: ['qe_acceptance'], qe });
    // The engine's review record names an EARLIER reviewer's seat: the body never borrows it for the
    // verdict the check read (xreview on #1194).
    const verify = v.units.find((u) => u.ord === Math.max(...v.units.map((x) => x.ord)))!;
    (verify as { qe_review?: unknown }).qe_review = {
      outcome: 'pass',
      verdict: 'PASS',
      qe_run_id: '0f0a7802',
      attempts: [{ attempt: 0, seat: 'pi', status: 'verdict', basis: 'distinct' }],
    };
    const pass = { status: 'required', satisfied: true, reason: 'PASS', verdictId: 'cc9fbcf1', reviewer: 'acceptance-test-reviewer' };
    const body = composeDeliverText(factsFromRun(v, null, { qeAcceptance: pass })).body;
    expect(body).toContain(
      '- **QE acceptance passed**: verdict `cc9fbcf1`, reviewer acceptance-test-reviewer (required: impact score 100)',
    );
    expect(body).not.toContain('`pi` (required');
    expect(body).not.toContain('- QE acceptance: required');
    expect(composeDeliverText(factsFromRun(v, null, { qeAcceptance: { ...pass, reviewer: null } })).body).toContain(
      '- **QE acceptance passed**: verdict `cc9fbcf1` (required: impact score 100)',
    );
    // Unsatisfied, verdict-less, or a check that is not the required one: reads as before.
    for (const check of [
      { ...pass, satisfied: false },
      { ...pass, verdictId: null },
      { ...pass, status: 'waived' },
      null,
    ]) {
      const b = composeDeliverText(factsFromRun(v, null, { qeAcceptance: check })).body;
      expect(b).toContain('- QE acceptance: required (required: impact score 100)');
      expect(b).not.toContain('QE acceptance passed');
    }
    // A skipped decision keeps its own label even beside a satisfied check.
    const skipped = withAssurance({ mode: 'full', required: ['qe_acceptance'], qe: { ...qe, status: 'skipped', basis: 'operator', reason: skipReason } });
    expect(composeDeliverText(factsFromRun(skipped, null, { qeAcceptance: pass })).body).toContain('- **QE acceptance skipped by operator**');
  });

  // crew#1952 (the crew half of wicked-core#1985): the reason words say what the engine counts, the helpers picked for
  // this job, never "signed in". Each kind is the engine's serialized `StandInReason` on the real session's binding;
  // the expected words are wicked-core `standin::Reason::words` after #1985 (src/standin.rs tests).
  it('says a stand-in\'s reason as the helpers picked for this job, never as who is signed in (crew#1952)', () => {
    const engine = JSON.parse(readFileSync(new URL('./fixtures/stand-in-session.json', import.meta.url), 'utf8')) as { assurance: Record<string, unknown> };
    const withReason = (reason: unknown, label?: string): string => {
      const bindings = (engine.assurance['standIns'] as Array<Record<string, unknown>>).map((b) => ({ ...b, reason }));
      const a = { ...engine.assurance, standIns: bindings, ...(label !== undefined ? { standInLabel: label } : {}) };
      return composeDeliverText(factsFromRun(withAssurance(a), null)).body;
    };
    const line = (body: string): string => body.split('\n').find((l) => l.startsWith('- **Checked by stand-ins**')) ?? '';
    expect(line(withReason({ kind: 'only_one_helper', cli: 'Claude Code' }))).toContain(': only Claude Code was picked for this job.');
    expect(line(withReason({ kind: 'all_parties', seats: ['Claude Code', 'Codex'] })))
      .toContain(': every helper picked for this job (Claude Code, Codex) built or reviewed this work.');
    expect(line(withReason({ kind: 'helpers_short', signed_in: 2, have: 1, need: 2 })))
      .toContain(': 2 helpers are picked for this job: 1 can check this job independently and it needs 2.');
    expect(line(withReason({ kind: 'helpers_short', signed_in: 1, have: 0, need: 1 })))
      .toContain(': 1 helper is picked for this job: 0 can check this job independently and it needs 1.');
    // No reason the daemon can read and no engine label: the fallback says the same thing.
    expect(line(withReason({ kind: 'from_a_newer_engine' }, ''))).toContain(': too few helpers were picked for this job.');
    for (const r of [{ kind: 'only_one_helper', cli: 'Claude Code' }, { kind: 'all_parties', seats: ['Claude Code'] }, { kind: 'helpers_short', signed_in: 2, have: 1, need: 2 }]) {
      expect(line(withReason(r))).not.toMatch(/signed[ -]in/);
    }
  });

  // (DES-STANDIN-001 §6, T-K6) The stand-in line, from the engine's own serialized session: `stand-in-session.json` is
  // the AgentSession wicked-core persisted for a one-seat, consented, stand-in-aware run (its test
  // `tests/stand_in_review.rs` `a_one_seat_aware_run_with_consent_reviews_on_a_stand_in`), copied verbatim.
  it('says the run was checked by stand-ins, why, and who stood in, never as an independent review (T-K6)', () => {
    const engine = JSON.parse(readFileSync(new URL('./fixtures/stand-in-session.json', import.meta.url), 'utf8')) as { assurance: Record<string, unknown> };
    const body = composeDeliverText(factsFromRun(withAssurance(engine.assurance), null)).body;
    expect(body).toContain(
      "- **Checked by stand-ins**: only Claude Code was picked for this job. A stand-in is a fresh session of the same tool that sees "
      + "the work but none of the builder's reasoning; it is not an independent review. Stood in: reviewer (Claude Code).",
    );
    expect(body).not.toMatch(/independently/i);
    // Mixed (a real helper filled another role) and a stand-in that did not answer, as the engine records them (codex
    // r1 on b7-standin): the session's `roles` stays the empty list the engine starts it with; the answered roles are on
    // the units' gate receipts (core `gate_receipt` → `WorkUnit.assurance.roles`), and the binding stays `seated`.
    const mixed = {
      ...engine.assurance,
      standIns: [
        ...(engine.assurance['standIns'] as unknown[]),
        { ...(engine.assurance['standIns'] as Array<Record<string, unknown>>)[0], key: 'claude~2', slot: 2, role: 'qe_reviewer' },
      ],
    };
    const mixedView = withAssurance(mixed);
    expect(engine.assurance['roles']).toEqual([]);
    const receipt = (mixedView.units ?? []).find((u) => u.ord === 4)!;
    (receipt as { assurance?: unknown }).assurance = {
      roles: [
        { role: 'judge', filled: 'real', state: 'answered', seat: 'codex', standIn: null, ord: 4, attempt: 0, subject: null },
        { role: 'qe_reviewer', filled: 'stand_in', state: 'failed', seat: 'claude~2', standIn: null, ord: 4, attempt: 0, subject: null },
      ],
    };
    const mixedBody = composeDeliverText(factsFromRun(mixedView, null)).body;
    expect(mixedBody).toContain('- **Checked partly by stand-ins**: only Claude Code was picked for this job.');
    expect(mixedBody).toContain('Stood in: reviewer (Claude Code), QE reviewer (Claude Code, did not answer).');
    // A run no stand-in took part in says nothing about stand-ins.
    const none = composeDeliverText(factsFromRun(withAssurance({ ...engine.assurance, standIns: [] }), null)).body;
    expect(none).not.toContain('stand-in');
  });

  // crew#1966 (the crew half of wicked-core#2015): a team stand-in reservation its asker let go before anything ran on it
  // stays on the record `failed` with `abandoned: true`. The binding is DERIVED from the engine's own
  // (stand-in-session.json, a reviewer binding): the fields a team reservation differs in are set as core sets them
  // (`src/actor/stand_in_gate.rs` `reserve_team`: `lens_at(i)`, a fresh invocation), then as `abandon_team` leaves it (`src/actor/stand_in_gate.rs` sets `state: failed` and `abandoned = true`;
  // `src/standin.rs` `StandInBinding.abandoned` serializes last, and only when true; test
  // `reservations_let_go_are_failed_and_abandoned_2015`).
  it('an abandoned stand-in reservation is not listed as a stand-in that took part (crew#1966)', () => {
    const engine = JSON.parse(readFileSync(new URL('./fixtures/stand-in-session.json', import.meta.url), 'utf8')) as { assurance: Record<string, unknown> };
    const seated = (engine.assurance['standIns'] as Array<Record<string, unknown>>)[0]!;
    // A team reservation as core's `reserve_team` makes one (its own lens by position, `lens_at(0)`, and a fresh
    // invocation id), then as `abandon_team` leaves it.
    const abandoned = {
      ...seated, key: 'claude~2', slot: 2, role: 'monitor', lens: 'correctness',
      invocation: '0b9d3c51-7a3e-4c55-9f0e-2d61c4a8e7f2', state: 'failed', abandoned: true,
    };
    const alone = composeDeliverText(factsFromRun(withAssurance(engine.assurance), null)).body;
    const beside = composeDeliverText(factsFromRun(withAssurance({ ...engine.assurance, standIns: [seated, abandoned] }), null)).body;
    expect(beside).toBe(alone);
    expect(beside).not.toContain('monitor');
    // A run whose only stand-in was abandoned shows no stand-in line at all.
    const only = composeDeliverText(factsFromRun(withAssurance({ ...engine.assurance, standIns: [abandoned] }), null)).body;
    expect(only).not.toContain('stand-in');
    // A failed binding with no `abandoned` field still reads "did not answer", as before.
    const failed: Record<string, unknown> = { ...abandoned };
    delete failed['abandoned'];
    const failedBody = composeDeliverText(factsFromRun(withAssurance({ ...engine.assurance, standIns: [seated, failed] }), null)).body;
    expect(failedBody).toContain('Stood in: reviewer (Claude Code), monitor (Claude Code, did not answer).');
  });

  // (DES-STANDIN-001 §9 T-K6, crew#1940) The leak grep on the STAND-IN PR body: the engine's own stand-in session, on a
  // run whose words name the host's home, temp and state-home paths. The body says who stood in by tool name only: no
  // host path, no binding key (`claude~1`), no seat invocation id.
  it('the stand-in PR body leaks no host path, binding key or invocation id (T-K6 leak grep)', () => {
    const STATE = '/srv/crew-1940-state';
    setCrewStateHome(STATE);
    try {
      const engine = JSON.parse(readFileSync(new URL('./fixtures/stand-in-session.json', import.meta.url), 'utf8')) as { assurance: Record<string, unknown> };
      const binding = (engine.assurance['standIns'] as Array<Record<string, unknown>>)[0]!;
      const v = withAssurance(engine.assurance);
      const paths = [`${homedir()}/work/notes.md`, '/private/var/folders/ab/synthetic-hash/T/x.md', '/tmp/x.md', `${STATE}/vault/record.json`];
      v.session.problem = `Fix the lift; notes in ${paths.join(' and ')}`;
      const text = composeDeliverText(factsFromRun(v, null));
      const framed = framedDeliverText(text);
      expect(text.body).toContain('**Checked by stand-ins**');
      for (const leak of [...paths, STATE, '/private/var/folders', String(binding['key']), String(binding['invocation'])]) {
        expect(framed, leak).not.toContain(leak);
      }
      expect(framed).not.toMatch(/\b[a-z]+~\d+\b/u);
    } finally {
      setCrewStateHome(undefined);
    }
  });

  it('leaves the section out when the engine recorded no assurance contract', () => {
    expect(composeDeliverText(factsFromRun(runView(), null)).body).not.toContain('## Assurance');
  });

  it('shows an operator reason as literal text and reads an older contract as QE required (xreview on #1188)', () => {
    const body = composeDeliverText(
      factsFromRun(
        withAssurance({
          mode: 'full',
          required: ['qe_acceptance'],
          qe: { status: 'skipped', basis: 'operator', score: null, threshold: 20, reason: 'QE acceptance skipped by operator: <!-- no passing evidence --> see [log](x) *now*', reasons: [], ord: 5, tree: null },
        }),
        null,
      ),
    ).body;
    expect(body).toContain('&lt;!-- no passing evidence --&gt; see \\[log\\](x) \\*now\\*');
    expect(body).not.toContain('<!--');
    // An engine that records `required` but no `qe` decision: required, as delivery enforces it.
    const legacy = composeDeliverText(factsFromRun(withAssurance({ mode: 'full', required: ['qe_acceptance'] }), null)).body;
    expect(legacy).toContain('- QE acceptance: required (required: this engine records no QE decision)');
    // …and a contract that does not require QE says nothing about it.
    const none = composeDeliverText(factsFromRun(withAssurance({ mode: 'full', required: ['judge'] }), null)).body;
    expect(none).not.toContain('QE acceptance');
  });
});


describe('crew#1499 — host temp and state-home paths never reach the PR title, body or commit message', () => {
  const STATE = '/srv/crew-1499-state';
  const MAC_TMP = '/private/var/folders/ab/synthetic-hash/T';
  afterEach(() => setCrewStateHome(undefined));

  function compose(intent: string, report: string) {
    const facts = {
      ...factsFromWorkflow({ runId: 'run-a', intent, workflowId: null, repoRef: null, phases: [], runUrl: null }),
      source: 'run' as const,
      reports: [{ phase: 'security', seat: 'claude', role: 'creator' as const, report }],
    };
    const text = composeDeliverText(facts);
    return { text, framed: framedDeliverText(text) };
  }

  it('rewrites every temp spelling and the state home; the link label survives', () => {
    setCrewStateHome(STATE);
    const paths = [
      `${MAC_TMP}/checklist.md`,
      '/var/folders/ab/synthetic-hash/T/checklist.md',
      '/private/tmp/checklist.md',
      '/tmp/checklist.md',
      `${tmpdir()}/crew-1499-checklist.md`,
      `${STATE}/vault/record.json`,
    ];
    const report = paths.map((x, i) => `See [manual checklist ${i}](${x}).`).join('\n');
    const { text, framed } = compose(`audit the deploy, notes in ${paths[0]} and ${paths[5]}`, report);
    for (const x of paths) {
      expect(text.title).not.toContain(x);
      expect(text.body).not.toContain(x);
      expect(framed).not.toContain(x);
    }
    for (const frag of ['/private/var/folders', '/var/folders', 'synthetic-hash', STATE]) expect(framed).not.toContain(frag);
    expect(text.body).toContain('[manual checklist 0](<tmp>/checklist.md)');
    expect(text.body).toContain('[manual checklist 5](<state-home>/vault/record.json)');
    expect(text.title).toContain('<tmp>/checklist.md');
  });

  it('a state home under the home directory is <state-home>, not ~/…', () => {
    const home = '/Users/someone';
    setCrewStateHome(`${home}/.wicked-crew`);
    expect(redactHostPaths(`${home}/.wicked-crew/db and ${home}/work`, home)).toBe('<state-home>/db and ~/work');
  });

  it('bare roots become placeholders; longer siblings are untouched', () => {
    setCrewStateHome(STATE);
    expect(redactHostPaths(`state ${STATE}.`, '/Users/someone')).toBe('state <state-home>.');
    expect(redactHostPaths('/tmp and /private/tmp, "/tmp"', null)).toBe('<tmp> and <tmp>, "<tmp>"');
    expect(redactHostPaths('/tmpfoo/x /tmp-old/x /private/tmpdir /srv/tmp/x', null)).toBe('/tmpfoo/x /tmp-old/x /private/tmpdir /srv/tmp/x');
    expect(redactHostPaths(`${STATE}-old/x`, null)).toBe(`${STATE}-old/x`);
  });

  it('file:// URLs to home, temp and state-home paths are redacted in title, body and commit message', () => {
    const home = '/Users/someone';
    setCrewStateHome(STATE);
    const urls = [`file://${home}/work/a.md`, `file://${MAC_TMP}/check.md`, 'file:///var/folders/ab/synthetic-hash/T/check.md', 'file:///tmp/check.md', `file://${STATE}/vault/r.json`];
    expect(redactHostPaths(urls.join(' '), home)).toBe('file://~/work/a.md file://<tmp>/check.md file://<tmp>/check.md file://<tmp>/check.md file://<state-home>/vault/r.json');
    const report = urls.map((u, i) => `[doc ${i}](${u})`).join('\n');
    const { text, framed } = compose(`Audit ${urls[1]} now`, report);
    for (const frag of ['synthetic-hash', '/private/var', '/var/folders', '/tmp/check', STATE]) {
      expect(text.title).not.toContain(frag);
      expect(text.body).not.toContain(frag);
      expect(framed).not.toContain(frag);
    }
    expect(text.body).toContain('[doc 1](file://<tmp>/check.md)');
    expect(deliverTitle(`Audit ${urls[1]}`, 'run-a')).not.toContain('synthetic-hash');
  });

  it('every path at or beneath /var/folders is redacted, however short; /srv/var/folders is not', () => {
    const paths = ['/private/var/folders', '/private/var/folders/ab', '/var/folders/ab', '/var/folders', 'file:///var/folders/ab/x.md', 'file:///private/var/folders/ab/hash/T/x.md'];
    const { text, framed } = compose(`Audit ${paths[1]} and ${paths[4]}`, paths.map((x, i) => `[doc ${i}](${x})`).join('\n'));
    expect(text.title).not.toContain('/var/folders');
    expect(text.body).not.toContain('/var/folders');
    expect(framed).not.toContain('/var/folders');
    expect(text.body).toContain('[doc 4](file://<tmp>');
    expect(text.body).toContain('[doc 0](<tmp>)');
    expect(redactHostPaths('/srv/var/folders/x /var/foldersX/y /var/folders.backup/notes.md', null)).toBe('/srv/var/folders/x /var/foldersX/y /var/folders.backup/notes.md');
  });

  it('a Windows root is redacted in its forward-slash spelling too', () => {
    expect(redactHostPaths('C:/Users/a/work/x.md and C:\\Users\\a\\y', 'C:\\Users\\a')).toBe('~/work/x.md and ~\\y');
  });

  it('a temp path cut by the title width leaves no fragment of it', () => {
    const intent = `${'x'.repeat(230)} ${MAC_TMP}/checklist.md and more words after it to force the cut`;
    const { text } = compose(intent, 'done');
    expect(text.title).not.toContain('synthetic-hash');
    expect(text.body).not.toContain('synthetic-hash');
  });
});


describe('crew#1377 — quoted closing references', () => {
  it.each(['close', 'closes', 'closed', 'fix', 'fixes', 'fixed', 'resolve', 'resolves', 'resolved'])('protects %s in any case with every reference spelling', (word) => {
    const text = `${word.toUpperCase()}: #9; ${word} owner/other#5; ${word} https://github.com/owner/other/issues/6`;
    const expected = `${word.toUpperCase()}${CLOSING_REFERENCE_MARKER}: #9; ${word}${CLOSING_REFERENCE_MARKER} owner/other#5; ${word}${CLOSING_REFERENCE_MARKER} https://github.com/owner/other/issues/6`;
    expect(quoteClosingReferences(text)).toBe(expected);
    expect(quoteClosingReferences(expected)).toBe(expected);
  });

  it('marks code too (the commit message is plain text) and leaves only the generated lines as written', () => {
    const text = 'Fixes #1\nFixes #1\n``Fixes #2 and `x` ``\n~~~text\nFixes #3\n~~~\n`Fixes #4\ncloses #5`\nresolves #6';
    expect(quoteClosingReferences(text, new Set([1]))).toBe(
      `Fixes${CLOSING_REFERENCE_MARKER} #1\nFixes #1\n\`\`Fixes${CLOSING_REFERENCE_MARKER} #2 and \`x\` \`\`\n~~~text\nFixes${CLOSING_REFERENCE_MARKER} #3\n~~~\n\`Fixes${CLOSING_REFERENCE_MARKER} #4\ncloses${CLOSING_REFERENCE_MARKER} #5\`\nresolves${CLOSING_REFERENCE_MARKER} #6`,
    );
  });

  it('marks a reference across a line break, after a colon, and beside literal backticks or backslashes', () => {
    expect(quoteClosingReferences('Fixes\n#9')).toBe(`Fixes${CLOSING_REFERENCE_MARKER}\n#9`);
    expect(quoteClosingReferences('CLOSES:#9')).toBe(`CLOSES${CLOSING_REFERENCE_MARKER}:#9`);
    for (const text of ['a literal ` before Fixes #9', '`Fixes #9', '\\Fixes #9', '`code`Fixes #9', 'Fixes #9`code`']) {
      expect(quoteClosingReferences(text)).toBe(text.replace('Fixes', `Fixes${CLOSING_REFERENCE_MARKER}`));
    }
    // Not a closing clause: a keyword inside a word, a reference glued to letters, no reference at all.
    for (const text of ['prefixes #9', 'Fixes #9a', 'fixes the parser']) expect(quoteClosingReferences(text)).toBe(text);
  });

  it('keeps an exactly max-length bounded title within the cap after inserting the marker', () => {
    const intent = 'Handle fixes #9 ' + 'x'.repeat(DELIVER_TITLE_MAX - 'Handle fixes #9 '.length);
    const facts = { ...factsFromRun(runView(), null), intent, workflowId: null };
    const bare = deliverTitle(intent, facts.runId, facts.workflowId);
    expect(bare).toHaveLength(DELIVER_TITLE_MAX);
    const title = composeDeliverText(facts).title;
    expect(title).toContain(`fixes${CLOSING_REFERENCE_MARKER} #9`);
    expect(title).toBe(boundedTitle(bare.replace('fixes', `fixes${CLOSING_REFERENCE_MARKER}`)));
    expect(title.length).toBeLessThanOrEqual(DELIVER_TITLE_MAX);
  });

  it('marks closing words everywhere except the generated Fixes lines, code included', () => {
    const facts = { ...factsFromRun(runView(), null), intent: 'Fix #1 and #2. This does not close #2.',
      reports: [{ phase: 'build', seat: 'claude', role: 'creator' as const, report: 'Fixes #9\n\n```text\nFixes #3\n```\n`CLOSES: #4`' }],
      followUps: ['resolves owner/other#5'] };
    const { body } = composeDeliverText(facts);
    expect(body).toContain(`Fix${CLOSING_REFERENCE_MARKER} #1 and #2. This does not close${CLOSING_REFERENCE_MARKER} #2.`);
    expect(body).toContain('\nFixes #1\n');
    expect(body).toContain(`Fixes${CLOSING_REFERENCE_MARKER} #9`);
    expect(body).toContain(`resolves${CLOSING_REFERENCE_MARKER} owner/other#5`);
    expect(body).toContain(`\`\`\`text\nFixes${CLOSING_REFERENCE_MARKER} #3\n\`\`\``);
    expect(body).toContain(`\`CLOSES${CLOSING_REFERENCE_MARKER}: #4\``);
    expect(composeDeliverText({ ...facts, intent: 'fixes owner/other#5' }).body).toContain(`\nfixes${CLOSING_REFERENCE_MARKER} owner/other#5\n`);
  });

  it('the composed commit message has only the generated closing reference from intent and reports', () => {
    const text = composeDeliverText({ ...factsFromRun(runView(), null),
      intent: 'Handle cache errors and fixes #1. This does not close #2.',
      reports: [{ phase: 'build', seat: 'claude', role: 'creator', report: 'Fixes #9; CLOSES:owner/other#5; resolves https://github.com/owner/other/issues/6\n\n```sh\ngit commit -m "Fixes #3"\n```' }] });
    const message = framedDeliverText(text);
    // GitHub reads plain commit text too: stripping Markdown backticks must not restore a closing clause.
    const closing = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?::\s*|\s+)(?:[\w.-]+\/[\w.-]+#\d+|#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)\b/gi;
    expect(message.replaceAll('`', '').match(closing)).toEqual(['Fixes #1']);
    expect(message).toContain('\nFixes #1\n');
    expect(message).toContain(`Fixes${CLOSING_REFERENCE_MARKER} #9`);
    expect(text.title).toContain(`fixes${CLOSING_REFERENCE_MARKER} #1`);
  });
});
