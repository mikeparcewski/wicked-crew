// A stub `glab` for the GitLab tracker source (knowledge/trackers/gitlab-glab.ts): it answers `glab api` with the
// answers recorded from GitLab.com through the server's own queries (tests/fixtures/pm/gitlab/glab/*.json, values
// swapped for synthetic ones), and appends each call to GL_TRACKER_RECORD as one JSON line: its argv, its stdin and the
// names (never the values) of the variables it saw from GL_TRACKER_WATCH (comma-separated).
// Knobs: GL_TRACKER_SIGNED_OUT (glab's own sign-in refusal), GL_TRACKER_USER_ID (the signed-in account's id, default 7).
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
// glab reads stdin only for `--input -`; a caller that never closes stdin (defaultGlabExec) must not hang the stub.
let stdin = '';
try {
  stdin = args.includes('--input') ? readFileSync(0, 'utf8') : '';
} catch {
  stdin = '';
}
const watch = (process.env.GL_TRACKER_WATCH ?? '').split(',').filter((n) => n !== '');
appendFileSync(process.env.GL_TRACKER_RECORD, `${JSON.stringify({ args, stdin, env: watch.filter((n) => (process.env[n] ?? '') !== '') })}\n`);
const fixture = (name) => readFileSync(join(process.env.GL_TRACKER_FIXTURES, `${name}.json`), 'utf8');
const answer = (text) => {
  process.stdout.write(text);
  process.exit(0);
};
const fail = (status, message) => {
  process.stdout.write(JSON.stringify({ message }));
  process.stderr.write(`glab: ${message} (HTTP ${status})\n`);
  process.exit(1);
};

if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--hostname') {
  if (process.env.GL_TRACKER_SIGNED_OUT) {
    process.stderr.write(`x ${args[3]} has not been authenticated with glab.\n`);
    process.exit(1);
  }
  process.stdout.write(`${args[3]}\n  ✓ Logged in to ${args[3]} as gl-user-a (keyring)\n`);
  process.exit(0);
}
if (args[0] !== 'api' || args[1] !== '--hostname') {
  process.stderr.write(`glab stub: unexpected ${args.join(' ')}\n`);
  process.exit(2);
}
if (process.env.GL_TRACKER_SIGNED_OUT) {
  process.stderr.write(`x ${args[2]} has not been authenticated with glab; run \`glab auth login --hostname ${args[2]}\` to authenticate.\n`);
  process.exit(1);
}
const rest = args.slice(3).filter((a, i, all) => !(a.startsWith('--') || (i > 0 && all[i - 1]?.startsWith('--'))));
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const endpoint = rest[0];
if (endpoint === 'graphql') {
  const q = JSON.parse(stdin).query;
  if (q.includes('workItems(iid:')) answer(fixture('get_work_item'));
  if (q.includes('workItems(first:')) answer(fixture('list_work_items'));
  if (q.includes('projects(membership:')) answer(fixture('list_projects'));
  fail(400, 'unknown query');
}
if (endpoint === 'user') answer(JSON.stringify({ id: Number(process.env.GL_TRACKER_USER_ID ?? 7), username: 'gl-user-a', name: 'GL User A', state: 'active', web_url: 'https://gitlab.com/gl-user-a' }));
const P = `projects/${encodeURIComponent('acme-group/sub/tracker')}`;
if (endpoint === P && method === 'GET') answer(fixture('get_project'));
if (endpoint === `${P}/issues/42/notes` && method === 'POST') answer(JSON.stringify({ id: 9100, body: JSON.parse(stdin).body, author: { id: 7, username: 'gl-user-a' }, created_at: '2026-12-05T17:00:00Z', noteable_iid: 42 }));
if (endpoint === `${P}/issues/42` && method === 'PUT') answer(JSON.stringify({ iid: 42, state: JSON.parse(stdin).state_event === 'close' ? 'closed' : 'opened', web_url: 'https://gitlab.com/acme-group/sub/tracker/-/issues/42' }));
fail(404, '404 Project Not Found');
