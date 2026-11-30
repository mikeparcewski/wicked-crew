// CS11 slice B (DES-CATALOG-002 rev 8) — "record the delivered commit from now on".
//
// The review-change join (`api/review-change.ts`) asks `git merge-base --is-ancestor <delivered
// commit> <reviewed head>` to decide whether a candidate run actually CONTRIBUTED to the change
// under review. That question only has an answer if the delivered HEAD SHA was captured at delivery
// time. These pins cover the capture half:
//   - the resolver attaches the SHA ({@link readDeliveredCommit}) to the record it writes — into the
//     audit detail AND the read-side index;
//   - a SHA read that throws still records the delivery (reading the commit must never block it);
//   - hydrate restores the SHA from the trail, ignores a malformed one, and lets a newer commit-less
//     entry clear an older one's (the newest entry decides the run, url/pushed/commit alike);
//   - `readDeliveredCommit` refuses an unsafe ref, a non-zero git exit, and a non-SHA answer.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeliveryIndex,
  recordDelivery,
  DeliveryResolver,
  deliveredCommitFor,
  noUnitDispatchedAfterDeliver,
  readDeliveredCommit,
  type DeliveredCommitExec,
  type DeliveryRecord,
} from '../src/api/delivery-index.js';
import { AuditLog } from '../src/api/audit.js';
import type { RecordedEvent, SessionView } from '../src/core/types.js';

const PR_URL = 'https://github.com/o/r/pull/1';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
/** The deliver phase's transcript tail on an unchanged lift: push output, then the URL twice. */
const DELIVER_TRANSCRIPT = [
  ' * [new branch]      wicked/run-a -> wicked/run-a',
  PR_URL,
  PR_URL,
].join('\n');

function view(id: string, deliverStatus = 'done', status = 'completed'): SessionView {
  return {
    session: {
      id,
      workflow_id: 'feature',
      problem: 'p',
      entity_mode: 'shared',
      collection_scope: null,
      clis: ['stub'],
      status,
      human_confirm: 'none',
      unit_ix: 5,
      attempt: 0,
      workdir: `/tmp/${id}`,
      repo_ref: 'repo-1',
      extra_write_roots: [],
      archived_at: null,
      archive_note: null,
    },
    units: [
      { id: `${id}:u4`, ord: 4, status: 'done', tool_cmd: [] },
      { id: `${id}:deliver`, ord: 5, status: deliverStatus, tool_cmd: [] },
    ],
  } as unknown as SessionView;
}

/** A DeliveryResolver whose `record` mirrors `api/server.ts`: the audit detail first, then the
 *  index, both carrying the record's optional `commit`. */
function harness(opts: {
  output?: string | null;
  deliveredCommit?: (view: SessionView) => Promise<string | null>;
}) {
  const views = [view('run-a')];
  const index = new DeliveryIndex();
  const audited: Array<{ runId: string; detail: DeliveryRecord }> = [];
  const resolver = new DeliveryResolver({
    viewOf: async (id: string) => views.find((v) => v.session.id === id),
    workOutput: async () => (opts.output === undefined ? DELIVER_TRANSCRIPT : opts.output),
    isDelivered: (runId) => index.isDelivered(runId),
    record: (runId, record) => {
      // Mirror server.ts: `detail: record` carries `commit`, and the same SHA goes to the index.
      audited.push({ runId, detail: record });
      if ('url' in record) index.set(runId, record.url, undefined, record.commit);
      else index.setPushed(runId, record.pushed, undefined, record.commit);
    },
    ...(opts.deliveredCommit !== undefined ? { deliveredCommit: opts.deliveredCommit } : {}),
  });
  return { index, audited, resolver };
}

describe('CS11 slice B — the resolver records the delivered commit', () => {
  it('attaches the SHA to the audit detail AND the index', async () => {
    const h = harness({ deliveredCommit: async () => SHA });
    await h.resolver.resolve('run-a');
    expect(h.audited).toEqual([{ runId: 'run-a', detail: { url: PR_URL, commit: SHA } }]);
    expect(h.index.urlFor('run-a')).toBe(PR_URL);
    expect(h.index.commitFor('run-a')).toBe(SHA);
  });

  it('a `deliveredCommit` that throws still records the URL, without a commit', async () => {
    const h = harness({
      deliveredCommit: async () => {
        throw new Error('git could not answer');
      },
    });
    await h.resolver.resolve('run-a');
    expect(h.audited).toEqual([{ runId: 'run-a', detail: { url: PR_URL } }]);
    expect(h.index.urlFor('run-a')).toBe(PR_URL);
    expect(h.index.commitFor('run-a')).toBeUndefined();
  });

  it('a `deliveredCommit` that resolves null records the URL, without a commit', async () => {
    const h = harness({ deliveredCommit: async () => null });
    await h.resolver.resolve('run-a');
    expect(h.audited).toEqual([{ runId: 'run-a', detail: { url: PR_URL } }]);
    expect(h.index.commitFor('run-a')).toBeUndefined();
  });
});

interface FixtureEntry {
  action: string;
  runId: string;
  detail?: Record<string, unknown>;
}

/** Serialize entries in FILE ORDER (index 0 = oldest) with monotonic timestamps — the trail reads
 *  newest first, so the LAST entry here is the one hydrate sees first. */
function toTrail(entries: FixtureEntry[]): string {
  const base = 1_700_000_000_000;
  return entries
    .map((e, i) =>
      JSON.stringify({
        ts: base + i,
        action: e.action,
        actor: 'daemon',
        runId: e.runId,
        ...(e.detail !== undefined ? { detail: e.detail } : {}),
      }),
    )
    .join('\n');
}

describe('CS11 slice B — hydrate restores the delivered commit', () => {
  let dir: string;
  let trailPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crew-delivery-commit-'));
    trailPath = join(dir, 'audit.log');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function hydrate(entries: FixtureEntry[]): Promise<DeliveryIndex> {
    await writeFile(trailPath, `${toTrail(entries)}\n`, 'utf8');
    const index = new DeliveryIndex();
    await index.hydrate(new AuditLog(trailPath, () => undefined));
    return index;
  }

  it('restores the SHA from the same entry that decides the run', async () => {
    const index = await hydrate([{ action: 'run.delivered', runId: 'run-a', detail: { url: PR_URL, commit: SHA } }]);
    expect(index.urlFor('run-a')).toBe(PR_URL);
    expect(index.commitFor('run-a')).toBe(SHA);
  });

  it('restores the SHA from a push-only entry', async () => {
    const index = await hydrate([
      { action: 'run.delivered', runId: 'run-p', detail: { pushed: { branch: 'wicked/run-p', remote: '/srv/r.git' }, commit: SHA } },
    ]);
    expect(index.pushedFor('run-p')).toEqual({ branch: 'wicked/run-p', remote: '/srv/r.git' });
    expect(index.commitFor('run-p')).toBe(SHA);
  });

  it('ignores a malformed commit in the trail (the delivery still hydrates)', async () => {
    const index = await hydrate([{ action: 'run.delivered', runId: 'run-a', detail: { url: PR_URL, commit: 'not-a-sha' } }]);
    expect(index.urlFor('run-a')).toBe(PR_URL);
    expect(index.commitFor('run-a')).toBeUndefined();
  });

  it('a newer entry without a commit clears an older one', async () => {
    // Oldest-first in the file: the deliver that recorded a SHA, then a later re-delivery that did
    // not. The newest entry decides the run — the old SHA must not survive.
    const index = await hydrate([
      { action: 'run.delivered', runId: 'run-a', detail: { url: PR_URL, commit: OTHER_SHA } },
      { action: 'run.delivered', runId: 'run-a', detail: { url: PR_URL } },
    ]);
    expect(index.urlFor('run-a')).toBe(PR_URL);
    expect(index.commitFor('run-a')).toBeUndefined();
  });

  // P2/contract (cs11-b review): the commit must come from the SAME entry that decides the run. A
  // URL outranks a push-only entry (even an OLDER URL over a NEWER push), so when the URL wins its
  // commit is authoritative — the push entry's SHA must never ride the PR URL. Oldest-first below:
  // the URL entry is index 0 (older), the push entry index 1 (newer, seen first by hydrate).
  it('a PR URL that wins over a newer push-only entry drops the push entry\'s commit (URL commit absent)', async () => {
    const index = await hydrate([
      { action: 'run.delivered', runId: 'run-m', detail: { url: PR_URL } },
      { action: 'run.delivered', runId: 'run-m', detail: { pushed: { branch: 'wicked/run-m', remote: '/srv/r.git' }, commit: OTHER_SHA } },
    ]);
    expect(index.urlFor('run-m')).toBe(PR_URL);
    expect(index.pushedFor('run-m')).toBeUndefined();
    expect(index.commitFor('run-m')).toBeUndefined();
  });

  it('a PR URL that wins pairs its OWN commit, never the push entry\'s', async () => {
    const index = await hydrate([
      { action: 'run.delivered', runId: 'run-m', detail: { url: PR_URL, commit: SHA } },
      { action: 'run.delivered', runId: 'run-m', detail: { pushed: { branch: 'wicked/run-m', remote: '/srv/r.git' }, commit: OTHER_SHA } },
    ]);
    expect(index.urlFor('run-m')).toBe(PR_URL);
    expect(index.commitFor('run-m')).toBe(SHA);
  });

  it('a PR URL with a MALFORMED commit drops the push entry\'s commit too', async () => {
    const index = await hydrate([
      { action: 'run.delivered', runId: 'run-m', detail: { url: PR_URL, commit: 'not-a-sha' } },
      { action: 'run.delivered', runId: 'run-m', detail: { pushed: { branch: 'wicked/run-m', remote: '/srv/r.git' }, commit: OTHER_SHA } },
    ]);
    expect(index.urlFor('run-m')).toBe(PR_URL);
    expect(index.commitFor('run-m')).toBeUndefined();
  });
});

describe('CS11 — recordDelivery, the daemon resolver\'s own writer (server.ts calls exactly this)', () => {
  it('puts the commit on the run.delivered audit detail AND the index, for a PR and a push-only delivery', () => {
    type RecordFn = (action: string, actor: unknown, fields?: { runId?: string; detail?: Record<string, unknown> }) => number;
    const audit = { record: vi.fn<RecordFn>(() => 1) };
    const index = new DeliveryIndex();
    recordDelivery(audit, index, { id: 'daemon', kind: 'daemon' } as never, 'run-a', { url: PR_URL, commit: SHA });
    recordDelivery(audit, index, { id: 'daemon', kind: 'daemon' } as never, 'run-b', {
      pushed: { branch: 'wicked/run-b', remote: 'git@example.test:o/r.git' },
      commit: OTHER_SHA,
    });
    expect(audit.record).toHaveBeenNthCalledWith(1, 'run.delivered', expect.anything(), { runId: 'run-a', detail: { url: PR_URL, commit: SHA } });
    expect(audit.record.mock.calls[1]![2]).toEqual({
      runId: 'run-b',
      detail: { pushed: { branch: 'wicked/run-b', remote: 'git@example.test:o/r.git' }, commit: OTHER_SHA },
    });
    expect(index.commitFor('run-a')).toBe(SHA);
    expect(index.commitFor('run-b')).toBe(OTHER_SHA);
  });
});

describe('CS11 — the live index: the newest delivery decides the commit', () => {
  it('a later set() or setPushed() without a commit clears the SHA an earlier delivery recorded', () => {
    const index = new DeliveryIndex();
    index.set('run-a', PR_URL, undefined, OTHER_SHA);
    expect(index.commitFor('run-a')).toBe(OTHER_SHA);
    index.set('run-a', PR_URL);
    expect(index.commitFor('run-a')).toBeUndefined();
    index.setPushed('run-b', { branch: 'wicked/run-b', remote: 'git@example.test:o/r.git' }, undefined, OTHER_SHA);
    index.setPushed('run-b', { branch: 'wicked/run-b', remote: 'git@example.test:o/r.git' });
    expect(index.commitFor('run-b')).toBeUndefined();
  });
});

describe('CS11 slice B — readDeliveredCommit', () => {
  const okExec: DeliveredCommitExec = async () => ({ stdout: `${SHA}\n`, stderr: '', code: 0 });

  it('returns the 40-hex SHA on an exact read of `refs/heads/<branch>`, confirmed a commit', async () => {
    const exec = vi.fn(okExec);
    const got = await readDeliveredCommit('/repo', 'wicked/run-a', exec);
    expect(got).toBe(SHA);
    // P1/security: the lookup is pinned to the local-branch namespace, so a same-named tag cannot answer.
    expect(exec).toHaveBeenCalledWith(
      ['show-ref', '--verify', '--hash', 'refs/heads/wicked/run-a'],
      { cwd: '/repo', timeoutMs: 5_000 },
    );
  });

  it('accepts an already-qualified `refs/heads/...` name without double-qualifying it', async () => {
    const exec = vi.fn(okExec);
    await readDeliveredCommit('/repo', 'refs/heads/wicked/run-a', exec);
    expect(exec).toHaveBeenCalledWith(
      ['show-ref', '--verify', '--hash', 'refs/heads/wicked/run-a'],
      { cwd: '/repo', timeoutMs: 5_000 },
    );
  });

  it('refuses an unsafe ref name before it reaches git', async () => {
    const exec = vi.fn(okExec);
    expect(await readDeliveredCommit('/repo', '../evil', exec)).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('returns null on a non-zero git exit EVEN when stdout is a valid SHA (the exit guard, not the format check)', async () => {
    // P3 (cs11-b review): a nonzero exit must be rejected on its own — a valid 40-hex stdout proves
    // the `if (code !== 0) return null` guard is what rejects it, not the downstream SHA-format test.
    const exec: DeliveredCommitExec = async () => ({ stdout: `${SHA}\n`, stderr: '', code: 1 });
    expect(await readDeliveredCommit('/repo', 'wicked/run-a', exec)).toBeNull();
  });

  it('returns null when the exact ref names a non-commit object', async () => {
    // show-ref answers a SHA; the commit check answers nothing (exit 1): never recorded.
    const exec: DeliveredCommitExec = async (args) =>
      args[0] === 'show-ref' ? { stdout: `${SHA}\n`, stderr: '', code: 0 } : { stdout: '', stderr: '', code: 1 };
    expect(await readDeliveredCommit('/repo', 'wicked/run-a', exec)).toBeNull();
  });

  it('returns null when git answers a non-SHA', async () => {
    const exec: DeliveredCommitExec = async () => ({ stdout: 'HEAD\n', stderr: '', code: 0 });
    expect(await readDeliveredCommit('/repo', 'wicked/run-a', exec)).toBeNull();
  });

  it('returns null when the exec seam throws', async () => {
    const exec: DeliveredCommitExec = async () => {
      throw new Error('spawn failed');
    };
    expect(await readDeliveredCommit('/repo', 'wicked/run-a', exec)).toBeNull();
  });
});

describe('CS11 slice B — readDeliveredCommit resolves the branch namespace, never a same-named tag', () => {
  // P1/security (cs11-b review): a tag `wicked/<run>` pointing at an unrelated commit must never
  // answer. Driven against a REAL temp git repo through the production default exec (execCapped),
  // with a branch and a tag of the same name pointing at DIFFERENT commits.
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crew-rdc-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  function git(...args: string[]): string {
    // Disable commit AND tag signing so the temp repo does not depend on the host's git config
    // (some hosts set `tag.gpgSign=true`, which turns `git tag` into a signed annotated tag that
    // demands a message — here we want plain lightweight tags).
    return execFileSync(
      'git',
      ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', '-c', 'tag.forceSignAnnotated=false', ...args],
      { cwd: dir, encoding: 'utf8' },
    );
  }

  it('returns the BRANCH commit, not the same-named tag\'s', async () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@test');
    git('config', 'user.name', 't');
    await writeFile(join(dir, 'a'), '1');
    git('add', '-A');
    git('commit', '-qm', 'c1');
    git('branch', 'wicked/run-x');
    const branchSha = git('rev-parse', 'refs/heads/wicked/run-x').trim();
    await writeFile(join(dir, 'a'), '2');
    git('add', '-A');
    git('commit', '-qm', 'c2');
    const tagSha = git('rev-parse', 'HEAD').trim();
    git('tag', 'wicked/run-x', tagSha); // same short name as the branch, different commit
    expect(branchSha).not.toBe(tagSha);
    expect(await readDeliveredCommit(dir, 'wicked/run-x')).toBe(branchSha);
  });

  it('returns null when only a same-named tag exists (no branch)', async () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@test');
    git('config', 'user.name', 't');
    await writeFile(join(dir, 'a'), '1');
    git('add', '-A');
    git('commit', '-qm', 'c1');
    git('tag', 'wicked/run-y'); // a tag, but NO refs/heads/wicked/run-y
    expect(await readDeliveredCommit(dir, 'wicked/run-y')).toBeNull();
  });

  it('returns null for a tag literally named `refs/heads/<branch>` when the branch is absent (codex r2)', async () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@test');
    git('config', 'user.name', 't');
    await writeFile(join(dir, 'a'), '1');
    git('add', '-A');
    git('commit', '-qm', 'c1');
    // Stored as refs/tags/refs/heads/wicked/run-z: a revision name would fall back to it.
    git('tag', 'refs/heads/wicked/run-z');
    expect(git('rev-parse', '--verify', '-q', 'refs/heads/wicked/run-z^{commit}').trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(await readDeliveredCommit(dir, 'wicked/run-z')).toBeNull();
  });
});

describe('CS11 slice B — the production terminal-frame wiring (noUnitDispatchedAfterDeliver + deliveredCommitFor)', () => {
  const okExec: DeliveredCommitExec = async () => ({ stdout: `${SHA}\n`, stderr: '', code: 0 });

  /** A view whose units are the deliver unit plus one later unit with the given status. */
  function withLater(status: string): SessionView {
    return {
      session: view('run-a').session,
      units: [
        { id: 'run-a:deliver', ord: 5, status: 'done', tool_cmd: [] },
        { id: 'run-a:u6', ord: 6, status, tool_cmd: [] },
      ],
    } as unknown as SessionView;
  }

  /** The engine's run log (crew#2008): one `unitDispatched` per ord, in order. */
  const logOf = (...ords: number[]) => async () =>
    ords.map((ord, i) => ({ type: 'unitDispatched', session: 'run-a', ord, attempt: 0, ts: i, seq: i })) as never;

  it('noUnitDispatchedAfterDeliver: true when the log shows no unit after the deliver unit dispatched and every later unit reads pending', async () => {
    expect(noUnitDispatchedAfterDeliver(view('run-a'), await logOf(4, 5)())).toBe(true); // no later unit at all
    expect(noUnitDispatchedAfterDeliver(withLater('pending'), await logOf(4, 5)())).toBe(true);
    // A later unit that reads anything but pending still records nothing, as before crew#2008 (the log can miss a
    // dispatch, so it only ever narrows what the status check allowed).
    expect(noUnitDispatchedAfterDeliver(withLater('distributed'), await logOf(4, 5)())).toBe(false);
  });

  it('noUnitDispatchedAfterDeliver: false once a later phase was dispatched (its commit could outrun the pushed tip)', async () => {
    for (const status of ['done', 'rejected', 'pending', 'distributed']) {
      expect(noUnitDispatchedAfterDeliver(withLater(status), await logOf(4, 5, 6)()), status).toBe(false);
    }
  });

  it('deliveredCommitFor: reads refs/heads/<branch> when no later unit ran', async () => {
    const exec = vi.fn(okExec);
    const got = await deliveredCommitFor(view('run-a'), async () => '/repo', exec, logOf(4, 5));
    expect(got).toBe(SHA);
    expect(exec).toHaveBeenCalledWith(
      ['show-ref', '--verify', '--hash', 'refs/heads/wicked/run-a'],
      { cwd: '/repo', timeoutMs: 5_000 },
    );
  });

  it('deliveredCommitFor: records NO commit (null) when a later unit ran, without touching git', async () => {
    const exec = vi.fn(okExec);
    expect(await deliveredCommitFor(withLater('done'), async () => '/repo', exec, logOf(4, 5, 6))).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('deliveredCommitFor: null for a repo-less run and for an unresolved repo root', async () => {
    const exec = vi.fn(okExec);
    const noRepo = {
      session: { ...view('run-a').session, repo_ref: null },
      units: view('run-a').units,
    } as unknown as SessionView;
    expect(await deliveredCommitFor(noRepo, async () => '/repo', exec, logOf(4, 5))).toBeNull();
    expect(await deliveredCommitFor(view('run-a'), async () => undefined, exec, logOf(4, 5))).toBeNull();
  });
});

describe('crew#2008 — the engine run log vetoes "nothing ran after Deliver" where unit status cannot tell', () => {
  const okExec: DeliveredCommitExec = async () => ({ stdout: `${SHA}\n`, stderr: '', code: 0 });

  /**
   * One `unitDispatched` frame as the engine's run log records it. The engine emits `unitDispatched {session, ord, attempt}`
   * from `dispatch_unit`, the one funnel every dispatch reaches, before the unit runs (wicked-core src/actor.rs:14315).
   * Its event sink appends each frame to the run's durable log before fanning it out (src/event_log.rs:659), and
   * `adapter.runEvents` answers that log oldest first, each frame with its capture `ts` and the run's `seq`
   * (`RecordedEvent`). `tests/integration/deliver-e2e.test.ts` checks this shape on a real engine's log.
   */
  const dispatched = (ord: number, attempt: number, seq: number, session = 'run-a'): RecordedEvent =>
    ({ type: 'unitDispatched', session, ord, attempt, ts: 1_764_000_000_000 + seq, seq }) as unknown as RecordedEvent;

  /** The run a send-back left: the deliver unit (ord 5) done, the phase after it (ord 6) still `pending`, as a rewind
   *  stamps every unit after its target (wicked-core src/actor.rs:24049) and dispatch writes no status. */
  function reworked(): SessionView {
    return {
      session: { ...view('run-a', 'done', 'cancelled').session, attempt: 1 },
      units: [
        { id: 'run-a:u3', ord: 3, status: 'done', tool_cmd: [] },
        { id: 'run-a:u4', ord: 4, status: 'done', tool_cmd: [] },
        { id: 'run-a:deliver', ord: 5, status: 'done', tool_cmd: [] },
        { id: 'run-a:u6', ord: 6, status: 'pending', tool_cmd: [] },
      ],
    } as unknown as SessionView;
  }
  /** Its log: the first pass reached ord 4, which sent the work back to ord 3; the re-run then delivered (ord 5) and
   *  dispatched the phase after Deliver (ord 6), which committed before the run was cancelled. */
  const reworkedLog = (): RecordedEvent[] => [
    dispatched(3, 0, 10), dispatched(4, 0, 20),
    dispatched(3, 1, 30), dispatched(4, 1, 40), dispatched(5, 1, 50), dispatched(6, 1, 60),
  ];

  it('a phase after Deliver that ran after a send-back counts as run, though it still reads pending', () => {
    expect(noUnitDispatchedAfterDeliver(reworked(), reworkedLog())).toBe(false);
  });

  it('records NO commit for that run, without touching git', async () => {
    const exec = vi.fn(okExec);
    expect(await deliveredCommitFor(reworked(), async () => '/repo', exec, async () => reworkedLog())).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('reads the commit when nothing after Deliver was dispatched after its last dispatch, and the later units read pending', async () => {
    // The phase after Deliver ran on the first pass, then a send-back re-ran Deliver; nothing ran after that push.
    const log = [dispatched(4, 0, 10), dispatched(5, 0, 20), dispatched(6, 0, 30), dispatched(3, 1, 40), dispatched(4, 1, 50), dispatched(5, 1, 60)];
    expect(noUnitDispatchedAfterDeliver(reworked(), log)).toBe(true);
    const exec = vi.fn(okExec);
    expect(await deliveredCommitFor(reworked(), async () => '/repo', exec, async () => log)).toBe(SHA);
    // Never more than the status check allows: a later unit that reads `distributed` (planned on a first pass) records
    // nothing, even with a log that shows it never ran (the log is best effort; it may have missed the dispatch).
    const planned = { ...reworked(), units: reworked().units.map((u) => (u.ord === 6 ? { ...u, status: 'distributed' } : u)) } as SessionView;
    expect(noUnitDispatchedAfterDeliver(planned, [dispatched(4, 0, 10), dispatched(5, 0, 20)])).toBe(false);
  });

  it('reads the log in the order the engine reader returns it (emission order), never sorting by seq, and only this run\'s frames', () => {
    // An engine before core#408 reset `seq` on restart, so a later frame can carry a smaller seq (wicked-core
    // event_log.rs `read_run`: file order is emission order, and seq is not a sort key). Deliver at seq 100, a restart,
    // Deliver again at seq 5, then the phase after it at seq 6: that phase ran after the last push.
    expect(noUnitDispatchedAfterDeliver(reworked(), [dispatched(5, 0, 100), dispatched(5, 1, 5), dispatched(6, 1, 6)])).toBe(false);
    // Another run's later dispatch is not this run's.
    expect(noUnitDispatchedAfterDeliver(reworked(), [dispatched(5, 1, 50), dispatched(6, 0, 60, 'run-b')])).toBe(true);
  });

  it('fails closed (no commit, no git) on every unknown: no log binding, a failed read, no deliver dispatch, no log reader', async () => {
    const simple = view('run-a'); // deliver last; the status read used to say "nothing after it ran"
    expect(noUnitDispatchedAfterDeliver(simple, null)).toBe(false);
    expect(noUnitDispatchedAfterDeliver(simple, undefined)).toBe(false);
    expect(noUnitDispatchedAfterDeliver(simple, [dispatched(4, 0, 10)])).toBe(false); // the deliver unit was never dispatched
    const exec = vi.fn(okExec);
    expect(await deliveredCommitFor(simple, async () => '/repo', exec, async () => null)).toBeNull();
    expect(await deliveredCommitFor(simple, async () => '/repo', exec, async () => { throw new Error('log unreadable'); })).toBeNull();
    expect(await deliveredCommitFor(simple, async () => '/repo', exec)).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('crew#2016 — a run continued while the delivered commit is read records no commit', () => {
  const okExec: DeliveredCommitExec = async () => ({ stdout: `${SHA}\n`, stderr: '', code: 0 });
  /** A `unitDispatched` frame as the engine's run log records it (see the crew#2008 tests above for the writer). */
  const dispatched = (ord: number, attempt: number, seq: number, session = 'run-a'): RecordedEvent =>
    ({ type: 'unitDispatched', session, ord, attempt, ts: 1_764_000_000_000 + seq, seq }) as unknown as RecordedEvent;
  /** A failed run whose phase after Deliver (ord 6) has not run: the deliver unit done, ord 6 still pending. */
  function failedBeforeLater(): SessionView {
    return {
      session: { ...view('run-a', 'done', 'failed').session },
      units: [
        { id: 'run-a:u4', ord: 4, status: 'done', tool_cmd: [] },
        { id: 'run-a:deliver', ord: 5, status: 'done', tool_cmd: [] },
        { id: 'run-a:u6', ord: 6, status: 'pending', tool_cmd: [] },
      ],
    } as unknown as SessionView;
  }

  it('a resume that dispatches the phase after Deliver while git reads the branch: no commit', async () => {
    // The log as the terminal frame left it, then the resume's dispatch of ord 6, which commits before git answers.
    const log: RecordedEvent[] = [dispatched(4, 0, 10), dispatched(5, 0, 20)];
    const eventsOf = vi.fn(async () => [...log]);
    const exec: DeliveredCommitExec = vi.fn(async () => {
      // POST /runs/:id/resume (or a gate approval, the boot resume, a reassign) landed during the git read…
      if (log.length === 2) log.push(dispatched(6, 1, 30));
      return { stdout: `${OTHER_SHA}\n`, stderr: '', code: 0 }; // …and the branch now holds the later phase's commit
    });
    expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', exec, eventsOf)).toBeNull();
    expect(exec).toHaveBeenCalled();
    expect(eventsOf).toHaveBeenCalledTimes(2); // the decision, then the re-check after the SHA was read
  });

  it('any new dispatch of this run between the reads counts, Deliver\'s own included; another run\'s does not', async () => {
    for (const [extra, want] of [
      [dispatched(5, 1, 30), null], // Deliver re-dispatched: its push may move the branch too
      [dispatched(3, 1, 30), null], // an earlier phase re-run
      [dispatched(6, 0, 30, 'run-b'), SHA], // another run's frame
    ] as const) {
      const log: RecordedEvent[] = [dispatched(4, 0, 10), dispatched(5, 0, 20)];
      const exec: DeliveredCommitExec = async () => {
        if (log.length === 2) log.push(extra);
        return { stdout: `${SHA}\n`, stderr: '', code: 0 };
      };
      expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', exec, async () => [...log]), JSON.stringify(extra)).toBe(want);
    }
  });

  it('a re-check that fails or finds no log records no commit; an unchanged log records the SHA', async () => {
    const okExec: DeliveredCommitExec = async () => ({ stdout: `${SHA}\n`, stderr: '', code: 0 });
    const first = [dispatched(4, 0, 10), dispatched(5, 0, 20)];
    const secondThen = (second: () => Promise<RecordedEvent[] | null>) => {
      let calls = 0;
      return async () => (++calls === 1 ? first : second());
    };
    expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', okExec, secondThen(async () => { throw new Error('log unreadable'); }))).toBeNull();
    expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', okExec, secondThen(async () => null))).toBeNull();
    expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', okExec, secondThen(async () => [...first]))).toBe(SHA);
  });

  it('a phase BEFORE Deliver dispatched after its last dispatch (a rewind) vetoes too, read at the decision: no git', async () => {
    // A send-back that re-runs an earlier phase after Deliver pushed can commit on the branch: the push is no longer the tip.
    const log = [dispatched(4, 0, 10), dispatched(5, 0, 20), dispatched(3, 1, 30)];
    expect(noUnitDispatchedAfterDeliver(failedBeforeLater(), log)).toBe(false);
    const exec = vi.fn(okExec);
    expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', exec, async () => [...log])).toBeNull();
    expect(exec).not.toHaveBeenCalled();
    // Deliver dispatched again after the rewind settles it: nothing ran after that push.
    expect(noUnitDispatchedAfterDeliver(failedBeforeLater(), [...log, dispatched(4, 1, 40), dispatched(5, 1, 50)])).toBe(true);
  });

  it('a dispatch that lands while the repo root is looked up is caught too', async () => {
    const log: RecordedEvent[] = [dispatched(4, 0, 10), dispatched(5, 0, 20)];
    const repoRootOf = async () => {
      log.push(dispatched(6, 1, 30));
      return '/repo';
    };
    expect(await deliveredCommitFor(failedBeforeLater(), repoRootOf, okExec, async () => [...log])).toBeNull();
  });

  it('a log reader that hands back the same live array cannot hide the new dispatch', async () => {
    const log: RecordedEvent[] = [dispatched(4, 0, 10), dispatched(5, 0, 20)];
    const exec: DeliveredCommitExec = async () => {
      if (log.length === 2) log.push(dispatched(6, 1, 30));
      return { stdout: `${OTHER_SHA}\n`, stderr: '', code: 0 };
    };
    expect(await deliveredCommitFor(failedBeforeLater(), async () => '/repo', exec, async () => log)).toBeNull();
  });
});

describe('crew#2016 — the resolver re-reads the run after the commit and drops it if the run moved', () => {
  // A dispatch that lands between the resolver's view and the first log read sits in BOTH log reads, so the count cannot
  // see it. The view can: a continuation flips the status (failed -> executing), moves the cursor, or rewinds Deliver.
  function resolverWith(after: () => Promise<SessionView | undefined>) {
    const first = view('run-a', 'done', 'failed');
    let reads = 0;
    const audited: Array<{ runId: string; detail: DeliveryRecord }> = [];
    const deliveredCommit = vi.fn(async () => SHA);
    const resolver = new DeliveryResolver({
      viewOf: async () => (++reads === 1 ? first : after()),
      workOutput: async () => DELIVER_TRANSCRIPT,
      isDelivered: () => false,
      record: (runId, record) => {
        audited.push({ runId, detail: record });
      },
      deliveredCommit,
    });
    return { resolver, audited, deliveredCommit, reads: () => reads };
  }

  it('records the commit when the run reads the same after the SHA', async () => {
    const h = resolverWith(async () => view('run-a', 'done', 'failed'));
    await h.resolver.resolve('run-a');
    expect(h.audited).toEqual([{ runId: 'run-a', detail: { url: PR_URL, commit: SHA } }]);
    expect(h.reads()).toBe(2);
  });

  it('records the delivery WITHOUT a commit when the run was continued, rewound, moved, gone, or unreadable', async () => {
    const moved = (patch: (v: SessionView) => SessionView) => async () => patch(view('run-a', 'done', 'failed'));
    for (const [name, after] of [
      ['resumed (executing)', moved((v) => ({ ...v, session: { ...v.session, status: 'executing' } }) as SessionView)],
      ['cursor moved', moved((v) => ({ ...v, session: { ...v.session, unit_ix: 3 } }) as SessionView)],
      ['Deliver rewound to pending', async () => view('run-a', 'pending', 'failed')],
      ['run gone', async () => undefined],
      ['read threw', async () => { throw new Error('engine unreachable'); }],
    ] as const) {
      const h = resolverWith(after);
      await h.resolver.resolve('run-a');
      expect(h.audited, name).toEqual([{ runId: 'run-a', detail: { url: PR_URL } }]);
    }
  });
});

// crew#2024 item 4: a reassign cancels the worker out on a unit but does not wait for it (core#2053), so it can keep
// writing to the worktree, and commit on `wicked/<id>` after Deliver pushed. The deliver check records the local tip
// only when every superseded worker of the run is known gone before Deliver's last dispatch.
// Frames copy wicked-core's writer (`event_to_json`, src/event.rs:2695-2724 at core fd3a714): `unitReassigned` carries
// `supersededAttempt` (`Option<u32>`, so a number or null), `supersededWorkerExited` is `{type, session, ord, attempt}`.
// The values follow core's own pin (crates/wicked-core-ts/src/lib.rs:4943-4964): reassign ord 1 attempt 1 superseding
// attempt 0, then the exit of ord 1 attempt 0. The reader adds `ts`/`seq`; order is log position (as crew#2016).
describe('crew#2024 item 4: noUnitDispatchedAfterDeliver waits for a superseded worker to exit', () => {
  let seq = 0;
  const stamp = <T extends object>(f: T) => ({ ...f, ts: seq, seq: seq++ }) as unknown as RecordedEvent;
  const started = (session = 'run-a') =>
    stamp({ type: 'sessionStarted', session, problem: 'p', workflowId: 'feature', cliCount: 1, governed: false, entityMode: 'shared', assurance: null });
  const dispatched = (ord: number, attempt = 0, session = 'run-a') =>
    stamp({ type: 'unitDispatched', session, ord, attempt, baseSkill: null });
  const reassigned = (ord: number, attempt: number, supersededAttempt: number | null, session = 'run-a') =>
    stamp({ type: 'unitReassigned', session, ord, attempt, previousCli: 'stub', newCli: 'stub2', previousAttemptReaped: false, distinctnessFallback: null, supersededAttempt });
  const exited = (ord: number, attempt: number, session = 'run-a') =>
    stamp({ type: 'supersededWorkerExited', session, ord, attempt });

  it('R1: false when a superseded worker has no exit frame (it may still commit after the push)', () => {
    const log = [started(), dispatched(4), reassigned(4, 1, 0), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), log)).toBe(false);
  });

  it('R2: false when the exit is logged only after Deliver\'s last dispatch', () => {
    const log = [started(), dispatched(4), reassigned(4, 1, 0), dispatched(4, 1), dispatched(5), exited(4, 0)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), log)).toBe(false);
  });

  it('R3: false when a reassign frame has no supersededAttempt (a writer this crew cannot read)', () => {
    const noField = { ...reassigned(4, 1, 0) } as Record<string, unknown>;
    delete noField.supersededAttempt;
    const log = [started(), dispatched(4), noField as unknown as RecordedEvent, dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), log)).toBe(false);
    const garbled = { ...reassigned(4, 1, 0), supersededAttempt: '0' } as unknown as RecordedEvent;
    expect(noUnitDispatchedAfterDeliver(view('run-a'), [started(), dispatched(4), garbled, dispatched(4, 1), dispatched(5)])).toBe(false);
  });

  it('G1: true when the superseded worker\'s exit is logged before Deliver\'s last dispatch', () => {
    const log = [started(), dispatched(4), reassigned(4, 1, 0), exited(4, 0), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), log)).toBe(true);
  });

  it('G1b: one exit answers one reassign: two supersedes of the same key need two exits', () => {
    const one = [started(), dispatched(4), reassigned(4, 1, 0), exited(4, 0), reassigned(4, 1, 0), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), one)).toBe(false);
    const both = [...one.slice(0, 5), exited(4, 0), ...one.slice(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), both)).toBe(true);
  });

  it('G2: true when the reassign superseded no worker (supersededAttempt null)', () => {
    const log = [started(), dispatched(4), reassigned(4, 1, null), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), log)).toBe(true);
  });

  it('G3 (restart ruling, fail-closed): a worker superseded in an earlier life with no exit still returns false', () => {
    // core never emits the exit for a worker superseded before a daemon restart (src/event.rs:1587-1588,
    // src/actor/superseded.rs:31-33), and its shutdown does not reap wrapped workers (src/actor.rs:5375-5405,
    // src/execute_wrapped.rs:3010): the worker is not known gone, in any life.
    const noExit = [started(), dispatched(4), reassigned(4, 1, 0), started(), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), noExit)).toBe(false);
    const exitedThen = [started(), dispatched(4), reassigned(4, 1, 0), exited(4, 0), started(), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), exitedThen)).toBe(true);
  });

  it('G4: another run\'s reassign and exit frames are ignored', () => {
    const otherReassign = [started(), dispatched(4), reassigned(4, 1, 0, 'run-b'), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), otherReassign)).toBe(true);
    const otherExit = [started(), dispatched(4), reassigned(4, 1, 0), exited(4, 0, 'run-b'), dispatched(4, 1), dispatched(5)];
    expect(noUnitDispatchedAfterDeliver(view('run-a'), otherExit)).toBe(false);
  });
});
