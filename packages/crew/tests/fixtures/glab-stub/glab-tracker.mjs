// A stub `glab` for the GitLab tracker source (knowledge/trackers/gitlab-glab.ts): it answers `glab api` with the
// answers recorded from GitLab.com through the server's own queries (tests/fixtures/pm/gitlab/glab/*.json, values
// swapped for synthetic ones), and appends each call to GL_TRACKER_RECORD as one JSON line: its argv, its stdin and the
// names (never the values) of the variables it saw from GL_TRACKER_WATCH (comma-separated).
// Knobs: GL_TRACKER_SIGNED_OUT (glab's own sign-in refusal), GL_TRACKER_USER_ID (the signed-in account's id, default 7),
// GL_TRACKER_ACTOR_ID (the account GitLab records doing a write, default the signed-in one: glab switched mid-send;
// `none`: a null user), GL_TRACKER_EVENTS (a file holding issue 42's state events between calls; seeded with
// GL_TRACKER_EVENTS_SEED events, default 2, alternating closed/reopened by account 7), GL_TRACKER_EVENTS_FAIL_PAGE (that
// page of state events fails), GL_TRACKER_EVENTS_FAIL_AFTER (the read after a PUT fails),
// GL_TRACKER_EVENTS_LAG (a PUT's event is not yet readable: a lagging replica), GL_TRACKER_EVENTS_DELAY_MS (each
// state-event read waits that long), GL_TRACKER_CONCURRENT (another client by account 7 also moves the issue during a PUT).
// The write answers keep the shape GitLab.com answered on 2026-12-05 (a note create, an issue close and reopen, and the
// issue's resource_state_events, captured through glab on a fixture project; values synthetic): a note's `author` and a
// close's `closed_by` are user objects with an `id`; a reopen's answer names no actor, its state event's `user` does.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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
const actor = process.env.GL_TRACKER_ACTOR_ID === 'none' ? null : Number(process.env.GL_TRACKER_ACTOR_ID ?? process.env.GL_TRACKER_USER_ID ?? 7);
const user = (id) => (id === null ? null : { id, username: `gl-user-${id}`, name: `GL User ${id}`, state: 'active', locked: false, avatar_url: null, web_url: `https://gitlab.com/gl-user-${id}`, public_email: null });
const event = (id, state, by) => ({ id, user: user(by), created_at: '2026-12-05T17:02:00Z', resource_type: 'Issue', resource_id: 4242, source_commit: null, source_merge_request_id: null, state });
const eventsFile = process.env.GL_TRACKER_EVENTS ?? `${process.env.GL_TRACKER_RECORD}.events`;
const readEvents = () => {
  if (existsSync(eventsFile)) return JSON.parse(readFileSync(eventsFile, 'utf8'));
  const seed = Number(process.env.GL_TRACKER_EVENTS_SEED ?? 2);
  return Array.from({ length: seed }, (_, i) => event(i + 1, i % 2 === 0 ? 'closed' : 'reopened', 7));
};
if (endpoint === `${P}/issues/42/notes` && method === 'POST') answer(JSON.stringify({ id: 9100, type: null, body: JSON.parse(stdin).body, author: user(actor), created_at: '2026-12-05T17:00:00Z', updated_at: '2026-12-05T17:00:00Z', system: false, noteable_id: 4242, noteable_type: 'Issue', project_id: 4100, resolvable: false, confidential: false, internal: false, imported: false, imported_from: 'none', noteable_iid: 42, commands_changes: {} }));
if (endpoint === `${P}/issues/42` && method === 'PUT') {
  const closing = JSON.parse(stdin).state_event === 'close';
  const events = readEvents();
  const open = events.length === 0 || events[events.length - 1].state !== 'closed';
  // GitLab records a state event only when the state changes; a close of a closed issue keeps its earlier closed_by.
  if (open === closing && !process.env.GL_TRACKER_EVENTS_LAG) events.push(event(events.length + 1, closing ? 'closed' : 'reopened', actor));
  if (process.env.GL_TRACKER_CONCURRENT) events.push(event(events.length + 1, closing ? 'reopened' : 'closed', 7), event(events.length + 2, closing ? 'closed' : 'reopened', 7));
  writeFileSync(eventsFile, JSON.stringify(events));
  const closer = [...events].reverse().find((e) => e.state === 'closed');
  answer(JSON.stringify({ id: 4242, iid: 42, project_id: 4100, state: closing ? 'closed' : 'opened', closed_at: closing ? '2026-12-05T17:01:00Z' : null, closed_by: closing && closer !== undefined ? closer.user : null, author: user(7), web_url: 'https://gitlab.com/acme-group/sub/tracker/-/issues/42' }));
}
if (endpoint?.startsWith(`${P}/issues/42/resource_state_events?`) && method === 'GET') {
  if (process.env.GL_TRACKER_EVENTS_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.GL_TRACKER_EVENTS_DELAY_MS));
  const q = new URLSearchParams(endpoint.split('?')[1]);
  const page = Number(q.get('page') ?? 1);
  const per = Number(q.get('per_page') ?? 20);
  if (String(page) === process.env.GL_TRACKER_EVENTS_FAIL_PAGE) fail(502, '502 Bad Gateway');
  // GL_TRACKER_EVENTS_FAIL_AFTER: the read after a PUT (the file exists once a PUT wrote it) fails.
  if (process.env.GL_TRACKER_EVENTS_FAIL_AFTER && existsSync(eventsFile)) fail(502, '502 Bad Gateway');
  answer(JSON.stringify(readEvents().slice((page - 1) * per, page * per)));
}
fail(404, '404 Project Not Found');
