// The interactive-draft seam (task #86 spike, Phase 7c first leg).
//
// What these tests pin, and why:
//  - the TRIGGER contract: only `wicked.interactive.doc.created` with `kind: "source"` and a
//    slug-valid document_id is actionable — demo/html docs belong to the assist loop, and a
//    malformed id must never name a ledger key or a file path. UNFILED docs (no `project_id`)
//    are actionable too — DES-UX-001 slice U creates them through crew's synthesized default
//    mount with no project field, and this seam is their only answerer (BRIEF-UX-001 J3);
//  - the WORKER contract: the problem statement and every phase instruction are single-line
//    (the engine's PTY seat runner REFUSES prompts with embedded newlines — wicked-core
//    FINDING-011 — so a multi-line brief must be flattened, not forwarded);
//  - IDEMPOTENCY: the durable ledger survives a reload, a replayed doc.created launches no
//    second run, and the draft announce carries a deterministic idempotency key;
//  - the LOOP: a real (temp-file) wicked-bus carries doc.created in and status.posted /
//    draft.completed back out, stamped `wi-crew`, with the heartbeat feeding the UI's ~20s
//    status window and `sessionCompleted` closing the loop by announcing the file the worker
//    wrote. The engine itself is faked — the governed run's mechanics are wicked-core's tests'
//    business; THIS seam's business is everything around it.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOC_CREATED,
  DRAFT_COMPLETED,
  STATUS_POSTED,
  INTERACTIVE_BUS_FILTER,
  INTERACTIVE_PRODUCER,
  INTERACTIVE_DRAFT_WORKFLOW,
  InteractiveHandoffLedger,
  parseSourceDocCreated,
  draftProblem,
  draftIdempotencyKey,
  groundablePath,
  recallClause,
  recallIntentObject,
  SNAPSHOT_PATH_MAX,
  resolveProjectRepo,
  startInteractiveDraftSubscriber,
  draftHandoffKey,
  isAnotherProjectsDraftKey,
  STUDIO_SCRATCH_DOC_BRIEF_PREFIX,
  STUDIO_SCRATCH_DOC_NAME,
  VERSION_CREATED,
  type BoundDraft,
} from '../src/interactive/draft-events.js';
import { DocGroundingStore } from '../src/interactive/doc-grounding.js';
import { DocBindingStore } from '../src/interactive/doc-binding.js';
import { LandingRecordStore } from '../src/interactive/landing-record.js';
import { buildSourcePacket } from '../src/interactive/source-packet.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput, WorkflowDef } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';


/** The project each bound fixture document is created in (crew#809: keys and run dirs carry it). */
const PROJECT_OF: Record<string, string> = {
  'spike-doc': 'proj-7',
  'bound-doc': 'proj-7',
  'dying-doc': 'proj-7',
  'repo-doc': 'proj-repo',
  'big-doc': 'proj-repo',
  'trapped-doc': 'proj-repo',
  'slow-doc': 'proj-repo',
  'wedged-doc': 'proj-repo',
  'ok-doc': 'proj-repo',
  'dead-doc': 'proj-repo',
  'live-doc': 'proj-repo',
  'stale-doc': 'proj-repo',
  'bare-doc': 'proj-bare',
  'bare-inside': 'proj-bare',
  'unverifiable': 'proj-bare',
  'brochure': 'proj-multi',
  'anon-doc': 'proj-multi',
  'brief-doc': 'proj-multi',
  'ghost-doc': 'proj-multi',
  'late-doc': 'proj-multi',
};
/** The draft leg's ledger key for a fixture document (bare when unfiled). */
const keyOf = (doc: string): string => draftHandoffKey(doc, PROJECT_OF[doc]);

describe('parseSourceDocCreated', () => {
  const payload = {
    document_id: 'q3-board-deck',
    kind: 'source',
    brief: 'a Q3 board deck',
    source_paths: ['/tmp/q3.md'],
    style: 'ppt',
    ts: '2026-08-12T00:00:00Z',
  };

  it('accepts a project-bound kind:source creation and carries brief/sources/style/projectId', () => {
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, project_id: 'proj-7' })).toEqual({
      documentId: 'q3-board-deck',
      brief: 'a Q3 board deck',
      sourcePaths: ['/tmp/q3.md'],
      style: 'ppt',
      projectId: 'proj-7',
    });
  });

  it('defaults style to web and tolerates a brief-only project-bound creation', () => {
    const doc = parseSourceDocCreated(DOC_CREATED, { document_id: 'a-doc', kind: 'source', project_id: 'proj-1' });
    expect(doc).toEqual({ documentId: 'a-doc', brief: '', sourcePaths: [], style: 'web', projectId: 'proj-1' });
  });

  it('ignores demo and html doc creations -- those belong to the assist loop', () => {
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, kind: 'demo' })).toBeNull();
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, kind: 'html' })).toBeNull();
  });

  it('accepts UNBOUND source docs with projectId undefined -- unfiled docs are first-class (DES-UX-001 slice U)', () => {
    const unbound = parseSourceDocCreated(DOC_CREATED, payload);
    expect(unbound).toEqual({
      documentId: 'q3-board-deck',
      brief: 'a Q3 board deck',
      sourcePaths: ['/tmp/q3.md'],
      style: 'ppt',
    });
    expect(unbound?.projectId).toBeUndefined();
    // An empty project_id is treated as absent — unfiled, never a fabricated binding.
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, project_id: '' })?.projectId).toBeUndefined();
  });

  it('ignores other event types, malformed payloads, and slug-invalid document ids', () => {
    expect(parseSourceDocCreated('wicked.interactive.chat.posted', payload)).toBeNull();
    expect(parseSourceDocCreated(DOC_CREATED, 'not-an-object')).toBeNull();
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, document_id: '../escape' })).toBeNull();
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, document_id: 'Nope Caps' })).toBeNull();
    expect(parseSourceDocCreated(DOC_CREATED, { ...payload, document_id: undefined })).toBeNull();
  });

  it('drops non-string entries from source_paths rather than forwarding them to a prompt', () => {
    const doc = parseSourceDocCreated(DOC_CREATED, {
      ...payload,
      project_id: 'proj-x',
      source_paths: ['/ok', 42, null, ''],
    });
    expect(doc?.sourcePaths).toEqual(['/ok']);
  });

  it('carries projectId only when the doc is bound -- never fabricates one for an unfiled doc', () => {
    const bound = parseSourceDocCreated(DOC_CREATED, { ...payload, project_id: 'proj-7' });
    expect(bound?.projectId).toBe('proj-7');
    const unbound = parseSourceDocCreated(DOC_CREATED, payload);
    expect(unbound).not.toBeNull();
    expect(unbound && 'projectId' in unbound).toBe(false); // omitted, not present-as-undefined
    expect(unbound?.projectId).not.toBe('default');
  });
});

describe('draftProblem (the worker prompt seed)', () => {
  const doc = { documentId: 'my-doc', brief: 'line one\nline two\n\ttabbed', sourcePaths: [], style: 'web', projectId: 'proj-test' };

  it('is ALWAYS single-line — a PTY seat refuses embedded newlines (FINDING-011)', () => {
    const problem = draftProblem(doc, '/tmp/out.html');
    expect(problem).not.toMatch(/[\n\r\t]/);
    expect(problem).toContain('line one line two tabbed');
  });

  it('names the document, the style, and the exact output path', () => {
    const problem = draftProblem(doc, '/tmp/drafts/my-doc-v1.html');
    expect(problem).toContain('"my-doc"');
    expect(problem).toContain('style: web');
    expect(problem).toContain('/tmp/drafts/my-doc-v1.html');
  });

  it('tells the seat the skills folder is read-only, to write the draft only to the absolute outPath, and to self-check from that same path', () => {
    const outPath = '/tmp/drafts/proj__my-doc/attempt-r1/my-doc-v1.html';
    for (const problem of [draftProblem(doc, outPath), draftProblem(doc, outPath, undefined, { project: 'proj-test' })]) {
      expect(problem).toContain(outPath);
      expect(problem).toContain('The skills folder is read-only.');
      expect(problem).toContain('Use the Write tool or an absolute path in Bash');
      expect(problem).toContain('read it back for the self-check from that same absolute path');
      expect(problem).not.toContain('in the current directory');
      expect(problem).not.toMatch(/[\n\r\t]/);
    }
    // The recall clause no longer leaves the seat standing in the skill folder.
    expect(draftProblem(doc, outPath, undefined, { project: 'proj-test' })).toContain('Do not change to the skills folder');
  });

  it('says brief-only generation is the spec when there are no sources, and lists them when there are', () => {
    expect(draftProblem(doc, '/o')).toContain('the brief alone is the spec');
    expect(
      draftProblem({ ...doc, sourcePaths: ['/a.md', '/b/'] }, '/o'),
    ).toContain('Source materials to read: /a.md, /b/.');
  });

  it('caps a pasted-novel brief instead of ballooning the prompt', () => {
    const big = draftProblem({ ...doc, brief: 'x'.repeat(10_000) }, '/o');
    // Brief capped at 2000 + the (always-present) estate-tool grounding clause + the style's
    // format contract (F-046) + fixed words.
    expect(big.length).toBeLessThan(3700);
    expect(big).toContain('…');
  });

  it('grounds via the estate MCP tools PRIMARILY and names the snapshot as a FALLBACK — single-line (DES-GROUNDING-001 §3.3)', () => {
    // The PRIMARY grounding is the wicked-estate MCP index (the repo-less draft run passes the
    // projectGraph binding, so the worker's tools span all bound repos). The deliverable stays
    // the ABSOLUTE external-inbox path; the snapshot is now only a secondary/offline backup.
    const problem = draftProblem(doc, '/tmp/inbox/my-doc-v1.html', '/tmp/inbox/my-doc-repo');
    // PRIMARY: research via the estate tools, named explicitly, across all bound repos.
    expect(problem).toContain('wicked-estate MCP tools');
    expect(problem).toContain('SearchEntity');
    expect(problem).toContain('FetchContent');
    expect(problem).toContain('ContextBundle');
    expect(problem).toContain('RetrieveEntity/TraverseGraph');
    expect(problem).toContain('never placeholders');
    // FALLBACK: the snapshot path appears only as the offline backup, after the estate clause.
    expect(problem).toContain(
      'If the estate tools are unavailable, fall back to the offline repository snapshot at /tmp/inbox/my-doc-repo',
    );
    expect(problem.indexOf('wicked-estate MCP tools')).toBeLessThan(
      problem.indexOf('fall back to the offline repository snapshot'),
    );
    expect(problem).toContain('exactly this absolute file path: /tmp/inbox/my-doc-v1.html');
    expect(problem).not.toMatch(/[\n\r\t]/);
    // The snapshot PATH rides VERBATIM — never flattened, never truncated (Copilot, crew#313:
    // the snapshot sits at exactly one spelling; a respelled path grounds the worker on nothing).
    // The prompt budget is enforced BEFORE snapshotting via groundablePath, not by mangling.
    const longButLegal = `/inbox/${'p'.repeat(SNAPSHOT_PATH_MAX - 20)}`;
    expect(draftProblem(doc, '/o.html', longButLegal)).toContain(longButLegal);
    // WORST CASE stays bounded: pasted-novel brief (capped at 2000) + a guarded path (≤300)
    // + the (now always-present) estate-tool clause + fixed words.
    const worst = draftProblem({ ...doc, brief: 'x'.repeat(10_000) }, '/o.html', longButLegal);
    expect(worst.length).toBeLessThan(3900);
  });

  it('groundablePath guards the clause budget: verbatim-or-nothing (Copilot, crew#313)', () => {
    expect(groundablePath('/tmp/inbox/my-doc/repo')).toBe(true);
    expect(groundablePath(`/x/${'p'.repeat(SNAPSHOT_PATH_MAX)}`)).toBe(false); // over budget → degrade, never truncate
    expect(groundablePath('/tmp/has\nnewline')).toBe(false); // would kill the PTY prompt
    expect(groundablePath('/tmp/has\ttab')).toBe(false); // oneLine would respell it — refuse instead
    expect(groundablePath('p'.repeat(SNAPSHOT_PATH_MAX))).toBe(true); // exactly at budget rides
  });

  it('uses the estate tools for a resolved subject even if its snapshot is unavailable', () => {
    const problem = draftProblem(doc, '/tmp/out.html', undefined, undefined, { subjects: [{ name: 'fixture' }] });
    expect(problem).toContain('wicked-estate MCP tools');
    expect(problem).toContain('SearchEntity');
    // No snapshot ⇒ no offline-backup clause (nothing fabricated).
    expect(problem).not.toContain('fall back to the offline repository snapshot');
    expect(problem).not.toContain('repository snapshot');
    expect(problem).toContain('exactly this absolute file path: /tmp/out.html');
  });

  it('reviews a brief-only draft against the brief and supplied materials', () => {
    const problem = draftProblem(doc, '/tmp/out.html', undefined, undefined, { subjects: [], projectRepos: 0 });
    expect(problem).toContain('Review against the brief and supplied materials.');
    expect(problem).not.toContain('SearchEntity');
  });

  it('researches the project repositories when several exist and none was named', () => {
    const problem = draftProblem(doc, '/tmp/out.html', undefined, undefined, { subjects: [], projectRepos: 2, unnamedAmong: 2 });
    expect(problem).toContain('SearchEntity');
    expect(problem).toContain('Research across all bound repositories');
    expect(problem).not.toContain('Repository research is out of scope');
    expect(problem).toContain('do not present details from an arbitrary one');
  });
});

describe('recallClause / recallIntentObject (DES-MEM-FACETED-001 Phase 3, shared helper)', () => {
  it('builds the intent object from only the DEFINED axes — no undefined/null keys', () => {
    expect(recallIntentObject({ project: 'p1' })).toEqual({ project: 'p1' });
    expect(recallIntentObject({ project: 'p1', cli: 'claude', repo: 'r1' })).toEqual({
      project: 'p1',
      cli: 'claude',
      repo: 'r1',
    });
    // An axis left undefined never becomes a key — JSON.stringify carries only what was threaded.
    const json = JSON.stringify(recallIntentObject({ project: 'p1' }));
    expect(json).toBe('{"project":"p1"}');
    expect(json).not.toContain('undefined');
    expect(json).not.toContain('null');
    expect(json).not.toContain('cli');
    expect(json).not.toContain('repo');
  });

  it('returns undefined (→ omitted clause) for no intent and for an all-undefined intent', () => {
    expect(recallIntentObject(undefined)).toBeUndefined();
    expect(recallIntentObject({})).toBeUndefined();
    expect(recallClause(undefined)).toBe('');
    expect(recallClause({})).toBe('');
  });

  it('emits a single-line memory.recall clause carrying the intent JSON when an axis is present', () => {
    const clause = recallClause({ project: 'proj-test' });
    expect(clause).toContain('memory.recall');
    expect(clause).toContain('intent {"project":"proj-test"}');
    expect(clause).not.toMatch(/[\n\r\t]/);
  });

  it('directs governed seats to the scoped client without interpolating project names into the command', () => {
    const clause = recallClause({ project: "People's workshop" });
    const command = clause.match(/wicked-garden run scripts\/_estate_client\.py --readonly call '([^']+)'/);
    expect(JSON.parse(command?.[1] ?? 'null')).toEqual({
      tool: 'memory.recall', arguments: { query: 'task description', intent: {} },
    });
    expect(clause).toContain(`intent {"project":"People's workshop"}`);
    expect(clause).not.toMatch(/--db|cd \/tmp/);
    expect(clause).toContain('stop that lookup');
  });
});

describe('draftProblem recall clause (DES-MEM-FACETED-001 Phase 3)', () => {
  const doc = { documentId: 'my-doc', brief: 'a brief', sourcePaths: [], style: 'web', projectId: 'proj-test' };

  it('PRESENT with the correct project intent JSON when an intent with a project is passed', () => {
    const problem = draftProblem(doc, '/tmp/out.html', undefined, { project: 'proj-test' });
    expect(problem).toContain('call the wicked-estate MCP memory.recall tool with intent {"project":"proj-test"}');
    expect(problem).not.toMatch(/[\n\r\t]/); // still single-line (FINDING-011)
  });

  it('ABSENT when no intent / an empty intent is passed (back-compat — existing behavior)', () => {
    expect(draftProblem(doc, '/tmp/out.html')).not.toContain('memory.recall');
    expect(draftProblem(doc, '/tmp/out.html', undefined, {})).not.toContain('memory.recall');
    // The unfiled/no-intent prompt is byte-identical to before this phase.
    expect(draftProblem(doc, '/tmp/out.html', undefined, {})).toBe(draftProblem(doc, '/tmp/out.html'));
  });

  it('carries only the defined axes in the embedded JSON (no undefined/null keys)', () => {
    const problem = draftProblem(doc, '/tmp/out.html', undefined, { project: 'proj-test' });
    // The recall INTENT object is exactly {"project":...} — the closing brace right after the value
    // proves no cli/repo axis leaked in (a stray axis would push the brace past the value). A blanket
    // not.toContain('"cli"') can't be used: the propose clause legitimately carries a {"cli":"codex"}
    // example. undefined/null keys must never appear anywhere.
    expect(problem).toContain('intent {"project":"proj-test"} and');
    expect(problem).not.toContain('undefined');
  });

  it('unconditionally instructs the worker to submit reusable learnings to the proposal queue', () => {
    // The propose clause (DES-MEM-FACETED-001 write side) is present regardless of intent — every
    // worker may propose — and points at the estate MCP proposal.submit tool (a SAFE write: inert
    // until an operator approves it). Single-line by contract.
    const withIntent = draftProblem(doc, '/tmp/out.html', undefined, { project: 'p1' });
    const noIntent = draftProblem(doc, '/tmp/out.html', undefined, undefined);
    for (const p of [withIntent, noIntent]) {
      expect(p).toContain('proposal.submit');
      expect(p).toContain('kind_type "memory"');
      // the clause forbids leaking secrets/PII into shared memory
      expect(p).toContain('NEVER include secrets');
      expect(p).not.toMatch(/[\n\r\t]/);
    }
  });
});

describe('resolveProjectRepo (CREW-UX-8: the project → repo binding)', () => {
  const adapterWith = (
    members: Array<{ member_kind: string; member_ref: string }>,
    repos: Array<{ id: string; root_path: string }>,
  ) =>
    ({
      projectMembers: async () => members,
      listRepos: async () => repos,
    }) as unknown as CoreAdapter;

  it('resolves a crew.repo member through the repo registry to {repoRef, rootPath}', async () => {
    const adapter = adapterWith(
      [
        { member_kind: 'crew.run', member_ref: 'run-1' },
        { member_kind: 'crew.repo', member_ref: 'repo-1' },
      ],
      [{ id: 'repo-1', root_path: '/home/me/src/wicked-studio' }],
    );
    await expect(resolveProjectRepo(adapter, 'proj-7')).resolves.toEqual({
      repoRef: 'repo-1',
      rootPath: '/home/me/src/wicked-studio',
    });
  });

  it('returns undefined for a repo-less project (no crew.repo member)', async () => {
    const adapter = adapterWith([{ member_kind: 'crew.run', member_ref: 'run-1' }], []);
    await expect(resolveProjectRepo(adapter, 'proj-7')).resolves.toBeUndefined();
  });

  it('returns undefined for a STALE member whose repo left the registry — never a fabricated ref', async () => {
    const logged: string[] = [];
    const adapter = adapterWith([{ member_kind: 'crew.repo', member_ref: 'gone' }], []);
    await expect(resolveProjectRepo(adapter, 'proj-7', (m) => logged.push(m))).resolves.toBeUndefined();
    expect(logged.some((m) => m.includes('gone'))).toBe(true);
  });

  it('degrades to undefined when the adapter cannot answer (old addon / engine hiccup)', async () => {
    const throwing = {
      projectMembers: async () => {
        throw new Error('projects unsupported');
      },
    } as unknown as CoreAdapter;
    await expect(resolveProjectRepo(throwing, 'proj-7', () => {})).resolves.toBeUndefined();
    // A fake with NO projectMembers at all (the sibling tests' adapters) degrades the same way.
    await expect(resolveProjectRepo({} as CoreAdapter, 'proj-7', () => {})).resolves.toBeUndefined();
  });
});

describe('bus identity constants', () => {
  it('subscribes on an exact-type, domain-guarded filter ', () => {
    expect(INTERACTIVE_BUS_FILTER).toBe('wicked.interactive.doc.created@wicked-interactive');
    expect(INTERACTIVE_PRODUCER).toBe('wi-crew');
  });

  it('derives a deterministic idempotency key per attempt (document + run): a retry announces under its own key (A3)', () => {
    expect(draftIdempotencyKey('my-doc', undefined, 'run-1')).toBe('crew:interactive.draft:my-doc:run-1');
    expect(draftIdempotencyKey('my-doc', undefined, 'run-1')).toBe(draftIdempotencyKey('my-doc', undefined, 'run-1'));
    expect(draftIdempotencyKey('my-doc', undefined, 'run-2')).not.toBe(draftIdempotencyKey('my-doc', undefined, 'run-1'));
  });
});

describe('InteractiveHandoffLedger', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-idl-'));
  });
  afterEach(() => {
    removeScratch(dir);
  });

  it('records a launch durably — a fresh load sees it (restart-safe replay dedupe)', () => {
    const path = join(dir, 'ledger.json');
    const ledger = new InteractiveHandoffLedger(path);
    expect(ledger.has('doc-a')).toBe(false);
    ledger.recordLaunch('doc-a', 'run-1');
    const reloaded = new InteractiveHandoffLedger(path);
    expect(reloaded.has('doc-a')).toBe(true);
    expect(reloaded.get('doc-a')?.runId).toBe('run-1');
    expect(reloaded.get('doc-a')?.emittedAt).toBeUndefined();
  });

  it('tracks the emit and failure lifecycle', () => {
    const path = join(dir, 'ledger.json');
    const ledger = new InteractiveHandoffLedger(path);
    ledger.recordLaunch('doc-a', 'run-1');
    ledger.recordEmitted('doc-a');
    ledger.recordLaunch('doc-b', 'run-2');
    ledger.recordFailure('doc-b');
    const reloaded = new InteractiveHandoffLedger(path);
    expect(reloaded.get('doc-a')?.emittedAt).toBeTruthy();
    expect(reloaded.get('doc-b')?.failedAt).toBeTruthy();
    expect(reloaded.size()).toBe(2);
  });

  it('starts empty on a malformed file rather than killing the daemon', () => {
    const path = join(dir, 'ledger.json');
    writeFileSync(path, '{not json', 'utf8');
    const ledger = new InteractiveHandoffLedger(path);
    expect(ledger.size()).toBe(0);
    // …and recovers the file on the next write.
    ledger.recordLaunch('doc-a', 'run-1');
    expect(JSON.parse(readFileSync(path, 'utf8')).docs['doc-a'].runId).toBe('run-1');
  });
});

// ── The loop over a real (temp) bus, with a fake engine ─────────────────────────────────────

interface FakeAdapter {
  launches: LaunchRunInput[];
  registered: WorkflowDef[];
  fire: (event: CoreEvent) => void;
  asAdapter(): CoreAdapter;
}

/** Optional project→repo world for the CREW-UX-8 grounding path: projectMembers/listRepos
 *  answer from these fixtures. Omitted (the default) = an engine that cannot answer either —
 *  the graceful-degradation path every pre-existing test rides. */
interface RepoWorld {
  members?: Record<string, Array<{ member_kind: string; member_ref: string }>>;
  repos?: Array<{ id: string; root_path: string }>;
}

function fakeAdapter(repoWorld?: RepoWorld): FakeAdapter {
  const listeners = new Set<(e: CoreEvent) => void>();
  const state: FakeAdapter = {
    launches: [],
    registered: [],
    fire: (event) => {
      for (const l of listeners) l(event);
    },
    asAdapter() {
      return {
        registerWorkflow: async (def: WorkflowDef) => {
          state.registered.push(def);
          return def.id;
        },
        launchRun: async (input: LaunchRunInput) => {
          // The real adapter's cross-field rule (core/adapter.ts launchRun): projectGraph never rides without projectId.
          // A fake that accepted it let a test assert the broken launch as correct (W24).
          if (input.projectGraph !== undefined && input.projectId === undefined) {
            throw new Error('projectGraph is the PROJECT\'s graph, so the run must be filed into that project');
          }
          state.launches.push(input);
          return input.sessionId;
        },
        onEvent: (listener: (e: CoreEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        // The registry can always be LISTED (the real adapter's `listRepos` is a core method) — the
        // run-dir guard fails closed on an unlistable registry (codex on #506), so a fake that
        // cannot list would refuse every launch. Membership stays optional: no repo world = a
        // project the engine cannot answer members for (the pre-existing degradation path).
        listRepos: async () => repoWorld?.repos ?? [],
        ...(repoWorld !== undefined
          ? { projectMembers: async (projectId: string) => repoWorld.members?.[projectId] ?? [] }
          : {}),
      } as unknown as CoreAdapter;
    },
  };
  return state;
}

const SEATS = JSON.stringify([
  { key: 'stub', display_name: 'Stub', binary: 'stub', headless_invocation: 'stub {PROMPT}' },
]);

async function waitFor(cond: () => boolean, ms = 5000, step = 25): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, step));
  }
}

describe('startInteractiveDraftSubscriber (real bus, fake engine)', () => {
  let dir: string;
  let busDb: string;
  let subs: { stop(): Promise<void> | void }[];
  let probeEvents: Array<{ event_type: string; payload: unknown; producer_id?: string | null; idempotency_key?: string }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-ide-'));
    busDb = join(dir, 'bus.db');
    subs = [];
    probeEvents = [];
  });

  afterEach(async () => {
    for (const s of subs) await s.stop();
    removeScratch(dir);
  });

  async function emitDocCreated(
    bus: typeof import('wicked-bus'),
    documentId = 'spike-doc',
    overrides: Record<string, unknown> = {},
  ) {
    const db = bus.openDb({ db_path: busDb });
    const config = bus.loadConfig({ db_path: busDb });
    bus.emit(db, config, {
      event_type: DOC_CREATED,
      domain: 'wicked-interactive',
      subdomain: 'docs',
      payload: {
        document_id: documentId,
        kind: 'source',
        brief: 'a one-page overview of the wicked ecosystem',
        source_paths: [],
        style: 'web',
        ts: new Date().toISOString(),
        ...overrides,
      },
      producer_id: 'wi-service',
    });
  }

  /** Probe subscription capturing every wicked-interactive event on the temp bus. */
  function armProbe(bus: typeof import('wicked-bus')) {
    const db = bus.openDb({ db_path: busDb });
    const probe = bus.subscribe({
      db,
      plugin: 'test-probe',
      filter: '*@wicked-interactive',
      cursor_init: 'oldest',
      pollIntervalMs: 25,
      maxRetries: 0,
      handler: (e) => {
        probeEvents.push({
          event_type: e.event_type,
          payload: e.payload,
          producer_id: (e as { producer_id?: string | null }).producer_id ?? null,
          idempotency_key: e.idempotency_key,
        });
      },
    });
    subs.push(probe);
  }

  it('answers doc.created with ONE governed run, narrates, and announces the finished draft', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60, // fast heartbeat so the test observes the cadence, not just transitions
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    expect(sub).not.toBeNull();
    subs.push(sub!);
    armProbe(bus);

    // crew#935: the workflow is the engine's built-in `interactive-draft` preset, so the seam
    // registers no def of its own.
    expect(engine.registered).toEqual([]);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    expect(launch.workflow).toBe(INTERACTIVE_DRAFT_WORKFLOW);
    expect(launch.clisJson).toBe(SEATS);
    expect(launch.problem).toContain('"spike-doc"');
    // Per-run isolation (Copilot, crew#313): the deliverable lives in the run's OWN subdir.
    const outPath = join(draftDir, 'proj-7__spike-doc', 'spike-doc-v1.html');
    expect(launch.problem).toContain(outPath);

    // Narration reached the bus as wi-crew before any engine event: the pickup status.
    await waitFor(() =>
      probeEvents.some((e) => e.event_type === STATUS_POSTED && e.producer_id === INTERACTIVE_PRODUCER),
    );

    // Heartbeat: with no engine events at all, working statuses keep arriving (~every heartbeatMs).
    const beats = () =>
      probeEvents.filter(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'working',
      ).length;
    const before = beats();
    await waitFor(() => beats() >= before + 2);

    // Phase transition narration folds the run's own events into the thread, counted from the
    // run's PLANNED units (crew#935): the preset's creator sits behind the PA's `pa-scope`, and the
    // engine's floor added a `critique` — three units, none of them a crew floor unit.
    const planned = (ord: number, id: string, role: string) =>
      engine.fire({
        type: 'unitPlanned',
        session: launch.sessionId,
        ord,
        description: `${id} — draft spike-doc ||| instructions`,
        role,
        executorType: 'agent',
      } as unknown as CoreEvent);
    planned(1, 'pa-scope', 'neutral');
    planned(2, 'draft', 'creator');
    planned(3, 'critique', 'evaluator');
    engine.fire({ type: 'unitDispatched', session: launch.sessionId, ord: 1, attempt: 0 });
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          String((e.payload as { message?: string }).message).includes('Crew phase 1/3: rating the ask'),
      ),
    );
    engine.fire({ type: 'unitDispatched', session: launch.sessionId, ord: 2, attempt: 0 });
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          String((e.payload as { message?: string }).message).includes('Crew phase 2/3: planning and writing the draft (draft)'),
      ),
    );

    // Narration LADDER: council, seat choice, tools, gate — each event ADVANCES the line, so
    // the heartbeat repeats progress instead of echoing one thin phrase (user feedback).
    const narrated = (needle: string) => () =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          String((e.payload as { message?: string }).message).includes(needle),
      );
    engine.fire({ type: 'councilConvened', session: launch.sessionId, ord: 2, clis: ['a', 'b', 'c'] });
    await waitFor(narrated('3-seat council to pick who plans and writes the draft'));
    engine.fire({ type: 'unitDistributed', session: launch.sessionId, ord: 2, cli: 'stub', agreement_pct: 100 });
    await waitFor(narrated('picked stub'));
    // wicked-core#590 S5: a `teamed` frame (no council convened; the council-only fields are null)
    // is narrated as a routing, never as a council pick.
    engine.fire({
      type: 'unitDistributed',
      session: launch.sessionId,
      ord: 2,
      cli: 'stub',
      routingMethod: 'teamed',
      agreementPct: null,
      returned: null,
      seated: null,
      dissent: null,
      degradedReason: null,
    } as unknown as CoreEvent);
    await waitFor(narrated('Routed stub for draft'));
    expect(
      probeEvents.filter(
        (e) =>
          e.event_type === STATUS_POSTED &&
          /Routed stub/.test(String((e.payload as { message?: string }).message)) &&
          /council|agreement|picked/i.test(String((e.payload as { message?: string }).message)),
      ),
    ).toEqual([]);
    engine.fire({ type: 'toolInvoked', session: launch.sessionId, ord: 2, attempt: 0, tools: ['Write', 'Write', 'Read'] });
    await waitFor(narrated('using Write, Read'));
    engine.fire({ type: 'gateDecided', session: launch.sessionId, ord: 2, allow: true });
    await waitFor(narrated('Gate approved the draft — crew checks the file before it lands'));
    // Wave 6: the honest gate (F-7R2-005) and the fenced worker (F-7R2-012) reach the thread, and
    // every line is stamped per run + unit (F-4R2-005) so a skin keys narration per unit.
    engine.fire({
      type: 'gateEvaluated',
      session: launch.sessionId,
      ord: 2,
      ungated: true,
      ungatedReason: 'no judge: no eligible judge seat distinct from creator `stub`',
    } as unknown as CoreEvent);
    await waitFor(narrated('UNGATED — no judge'));
    // (wicked-core judge fallback) A gate judged by a fallback seat reaches the thread in the engine's words.
    engine.fire({
      type: 'gateEvaluated',
      session: launch.sessionId,
      ord: 2,
      ungated: false,
      assurance: { judgeFallbacks: [{ seat: 'agy', preferred: ['codex'], reason: 'codex benched: x', label: 'judge: agy (fallback; codex benched: x)' }] },
    } as unknown as CoreEvent);
    await waitFor(narrated('judge: agy (fallback; codex benched: x)'));
    engine.fire({
      type: 'workerToolCallDenied',
      session: launch.sessionId,
      ord: 2,
      attempt: 0,
      cli: 'stub',
      carrier: 'acp',
      role: 'creator',
      tool: 'Bash',
      command: 'gh pr create',
      reason: 'remote-write fence',
      remedy: "delivery is performed by the run's deliver phase",
    } as unknown as CoreEvent);
    await waitFor(narrated('asked to run `gh pr create` — refused'));
    const stamped = probeEvents.find(
      (e) => e.event_type === STATUS_POSTED && String((e.payload as { message?: string }).message).includes('UNGATED'),
    );
    expect((stamped!.payload as { run_id?: string }).run_id).toBe(launch.sessionId);
    expect((stamped!.payload as { unit_ord?: number }).unit_ord).toBe(2);
    // The engine's floor addition reviews the draft; no crew floor unit follows it (crew#935).
    engine.fire({ type: 'unitDispatched', session: launch.sessionId, ord: 3, attempt: 0 });
    await waitFor(narrated('Crew phase 3/3: reviewing the draft (critique)'));
    engine.fire({ type: 'gateDecided', session: launch.sessionId, ord: 3, allow: true });
    await waitFor(narrated('Gate approved critique'));

    // The worker "wrote" the draft; completion announces it by path with the deterministic key.
    mkdirSync(join(draftDir, 'proj-7__spike-doc'), { recursive: true });
    writeFileSync(outPath, '<html><body><h1>Draft</h1></body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });
    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED));
    const draft = probeEvents.find((e) => e.event_type === DRAFT_COMPLETED)!;
    expect((draft.payload as { html_path?: string }).html_path).toBe(outPath);
    expect((draft.payload as { document_id?: string }).document_id).toBe('spike-doc');
    expect(draft.producer_id).toBe(INTERACTIVE_PRODUCER);
    expect(draft.idempotency_key).toBe(draftIdempotencyKey('spike-doc', 'proj-7', launch.sessionId));
    expect((draft.payload as { run_id?: string }).run_id).toBe(launch.sessionId);

    // …and closes out with a complete status.
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'complete',
      ),
    );
    expect(sub!.ledger.get(keyOf('spike-doc'))?.emittedAt).toBeTruthy();
  });

  it('a REPLAYED doc.created launches no second run (ledger dedupe), and a second completion emits no second draft', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);

    // Redelivery/replay: the same creation arrives again (at-least-once semantics).
    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await new Promise((r) => setTimeout(r, 300));
    expect(engine.launches.length, 'a replayed doc.created must not double-launch').toBe(1);

    // Complete the run; then complete it "again" (a redelivered terminal event).
    const runId = engine.launches[0]!.sessionId;
    const outPath = join(draftDir, 'proj-7__spike-doc', 'spike-doc-v1.html');
    mkdirSync(join(draftDir, 'proj-7__spike-doc'), { recursive: true });
    writeFileSync(outPath, '<html><body>ok</body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: runId });
    await waitFor(() => sub!.ledger.get(keyOf('spike-doc'))?.emittedAt !== undefined);
    engine.fire({ type: 'sessionCompleted', session: runId }); // in-flight entry is gone — a no-op
    armProbe(bus);
    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED));
    await new Promise((r) => setTimeout(r, 200));
    expect(
      probeEvents.filter((e) => e.event_type === DRAFT_COMPLETED).length,
      'exactly one draft.completed for the doc',
    ).toBe(1);

    // And a RESTART (fresh subscriber, same ledger) still refuses to relaunch.
    await sub!.stop();
    const engine2 = fakeAdapter();
    const sub2 = await startInteractiveDraftSubscriber(engine2.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub2!);
    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await new Promise((r) => setTimeout(r, 300));
    expect(engine2.launches.length, 'the durable ledger survives a restart').toBe(0);
  });


  it('a same-slug document in ANOTHER project is another document: its own run, its own ledger row, its own announce (crew#809)', async () => {
    // Red before crew#809: W12 chapter 30 — the same brief asked in two projects 9 minutes apart; the
    // second doc.created was logged "already answered — replay ignored" and project B's document stayed
    // at head 0 forever (the ledger, the in-flight scan and the idempotency key were all keyed by the
    // slug alone, though a slug is only unique within one project).
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const logs: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: (m) => logs.push(m),
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'welcome-page', { project_id: 'proj-a' });
    await waitFor(() => engine.launches.length === 1);
    await emitDocCreated(bus, 'welcome-page', { project_id: 'proj-b' });
    await waitFor(() => engine.launches.length === 2, 3000);
    expect(logs.some((m) => m.includes('already answered')), logs.join('\n')).toBe(false);
    const [a, b] = engine.launches as [LaunchRunInput, LaunchRunInput];
    expect(a.projectId).toBe('proj-a');
    expect(b.projectId).toBe('proj-b');
    // Each mount gets its own write root (studio's binding accepts `<mount>__<doc>`).
    expect(a.extraWriteRoots).toEqual([join(draftDir, 'proj-a__welcome-page')]);
    expect(b.extraWriteRoots).toEqual([join(draftDir, 'proj-b__welcome-page')]);
    expect(sub!.ledger.get(draftHandoffKey('welcome-page', 'proj-a'))?.runId).toBe(a.sessionId);
    expect(sub!.ledger.get(draftHandoffKey('welcome-page', 'proj-b'))?.runId).toBe(b.sessionId);
    expect(sub!.ledger.has('welcome-page')).toBe(false); // no bare (unfiled) row was written for either

    // The replay rule still holds WITHIN a project.
    await emitDocCreated(bus, 'welcome-page', { project_id: 'proj-a' });
    await new Promise((r) => setTimeout(r, 300));
    expect(engine.launches.length).toBe(2);
    expect(logs.some((m) => m.includes('already answered'))).toBe(true);

    // Both drafts complete: two announces, each under its own idempotency key and project.
    for (const mount of ['proj-a', 'proj-b']) {
      writeFileSync(join(draftDir, `${mount}__welcome-page`, 'welcome-page-v1.html'), '<html><body>ok</body></html>', 'utf8');
    }
    engine.fire({ type: 'sessionCompleted', session: a.sessionId });
    engine.fire({ type: 'sessionCompleted', session: b.sessionId });
    await waitFor(() => probeEvents.filter((e) => e.event_type === DRAFT_COMPLETED).length === 2, 8000);
    const announces = probeEvents.filter((e) => e.event_type === DRAFT_COMPLETED);
    expect(announces.map((e) => e.idempotency_key).sort()).toEqual(
      [draftIdempotencyKey('welcome-page', 'proj-a', a.sessionId), draftIdempotencyKey('welcome-page', 'proj-b', b.sessionId)].sort(),
    );
    expect(announces.map((e) => (e.payload as { project_id?: string }).project_id).sort()).toEqual(['proj-a', 'proj-b']);
    await waitFor(() => sub!.ledger.get(draftHandoffKey('welcome-page', 'proj-b'))?.emittedAt !== undefined);
    expect(sub!.ledger.get(draftHandoffKey('welcome-page', 'proj-a'))?.emittedAt).toBeTruthy();

    // Deleting project A's document keeps project B's row AND the unfiled document's (the delete sweep's `keep`).
    expect(isAnotherProjectsDraftKey(draftHandoffKey('welcome-page', 'proj-b'), 'welcome-page', 'proj-a')).toBe(true);
    expect(isAnotherProjectsDraftKey(draftHandoffKey('welcome-page', 'proj-a'), 'welcome-page', 'proj-a')).toBe(false);
    expect(isAnotherProjectsDraftKey('welcome-page', 'welcome-page', 'proj-a')).toBe(true); // the UNFILED document's row
    expect(isAnotherProjectsDraftKey('welcome-page', 'welcome-page', undefined)).toBe(false); // deleting the unfiled one drops it
    expect(isAnotherProjectsDraftKey(draftHandoffKey('welcome-page', 'proj-a'), 'welcome-page', undefined)).toBe(true);
    const ledgerKeep = sub!.ledger;
    ledgerKeep.recordLaunch('welcome-page', 'run-unfiled');
    const removed = ledgerKeep.removeDoc('welcome-page', (key) => isAnotherProjectsDraftKey(key, 'welcome-page', 'proj-a'));
    expect(removed).toEqual([draftHandoffKey('welcome-page', 'proj-a')]);
    expect(ledgerKeep.has(draftHandoffKey('welcome-page', 'proj-b'))).toBe(true);
    expect(ledgerKeep.has('welcome-page')).toBe(true);
  });

  it('keys: unfiled keeps the bare legacy spelling; filed carries the project partition', () => {
    expect(draftHandoffKey('my-doc')).toBe('my-doc');
    expect(draftHandoffKey('my-doc', 'default')).toBe('my-doc'); // the mount alias is not a project
    expect(draftHandoffKey('my-doc', 'proj-7')).toBe('my-doc:draft:p-proj-7');
    expect(draftIdempotencyKey('my-doc', undefined, 'r1')).toBe('crew:interactive.draft:my-doc:r1');
    expect(draftIdempotencyKey('my-doc', 'proj-7', 'r1')).toBe('crew:interactive.draft:my-doc:p-proj-7:r1');
  });

  it("studio's brand-learn scratch document launches NO draft run — it is a theme-learning pad, not a request (crew#811)", async () => {
    // Red before crew#811: W12 chapter 23 — Learn from a brand created `brand-learn` (kind source, a fixed
    // brief) and this seam answered it with governed run 1c04074a, a council + worker spend on a scratch pad.
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const logs: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      log: (m) => logs.push(m),
    });
    subs.push(sub!);
    expect(STUDIO_SCRATCH_DOC_NAME).toBe('brand-learn');
    await emitDocCreated(bus, STUDIO_SCRATCH_DOC_NAME, {
      project_id: 'proj-7',
      brief: `${STUDIO_SCRATCH_DOC_BRIEF_PREFIX}. Each "learn from a brand" run on the /theme page points the bridge at a source and reads the learned tokens back from this document\u2019s workspace.`,
    });
    await emitDocCreated(bus, 'real-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(engine.launches.map((l) => l.problem).join('\n')).not.toContain('brand-learn');
    expect(engine.launches.length).toBe(1);
    expect(sub!.ledger.has(draftHandoffKey(STUDIO_SCRATCH_DOC_NAME, 'proj-7'))).toBe(false);
    expect(logs.some((m) => m.includes('brand-learn') && m.includes('crew#811'))).toBe(true);
    expect(sub!.inFlightDocs()).not.toContain(STUDIO_SCRATCH_DOC_NAME);
    // A person's OWN document that happens to be named brand-learn (an ordinary brief) is drafted: the
    // name alone does not establish scratch provenance (codex r1) — the fixed brief does.
    await emitDocCreated(bus, STUDIO_SCRATCH_DOC_NAME, { project_id: 'proj-8', brief: 'A one-page guide to learning our brand voice.' });
    await waitFor(() => engine.launches.length === 2, 3000);
    expect(engine.launches[1]!.problem).toContain('"brand-learn"');
  });
  it('a failed run posts an error status, records the failure, and emits no draft', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    engine.fire({ type: 'sessionFailed', session: engine.launches[0]!.sessionId, ord: 1 });
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED && (e.payload as { state?: string }).state === 'error',
      ),
    );
    expect(probeEvents.some((e) => e.event_type === DRAFT_COMPLETED)).toBe(false);
    expect(sub!.ledger.get(keyOf('spike-doc'))?.failedAt).toBeTruthy();
  });

  // ── crew#621 / crew#504: the document floor, re-derived by crew ────────────────────────────
  //
  // Both agent phases used to gate `ungated: true`, so a document that breached the brief's hard
  // constraints — a ~3.4-page web layout for a two-page A4 brief, literal placeholder copy,
  // invented "acceptance record" proof rows — reached the canvas as "done" on the worker's word.
  // The seam now re-runs the `wicked-garden-draft` self-check on the SAVED file before it
  // announces, and a breach fails the draft naming the rule.
  it('does NOT land a draft that breaches the document floor: no draft.completed, an error naming the rule, the failure recorded', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const checked: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      skillHeld: () => true, // the floor is armed only when the skill is published
      draftFloorIo: {
        gardenRoot: () => '/garden',
        run: async (argv: string[]) => {
          checked.push(argv.join(' '));
          return {
            stdout: JSON.stringify({
              checks: {
                claims: { ok: false, by_kind: { placeholder: 1, 'mock-unlabelled': 1 } },
                contrast: { ok: true, contrast_failures: 0, size_failures: 0 },
                pages: { pages: 4, budget: 2, exact: true, verified: false, summary: 'pages: 4 (html-estimate)' },
              },
            }),
            code: 1,
          };
        },
      },
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    // "two pages" in the brief → an exact budget of 2, which the floor is run with.
    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7', brief: 'a two pages A4 brochure' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    const outPath = join(draftDir, 'proj-7__spike-doc', 'spike-doc-v1.html');
    mkdirSync(join(draftDir, 'proj-7__spike-doc'), { recursive: true });
    writeFileSync(outPath, '<html><body><p>TODO: the customer quote</p></body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });

    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'error' &&
          String((e.payload as { message?: string }).message).includes('document floor'),
      ),
    );
    const err = probeEvents
      .filter((e) => e.event_type === STATUS_POSTED && (e.payload as { state?: string }).state === 'error')
      .pop()!;
    const message = String((err.payload as { message?: string }).message);
    expect(message).toContain('1 placeholder');
    expect(message).toContain('1 mock-unlabelled');
    expect(message).toContain('budget is 2 printed page(s)');
    expect(message).toContain(outPath);
    // The check ran on the SAVED file, with the budget the brief implied.
    expect(checked[0]).toContain(outPath);
    expect(checked[0]).toContain('--pages 2 --exact');
    // Nothing was landed on the canvas, and the doc is not marked emitted.
    await new Promise((r) => setTimeout(r, 200));
    expect(probeEvents.filter((e) => e.event_type === DRAFT_COMPLETED)).toEqual([]);
    expect(sub!.ledger.get(keyOf('spike-doc'))?.emittedAt).toBeUndefined();
  });

  it('keeps the document BUSY while the floor is still judging it — an iteration ask must not race the first draft (codex on crew#725)', async () => {
    // Red before the finalizing gate: `sessionCompleted` dropped the doc from `inFlight` before
    // the (up to 120 s) floor ran, so `inFlightDocs()` — what the chat seam serializes asks on —
    // reported the doc idle while its first draft was still being judged.
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    let release: (() => void) | null = null;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      skillHeld: () => true,
      draftFloorIo: {
        gardenRoot: () => '/garden',
        run: async () => {
          await held; // the floor is still running
          return { stdout: JSON.stringify({ checks: { claims: { ok: true }, contrast: { ok: true }, leaks: { ok: true }, notes: { ok: true } } }), code: 0 };
        },
      },
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    const outPath = join(draftDir, 'proj-7__spike-doc', 'spike-doc-v1.html');
    mkdirSync(join(draftDir, 'proj-7__spike-doc'), { recursive: true });
    writeFileSync(outPath, '<html><body><h1>Draft</h1></body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });

    // The run is terminal and its flight is gone, but the doc is NOT free: the floor is judging it.
    await new Promise((r) => setTimeout(r, 100));
    expect(sub!.inFlightDocs()).toContain('spike-doc');
    release!();
    await waitFor(() => sub!.ledger.get(keyOf('spike-doc'))?.emittedAt !== undefined);
    await waitFor(() => !sub!.inFlightDocs().includes('spike-doc'));
  });

  it('A6/G12: the floor requires this run\'s notes.json and run id, and what it checked is recorded by run', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const landings = new LandingRecordStore(join(dir, 'landings'));
    const argvs: string[] = [];
    // A stale notes.json from an earlier run never stands in for this run's.
    mkdirSync(join(draftDir, 'proj-7__spike-doc'), { recursive: true });
    writeFileSync(join(draftDir, 'proj-7__spike-doc', 'notes.json'), '{"stale":true}', 'utf8');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      skillHeld: () => true,
      landings,
      draftFloorIo: {
        gardenRoot: () => '/garden',
        run: async (argv: string[]) => {
          argvs.push(argv.join(' '));
          return {
            stdout: JSON.stringify({
              checks: { claims: { ok: true }, contrast: { ok: true }, leaks: { ok: true }, notes: { ok: true }, pages: { pages: 1, verified: true } },
            }),
            code: 0,
          };
        },
      },
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7', brief: 'a one-pager' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    const notesPath = join(draftDir, 'proj-7__spike-doc', 'notes.json');
    expect(existsSync(notesPath)).toBe(false);
    // The task names the notes file and the run id the leak scan reads.
    expect(launch.problem).toContain(`--notes ${notesPath} --run-id ${launch.sessionId}`);
    expect(launch.problem).toContain(`NOTES (required): write ${notesPath}`);
    const outPath = join(draftDir, 'proj-7__spike-doc', 'spike-doc-v1.html');
    writeFileSync(outPath, '<html><body><h1>Draft</h1></body></html>', 'utf8');
    writeFileSync(notesPath, JSON.stringify({ left_out: [{ claim: 'p95 40 ms', why: 'no record' }], sources: [], assumptions: [] }), 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });

    await waitFor(() => sub!.ledger.get(keyOf('spike-doc'))?.emittedAt !== undefined);
    expect(argvs[0]).toContain(`--notes ${notesPath} --run-id ${launch.sessionId}`);
    const rec = landings.get('proj-7/spike-doc', launch.sessionId!);
    expect(rec?.floor).toEqual({ verdict: 'pass', pages: { count: 1, measured: true, budget: 1, exact: true }, summary: 'the draft floor met every rule on the saved document' });
    expect(rec?.notes).toEqual({ left_out: [{ claim: 'p95 40 ms', why: 'no record' }], sources: [], assumptions: [] });
    expect(rec?.struck).toEqual([]);
    expect(rec?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lands the draft when the floor passes, and discloses a floor that could not be re-derived', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      skillHeld: () => true,
      // No plugin root on this machine: the floor cannot run, which is DISCLOSED, never a pass
      // and never a failure of document generation.
      draftFloorIo: { gardenRoot: () => null },
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    const outPath = join(draftDir, 'proj-7__spike-doc', 'spike-doc-v1.html');
    mkdirSync(join(draftDir, 'proj-7__spike-doc'), { recursive: true });
    writeFileSync(outPath, '<html><body><h1>Draft</h1></body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });

    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED));
    expect(
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          String((e.payload as { message?: string }).message).includes('could not be re-derived'),
      ),
      'the reader is told the floor did not run',
    ).toBe(true);
    expect(sub!.ledger.get(keyOf('spike-doc'))?.emittedAt).toBeTruthy();
  });

  // ── crew#311: the deliverable floor ────────────────────────────────────────────────────────
  //
  // THE REPRODUCER, at the seam. A draft run's worker had its Write policy-denied, so no file
  // was ever produced — and the unit still passed its execution gate on ~200 chars of narration.
  // The seam now DECLARES the draft path as the run's deliverable, so the engine runs crew's
  // floor phase, that phase exits non-zero, and the RUN FAILS. The thread must say which file
  // was expected and what was found, and must announce no draft.
  it('DECLARES the draft file as the run deliverable so a run that writes nothing FAILS its gate', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'spike-doc');
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    const outPath = join(draftDir, '_unfiled__spike-doc', 'spike-doc-v1.html');
    // The declaration IS the fix: without it the engine composes no floor phase and the only
    // check left is the 200-char prose floor the reproducer cleared.
    expect(launch.requireDeliverables).toEqual([outPath]);

    // The engine runs the floor, it finds nothing, and the run fails carrying the floor's own
    // report as `stepFailed.detail`.
    const denied =
      '[wicked-crew] EXPECTED: ' + outPath + '\n' +
      '[wicked-crew] FOUND:    (nothing)\n' +
      '[wicked-crew] MISSING:  ' + outPath + ' (does not exist)\n' +
      '[wicked-crew] DELIVERABLE FLOOR FAILED — the run reported done without producing the artifact(s) it was launched to produce.\n[exit 1]';
    engine.fire({
      type: 'stepFailed',
      session: launch.sessionId,
      ord: 2,
      attempt: 0,
      detail: denied,
      failureKind: 'workerError',
    });
    engine.fire({ type: 'sessionFailed', session: launch.sessionId, ord: 2 });

    await waitFor(() =>
      probeEvents.some(
        (e) => e.event_type === STATUS_POSTED && (e.payload as { state?: string }).state === 'error',
      ),
    );
    const err = probeEvents.filter(
      (e) => e.event_type === STATUS_POSTED && (e.payload as { state?: string }).state === 'error',
    ).pop()!;
    const message = String((err.payload as { message?: string }).message);
    // HONEST: names the artifact that was expected and says nothing was found.
    expect(message).toContain(outPath);
    expect(message).toContain('DELIVERABLE FLOOR FAILED');
    // `oneLine` collapses the report's runs of whitespace onto the single-line status.
    expect(message).toContain('FOUND: (nothing)');
    // No phantom draft, and the ledger records the failure so a replay can retry.
    expect(probeEvents.some((e) => e.event_type === DRAFT_COMPLETED)).toBe(false);
    expect(sub!.ledger.get('spike-doc')?.failedAt).toBeTruthy();
  });

  it('a FAILED LAUNCH closes the thread with an error status and writes no ledger row (a replay can retry)', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const adapter = engine.asAdapter();
    (adapter as unknown as { launchRun: unknown }).launchRun = async () => {
      throw new Error('engine is busy');
    };
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    // The 'processing' pickup was posted, then the launch failure closed it out as an error…
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'error' &&
          String((e.payload as { message?: string }).message).includes('engine is busy'),
      ),
    );
    // …and no ledger row exists, so a later replay (e.g. DLQ redrive) gets a real retry.
    expect(sub!.ledger.has(keyOf('spike-doc'))).toBe(false);
    expect(engine.launches.length).toBe(0);
  });

  it('FILES the run when doc.created carries project_id — and reports it via onRunFiled (P7 DEFECT-1 regression)', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const filed: Array<[string, string]> = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      onRunFiled: (runId, projectId) => filed.push([runId, projectId]),
      log: () => {},
    });
    subs.push(sub!);

    // Project-bound doc → the launch carries projectId and the post-commit hook fires.
    await emitDocCreated(bus, 'bound-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    expect(engine.launches[0]!.projectId).toBe('proj-7');
    expect(filed).toEqual([[engine.launches[0]!.sessionId, 'proj-7']]);
    // crew#263: the launch DECLARES the draft inbox as an extra write root. Without it the
    // wrapped-CLI boundary denies the deliverable write and fails the run AFTER the draft is
    // produced (run eed69dfa) — the declared outPath must be inside a declared root. And the
    // root is the run's OWN subdir, never the shared draftDir (Copilot, crew#313: wholesale
    // declaration = cross-project read/write exposure).
    expect(engine.launches[0]!.extraWriteRoots).toEqual([join(dir, 'drafts', 'proj-7__bound-doc')]);

    // Unbound doc → an UNFILED governed run (DES-UX-001 slice U): the launch happens, the
    // projectId key is OMITTED (never a fabricated 'default'), and onRunFiled does NOT fire —
    // there is no project to attach the membership to (CREW-UX-2: project_id null on the DTO).
    await emitDocCreated(bus, 'unbound-doc');
    await waitFor(() => engine.launches.length === 2);
    const unfiled = engine.launches[1]!;
    expect(unfiled.projectId).toBeUndefined();
    expect('projectId' in unfiled).toBe(false);
    expect(unfiled.workflow).toBe(INTERACTIVE_DRAFT_WORKFLOW);
    expect(unfiled.problem).toContain('"unbound-doc"');
    // The launch is otherwise IDENTICAL to the bound one: same write-root SHAPE (crew#263) —
    // its own per-run subdir, disjoint from every other run's (Copilot, crew#313).
    expect(unfiled.extraWriteRoots).toEqual([join(dir, 'drafts', '_unfiled__unbound-doc')]);
    // …and the same ledger row shape, so replay dedupe works for unfiled docs too.
    expect(sub!.ledger.get('unbound-doc')?.runId).toBe(unfiled.sessionId);
    expect(filed).toHaveLength(1); // still only the bound doc's filing
  });

  /** A real (plain-dir) repo fixture the v4 snapshot path can clone/copy from. */
  function seedRepoFixture(name = 'the-repo'): string {
    const root = join(dir, name);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'README.md'), '# the real studio project\n', 'utf8');
    writeFileSync(join(root, 'src', 'main.ts'), 'export const real = true;\n', 'utf8');
    return root;
  }

  /** Every path under `root` with its contents — a byte-level fingerprint of a live checkout. */
  function readdirDeep(root: string): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else out.push([p.slice(root.length), readFileSync(p, 'utf8')]);
      }
    };
    walk(root);
    return out;
  }

  it('SNAPSHOTS the repo into the inbox BEFORE the launch and grounds the task on the snapshot — the launch stays UNBOUND (CREW-UX-8 v4)', async () => {
    const bus = await import('wicked-bus');
    const repoRoot = seedRepoFixture();
    const engine = fakeAdapter({
      members: {
        'proj-repo': [
          { member_kind: 'crew.run', member_ref: 'run-0' },
          { member_kind: 'crew.repo', member_ref: 'repo-studio' },
        ],
        'proj-bare': [{ member_kind: 'crew.run', member_ref: 'run-1' }],
      },
      repos: [{ id: 'repo-studio', root_path: repoRoot }],
    });
    const draftDir = join(dir, 'drafts');
    let snapshotExistedAtLaunch = false;
    const adapter = engine.asAdapter();
    const inner = adapter.launchRun.bind(adapter);
    (adapter as unknown as { launchRun: unknown }).launchRun = async (input: LaunchRunInput) => {
      // The ORDER is the contract: the snapshot must be on disk before launchRun resolves —
      // a worker grounded on a path that appears later would race its own recon phase.
      snapshotExistedAtLaunch = existsSync(join(draftDir, 'proj-repo__repo-doc', 'repos', 'repo-studio', 'README.md'));
      return inner(input);
    };
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);

    // Bound to a repo-backed project → the task names the in-inbox SNAPSHOT to read, and the
    // launch carries NO repoRef and keeps the ONE unbound write shape (external inbox
    // deliverable + extraWriteRoots): a repoRef binding kills the session (wicked-core#293)
    // and the unbound boundary denies live-repo reads (wicked-core#294) — the snapshot sits
    // inside extraWriteRoots, which are readable (wicked-core#259).
    await emitDocCreated(bus, 'repo-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 1);
    const grounded = engine.launches[0]!;
    // Per-run isolation (Copilot, crew#313): snapshot AND deliverable live inside the run's
    // OWN subdir, which is the ONE declared write root — another project's worker has no path
    // into this project's source.
    const runDir = join(draftDir, 'proj-repo__repo-doc');
    // F-046: one snapshot per SUBJECT repo, under repos/<repo id> (ids are unique; names collide —
    // codex on #506); the task still calls the repo by its NAME beside the path.
    const snapDir = join(runDir, 'repos', 'repo-studio');
    expect(snapshotExistedAtLaunch, 'snapshot must exist before launchRun').toBe(true);
    // The project's sole repo IS the subject, and the task says so.
    expect(grounded.problem).toContain('This document is ABOUT the repository the-repo');
    expect('repoRef' in grounded).toBe(false);
    // PRIMARY grounding is the estate MCP index; the snapshot is named only as the offline
    // fallback (DES-GROUNDING-001 §3.3).
    expect(grounded.problem).toContain('wicked-estate MCP tools');
    expect(grounded.problem).toContain(
      `If the estate tools are unavailable, fall back to the offline repository snapshot at ${snapDir}`,
    );
    expect(grounded.problem).not.toContain(repoRoot); // the live root never reaches the task
    expect(grounded.problem).toContain(
      `exactly this absolute file path: ${join(runDir, 'repo-doc-v1.html')}`,
    );
    expect(grounded.extraWriteRoots).toEqual([runDir]);
    expect(grounded.problem).not.toMatch(/[\n\r]/);
    expect(grounded.projectId).toBe('proj-repo'); // filing is unaffected by the unbound launch
    // The snapshot holds the repo's REAL content, inside the readable inbox.
    expect(readFileSync(join(snapDir, 'README.md'), 'utf8')).toContain('the real studio project');
    expect(readFileSync(join(snapDir, 'src', 'main.ts'), 'utf8')).toContain('real = true');

    // Bound to a REPO-LESS project → launches exactly as today: no clause, no snapshot dir,
    // same write shape.
    await emitDocCreated(bus, 'bare-doc', { project_id: 'proj-bare' });
    await waitFor(() => engine.launches.length === 2);
    const bare = engine.launches[1]!;
    expect('repoRef' in bare).toBe(false);
    // A repository-less project uses the brief and supplied sources.
    expect(bare.problem).toContain('Review against the brief and supplied materials.');
    expect(bare.problem).not.toContain('fall back to the offline repository snapshot');
    expect(bare.problem).toContain(join(draftDir, 'proj-bare__bare-doc', 'bare-doc-v1.html'));
    expect(bare.extraWriteRoots).toEqual([join(draftDir, 'proj-bare__bare-doc')]);
    expect(existsSync(join(draftDir, 'proj-bare__bare-doc', 'repos'))).toBe(false);

    // UNBOUND doc → no membership lookup at all: no clause, no projectId, same write shape.
    await emitDocCreated(bus, 'free-doc');
    await waitFor(() => engine.launches.length === 3);
    const free = engine.launches[2]!;
    expect('repoRef' in free).toBe(false);
    expect('projectId' in free).toBe(false);
    // An unfiled draft uses the same brief-only source policy.
    expect(free.problem).toContain('Review against the brief and supplied materials.');
    expect(free.problem).not.toContain('fall back to the offline repository snapshot');
    expect(free.extraWriteRoots).toEqual([join(draftDir, '_unfiled__free-doc')]);

    // ISOLATION is the point (Copilot, crew#313): no launch ever declares the SHARED root, and
    // the grounded run's snapshot is invisible to every other run's declared root.
    for (const l of engine.launches) expect(l.extraWriteRoots).not.toEqual([draftDir]);
    expect(free.extraWriteRoots![0]!.startsWith(join(draftDir, 'proj-repo__repo-doc'))).toBe(false);
  });

  it('DEGRADES HONESTLY when the repo cannot be snapshotted: ungrounded launch + a visible status note (CREW-UX-8 v4)', async () => {
    const bus = await import('wicked-bus');
    const repoRoot = seedRepoFixture(); // ~50 bytes — over a 10-byte budget
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'repo-studio' }] },
      repos: [{ id: 'repo-studio', root_path: repoRoot }],
    });
    const logged: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      repoSnapshotMaxBytes: 10,
      log: (m) => logged.push(m),
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'big-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 1);
    // The launch HAPPENED — degradation never eats the doc — but ungrounded: no clause, no
    // snapshot on disk, the standard unbound shape.
    const launch = engine.launches[0]!;
    // Degraded snapshot ⇒ no fallback clause, but the estate-tool grounding still stands.
    expect(launch.problem).toContain('wicked-estate MCP tools');
    expect(launch.problem).not.toContain('fall back to the offline repository snapshot');
    expect(launch.problem).not.toContain(repoRoot);
    expect(existsSync(join(dir, 'drafts', 'proj-repo__big-doc', 'repos'))).toBe(false);
    // The subject is still NAMED — only its snapshot is missing.
    expect(launch.problem).toContain('This document is ABOUT the repository the-repo');
    expect(launch.extraWriteRoots).toEqual([join(dir, 'drafts', 'proj-repo__big-doc')]);
    // The user sees WHY the draft is not repo-grounded…
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          String((e.payload as { message?: string }).message).includes(
            'repository too large to snapshot (the-repo) — drafting without its snapshot',
          ),
      ),
    );
    // …and the operator sees the real reason in the log.
    expect(logged.some((m) => m.includes('snapshot budget'))).toBe(true);
    expect(logged.some((m) => m.includes('no snapshot for repo-studio'))).toBe(true);
  });

  it('REFUSES the whole launch when the configured draft dir overlaps the repo — fail closed, no mkdir, no run, no ledger row (Copilot round 2)', async () => {
    const bus = await import('wicked-bus');
    const repoRoot = seedRepoFixture();
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'repo-studio' }] },
      repos: [{ id: 'repo-studio', root_path: repoRoot }],
    });
    // The bad config this guards: a draft dir INSIDE the registered repo. An "ungrounded"
    // degrade would still declare extraWriteRoots inside the live repo — the run must not
    // happen at all.
    const draftDir = join(repoRoot, 'drafts');
    const logged: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: (m) => logged.push(m),
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'trapped-doc', { project_id: 'proj-repo' });
    // The refusal closes the thread with an error status that names the CONFIG problem…
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'error' &&
          String((e.payload as { message?: string }).message).includes('overlaps'),
      ),
    );
    const refusal = probeEvents.find(
      (e) => e.event_type === STATUS_POSTED && (e.payload as { state?: string }).state === 'error',
    )!;
    expect(String((refusal.payload as { message?: string }).message)).toContain(draftDir);
    // …and NOTHING else happened: no launch, no ledger row (a replay after the config fix
    // gets a real retry), no directory materialized inside the live repository, no lingering
    // busy state.
    expect(engine.launches.length).toBe(0);
    expect(sub!.ledger.has(keyOf('trapped-doc'))).toBe(false);
    expect(existsSync(join(draftDir, 'proj-repo__trapped-doc'))).toBe(false);
    expect(sub!.inFlightDocs()).toEqual([]);
    expect(logged.some((m) => m.includes('REFUSING launch'))).toBe(true);
    // The live repo content survived the refusal untouched.
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toContain('the real studio project');
  });

  it('marks the doc BUSY across the whole pre-launch window — a pre-flight placeholder covers the snapshot/launch awaits (Copilot round 2)', async () => {
    const bus = await import('wicked-bus');
    const repoRoot = seedRepoFixture();
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'repo-studio' }] },
      repos: [{ id: 'repo-studio', root_path: repoRoot }],
    });
    const draftDir = join(dir, 'drafts');
    // Hold launchRun open: everything up to the engine accepting the run is "pre-launch".
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = engine.asAdapter();
    const inner = adapter.launchRun.bind(adapter);
    (adapter as unknown as { launchRun: unknown }).launchRun = async (input: LaunchRunInput) => {
      const p = inner(input);
      await gate;
      return p;
    };
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'slow-doc', { project_id: 'proj-repo' });
    // BEFORE the launch (or even the snapshot) resolves, the doc already reads busy — this is
    // what the chat seam's isDocBusy consults, so the old post-launch registration left a
    // double-launch window across the whole snapshot-then-launch stretch.
    await waitFor(() => sub!.inFlightDocs().includes('slow-doc'));
    // …and it STAYS busy through the engine call while the launch is held open.
    await waitFor(() => engine.launches.length === 1);
    expect(sub!.inFlightDocs()).toContain('slow-doc');
    // …with no ledger row yet (that still waits for the launch to resolve).
    expect(sub!.ledger.has(keyOf('slow-doc'))).toBe(false);

    release();
    await waitFor(() => sub!.ledger.get(keyOf('slow-doc'))?.runId !== undefined);
    expect(sub!.inFlightDocs()).toEqual(['slow-doc']); // now a live flight with a heartbeat
  });

  it('stop() during the pre-launch window sweeps the placeholder AND its snapshot, and the wedged launch still earns its dedupe row (Copilot round 2)', async () => {
    const bus = await import('wicked-bus');
    const repoRoot = seedRepoFixture();
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'repo-studio' }] },
      repos: [{ id: 'repo-studio', root_path: repoRoot }],
    });
    const draftDir = join(dir, 'drafts');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = engine.asAdapter();
    const inner = adapter.launchRun.bind(adapter);
    (adapter as unknown as { launchRun: unknown }).launchRun = async (input: LaunchRunInput) => {
      const p = inner(input);
      await gate;
      return p;
    };
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'wedged-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 1);
    const snap = join(draftDir, 'proj-repo__wedged-doc', 'repos', 'repo-studio');
    expect(existsSync(join(snap, 'README.md'))).toBe(true);

    // stop() while the launch is still pending: the sweep sees the PLACEHOLDER (the old code
    // registered the flight only after launchRun resolved, so this snapshot was stranded).
    const stopping = sub!.stop();
    expect(existsSync(snap), 'the shutdown sweep must remove a pre-launch snapshot').toBe(false);
    expect(sub!.inFlightDocs()).toEqual([]);

    // When the wedged launch finally resolves, the closed seam records the ledger row (the
    // engine DID accept the run — a post-restart redelivery must not double-launch) and goes
    // quiet: no heartbeat, no filing, no revived flight.
    release();
    await stopping;
    await waitFor(() => sub!.ledger.get(keyOf('wedged-doc'))?.runId !== undefined);
    expect(sub!.inFlightDocs()).toEqual([]);
  });

  it('REMOVES the snapshot when the run ends — success AND failure paths (CREW-UX-8 v4)', async () => {
    const bus = await import('wicked-bus');
    const repoRoot = seedRepoFixture();
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'repo-studio' }] },
      repos: [{ id: 'repo-studio', root_path: repoRoot }],
    });
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);

    // Success path: the run completes with a real deliverable → finalize removes the snapshot.
    await emitDocCreated(bus, 'ok-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 1);
    const okSnap = join(draftDir, 'proj-repo__ok-doc', 'repos', 'repo-studio');
    expect(existsSync(join(okSnap, 'README.md'))).toBe(true);
    writeFileSync(join(draftDir, 'proj-repo__ok-doc', 'ok-doc-v1.html'), '<html><body>grounded</body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: engine.launches[0]!.sessionId });
    await waitFor(() => sub!.ledger.get(keyOf('ok-doc'))?.emittedAt !== undefined);
    expect(existsSync(okSnap), 'success finalize must remove the snapshot').toBe(false);

    // Failure path: the run dies → the failure fold removes the snapshot too.
    await emitDocCreated(bus, 'dead-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 2);
    const deadSnap = join(draftDir, 'proj-repo__dead-doc', 'repos', 'repo-studio');
    expect(existsSync(join(deadSnap, 'README.md'))).toBe(true);
    engine.fire({ type: 'sessionFailed', session: engine.launches[1]!.sessionId, ord: 1 });
    await waitFor(() => sub!.ledger.get(keyOf('dead-doc'))?.failedAt !== undefined);
    expect(existsSync(deadSnap), 'the failure path must remove the snapshot too').toBe(false);

    // Shutdown path (Copilot, crew#313): stop() with a run STILL IN FLIGHT sweeps its snapshot
    // too — after a restart the ledger row suppresses redelivery, so nothing would ever
    // revisit a clone stranded here.
    await emitDocCreated(bus, 'live-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 3);
    const liveSnap = join(draftDir, 'proj-repo__live-doc', 'repos', 'repo-studio');
    expect(existsSync(join(liveSnap, 'README.md'))).toBe(true);
    await sub!.stop();
    expect(existsSync(liveSnap), 'stop() must sweep in-flight snapshots').toBe(false);
  });

  it('a GROUNDED doc completes the full loop through the ONE standard finalize — inbox file in, inbox path announced, snapshot gone', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'repo-studio' }] },
      repos: [{ id: 'repo-studio', root_path: seedRepoFixture() }],
    });
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'repo-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 1);

    // The worker wrote the external-inbox deliverable — the ONLY write shape v4 has (the
    // in-inbox snapshot is READ-only grounding context; wicked-core#293 killed every
    // bound-write variant and wicked-core#294 killed live-repo reads).
    const inboxPath = join(draftDir, 'proj-repo__repo-doc', 'repo-doc-v1.html');
    mkdirSync(join(draftDir, 'proj-repo__repo-doc'), { recursive: true });
    writeFileSync(inboxPath, '<html><body><h1>grounded draft</h1></body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: engine.launches[0]!.sessionId });

    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED));
    const draft = probeEvents.find((e) => e.event_type === DRAFT_COMPLETED)!;
    expect((draft.payload as { html_path?: string }).html_path).toBe(inboxPath);
    expect(readFileSync(inboxPath, 'utf8')).toContain('grounded draft');
    expect(draft.idempotency_key).toBe(draftIdempotencyKey('repo-doc', 'proj-repo', engine.launches[0]!.sessionId));
    expect(sub!.ledger.get(keyOf('repo-doc'))?.emittedAt).toBeTruthy();
    // The launch-scoped snapshot did not outlive its run.
    expect(existsSync(join(draftDir, 'proj-repo__repo-doc', 'repos'))).toBe(false);
  });

  // ── F-045 / F-046 (acceptance program 2026-09-10) ──────────────────────────────────────────

  /** A two-repo project — the F-046 shape: the brief is about one member, the FIRST member is another. */
  function multiRepoWorld(): { engine: FakeAdapter; studio: string; core: string } {
    const studio = seedRepoFixture('wicked-studio');
    const core = seedRepoFixture('wicked-engine');
    const engine = fakeAdapter({
      members: {
        'proj-multi': [
          { member_kind: 'crew.repo', member_ref: 'repo-core' }, // the FIRST member — the old (wrong) default
          { member_kind: 'crew.repo', member_ref: 'repo-studio' },
        ],
      },
      repos: [
        { id: 'repo-core', root_path: core },
        { id: 'repo-studio', root_path: studio },
      ],
    });
    return { engine, studio, core };
  }

  const statusFor = (documentId: string) =>
    probeEvents.filter(
      (e) =>
        e.event_type === STATUS_POSTED &&
        e.producer_id === INTERACTIVE_PRODUCER &&
        (e.payload as { document_id?: string }).document_id === documentId,
    );
  const messageOf = (e: { payload: unknown }): string => String((e.payload as { message?: string }).message ?? '');

  it('F-045: EVERY frame for a project-bound doc carries project_id — pickup, narration, heartbeat, terminal, and the draft announce; an unfiled doc carries none', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'bound-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    // pickup + at least two heartbeats + a narrated engine event
    engine.fire({ type: 'unitDispatched', session: launch.sessionId, ord: 1, attempt: 0 });
    await waitFor(() => statusFor('bound-doc').length >= 4);
    for (const e of statusFor('bound-doc')) {
      expect((e.payload as { project_id?: string }).project_id, messageOf(e)).toBe('proj-7');
    }
    // …the closing announce and the complete line too.
    writeFileSync(join(draftDir, 'proj-7__bound-doc', 'bound-doc-v1.html'), '<html><body>ok</body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });
    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED));
    const announce = probeEvents.find((e) => e.event_type === DRAFT_COMPLETED)!;
    expect((announce.payload as { project_id?: string }).project_id).toBe('proj-7');
    await waitFor(() => statusFor('bound-doc').some((e) => (e.payload as { state?: string }).state === 'complete'));
    expect(statusFor('bound-doc').every((e) => (e.payload as { project_id?: string }).project_id === 'proj-7')).toBe(true);

    // An UNFILED doc's frames carry NO project_id — never a fabricated 'default'.
    await emitDocCreated(bus, 'free-doc');
    await waitFor(() => engine.launches.length === 2);
    await waitFor(() => statusFor('free-doc').length >= 2);
    for (const e of statusFor('free-doc')) expect('project_id' in (e.payload as object)).toBe(false);
  });

  it('F-045: a FAILED run\'s terminal error line carries project_id as well', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);
    await emitDocCreated(bus, 'dying-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    engine.fire({ type: 'sessionFailed', session: engine.launches[0]!.sessionId, ord: 1 });
    await waitFor(() => statusFor('dying-doc').some((e) => (e.payload as { state?: string }).state === 'error'));
    const error = statusFor('dying-doc').find((e) => (e.payload as { state?: string }).state === 'error')!;
    expect((error.payload as { project_id?: string }).project_id).toBe('proj-7');
  });

  it('F-046: a repository NAMED at create time (the proxy\'s binding) grounds the launch on THAT repo — not the project\'s first member — and the thread says so', async () => {
    const bus = await import('wicked-bus');
    const { engine } = multiRepoWorld();
    // The proxy recorded the binding as a sidecar beside the doc, under the project's docs root.
    const docsRoot = join(dir, 'docs');
    mkdirSync(docsRoot, { recursive: true }); // the bridge's docs root exists before any create answers
    const grounding = new DocGroundingStore();
    grounding.record(docsRoot, 'brochure', { project_id: 'proj-multi', repo_refs: ['repo-studio'], style: 'brochure' });
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      groundingStore: grounding,
      resolveDocsRoot: () => docsRoot,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'brochure', {
      project_id: 'proj-multi',
      brief: 'A high-end product brochure. Print-ready A4, two pages.',
      style: 'brochure',
    });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    const runDir = join(draftDir, 'proj-multi__brochure');
    // THE named repo is snapshotted; the first member is NOT.
    expect(existsSync(join(runDir, 'repos', 'repo-studio', 'README.md'))).toBe(true);
    expect(existsSync(join(runDir, 'repos', 'repo-core'))).toBe(false);
    // The task states the subject BY NAME, names its snapshot (dir = repo id), and carries the
    // style's format contract.
    expect(launch.problem).toContain('This document is ABOUT the repository wicked-studio');
    expect(launch.problem).toContain(
      `fall back to the offline repository snapshot at ${join(runDir, 'repos', 'repo-studio')} (wicked-studio) instead.`,
    );
    expect(launch.problem).toContain('requested style: brochure — PRINT pages');
    expect(launch.problem).not.toMatch(/[\n\r]/);
    // The thread hears WHERE and WHY (F-046 follow-up).
    await waitFor(() =>
      statusFor('brochure').some((e) => messageOf(e).startsWith('Grounded on wicked-studio (named in your request)')),
    );
    // crew#512: the SAME frame carries the grounding as data — once per launch — and the sidecar
    // beside the doc now holds that same object (the docs list serves it), the proxy's fields kept.
    const expected = { repo_refs: ['repo-studio'], source: 'named', skipped: [], member_count: 2 };
    const groundingOf = (e: { payload: unknown }): unknown => (e.payload as { grounding?: unknown }).grounding;
    const narrated = statusFor('brochure').find((e) => messageOf(e).startsWith('Grounded on wicked-studio'))!;
    expect(groundingOf(narrated)).toEqual(expected);
    expect(statusFor('brochure').filter((e) => groundingOf(e) !== undefined)).toHaveLength(1);
    expect(grounding.get(docsRoot, 'brochure')).toMatchObject({
      project_id: 'proj-multi',
      repo_refs: ['repo-studio'],
      style: 'brochure',
      grounding: expected,
    });
  });

  it('F-046: a multi-repo project whose document names NO repository is NOT grounded on an arbitrary member — the task and the thread say so, honestly', async () => {
    const bus = await import('wicked-bus');
    const { engine } = multiRepoWorld();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'anon-doc', { project_id: 'proj-multi', brief: 'A brochure for the product.' });
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    expect(existsSync(join(draftDir, 'proj-multi__anon-doc', 'repos'))).toBe(false);
    expect(launch.problem).toContain('The project has 2 repositories and none was named for this document');
    expect(launch.problem).not.toContain('fall back to the offline repository snapshot');
    expect(launch.problem).not.toContain('is ABOUT');
    await waitFor(() =>
      statusFor('anon-doc').some((e) =>
        messageOf(e).includes('This project has 2 repositories and none was named for this draft'),
      ),
    );
    // The thread says the project's code graph is used, so the task must allow that research.
    expect(statusFor('anon-doc').some((e) => messageOf(e).includes("the brief and the project's code graph only"))).toBe(true);
    expect(launch.projectId).toBe('proj-multi');
    expect(launch.problem).toContain('Research across all bound repositories');
    expect(launch.problem).toContain('cite the estate tool results');
    expect(launch.problem).not.toContain('Repository research is out of scope');
    expect(launch.problem).not.toContain('brief and supplied materials are the sources');
  });

  it('F-046: the BRIEF naming a member repo ("the wicked-studio repo in this project") grounds on it', async () => {
    const bus = await import('wicked-bus');
    const { engine } = multiRepoWorld();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'brief-doc', {
      project_id: 'proj-multi',
      brief: 'Create a brochure for Wicked Studio. Use the real product (the wicked-studio repo in this project) for features.',
    });
    await waitFor(() => engine.launches.length === 1);
    const runDir = join(draftDir, 'proj-multi__brief-doc');
    expect(existsSync(join(runDir, 'repos', 'repo-studio', 'README.md'))).toBe(true);
    expect(existsSync(join(runDir, 'repos', 'repo-core'))).toBe(false);
    expect(engine.launches[0]!.problem).toContain('This document is ABOUT the repository wicked-studio');
    await waitFor(() =>
      statusFor('brief-doc').some((e) => messageOf(e).startsWith('Grounded on wicked-studio (named in your brief)')),
    );
  });

  it('F-046: a NAMED repository that is not (or no longer) a member is reported on the thread — never substituted', async () => {
    const bus = await import('wicked-bus');
    const { engine } = multiRepoWorld();
    const docsRoot = join(dir, 'docs');
    mkdirSync(docsRoot, { recursive: true }); // the bridge's docs root exists before any create answers
    const grounding = new DocGroundingStore();
    grounding.record(docsRoot, 'ghost-doc', { project_id: 'proj-multi', repo_refs: ['repo-gone'] });
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      groundingStore: grounding,
      resolveDocsRoot: () => docsRoot,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'ghost-doc', { project_id: 'proj-multi', brief: 'Anything.' });
    await waitFor(() => engine.launches.length === 1);
    expect(existsSync(join(draftDir, 'proj-multi__ghost-doc', 'repos'))).toBe(false);
    expect(engine.launches[0]!.problem).not.toContain('is ABOUT');
    expect(engine.launches[0]!.problem).toContain('Research across all bound repositories');
    await waitFor(() =>
      statusFor('ghost-doc').some((e) =>
        messageOf(e).includes('Requested repository "repo-gone" is not a member of this project — skipped.'),
      ),
    );
    // crew#512: the skip is data on the same frame and in the sidecar — nothing grounded, the
    // request's spelling and the reason named.
    const expected = { repo_refs: [], source: 'named', skipped: [{ ref: 'repo-gone', reason: 'not-a-member' }], member_count: 2 };
    const skipped = statusFor('ghost-doc').find((e) => messageOf(e).includes('"repo-gone" is not a member'))!;
    expect((skipped.payload as { grounding?: unknown }).grounding).toEqual(expected);
    expect(grounding.get(docsRoot, 'ghost-doc')).toMatchObject({ repo_refs: ['repo-gone'], grounding: expected });
  });

  it('REFUSES a draft dir inside ANY registered repository — even one that is not the subject, even for a repo-less project — before anything is created (codex on #506)', async () => {
    const bus = await import('wicked-bus');
    const other = seedRepoFixture('unrelated-checkout'); // registered, NOT a member of the doc's project
    const engine = fakeAdapter({
      members: { 'proj-bare': [{ member_kind: 'crew.run', member_ref: 'run-1' }] },
      repos: [{ id: 'repo-other', root_path: other }],
    });
    const before = JSON.stringify(readdirDeep(other));
    const draftDir = join(other, 'inbox'); // the operator pointed the inbox INTO a live checkout
    const logged: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: (m) => logged.push(m),
    });
    subs.push(sub!);
    armProbe(bus);
    await emitDocCreated(bus, 'bare-inside', { project_id: 'proj-bare' });
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'error' &&
          String((e.payload as { message?: string }).message).includes('overlaps the registered repository'),
      ),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(engine.launches.length).toBe(0);
    expect(sub!.ledger.has(keyOf('bare-inside'))).toBe(false);
    expect(sub!.inFlightDocs()).toEqual([]);
    expect(existsSync(draftDir)).toBe(false);
    // The live checkout is byte-for-byte what it was.
    expect(JSON.stringify(readdirDeep(other))).toBe(before);
    expect(logged.some((m) => m.includes('REFUSING launch'))).toBe(true);
  });

  it('FAILS CLOSED when the registry cannot be listed — a launch whose inbox cannot be PROVEN clear of every repo is refused, with a status, nothing created (codex CRITICAL on #506)', async () => {
    const bus = await import('wicked-bus');
    const checkout = seedRepoFixture('some-checkout');
    const before = JSON.stringify(readdirDeep(checkout));
    const engine = fakeAdapter({ members: { 'proj-bare': [{ member_kind: 'crew.run', member_ref: 'run-1' }] }, repos: [] });
    const adapter = engine.asAdapter();
    (adapter as unknown as { listRepos: unknown }).listRepos = async () => {
      throw new Error('engine hiccup: registry unavailable');
    };
    const draftDir = join(checkout, 'inbox'); // would be inside a live checkout — and cannot be checked
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);
    await emitDocCreated(bus, 'unverifiable', { project_id: 'proj-bare' });
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED &&
          (e.payload as { state?: string }).state === 'error' &&
          String((e.payload as { message?: string }).message).includes('could not be verified against the registered repositories'),
      ),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(engine.launches.length).toBe(0);
    expect(sub!.ledger.has(keyOf('unverifiable'))).toBe(false);
    expect(sub!.inFlightDocs()).toEqual([]);
    expect(existsSync(draftDir)).toBe(false);
    expect(JSON.stringify(readdirDeep(checkout))).toBe(before);
  });

  it('F-046: the seam WAITS for an in-flight create to record its binding — the bus can beat the create answer by a few ms', async () => {
    const bus = await import('wicked-bus');
    const { engine } = multiRepoWorld();
    const docsRoot = join(dir, 'docs');
    mkdirSync(docsRoot, { recursive: true }); // the bridge's docs root exists before any create answers
    const grounding = new DocGroundingStore();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      groundingStore: grounding,
      resolveDocsRoot: () => docsRoot,
      log: () => {},
    });
    subs.push(sub!);

    // The proxy has forwarded the create (binding not yet recorded) when doc.created arrives.
    const token = grounding.beginCreate('proj-multi');
    await emitDocCreated(bus, 'late-doc', { project_id: 'proj-multi', brief: 'Anything.' });
    setTimeout(() => {
      grounding.record(docsRoot, 'late-doc', { project_id: 'proj-multi', repo_refs: ['repo-studio'] });
      grounding.settleCreate(token);
    }, 300);
    await waitFor(() => engine.launches.length === 1);
    expect(existsSync(join(draftDir, 'proj-multi__late-doc', 'repos', 'repo-studio', 'README.md'))).toBe(true);
    expect(engine.launches[0]!.problem).toContain('This document is ABOUT the repository wicked-studio');
  });

  it('a STALE repo membership never fabricates a repoRef — the launch degrades to repo-less (CREW-UX-8)', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter({
      members: { 'proj-repo': [{ member_kind: 'crew.repo', member_ref: 'deleted-repo' }] },
      repos: [], // the registry no longer knows the ref
    });
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'stale-doc', { project_id: 'proj-repo' });
    await waitFor(() => engine.launches.length === 1);
    expect('repoRef' in engine.launches[0]!).toBe(false);
    // No usable repository survived resolution; review uses the supplied sources.
    expect(engine.launches[0]!.problem).toContain('Review against the brief and supplied materials.');
    expect(engine.launches[0]!.problem).not.toContain('fall back to the offline repository snapshot');
  });

  it('an UNFILED doc completes the full loop -- draft.completed lands with the same idempotency key discipline', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const filed: Array<[string, string]> = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir,
      clisJson: SEATS,
      onRunFiled: (runId, projectId) => filed.push([runId, projectId]),
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'unfiled-doc'); // no project_id at all — the slice-U shape
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    expect('projectId' in launch).toBe(false);

    // A replayed unbound doc.created must not double-launch (ledger dedupe is project-agnostic).
    await emitDocCreated(bus, 'unfiled-doc');
    await new Promise((r) => setTimeout(r, 200));
    expect(engine.launches.length).toBe(1);

    const outPath = join(draftDir, '_unfiled__unfiled-doc', 'unfiled-doc-v1.html');
    mkdirSync(join(draftDir, '_unfiled__unfiled-doc'), { recursive: true });
    writeFileSync(outPath, '<html><body><h1>Unfiled draft</h1></body></html>', 'utf8');
    engine.fire({ type: 'sessionCompleted', session: launch.sessionId });
    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED));
    const draft = probeEvents.find((e) => e.event_type === DRAFT_COMPLETED)!;
    expect((draft.payload as { document_id?: string }).document_id).toBe('unfiled-doc');
    expect((draft.payload as { html_path?: string }).html_path).toBe(outPath);
    expect(draft.idempotency_key).toBe(draftIdempotencyKey('unfiled-doc', undefined, launch.sessionId));
    expect(sub!.ledger.get('unfiled-doc')?.emittedAt).toBeTruthy();
    expect(filed).toHaveLength(0); // an unfiled run is never reported as filed
  });

  it('a completed run whose worker wrote NO file posts an error instead of announcing a phantom draft', async () => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      log: () => {},
    });
    subs.push(sub!);
    armProbe(bus);

    await emitDocCreated(bus, 'spike-doc', { project_id: 'proj-7' });
    await waitFor(() => engine.launches.length === 1);
    expect(existsSync(join(dir, 'drafts', 'proj-7__spike-doc', 'spike-doc-v1.html'))).toBe(false);
    engine.fire({ type: 'sessionCompleted', session: engine.launches[0]!.sessionId });
    await waitFor(() =>
      probeEvents.some(
        (e) =>
          e.event_type === STATUS_POSTED && (e.payload as { state?: string }).state === 'error',
      ),
    );
    expect(probeEvents.some((e) => e.event_type === DRAFT_COMPLETED)).toBe(false);
  });

  // studio#302: the Document composer's seat choice rides the create (crew#631 records it on the
  // doc's grounding binding) and the governed draft convenes exactly those seats — for a filed doc
  // AND for an unfiled one (the default mount; its binding sits under the default docs root).
  const CHOSEN = JSON.stringify([
    { key: 'claude', display_name: 'Claude', binary: 'claude', headless_invocation: 'claude -p {PROMPT}' },
  ]);

  it.each([
    ['a project-bound doc', 'proj-7' as string | undefined],
    ['an UNFILED doc', undefined],
    ['an UNFILED doc with the default project id', 'default'],
  ])('studio#302: %s launches on the seats named on its create, not the arm-time roster', async (_label, projectId) => {
    const bus = await import('wicked-bus');
    const engine = fakeAdapter();
    const docsRoot = join(dir, 'docs');
    mkdirSync(docsRoot, { recursive: true });
    const grounding = new DocGroundingStore();
    grounding.record(docsRoot, 'seat-doc', {
      project_id: projectId ?? 'default',
      repo_refs: [],
      clis_json: CHOSEN,
      channel: 'studio',
    });
    const launched: Array<[string, Record<string, unknown>]> = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb,
      pollIntervalMs: 25,
      heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'),
      clisJson: SEATS,
      groundingStore: grounding,
      resolveDocsRoot: () => docsRoot,
      onRunLaunched: (runId, detail) => launched.push([runId, detail]),
      log: () => {},
    });
    subs.push(sub!);

    await emitDocCreated(bus, 'seat-doc', projectId !== undefined ? { project_id: projectId } : {});
    await waitFor(() => engine.launches.length === 1);
    const launch = engine.launches[0]!;
    expect(launch.clisJson).toBe(CHOSEN);
    expect(launch.extraWriteRoots).toEqual([join(dir, 'drafts', `${projectId === undefined || projectId === 'default' ? '_unfiled' : projectId}__seat-doc`)]);
    expect('projectId' in launch).toBe(projectId !== undefined);
    await waitFor(() => launched.length === 1);
    expect(launched[0]![1]).toMatchObject({ channel: 'studio' });
  });

  // ── DES-CHAT-ARTIFACTS-001 §5.2-§6.2 (A3): a proposal-bound draft ──────────────────────────────────────────────────

  async function boundWorld(doc: string, opts: { chat?: boolean } = {}): Promise<{ bindings: DocBindingStore; spec: BoundDraft; repoRoot: string }> {
    const repoRoot = seedRepoFixture(`repo-${doc}`);
    const bindings = new DocBindingStore(join(dir, 'bindings'));
    const ref = `_unfiled/${doc}`;
    bindings.begin(
      { ref, mount: '_unfiled', doc, projectId: null, owner: 'maria', chatId: 'c1', chatInstance: 'i1', scopeProject: null, proposalId: 'c1:t2', cutoffTurnId: 't2', repos: [{ id: 'repo-crew', name: 'wicked-crew', rootPath: repoRoot }], graphDb: '/graphs/chat.db' },
      { pid: 'c1:t2', runId: `run-${doc}`, base: 0 },
    );
    const view = { session: { id: 'run-src', status: 'completed', problem: 'x', workflow_id: 'wf', repo_ref: null }, units: [] } as never;
    const packet = await buildSourcePacket(
      {
        runId: `run-${doc}`, chatId: 'c1', pid: 'c1:t2', cutoffTurnId: 't2',
        resolution: {
          pid: 'c1:t2', chatId: 'c1', turnId: 't2', kind: 'create', seat: 'claude',
          what: { entry: 'document-static', title: 'Release note', label: 'Document · Release note', outcome: null },
          brief: 'a release note', reason: null,
          sources: [
            ...(opts.chat === true ? [{ token: 'chat', label: 'this chat', status: 'ok' as const, projectId: null }] : []),
            { token: 'run:run-src', label: 'run', status: 'ok', projectId: null },
          ],
          repos: ['wicked-crew'], repoRefs: ['repo-crew'], helpers: { seats: ['claude', 'codex'], label: '' }, time: null, stops: null,
          filedIn: { projectId: null, label: 'Not in a project · this chat' }, blocked: null,
        },
        records: [],
      },
      { runs: async () => [view], brief: async () => ({ runId: 'run-src', status: 'completed', title: 't', markdown: 'Coverage: 80%', sha256: 'f'.repeat(64) }), docsRoot: async () => null, attachment: () => null },
    );
    const spec: BoundDraft = {
      documentId: doc, brief: 'a release note', style: 'doc', runId: `run-${doc}`, chatId: 'c1', chatInstance: 'i1', proposalId: 'c1:t2', artifactRef: ref,
      repos: [{ repoRef: 'repo-crew', name: 'wicked-crew', rootPath: repoRoot }], graphDb: '/graphs/chat.db',
      clisJson: '[{"key":"claude"},{"key":"codex"}]', packet, base: 0,
    };
    return { bindings, spec, repoRoot };
  }

  it('#1280: same-named documents in two mounts have separate write roots', async () => {
    const { spec } = await boundWorld('same-name');
    const engine = fakeAdapter();
    const draftDir = join(dir, 'drafts');
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000,
      ledgerPath: join(dir, 'ledger.json'), draftDir, clisJson: SEATS, chatIdOf: (id: string) => id, log: () => {},
    });
    subs.push(sub!);
    await sub!.launchBound({ ...spec, repos: [], graphDb: null });
    await sub!.launchBound({ ...spec, projectId: 'other', artifactRef: 'other/same-name', runId: 'other-run', repos: [], graphDb: null });
    expect(engine.launches.map((l) => l.extraWriteRoots)).toEqual([
      [join(draftDir, '_unfiled__same-name')], [join(draftDir, 'other__same-name')],
    ]);
    for (const folder of ['_unfiled__same-name', 'other__same-name', 'same-name']) {
      mkdirSync(join(draftDir, folder, 'attempt-old'), { recursive: true });
    }
    await expect(sub!.launchBound({ ...spec, projectId: '../escape', runId: 'escape', repos: [] })).rejects.toThrow('invalid document mount');
    sub!.fenceBound('same-name', ['old'], '_unfiled');
    expect(existsSync(join(draftDir, '_unfiled__same-name', 'attempt-old'))).toBe(false);
    expect(existsSync(join(draftDir, 'same-name', 'attempt-old'))).toBe(false);
    expect(existsSync(join(draftDir, 'other__same-name', 'attempt-old'))).toBe(true);
  });

  it.each(['c1--1', null])('files a bound launch under its current chat instance after the engine await: %s (#1279)', async (currentId) => {
    const { bindings, spec, repoRoot } = await boundWorld('instance-note');
    const engine = fakeAdapter({ repos: [{ id: 'repo-crew', root_path: repoRoot }] });
    const adapter = engine.asAdapter();
    const launch = adapter.launchRun.bind(adapter);
    let resolvedId: string | null = 'c1';
    adapter.launchRun = async (input) => { const id = await launch(input); resolvedId = currentId; return id; };
    const launched: Record<string, unknown>[] = [];
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'), clisJson: SEATS, bindings,
      chatIdOf: (id: string, instance: string | null) => { expect([id, instance]).toEqual(['c1', 'i1']); return resolvedId; },
      onRunLaunched: (_id, detail) => launched.push(detail), log: () => {},
    });
    subs.push(sub!);
    await sub!.launchBound({ ...spec, chatInstance: 'i1' });
    expect(launched).toHaveLength(1);
    if (currentId === null) expect(launched[0]).not.toHaveProperty('chatId');
    else expect(launched[0]).toHaveProperty('chatId', currentId);
  });

  it('A3: a proposal-bound draft launches with the DERIVED run id, its packet in the inbox and the hashes in the task, grounded on the chat\'s repo though Unfiled, filed under the chat', async () => {
    const { bindings, spec, repoRoot } = await boundWorld('bound-note');
    const engine = fakeAdapter({ repos: [{ id: 'repo-crew', root_path: repoRoot }] });
    const draftDir = join(dir, 'drafts');
    const launched: Array<[string, Record<string, unknown>]> = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger.json'), draftDir, clisJson: SEATS,
      bindings, chatIdOf: (id) => id, onRunLaunched: (id, d) => launched.push([id, d]), log: () => {},
    });
    subs.push(sub!);
    // An earlier attempt's folder (its deliverable, its packet) is gone before this attempt starts; a folder that is no
    // attempt of THIS document's (a same-named document elsewhere) stays.
    bindings.begin({ ref: '_unfiled/bound-note', mount: '_unfiled', doc: 'bound-note', projectId: null, owner: 'maria', chatId: 'c1', chatInstance: 'i1', scopeProject: null, proposalId: 'c1:t2', cutoffTurnId: 't2', repos: [], graphDb: null }, { pid: 'c1:retry:x', runId: 'old-run', base: 0 });
    mkdirSync(join(draftDir, '_unfiled__bound-note', 'attempt-old-run'), { recursive: true });
    writeFileSync(join(draftDir, '_unfiled__bound-note', 'attempt-old-run', 'bound-note-v1.html'), '<html>old attempt</html>');
    mkdirSync(join(draftDir, '_unfiled__bound-note', 'attempt-elsewhere'), { recursive: true });
    await sub!.launchBound(spec);
    expect(engine.launches).toHaveLength(1);
    const launch = engine.launches[0]!;
    expect(launch.sessionId).toBe('run-bound-note');
    expect(launch.clisJson).toBe(spec.clisJson);
    expect(launch.projectGraph).toBeUndefined(); // Unfiled: its chat's repo graph is no project graph (W24)
    expect('projectId' in launch).toBe(false); // Unfiled
    expect(existsSync(join(draftDir, '_unfiled__bound-note', 'attempt-old-run'))).toBe(false);
    expect(existsSync(join(draftDir, '_unfiled__bound-note', 'attempt-elsewhere'))).toBe(true);
    expect(existsSync(join(draftDir, '_unfiled__bound-note', 'repos'))).toBe(true); // the chat's repository, snapshotted
    const att = join(draftDir, '_unfiled__bound-note', 'attempt-run-bound-note');
    for (const f of spec.packet.files) {
      const dir = f.name.startsWith('run-') ? 'records' : 'sources';
      expect(readFileSync(join(att, dir, f.name)).equals(f.bytes)).toBe(true);
      expect(launch.problem).toContain(`${dir}/${f.name}=${f.sha256}`);
    }
    // The deliverable is the attempt's own; the write root stays the document's folder (studio binds a run by it).
    expect(launch.requireDeliverables).toEqual([join(att, 'bound-note-v1.html')]);
    expect(launch.extraWriteRoots).toEqual([join(draftDir, '_unfiled__bound-note')]);
    // records/ is a claims source for the self-check (figures cite the run briefs), never sources/.
    expect(launch.problem).toContain(`--repo ${join(att, 'records')}`);
    expect(launch.problem).not.toContain(`--repo ${join(att, 'sources')}`);
    expect(launch.problem).toContain('THE SOURCE PACKET');
    expect(launch.problem).toContain('wicked-crew');
    expect(launch.problem).not.toContain('\n');
    expect(launched[0]).toEqual(['run-bound-note', expect.objectContaining({ chatId: 'c1', proposalId: 'c1:t2', artifactRef: '_unfiled/bound-note', deliver: 'none' })]);
    expect(sub!.ledger.get('bound-note:attempt:_unfiled:run-bound-note')?.runId).toBe('run-bound-note');
    // A launched attempt keeps the document busy for every seam that serializes on the in-flight list.
    expect(sub!.inFlightDocs()).toContain('bound-note');
    expect(bindings.get('_unfiled/bound-note')?.attempts[0]?.launchedAt).toBeDefined();
    // The same document cannot get a second live draft.
    await expect(sub!.launchBound({ ...spec, runId: 'run-other' })).rejects.toThrow(/already running/);
  });

  it('crew#2070: a bound draft with a brief and a chat names those exact source tokens for notes.json, so its review can account for each', async () => {
    // Every Document/Slides/Page job's first review failed: notes.json listed the repository files, not the manifest's
    // `brief` and `chat` tokens, because the task said "each source token you were given" and never named one.
    const { bindings, spec, repoRoot } = await boundWorld('tokens-note', { chat: true });
    expect(spec.packet.manifest.files.map((e) => e.token)).toEqual(['brief', 'chat', 'run:run-src']);
    const engine = fakeAdapter({ repos: [{ id: 'repo-crew', root_path: repoRoot }] });
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'), clisJson: SEATS, bindings, chatIdOf: (id: string) => id, log: () => {},
    });
    subs.push(sub!);
    await sub!.launchBound(spec);
    const problem = engine.launches[0]!.problem;
    const named = /source tokens are ((?:`[^`]+`(?:, | and )?)+)/.exec(problem)?.[1]?.match(/`[^`]+`/g);
    expect(named).toEqual(['`brief`', '`chat`', '`run:run-src`']);
    expect(problem).toMatch(/source tokens are [^;]*notes\.json/);
  });

  it('W24: a bound launch sends projectGraph only with its projectId: an Unfiled chat document starts without the project graph field, a filed one keeps it', async () => {
    // The binding of an Unfiled repo chat's document holds that chat's REPO graph (proposal-create's graphFor(null)).
    // core/adapter.ts refuses projectGraph without projectId, so a launch carrying it alone fails Go with a 502.
    const { spec, repoRoot } = await boundWorld('w24-note');
    const engine = fakeAdapter({ repos: [{ id: 'repo-crew', root_path: repoRoot }] });
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger.json'),
      draftDir: join(dir, 'drafts'), clisJson: SEATS, chatIdOf: (id: string) => id, log: () => {},
    });
    subs.push(sub!);
    await sub!.launchBound(spec);
    await sub!.launchBound({ ...spec, documentId: 'w24-filed', projectId: 'proj-a', artifactRef: 'proj-a/w24-filed', runId: 'run-w24-filed', graphDb: '/graphs/proj-a.db' });
    expect(engine.launches).toHaveLength(2);
    for (const l of engine.launches) {
      if (l.projectGraph !== undefined) expect(l.projectId).toBeDefined();
    }
    const [unfiled, filed] = engine.launches;
    expect(unfiled!.projectGraph).toBeUndefined();
    expect('projectId' in unfiled!).toBe(false);
    expect(filed).toMatchObject({ projectId: 'proj-a', projectGraph: { dbPath: '/graphs/proj-a.db' } });
  });

  it('A3: an attempt the engine refused can be tried again with the same run id (Go again): a fresh folder, one launch', async () => {
    const { bindings, spec, repoRoot } = await boundWorld('retry-note');
    const engine = fakeAdapter({ repos: [{ id: 'repo-crew', root_path: repoRoot }] });
    const adapter = engine.asAdapter();
    const inner = adapter.launchRun.bind(adapter);
    let refuse = 1;
    (adapter as unknown as { launchRun: unknown }).launchRun = async (input: LaunchRunInput) => {
      if (refuse > 0) {
        refuse -= 1;
        throw new Error('the engine is restarting');
      }
      return inner(input);
    };
    const sub = await startInteractiveDraftSubscriber(adapter, {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger-retry.json'), draftDir: join(dir, 'drafts'), clisJson: SEATS, bindings, chatIdOf: (id) => id, log: () => {},
    });
    subs.push(sub!);
    await expect(sub!.launchBound(spec)).rejects.toThrow(/restarting/);
    expect(bindings.get('_unfiled/retry-note')?.attempts[0]?.launchingAt).toBeUndefined();
    await sub!.launchBound(spec);
    expect(engine.launches.map((l) => l.sessionId)).toEqual(['run-retry-note']);
  });

  it.each([undefined, 'default'])("A3: a bound document's doc.created (projectId=%s) is handed to its proposal's launcher, never answered with a random-id launch", async (projectId) => {
    const bus = await import('wicked-bus');
    const { bindings } = await boundWorld('trigger-note');
    const engine = fakeAdapter();
    const handed: string[] = [];
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger.json'), draftDir: join(dir, 'drafts'), clisJson: SEATS,
      bindings, onBoundDocCreated: async (ref) => { handed.push(ref); }, log: () => {},
    });
    subs.push(sub!);
    await emitDocCreated(bus, 'trigger-note', projectId !== undefined ? { project_id: projectId } : {});
    await waitFor(() => handed.length === 1 || engine.launches.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(handed).toEqual(['_unfiled/trigger-note']);
    expect(engine.launches).toHaveLength(0);
  });

  it('A3: a bound attempt ends on its LANDING (version.created after the announce), and a failure or a changed packet records landing_failed', async () => {
    const bus = await import('wicked-bus');
    armProbe(bus);
    const draftDir = join(dir, 'drafts');
    const outcomes: Array<[string, string, string]> = [];
    const make = async (doc: string) => {
      const w = await boundWorld(doc);
      const engine = fakeAdapter({ repos: [{ id: 'repo-crew', root_path: w.repoRoot }] });
      const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
        dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, `ledger-${doc}.json`), draftDir, clisJson: SEATS,
        bindings: w.bindings, chatIdOf: (id) => id, onBoundOutcome: (ref, runId, o) => outcomes.push([ref, runId, o.kind === 'landed' ? `landed v${o.version}` : o.reason]),
        draftFloorIo: { gardenRoot: () => null }, log: () => {},
      });
      subs.push(sub!);
      await sub!.launchBound(w.spec);
      return { ...w, engine, sub: sub! };
    };
    // 1. Landed: the run completes, crew announces with the run id, interactive lands v1.
    const a = await make('land-note');
    writeFileSync(join(draftDir, '_unfiled__land-note', 'attempt-run-land-note', 'land-note-v1.html'), '<html><body><h1>Release note</h1><p>Coverage reached 80%.</p></body></html>');
    a.engine.fire({ type: 'sessionCompleted', session: 'run-land-note' });
    // A redelivered terminal frame while it finalizes is not an orphan's: no false "interrupted" outcome.
    a.engine.fire({ type: 'sessionCompleted', session: 'run-land-note' });
    await waitFor(() => a.bindings.get('_unfiled/land-note')?.attempts[0]?.emittedAt !== undefined, 8000);
    expect(outcomes).toEqual([]); // announced is not landed
    expect(a.sub.inFlightDocs()).toContain('land-note'); // and the document stays busy until it lands
    await waitFor(() => probeEvents.some((e) => e.event_type === DRAFT_COMPLETED && (e.payload as { document_id?: string }).document_id === 'land-note'), 8000);
    expect(probeEvents.find((e) => e.event_type === DRAFT_COMPLETED && (e.payload as { document_id?: string }).document_id === 'land-note')!.payload).toMatchObject({ run_id: 'run-land-note', expect_head: 0 });
    // A version from before the announce (a delayed event) or not past the base does not settle it.
    const db0 = bus.openDb({ db_path: busDb });
    bus.emit(db0, bus.loadConfig({ db_path: busDb }), { event_type: VERSION_CREATED, domain: 'wicked-interactive', subdomain: 'versions', payload: { document_id: 'land-note', version: 0, parent: 0, kind: 'generated', ts: new Date().toISOString() }, producer_id: 'wi-service' });
    await new Promise((r) => setTimeout(r, 300));
    expect(outcomes).toEqual([]);
    const db = bus.openDb({ db_path: busDb });
    bus.emit(db, bus.loadConfig({ db_path: busDb }), { event_type: VERSION_CREATED, domain: 'wicked-interactive', subdomain: 'versions', payload: { document_id: 'land-note', version: 1, parent: 0, kind: 'generated', ts: new Date().toISOString() }, producer_id: 'wi-service' });
    await waitFor(() => outcomes.length === 1, 8000);
    expect(outcomes[0]).toEqual(['_unfiled/land-note', 'run-land-note', 'landed v1']);
    // The bound row of the handoff ledger is the one that says it was announced.
    expect(a.sub.ledger.get('land-note:attempt:_unfiled:run-land-note')?.emittedAt).toBeDefined();
    // 2. A stopped run: released with the reason.
    const b = await make('stop-note');
    b.engine.fire({ type: 'runCancelled', session: 'run-stop-note' });
    await waitFor(() => outcomes.length === 2);
    expect(outcomes[1]).toEqual(['_unfiled/stop-note', 'run-stop-note', 'the run was stopped']);
    // 3. A source file changed during the run: nothing lands.
    const c = await make('tamper-note');
    writeFileSync(join(draftDir, '_unfiled__tamper-note', 'attempt-run-tamper-note', 'tamper-note-v1.html'), '<html><body><p>ok</p></body></html>');
    const victim = c.spec.packet.files.find((f) => f.name.startsWith('run-'))!.name;
    writeFileSync(join(draftDir, '_unfiled__tamper-note', 'attempt-run-tamper-note', 'records', victim), 'Coverage: 99%');
    c.engine.fire({ type: 'sessionCompleted', session: 'run-tamper-note' });
    await waitFor(() => outcomes.length === 3, 8000);
    expect(outcomes[2]).toEqual(['_unfiled/tamper-note', 'run-tamper-note', `the source packet changed during the run (${victim})`]);
    expect(c.bindings.get('_unfiled/tamper-note')?.attempts[0]?.emittedAt).toBeUndefined();
    // 4. A bound run this process holds no flight for (a restart lost it) still ends its attempt when it terminates.
    const d = await boundWorld('lost-note');
    d.bindings.markLaunched('_unfiled/lost-note', 'run-lost-note');
    const engine = fakeAdapter();
    const sub = await startInteractiveDraftSubscriber(engine.asAdapter(), {
      dbPath: busDb, pollIntervalMs: 25, heartbeatMs: 60_000, ledgerPath: join(dir, 'ledger-lost.json'), draftDir, clisJson: SEATS,
      bindings: d.bindings, chatIdOf: (id) => id, onBoundOutcome: (ref, runId, o) => outcomes.push([ref, runId, o.kind === 'landed' ? `landed v${o.version}` : o.reason]), log: () => {},
    });
    subs.push(sub!);
    expect(sub!.inFlightDocs()).toContain('lost-note');
    engine.fire({ type: 'runCancelled', session: 'run-lost-note' });
    await waitFor(() => outcomes.length === 4);
    expect(outcomes[3]).toEqual(['_unfiled/lost-note', 'run-lost-note', 'interrupted by a restart']);
    expect(engine.launches).toHaveLength(0); // never relaunched
    expect(sub!.inFlightDocs()).not.toContain('lost-note');
  });
});
