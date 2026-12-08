// crew#293 — the first-class deliver phase, pure half: the script generator, the PhaseDef
// shape, and per-run composition. The launch threading lives in deliver-launch.test.ts
// (adapter) and deliver-route.test.ts (HTTP).
//
// The script assertions pin the FIELD-PROVEN hardening, not the wording: the refuse-main
// guard, the rebase-before-push step, and — the one deliberate change from the field overlay —
// no gh account name baked into crew code (the env-driven GH_ACCOUNT guard replaces it).

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DELIVER_BASE_MOVED_MARKER as BASE_MOVED_MARKER,
  DELIVER_LIFT_CONFLICT_MARKER as LIFT_CONFLICT_MARKER,
  DELIVER_PREFLIGHT_CHANGED_MARKER as PREFLIGHT_CHANGED_MARKER,
  DELIVER_PHASE_ID,
  DELIVER_TEXT_HEREDOC,
  EVIDENCE_FLOOR_PIN,
  composeDeliverWorkflow,
  deliverPrPhase,
  deliverPrScript,
} from '../src/core/deliver.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { deliverKeyDir } from '../src/core/deliver-key.js';
import { deliverNonceOf, trustedDeliverOutcome, trustedOutcomeIn } from '../src/core/deliver-triage.js';
import type { WorkflowDef } from '../src/core/types.js';
import { SKIP_CORE_CHECKS, requireCoreDir } from './support/core-checkout.js';

describe('deliverPrScript (the hardened field script)', () => {
  const script = deliverPrScript();

  it('derives the branch from the worktree run-id with a current-branch fallback', () => {
    expect(script).toContain('R=$(basename "$PWD")');
    expect(script).toContain('B="wicked/$R"');
    expect(script).toContain('git branch --show-current');
  });

  // Review F-527-003 — the default ref is derived as the engine derives it (origin/HEAD when it
  // resolves, else origin/main, else origin/master), tolerating a dangling origin/HEAD, so a repo
  // whose base is origin/master never reads as a moved base. Driven for real in deliver-script-exec.
  it('derives origin’s default branch with the engine’s fallback chain, tolerating a dangling origin/HEAD', () => {
    expect(script).toContain('D=$(git symbolic-ref -q --short refs/remotes/origin/HEAD || true)');
    expect(script).toContain('if [ -z "$D" ] || ! git rev-parse --verify -q "$D^{commit}" >/dev/null; then');
    expect(script).toContain('elif git rev-parse --verify -q origin/master^{commit} >/dev/null; then D=origin/master;');
    expect(script.indexOf('D=$(git symbolic-ref')).toBeLessThan(script.indexOf('DEF="${D#origin/}"'));
  });

  it('REFUSES to push main/master (and a detached-HEAD empty name)', () => {
    expect(script).toMatch(/case "\$B" in ""\|main\|master\|"\$DEF"\)/);
    expect(script).toContain('refusing to push');
    // The refusal exits non-zero — a printed warning that still pushes is no guard at all.
    expect(script).toMatch(/refusing to push[^\n]*"; exit 1;;/);
  });

  it('rebases onto origin’s default branch before pushing, failing visibly on conflict', () => {
    expect(script).toContain('git fetch origin');
    expect(script).toMatch(/git rebase /);
    // origin/HEAD resolution with the origin/main fallback the task names.
    expect(script).toContain('refs/remotes/origin/HEAD');
    expect(script).toContain('origin/main');
    // A conflict the changelog resolver cannot clear aborts the rebase and exits non-zero
    // carrying the LIFT-CONFLICT marker + "nothing was pushed" — the loud refusal, before any
    // push runs. (The resolver that PRECEDES this abort is asserted in the crew#418 block.)
    expect(script).toMatch(/git rebase --abort[^\n]*LIFT-CONFLICT[^\n]*nothing was pushed[^\n]*exit 1/);
    const rebaseAt = script.indexOf('git rebase');
    const pushAt = script.indexOf('git push -u origin');
    expect(rebaseAt).toBeGreaterThan(-1);
    expect(pushAt).toBeGreaterThan(rebaseAt);
  });

  // crew#418 B — the CHANGELOG collision magnet: a rebase conflict whose conflicted paths are all
  // CHANGELOG.md keeps BOTH sides' additive lines and the rebase continues; unsafe changes
  // still abort loudly and strand. Pinned as script properties; the
  // behaviour is driven for real against temp git repos in deliver-script-exec.test.ts.
  it('resolves additive CHANGELOG-only conflicts by placement, aborting loudly on unsafe changes', () => {
    // The scope gate: any conflicted path that is NOT a CHANGELOG.md stops the auto-resolve.
    expect(script).toContain('git diff --name-only --diff-filter=U');
    expect(script).toContain('grep -qvE "(^|/)CHANGELOG\\.md$"');
    // Compare the run with its base, then place its additions into main's Unreleased body.
    expect(script).toContain('git show ":1:$F"');
    expect(script).toContain('diff "$BB" "$BT"');
    expect(script).not.toContain('git merge-file');
    expect(script).toContain('git -c core.editor=true rebase --continue');
    // Resolution precedes the loud abort — a real (non-changelog) conflict still strands.
    expect(script.indexOf('diff "$BB" "$BT"')).toBeLessThan(script.indexOf('git rebase --abort'));
    expect(script).toContain(`${LIFT_CONFLICT_MARKER} — rebase`);
  });

  // crew#432 + N4 — a rejected push happens after the run work was committed, so the worktree is kept
  // (the sentinel). But it is a refusal BY THE REMOTE, not a lift collision: it carries
  // PUSH-REJECTED, never LIFT-CONFLICT, so the engine parks it at its deterministic gate instead of
  // handing it to an LLM triage that may re-push without one.
  it('marks every push failure PUSH-REJECTED — never a LIFT-CONFLICT (N4)', () => {
    // DES-L9: one push seam — the new-PR push (`-u origin "$B"`) or, for a revision, the refspec
    // onto the PR's head branch — captured the same way, so every failure takes the arms below.
    // crew#720: an Azure DevOps origin pushes to its validated canonical URL through `_gnet` first.
    expect(script).toContain('_push() { if [ -n "$NETGIT" ]; then _gnet push "$NETGIT" "$PSHA:refs/heads/${TARGET:-$B}" && _gnet fetch -q "$NETGIT" "+refs/heads/${TARGET:-$B}:refs/remotes/origin/${TARGET:-$B}"; elif [ -n "$TARGET" ]; then git push origin "$B:refs/heads/$TARGET"; else git push -u origin "$B"; fi; }');
    expect(script).toContain('if PUSHOUT=$(_push 2>&1); then');
    const nffArm = script.split('\n').find((l) => l.includes('*non-fast-forward*'))!;
    expect(nffArm).toMatch(/non-fast-forward[^\n]*nothing was pushed[^\n]*deliver: PUSH-REJECTED"; exit 1;;/);
    expect(nffArm).toContain(': > "$S"');
    expect(nffArm).not.toContain('LIFT-CONFLICT');
    // The catch-all carries the same marker — auth/network/hook failures preserve committed work.
    const plainArm = script.split('\n').find((l) => l.includes('the remote refused the push of $B after commit'))!;
    expect(plainArm).toContain('deliver: PUSH-REJECTED');
    expect(plainArm).not.toContain('LIFT-CONFLICT');
    expect(plainArm).toContain('PUSHERR="${PUSHR:0:96}');
    // codex on #904: the whole output is redacted BEFORE any cut.
    expect(plainArm.indexOf('PUSHR=')).toBeLessThan(plainArm.indexOf('head -c'));
    expect(plainArm).toContain(': > "$S"');
    expect(plainArm).toContain('approve to retry the deliver phase');
    // The push-only lines never put a credential in the transcript: the push URL is read once,
    // userinfo stripped, and both lines print that (codex review of N1).
    const rLine = script.split('\n').find((l) => l.trim().startsWith('R=$(git remote get-url --push origin'))!;
    const stripped = execFileSync(
      'bash',
      ['-c', `git() { echo "https://deploy-token:s3cret@gitlab.example.com/o/r.git"; }; ${rLine.trim()}; printf '%s' "$R"`],
      { encoding: 'utf8' },
    );
    expect(stripped).toBe('https://gitlab.example.com/o/r.git');
    expect(script).toContain('echo "deliver: PUSHED-NO-PR $B $R";');
    expect(script).not.toMatch(/PUSHED-NO-PR \$B \$\(git remote/);
    // The ONLY script line that still strands is the rebase conflict.
    expect(script.split('\n').filter((l) => l.includes('LIFT-CONFLICT')).length).toBe(1);
  });

  it('(wicked-core SWAP 6) hands the engine the text of the PR gh opened, only once it opened it', () => {
    const line = script.split('\n').find((l) => l.includes('WICKED_DELIVER_TEXT_OUT'))!;
    const lines = script.split('\n');
    expect(lines.indexOf(line)).toBeGreaterThan(lines.findIndex((l) => l.includes('produced no PR URL')));
    expect(line).toContain('[ -z "${EXISTING:-}" ]');
    const dir = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
    const out = `${dir}/text.md`;
    execFileSync('bash', ['-c', `TD=${dir}; TITLE='Fix sum()'; printf 'Fixes #12\\n' > "$TD/body"; WICKED_DELIVER_TEXT_OUT=${out}; ${line.trim()}`], { encoding: 'utf8' });
    // A PR this run already had: not THIS line (that PR's text is read back from GitHub, e2e-1105 F4c — see
    // deliver-script-exec's existing-PR cases).
    const out2 = `${dir}/text2.md`;
    execFileSync('bash', ['-c', `TD=${dir}; TITLE=x; EXISTING=1; WICKED_DELIVER_TEXT_OUT=${out2}; ${line.trim()}; true`], { encoding: 'utf8' });
    expect(execFileSync('bash', ['-c', `test -e ${out2} && echo yes || echo no`], { encoding: 'utf8' }).trim()).toBe('no');
    expect(execFileSync('cat', [out], { encoding: 'utf8' })).toBe('Fix sum()\n\nFixes #12\n');
    // Unasked (an older engine), it writes nothing and never fails the delivery.
    expect(execFileSync('bash', ['-c', `TD=${dir}; TITLE=x; unset WICKED_DELIVER_TEXT_OUT; ${line.trim()}; echo ok`], { encoding: 'utf8' }).trim()).toBe('ok');
  });

  it('pushes -u and opens the PR with gh, URL as the last line', () => {
    expect(script).toContain('git push -u origin "$B"');
    // R1: bound to the repository the consent card named when the origin is github.com (empty
    // GHREPO otherwise — gh resolves the remote itself).
    expect(script).toContain('gh pr create ${GHREPO:+--repo "$GHREPO"} --head "$B" --title "$TITLE" --body-file "$TD/body"');
    const lines = script.trimEnd().split('\n');
    expect(lines[lines.length - 1]).toBe('echo "$URL"');
  });

  // crew#317 — the three defects, pinned as script properties. The BEHAVIOUR of each is driven
  // for real against temp git repos in deliver-script-exec.test.ts; these keep the shape from
  // regressing without paying for a git repo per assertion.
  it('stages tracked work then classifies untracked paths before it pushes anything (crew#434)', () => {
    // Tracked changes always ride; the blanket `git add -A` is gone.
    expect(script).toContain('git add -u');
    // No `git add -A` STAGING command (a whole line, however indented): the crew#434 classifier
    // replaced the sweep. The wicked-core#433 preflight guard's `_tree()` helper does spell
    // `git add -A` — into a SCRATCH index (`GIT_INDEX_FILE="$TD/preidx"`, same line), for a tree id,
    // never the real index — so the pin is anchored on a staging line, not on the substring.
    expect(script).not.toMatch(/^\s*git add -A/m);
    expect(script).toContain('GIT_INDEX_FILE="$TD/preidx" git add -A -- .');
    expect(script).toContain('S=.wicked-crew-delivery-stranded');
    // Untracked candidates are enumerated per-file (gitignore honored, NUL-delimited) and staged
    // individually — not swept.
    expect(script).toContain('git ls-files --others --exclude-standard -z');
    expect(script).toContain('git add -- "$F"');
    // The scratch/key-material denylist, the socket-name rule, the scratch dirs, and the size cap.
    expect(script).toContain('*.db|*.db-wal|*.db-shm|*.sqlite');
    expect(script).toContain('.envrc');
    expect(script).toContain('*.pem|*.key|*.p12|*.pfx|id_rsa*|*credentials*');
    expect(script).toContain('*socket*'); // matched against the lowercased basename
    expect(script).toContain('tr "[:upper:]" "[:lower:]"');
    expect(script).toContain('*/tmp/*|*/.tmp/*|*/scratch/*|*/.cache/*|*/coverage/*');
    expect(script).toContain('-gt 1048576');
    // A GUARD, NOT A SILENT DROP: every exclusion is reported with its reason.
    expect(script).toContain('deliver: EXCLUDED ($RN): $F');
    // `--cleanup=whitespace`: a `commit.cleanup=strip` config must not eat the `## …` headings (W3-K1).
    expect(script).toContain('git diff --cached --quiet || git commit -q --cleanup=whitespace -F "$TD/commit"');
    // The commit precedes both the rebase (which refuses a dirty tree) and the push.
    expect(script.indexOf('git add -u')).toBeLessThan(script.indexOf('git rebase'));
    expect(script.indexOf('git commit')).toBeLessThan(script.indexOf('git push -u origin'));
    // Author identity is the repo's own — crew never bakes one in.
    expect(script).not.toContain('user.email');
    expect(script).not.toContain('user.name');
  });

  // crew#524 / F-3R2-014 — the commit message and the PR title/body are COMPOSED from the run
  // (`core/deliver-text.ts`), never `--fill`: the script asks the launching daemon for the
  // run-derived text and falls back to the launch-time composition it carries in a QUOTED heredoc.
  it('composes the PR/commit text from the intent — title as line 1, fetched from the daemon first, embedded fallback second', () => {
    const withIntent = deliverPrScript('add the attention-reason helper', {
      runId: 'run-1',
      apiOrigin: 'http://127.0.0.1:7701',
    });
    // The callback to THIS daemon for the run-derived text, then the embedded fallback.
    expect(withIntent).toContain("API='http://127.0.0.1:7701'");
    expect(withIntent).toContain('"$API/api/v1/deliver/text"'); // crew#1885: POST with the script's read key
    // (crew#1885, codex-check on crew#1946) The script names its key FILE, one of crew's (0600, `core/deliver-key.ts`);
    // the key itself is in no line of this text, which is `bash -lc`'s argv while it runs.
    const keyFile = /^DELIVER_KEY_FILE='([^']+)'$/m.exec(withIntent)?.[1];
    expect(keyFile).toBeDefined();
    expect(dirname(keyFile!)).toBe(deliverKeyDir());
    expect(statSync(keyFile!).mode & 0o777).toBe(0o600);
    expect(withIntent).not.toContain(readFileSync(keyFile!, 'utf8').trim());
    expect(withIntent).not.toContain('/deliver-text"');
    // The LAUNCH run id rides pre-encoded as one path segment; the branch-derived id is only the
    // fallback, percent-encoded byte-wise by the script (Copilot on #525).
    expect(withIntent).toContain("RUNID='run-1'");
    expect(withIntent).toContain('[ -n "$RUNID" ] || RUNID=$(_urlenc "${B#wicked/}")');
    expect(deliverPrScript('x', { runId: "run/../../etc:passwd#1?q='z'" })).toContain(
      "RUNID='run%2F..%2F..%2Fetc%3Apasswd%231%3Fq%3D%27z%27'",
    );
    expect(script).toContain("RUNID=''"); // no launch id known ⇒ derived + encoded at run time
    // The fetched text is used ONLY when it is framed (title / blank / body) — a 200 that is not
    // the run record is refused (Copilot on #525; crew#1885).
    expect(withIntent).toContain('&& _framed "$TD/text"; then');
    expect(withIntent).toMatch(/_framed\(\) \{ \[ -s "\$1" \] && \[ -n "\$\(sed -n 1p "\$1"\)" \] && \[ -z "\$\(sed -n 2p "\$1"\)" \]/);
    expect(withIntent).toContain('using the launch-time PR text');
    expect(withIntent).toContain(`cat > "$TD/text" <<'${DELIVER_TEXT_HEREDOC}'`);
    // Both carriers are FRAMED the same and parsed once: line 1 title, line 2 blank, then body.
    expect(withIntent).toContain('TITLE=$(sed -n 1p "$TD/text")');
    expect(withIntent).toContain(`sed '1,2d' "$TD/text" > "$TD/body"`);
    const lines = withIntent.split('\n');
    const open = lines.indexOf(`  cat > "$TD/text" <<'${DELIVER_TEXT_HEREDOC}'`);
    expect(open).toBeGreaterThan(-1);
    expect(lines[open + 1]).toBe('add the attention-reason helper'); // the title, whole
    expect(lines[open + 2]).toBe('');
    expect(lines.slice(open + 3, lines.indexOf(DELIVER_TEXT_HEREDOC, open)).join('\n')).toContain(
      'Delivered by [wicked-crew](https://wc.wickedagile.com) run `run-1`.',
    );
    // The commit message IS that text (git takes the first paragraph as the subject); the cleanup
    // mode keeps the `## …` headings under a `commit.cleanup=strip` config (W3-K1).
    expect(withIntent).toContain('git commit -q --cleanup=whitespace -F "$TD/commit"');
    // No origin ⇒ no callback is even attempted, and the output SAYS which text is used (Copilot
    // on #525) — every branch names its reason.
    expect(script).toContain("API=''");
    expect(script).toContain('no daemon origin was known when this run launched — using the launch-time PR text');
    // (crew#1885) A known daemon that cannot be read refuses: only the run record carries the assurance lines.
    expect(script).toContain('_norecord "curl is not available in this shell to read the run record"');
    expect(script).toContain('_norecord "the daemon at $API did not answer with the run record"');
    expect(script).not.toContain('did not answer with the run record — using the launch-time PR text');
    expect(script).toContain('deliver: PR text composed from the run record ($API)');
    // The script asks with the key from its key file, never an operator bearer (crew#1885): read by the shell's own
    // `read` and handed to curl's stdin by its own `printf`, so no program it starts has the key in its argv.
    // `builtin`: a function a login profile defines under either name never sees the key (codex r2).
    expect(script).toContain('elif ! { [ -n "$DELIVER_KEY_FILE" ] && IFS= builtin read -r DKEY < "$DELIVER_KEY_FILE"; } 2>/dev/null; then');
    // Tracing a login profile turned on is off before anything runs (the trace would print the key, codex r2).
    expect(script.split('\n').slice(0, 2)).toEqual(['set -euo pipefail', '{ set +x; } 2>/dev/null']);
    expect(script).toContain("DELIVER_KEY_FILE=''"); // no daemon origin known: no key minted
    expect(script).toContain(`elif builtin printf '{"run":"%s","key":"%s"}' "$RUNID" "$DKEY" | curl -fsS -m 20 --noproxy "*" -H "Accept: text/plain" -H "Content-Type: application/json" --data-binary @- "$API/api/v1/deliver/text"`);
    // A hostile intent cannot break out of the quoted heredoc: no expansion happens inside it, CR
    // and control characters are removed, and a line equal to the base delimiter is NOT dropped —
    // the delimiter moves instead (Copilot on #525: dropping it could delete the title line).
    const hostile = deliverPrScript(
      `x'; rm -rf /; echo '$(id) \`id\`\r\n${DELIVER_TEXT_HEREDOC}\nsecond line`,
      { runId: 'run-1' },
    );
    const hl = hostile.split('\n');
    const hOpen = hl.findIndex((l) => l.startsWith(`  cat > "$TD/text" <<'`));
    const chosen = /<<'([^']+)'$/.exec(hl[hOpen]!)![1]!;
    expect(chosen).toBe(`${DELIVER_TEXT_HEREDOC}_1`); // suffixed away from the colliding line
    const hClose = hl.indexOf(chosen, hOpen + 1);
    expect(hClose).toBeGreaterThan(hOpen);
    expect(hl.slice(hOpen + 1, hClose)).toContain(DELIVER_TEXT_HEREDOC); // the intent's line rides verbatim
    expect(hl.indexOf(chosen, hClose + 1)).toBe(-1); // exactly one closing delimiter
    expect(hostile).not.toContain('\r');
    // Anything after the heredoc is the script's own text again.
    expect(hl[hClose + 1]).toBe('fi');
    // The degenerate case Copilot named: the intent's FIRST line is the base delimiter — it is the
    // title, it stays line 1 of the heredoc, and the framing is intact.
    const titled = deliverPrScript(`${DELIVER_TEXT_HEREDOC}\n\nbody`, { runId: 'run-1' }).split('\n');
    const tOpen = titled.findIndex((l) => l.startsWith(`  cat > "$TD/text" <<'`));
    expect(titled[tOpen]).toBe(`  cat > "$TD/text" <<'${DELIVER_TEXT_HEREDOC}_1'`);
    expect(titled[tOpen + 1]).toBe(DELIVER_TEXT_HEREDOC);
    expect(titled[tOpen + 2]).toBe('');
    // …and when the text ALSO carries the first suffix, the delimiter keeps moving.
    const twice = deliverPrScript(`${DELIVER_TEXT_HEREDOC}\n${DELIVER_TEXT_HEREDOC}_1\nbody`, { runId: 'run-1' });
    expect(twice).toContain(`<<'${DELIVER_TEXT_HEREDOC}_2'`);
    // An origin that is not a plain http(s) origin is never spliced in.
    expect(deliverPrScript('x', { apiOrigin: "http://h'; rm -rf /; echo '" })).toContain("API=''");
    expect(deliverPrScript('x', { apiOrigin: 'ftp://h:1' })).toContain("API=''");
    expect(deliverPrScript('x', { apiOrigin: 'http://[::1]:7701/' })).toContain("API='http://[::1]:7701'");
  });

  it('FAILS LOUDLY with nothing pushed when there is nothing to deliver', () => {
    expect(script).toContain('deliver: nothing to deliver — the run produced no committed change');
    // The refusal is asserted BEFORE the push, and it exits non-zero.
    const nothing = script.indexOf('nothing to deliver');
    expect(nothing).toBeGreaterThan(-1);
    expect(nothing).toBeLessThan(script.indexOf('git push -u origin'));
    expect(script).toMatch(/nothing to deliver[^\n]*nothing was pushed"; exit 1; \}/);
  });

  // wicked-core#431 / #433 — the engine lifts + re-verifies BEFORE this script and pins the tip it
  // verified against in WICKED_DELIVER_VERIFIED_BASE; the script closes the fetch→push race by refusing
  // a default branch that moved past it. Pinned as script properties; driven for real (delivers on a
  // matching pin, refuses on a moved one with the worktree untouched) in deliver-script-exec.test.ts.
  it('pins the engine-verified base: refuses when origin/<default> moved past WICKED_DELIVER_VERIFIED_BASE, before staging (wicked-core#431)', () => {
    // Both modes (wicked-crew#2098): a revision is checked against the tip the engine pinned too.
    expect(script).toContain('if [ -n "${WICKED_DELIVER_VERIFIED_BASE:-}" ]; then');
    expect(script).toContain('T=$(git rev-parse --verify -q "$D^{commit}" || true)');
    expect(script).toMatch(
      /\[ "\$T" = "\$WICKED_DELIVER_VERIFIED_BASE" \] \|\| \{ echo "deliver: the engine verified this work against[^\n]*exit 1; \}/,
    );
    // NOT a strand: the refusal carries no LIFT-CONFLICT marker — a post-hoc lift would push a tree
    // nobody verified on the new base; the remedy is the engine's own retry.
    const line = script.split('\n').find((l) => l.includes(BASE_MOVED_MARKER))!;
    expect(line).not.toContain(LIFT_CONFLICT_MARKER);
    expect(line).toContain('Nothing was staged, committed or pushed');
    // The marker TRAILS the refusal (review F-527-001): the engine keeps head-150 + tail-250 of the
    // whole output and this line follows the fetch chatter, so only a trailing marker reliably lands
    // in the excerpt crew's triage and strand derivation read.
    expect(line).toMatch(/Nothing was staged, committed or pushed; deliver: BASE MOVED since verification \(/);
    const echoed = line.slice(line.indexOf('echo "'));
    expect(echoed.length - echoed.indexOf(BASE_MOVED_MARKER)).toBeLessThan(200);
    // Ordered: after the script's own fetch, before anything is staged or committed, before the push.
    const at = script.indexOf(BASE_MOVED_MARKER);
    expect(at).toBeGreaterThan(script.indexOf('git fetch origin'));
    expect(at).toBeLessThan(script.indexOf('git add -u'));
    expect(at).toBeLessThan(script.indexOf('git push -u origin'));
    // Absent pin ⇒ the whole block is skipped: the check is guarded on the variable being non-empty.
    expect(script.indexOf('if [ -n "${WICKED_DELIVER_VERIFIED_BASE:-}" ]')).toBeLessThan(at);
  });

  // wicked-core#433 review addendum — the crew#426 preflight runs AFTER the engine's verification;
  // when it changes the worktree an engine-driven delivery refuses (a post-hoc lift discloses).
  // Pinned as script properties; driven for real in deliver-script-exec.test.ts.
  it('refuses when the preflight CHANGED the verified tree — unless the lift is post-hoc, which discloses', () => {
    // Seeded from HEAD, errors loud (review F-527-007).
    expect(script).toContain('_tree() { rm -f "$TD/preidx"; GIT_INDEX_FILE="$TD/preidx" git read-tree HEAD && GIT_INDEX_FILE="$TD/preidx" git add -A -- . && GIT_INDEX_FILE="$TD/preidx" git write-tree; }');
    expect(script).toContain('  T0=$(_tree) || {');
    expect(script).toContain('  T1=$(_tree) || {');
    expect(script).toContain('  if [ "$T0" != "$T1" ]; then');
    const refusal = script.split('\n').find((l) => l.includes(PREFLIGHT_CHANGED_MARKER))!;
    expect(refusal).toContain('if [ -z "${WICKED_DELIVER_POSTHOC:-}" ]; then');
    // The marker TRAILS the line, followed by the file list (review F-527-001).
    expect(refusal).toMatch(/Nothing was staged, committed or pushed; deliver: PREFLIGHT CHANGED the verified tree: \$\{CH\}"; exit 1; fi$/);
    expect(refusal).not.toContain(LIFT_CONFLICT_MARKER);
    expect(script).toContain('deliver: preflight regenerated tracked files on a post-hoc lift');
    // Ordered: T0 before the install, the verdict after the codegen and before anything is staged.
    const t0 = script.indexOf('T0=$(_tree)');
    expect(t0).toBeGreaterThan(-1);
    expect(t0).toBeLessThan(script.indexOf('npm install --prefer-offline'));
    expect(script.indexOf('T1=$(_tree)')).toBeGreaterThan(script.indexOf('generate:api-tests'));
    expect(script.indexOf(PREFLIGHT_CHANGED_MARKER)).toBeLessThan(script.indexOf('git add -u'));
  });

  it('captures gh’s output and status separately — no `| tail -1` verdict laundering', () => {
    expect(script).toContain(
      'if ! OUT=$(_gh pr create ${GHREPO:+--repo "$GHREPO"} --head "$B" --title "$TITLE" --body-file "$TD/body" 2>&1); then',
    );
    expect(script).not.toContain('--fill');
    expect(script).toContain('deliver: gh pr create failed for $B — no PR was opened');
    // The gh invocation must not be piped at all: the phase's verdict is gh's own status.
    const ghLine = script.split('\n').find((l) => l.includes('gh pr create'))!;
    expect(ghLine).not.toContain('| tail');
  });

  it('RE-DERIVES done: a real PR URL and a branch ahead of the remote default', () => {
    expect(script).toContain("grep -Eo 'https://[^[:space:]]+/pull/[0-9]+'");
    expect(script).toContain('exited 0 but produced no PR URL');
    expect(script).toContain('P=$(git rev-list --count "$D..origin/$B")');
    expect(script).toContain('is not ahead of $D on the remote after the push');
    // Both assertions gate the final URL line.
    const lines = script.split('\n');
    expect(lines.indexOf('echo "$URL"')).toBe(lines.length - 1);
  });

  it('bakes NO account name into crew code — the guard is env-driven (GH_ACCOUNT)', () => {
    // The field overlay guarded a personal account by name; that must never ship in crew.
    expect(script).not.toContain('mikeparcewski');
    expect(script).toContain('GH_ACCOUNT');
    // (crew#940) The configured identity's OWN token is read by name, per command — never the
    // active account.
    expect(script).toContain('gh auth token --hostname github.com --user "$GH_ACCOUNT"');
    // …and git's pinned arm resets any ambient extra header (an Authorization header authenticates
    // before a credential helper is ever asked — actions/checkout writes one per host).
    // (crew#2115) The arm is `_netrun`'s: GHGIT's URL, https only, the pinned token for that git alone, and the same
    // header and redirect resets for every arm, from a bare repository the script owns.
    expect(script).toContain('if [ -n "$GHGIT" ]; then U="$GHGIT"; A=https;');
    expect(script).toContain('export GH_TOKEN="$GHT";');
    expect(script).toContain('GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0= GIT_CONFIG_KEY_1="http.$U.extraHeader" GIT_CONFIG_VALUE_1= GIT_CONFIG_KEY_2="http.$U.extraHeader" GIT_CONFIG_VALUE_2="$H" GIT_CONFIG_KEY_3=http.followRedirects GIT_CONFIG_VALUE_3=false GIT_CONFIG_KEY_4="http.$U.followRedirects" GIT_CONFIG_VALUE_4=false');
    expect(script).toMatch(/elif \[ -n "\$\{GH_ACCOUNT:-\}" \]; then/);
  });

  // DES-L9 D-18 (FIX-IT-ALL row 0.11, PR-L9-crew-0 — tests first): with GH_ACCOUNT set and a
  // differing (or unreadable) active login the phase REFUSES — `deliver: identity mismatch — …;
  // nothing was staged, committed or pushed …` — and the `gh auth switch` is DELETED: the daemon's
  // push identity is what its gh (or GH_TOKEN) holds, disclosed at the deliver gate, never flipped
  // at push time (crew #549, F-RC1-010). FIXED by PR-L9-crew: the switch is gone, the refusal is in.
  it('FIXED (DES-L9 D-18, PR-L9-crew): the identity guard REFUSES on a mismatch — no `gh auth switch` in the script', () => {
    expect(script).not.toContain('gh auth switch');
    expect(script).toContain('deliver: identity mismatch');
    expect(script).toContain('nothing was staged, committed or pushed');
    // The identity is read ONCE, before the fetch, so the refusal is the phase's whole output.
    expect(script.indexOf('L=$(_gh api user -q .login')).toBeLessThan(script.indexOf('git fetch origin'));
    expect(script.indexOf('gh auth token --hostname github.com --user')).toBeLessThan(script.indexOf('git fetch origin'));
    // Unset ⇒ disclosed, never silent; pinned ⇒ said which way (crew#940).
    expect(script).toContain('no push identity configured — not pinned');
    expect(script).toContain('(pinned by GH_TOKEN)');
    expect(script).toContain('with its own gh token, pinned for this phase');
  });

  // DES-L9 / crew#550 — REVISION mode: the script pushes onto the PR's head branch and never
  // opens a second PR; a moved or vanished head is refused BEFORE staging, without a strand marker.
  it('REVISION mode pushes onto the PR branch, comments the record, refuses a moved head without a marker', () => {
    const rev = deliverPrScript('revise it', {
      runId: 'r-1',
      revisesPr: { number: 273, headRef: 'wicked/cd3ea61d-9f4f-406d-972b-13ace3a87595', url: 'https://github.com/o/r/pull/273' },
    });
    expect(rev).toContain("PRNUM='273'");
    expect(rev).toContain("TARGET='wicked/cd3ea61d-9f4f-406d-972b-13ace3a87595'");
    expect(rev).toContain("PRURL='https://github.com/o/r/pull/273'");
    expect(rev).toContain('git merge-base --is-ancestor "origin/$TARGET" "$B"');
    const moved = rev.split('\n').find((l) => l.includes("branch moved since this run based on it"))!;
    expect(moved).not.toContain('LIFT-CONFLICT');
    expect(moved).toContain("deliver: pull request #$PRNUM's branch moved — refused; nothing was pushed");
    expect(rev).toContain('no longer exists on the remote; nothing was staged, committed or pushed');
    expect(rev).toContain('the run added no commit on top of PR #$PRNUM');
    expect(rev).toContain('_gh pr comment "$PRNUM" ${GHREPO:+--repo "github.com/$GHREPO"} --body-file "$TD/body"');
    expect(rev).toContain('_gh pr view "$PRNUM" ${GHREPO:+--repo "github.com/$GHREPO"} --json state -q .state');
    // The rebase onto the default branch is new-PR-mode only; the verified-base pin holds in both
    // modes (wicked-crew#2098).
    expect(rev).toContain('if [ -z "$TARGET" ]; then\nif ! git rebase "$D" "$B"; then');
    expect(rev).toContain('if [ -n "${WICKED_DELIVER_VERIFIED_BASE:-}" ]; then');
    expect(rev).not.toContain('if [ -n "${WICKED_DELIVER_VERIFIED_BASE:-}" ] && [ -z "$TARGET" ]; then');
    // No revision ⇒ empty inputs, byte-identical script otherwise.
    expect(script).toContain("PRNUM=''");
    expect(script).toContain("TARGET=''");
    // Unsafe inputs are refused at compose time — never spliced.
    expect(() => deliverPrScript('x', { revisesPr: { number: 1, headRef: "a'b", url: 'https://github.com/o/r/pull/1' } })).toThrow(/head branch name/);
    expect(() => deliverPrScript('x', { revisesPr: { number: 1, headRef: 'ok', url: 'javascript:alert(1)' } })).toThrow(/pull request URL/);
    expect(() => deliverPrScript('x', { revisesPr: { number: 0, headRef: 'ok', url: 'https://github.com/o/r/pull/1' } })).toThrow(/pull request number/);
  });

  // F-BM-002 (crew#579): the scratch DIRECTORIES are excluded at enumeration — one git call, one
  // line per directory — never a fork per file for a path the classifier would exclude anyway.
  it('excludes the scratch directories at enumeration and reports each once with a count (F-BM-002)', () => {
    expect(script).toContain("git ls-files --others --exclude-standard -z -- . ':(exclude)tmp' ':(exclude).tmp' ':(exclude)scratch' ':(exclude).cache' ':(exclude)coverage' ':(exclude).vitest'");
    // crew#861: the test-runner / build-tool output dirs ride the same enumeration-time exclusion.
    expect(script).toContain('for SD in tmp .tmp scratch .cache coverage .vitest playwright-report test-results node_modules');
    expect(script).toContain('deliver: EXCLUDED ($DR): $SD/ ($N files)');
    expect(script.indexOf('for SD in tmp')).toBeLessThan(script.indexOf('while IFS= read -r -d "" F; do'));
  });

  // crew#317: the overlay def that shipped run d1bc72c2 began `set -e` with NO pipefail, which
  // is why its `gh … | tail -1` reported tail's status and the phase passed on a failed PR. This
  // script has always carried pipefail; it keeps it, and no longer depends on it for the verdict.
  it('keeps `set -euo pipefail` as line 1 — the overlay that lost a gh failure had only `set -e`', () => {
    expect(script.split('\n')[0]).toBe('set -euo pipefail');
  });
});

/** crew#739: each composition mints its own sentinel nonce; compare scripts with it masked. */
const sansNonce = (cmd: { type: string; cmd?: string[] } | undefined) =>
  JSON.parse(JSON.stringify(cmd ?? null).replace(/DELIVER_NONCE='[0-9a-f]+'/g, "DELIVER_NONCE='<nonce>'")) as unknown;

describe('the trusted terminal sentinel (crew#739)', () => {
  it('mints a fresh 32-hex nonce per composition into the script text, installs ONE EXIT trap, and defaults the verdict to failed', () => {
    const a = deliverPrScript();
    const b = deliverPrScript();
    const na = /^DELIVER_NONCE='([0-9a-f]{32})'$/m.exec(a)?.[1];
    const nb = /^DELIVER_NONCE='([0-9a-f]{32})'$/m.exec(b)?.[1];
    expect(na).toBeDefined();
    expect(nb).toBeDefined();
    expect(na).not.toBe(nb);
    expect(a.match(/^trap /gm)).toEqual(['trap ']);
    expect(a).toContain('trap _outcome EXIT');
    expect(a).toMatch(/^VERDICT=failed$/m);
    expect(a).toContain('echo "deliver: OUTCOME $DELIVER_NONCE $VERDICT"; exit "$rc"; }');
    // The engine reads the same nonce from the unit's tool_cmd (wicked-core#807 deliver_nonce).
    expect(deliverNonceOf(['bash', '-lc', a])).toBe(na);
    expect(deliverNonceOf(['bash', '-lc', 'git push'])).toBeNull();
  });

  it('every verdict site sets VERDICT before its exit: pr, pushed, rejected (both push refusals), stranded', () => {
    const script = deliverPrScript(undefined, { nonce: 'a'.repeat(32) });
    expect(script).toMatch(/VERDICT=pr\necho "\$URL"$/);
    expect(script).toContain('VERDICT=pushed; echo "deliver: PUSHED-NO-PR');
    // Both push refusals, plus (crew#720) the credentials-missing refusal, the Azure DevOps
    // credential-mint and fetch refusals, (crew#940) the pinned GitHub fetch refusal and
    // (crew#1885) the unread run record — every one a recoverable park, never a strand.
    expect(script.match(/VERDICT=rejected; /g)).toHaveLength(7);
    // (crew#2115) Where a credentialed arm can be taken (here a github.com origin a pinned token makes one), the
    // refusals just before that push (the LFS check and the pre-push hook) add one site, `_unpushed`.
    const pinned = deliverPrScript(undefined, { nonce: 'a'.repeat(32), originUrl: 'https://github.com/o/r.git' });
    expect(pinned.match(/VERDICT=rejected; /g)).toHaveLength(8);
    expect(pinned).toContain('_unpushed() { : > "$S"; VERDICT=rejected; echo "deliver: $1; the work is committed on $B and nothing was pushed. $2; ');
    expect(pinned).toContain('[ -z "$LFSP" ] || _unpushed "this delivery changes $LFSP, which Git LFS tracks');
    expect(pinned).toContain('|| _unpushed "could not read which paths of this delivery Git LFS tracks');
    expect(pinned).toContain('|| _unpushed "the repository\'s pre-push hook refused the push of $B');
    expect(script).not.toContain('_unpushed');
    expect(script).toContain('_norecord() { VERDICT=rejected; ');
    expect(script).toContain('VERDICT=stranded; echo "deliver: LIFT-CONFLICT');
  });

  it('refuses a nonce that is not 16-64 hex digits at compose time', () => {
    expect(() => deliverPrScript(undefined, { nonce: "x'; rm -rf /" })).toThrow(/deliver nonce/);
    expect(() => deliverPrScript(undefined, { nonce: 'abc' })).toThrow(/deliver nonce/);
  });

  it('trustedDeliverOutcome: the last sentinel under the script\'s nonce wins; another nonce is ignored; none reads failed; legacy is undefined', () => {
    const n = '0123456789abcdef0123456789abcdef';
    const cmd = ['bash', '-lc', `DELIVER_NONCE='${n}'\n…`];
    expect(trustedDeliverOutcome(cmd, `remote: x\ndeliver: OUTCOME ${n} stranded\ndeliver: OUTCOME ${n} pr`)).toBe('pr');
    expect(trustedDeliverOutcome(cmd, `deliver: OUTCOME ${'f'.repeat(32)} stranded`)).toBe('failed');
    expect(trustedDeliverOutcome(cmd, 'deliver: LIFT-CONFLICT — x')).toBe('failed');
    expect(trustedDeliverOutcome(['bash', '-lc', 'legacy'], 'deliver: LIFT-CONFLICT — x')).toBeUndefined();
    expect(trustedOutcomeIn(`deliver: OUTCOME ${n} pr extra`, n)).toBeNull();
  });
});

describe('deliverPrPhase (the PhaseDef shape core accepts)', () => {
  it('is a neutral auto-gated build Tool phase running the hardened script', () => {
    const phase = deliverPrPhase(['review']);
    expect(phase).toMatchObject({
      id: DELIVER_PHASE_ID,
      kind: 'build',
      gate: 'auto',
      executes_code: false,
      role: 'neutral',
      depends_on: ['review'],
    });
    expect(sansNonce(phase.executor)).toEqual(sansNonce({ type: 'tool', cmd: ['bash', '-lc', deliverPrScript()] }));
    // The fields core's serde would default are spelled out so the def satisfies crew's own
    // WorkflowDef type without casts.
    expect(phase.gate_type).toBeNull();
    expect(phase.required_deliverables).toEqual([]);
    expect(phase.skill_ref).toBeNull();
    expect(phase.allowed_skills).toEqual([]);
  });

  // crew#317 — the delivering phase was the one phase nothing re-derived (`verified_evidence:
  // false`, `validator_pin: null`, `governed=false`). It declares verified_evidence AND pins the
  // built-in evidence floor explicitly (EVIDENCE_FLOOR_PIN — "the run left a change in its
  // worktree"): since wicked-core#414 the engine judges a def as authored and REFUSES a flagged
  // phase with no pin, and the floor is the one pin that always resolves (seeded on core's plan
  // path) — crew still mints no pin of its own.
  it('declares verified_evidence and pins the built-in evidence floor explicitly', () => {
    const phase = deliverPrPhase(['review']);
    expect(phase.verified_evidence).toBe(true);
    expect(phase.validator_pin).toBe(EVIDENCE_FLOOR_PIN);
    expect(EVIDENCE_FLOOR_PIN).toBe('e2e7af1db9e48454');
  });

  it('threads the run intent into the script it carries', () => {
    const phase = deliverPrPhase(['review'], 'ship the deliver fix');
    expect(sansNonce(phase.executor)).toEqual(
      sansNonce({
        type: 'tool',
        cmd: ['bash', '-lc', deliverPrScript('ship the deliver fix')],
      }),
    );
    // The intent is the title (heredoc line 1) — the F-3R2-014 headline never comes back.
    const cmd = (phase.executor as { cmd: string[] }).cmd[2]!.split('\n');
    expect(cmd[cmd.indexOf(`  cat > "$TD/text" <<'${DELIVER_TEXT_HEREDOC}'`) + 1]).toBe('ship the deliver fix');
    expect(cmd.join('\n')).not.toContain('wicked-crew run $R:');
  });
});

describe('composeDeliverWorkflow (per-run composition)', () => {
  const feature = BUILTIN_WORKFLOWS.find((w) => w.id === 'feature')!;

  it('appends deliver exactly once, last, depending on the base’s last phase', () => {
    const composed = composeDeliverWorkflow(feature, 'run-123');
    expect(composed.phases).toHaveLength(feature.phases.length + 1);
    const delivers = composed.phases.filter((p) => p.id === DELIVER_PHASE_ID);
    expect(delivers).toHaveLength(1);
    expect(composed.phases[composed.phases.length - 1]!.id).toBe(DELIVER_PHASE_ID);
    expect(delivers[0]!.depends_on).toEqual(['review']);
  });

  it('mints a run-scoped id and never mutates the shared def', () => {
    const before = JSON.stringify(feature);
    const composed = composeDeliverWorkflow(feature, 'run-123');
    expect(composed.id).toBe('feature-deliver-run-123');
    // The SHARED def must be byte-identical afterwards — per-run composition, not mutation.
    expect(JSON.stringify(feature)).toBe(before);
    expect(feature.phases.some((p) => p.id === DELIVER_PHASE_ID)).toBe(false);
    // And the composed def is register-input, not catalog data: no is_system field, which
    // core's overlay schema rejects as unknown.
    expect('is_system' in composed).toBe(false);
  });

  it('keeps the composed id inside registerWorkflow’s safe charset', () => {
    const composed = composeDeliverWorkflow(feature, 'run/../../etc:passwd');
    expect(composed.id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
  });

  it('embeds a BOUNDED fallback: a 300 KB intent cannot E2BIG the `bash -lc` argument (Copilot on #525)', () => {
    const huge = `ship the thing\n\n${'y'.repeat(300_000)}\n\nfix issue #3`;
    const cmd = deliverPrScript(huge, { runId: 'run-1' });
    expect(cmd.length).toBeLessThan(64 * 1024);
    expect(cmd).toContain('the full text is on the run record');
    const lines = cmd.split('\n');
    const open = lines.findIndex((l) => l.startsWith(`  cat > "$TD/text" <<'`));
    expect(lines[open + 1]).toBe('ship the thing'); // the title still comes first
    // A normal intent is embedded whole, with no note.
    expect(deliverPrScript('ship the thing', { runId: 'run-1' })).not.toContain('the full text is on the run record');
  });

  it('bakes the daemon origin, the run link, the repo and the phase list into the deliver phase (crew#524)', () => {
    const composed = composeDeliverWorkflow(feature, 'run-123', 'ship it (fixes #9)', {
      repoRef: 'wicked-crew',
      apiOrigin: 'http://127.0.0.1:7701',
    });
    const deliver = composed.phases[composed.phases.length - 1]!;
    const cmd = (deliver.executor as { cmd: string[] }).cmd[2]!;
    expect(cmd).toContain("API='http://127.0.0.1:7701'");
    // crew#550 P-2: the daemon's loopback origin is the callback, never the PR's run link.
    expect(cmd).toContain('- Run: `run-123`');
    expect(cmd).not.toContain('127.0.0.1:7701/runs/run-123');
    expect(cmd).toContain('workflow `feature` · repo `wicked-crew`');
    expect(cmd).toContain('Fixes #9');
    for (const p of feature.phases) expect(cmd).toContain(`| \`${p.id}\` | ${p.kind} | ${p.role} |`);
    // Without a daemon (CLI-driven launch): no callback, no link, still a full fallback text.
    const bare = (composeDeliverWorkflow(feature, 'run-123', 'ship it').phases.at(-1)!.executor as { cmd: string[] }).cmd[2]!;
    expect(bare).toContain("API=''");
    expect(bare).toContain('- Run: `run-123`');
  });

  it('refuses a def that already delivers — the caller launches it as-is instead', () => {
    const alreadyDelivering: WorkflowDef = {
      id: 'feature-pr',
      phases: [...feature.phases, deliverPrPhase(['review'])],
    };
    expect(() => composeDeliverWorkflow(alreadyDelivering, 'run-123')).toThrow(/already has/);
  });
});


describe('deliver review follow-ups (#303)', () => {
  it('refuses the derived default branch, not only main/master', () => {
    const script = deliverPrScript();
    expect(script).toContain('DEF="${D#origin/}"');
    expect(script).toContain('"$DEF"');
    // derivation must precede the refusal so $DEF is bound when the case runs
    expect(script.indexOf('DEF=')).toBeLessThan(script.indexOf('case "$B"'));
  });
  it('caps the composed workflow id at 128 chars', () => {
    const base = { id: 'feature', phases: [{ id: 'build' }] } as never;
    const longRun = 'r'.repeat(300);
    const composed = composeDeliverWorkflow(base, longRun);
    expect(composed.id.length).toBeLessThanOrEqual(128);
    expect(composed.id.startsWith('feature-deliver-')).toBe(true);
  });
});

// crew#317 → wicked-core#414 — the deliver phase's governance is a CROSS-REPO claim: crew pins a
// floor and relies on wicked-core to run it. Transcribing that belief into a comment is the drift
// this repo keeps paying for (FINDING-049/-084/-088), so it is DERIVED from core's own source, in
// the established style of the sibling drift guards.
//
// The mechanism, in core's `workflow.rs`: `WorkflowRegistry::register` — the choke point every def
// crosses, including crew's per-run `registerWorkflow` — judges the def AS AUTHORED and REFUSES a
// `verified_evidence` phase that names no validator (`refuse_unpinned_verified_evidence`). Nothing
// is armed on crew's behalf any more (the old `enforce_verified_evidence` is gone), which is why
// `deliverPrPhase` pins `EVIDENCE_FLOOR_PIN` itself — the one pin that always resolves — and why
// that pin must equal core's constant.
describe.skipIf(SKIP_CORE_CHECKS)('the engine refuses an unpinned verified_evidence phase as authored (cross-repo)', () => {
  const workflowRs = (): string => {
    const path = join(requireCoreDir(), 'src', 'workflow.rs');
    try {
      return readFileSync(path, 'utf8');
    } catch (e) {
      throw new Error(
        `cannot read core's src/workflow.rs at ${path}: ${e instanceof Error ? e.message : String(e)}\n` +
          "  The deliver phase's ONLY governance is the evidence floor it pins, which core runs " +
          'because it is pinned. If registration moved, follow it — do not delete this guard.',
      );
    }
  };

  it('register() refuses a flagged phase with no pin — and no longer arms one', { tags: ['cross-repo'] }, () => {
    const src = workflowRs();
    expect(src).toContain('refuse_unpinned_verified_evidence(&def)?;');
    expect(src).toContain(
      'fn refuse_unpinned_verified_evidence(def: &WorkflowDef) -> Result<(), WorkflowDefError> {',
    );
    expect(src).toContain('.find(|p| p.verified_evidence && p.validator_pin.is_none())');
    // The arming pass is gone: a def is what it says it is.
    expect(src).not.toContain('fn enforce_verified_evidence(');
    expect(src).not.toContain('fn carry_shadowed_pins(');
  });

  it("crew's pin IS core's built-in evidence floor", { tags: ['cross-repo'] }, () => {
    const floors = readFileSync(join(requireCoreDir(), 'src', 'builtin_floors.rs'), 'utf8');
    expect(floors).toContain(`pub const EVIDENCE_FLOOR_PIN: &str = "${EVIDENCE_FLOOR_PIN}";`);
  });

  it('the floor it arms re-derives done from the worktree, committed work included', { tags: ['cross-repo'] }, () => {
    const floors = readFileSync(join(requireCoreDir(), 'src', 'builtin_floors.rs'), 'utf8');
    // The criterion the deliver phase inherits — the product thesis stated as a check.
    expect(floors).toContain(
      'the run left a change in its worktree (done is re-derived from the diff, never asserted)',
    );
    // Clause 2 (core#280) is the one that matters here: the deliver phase COMMITS the run's work,
    // so a floor reading `git status --porcelain` alone would deny every delivered run.
    expect(floors).toContain("git log --oneline HEAD --not --exclude='wicked/*' --branches");
  });
});
