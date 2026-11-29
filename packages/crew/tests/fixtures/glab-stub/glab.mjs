// A stub `glab` for the GitLab deliver tests (crew#2011 C2). It answers the calls the deliver phase makes, in the
// shapes recorded from GitLab.com through `glab api` (the 404 body and stderr, the MR list item's fields), against a
// JSON state file: GL_STUB_STATE holds { project, mrs: [{ iid, state, source_branch, target_branch, title,
// description, source_project_id, target_project_id }], notes: [] }. Every call is appended to GL_STUB_RECORD with the
// forge-token variables it saw (names only). Knobs: GL_STUB_SIGNED_OUT, GL_STUB_CREATE_TIMEOUT (the create lands but
// glab reports a timeout), GL_STUB_HOST (the host glab is signed in to).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const seen = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN', 'GITLAB_HOST'].filter((n) => (process.env[n] ?? '') !== '');
appendFileSync(process.env.GL_STUB_RECORD, `${args.join(' ')}${seen.map((n) => ` [${n}]`).join('')}\n`);
const host = process.env.GL_STUB_HOST ?? 'gitlab.com';
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const fail = (status, message) => {
  out({ message });
  // As recorded from GitLab.com: a string message is `glab: <message> (HTTP <status>)`; a list (the 409 on a second
  // merge request for one source branch) is glab's Go map print.
  process.stderr.write(typeof message === 'string' ? `glab: ${message} (HTTP ${status})\n` : `glab: map[message:[${message.join(' ')}]]\n`);
  process.exit(1);
};

if (args[0] === 'auth' && args[1] === 'status') {
  const h = args[args.indexOf('--hostname') + 1];
  if (process.env.GL_STUB_SIGNED_OUT || h !== host) {
    process.stderr.write(`x ${h} has not been authenticated with glab; run \`glab auth login --hostname ${h}\` to authenticate.\n`);
    process.exit(1);
  }
  process.stdout.write(`${h}\n  ✓ Logged in to ${h} as tester (keyring)\n`);
  process.exit(0);
}
// `glab auth git-credential get`: git's credential helper protocol. It answers for whatever host git asks about (as a
// helper scoped too widely would), so a test can see which hosts git asked it for.
if (args[0] === 'auth' && args[1] === 'git-credential') {
  const asked = Object.fromEntries(readFileSync(0, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  if (args[2] === 'get' && !process.env.GL_STUB_SIGNED_OUT) process.stdout.write(`protocol=https\nhost=${asked.host}\nusername=oauth2\npassword=glab-tok-${asked.host}\n`); // ggignore: a made-up test value, not a credential
  process.exit(0);
}
if (args[0] !== 'api') {
  process.stderr.write(`glab stub: unexpected ${args.join(' ')}\n`);
  process.exit(2);
}

let method = null;
let endpoint = null;
const fields = {};
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === '--hostname') {
    if (args[++i] !== host) fail(401, '401 Unauthorized');
  } else if (a === '-X' || a === '--method') method = args[++i];
  else if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') {
    const kv = args[++i];
    const eq = kv.indexOf('=');
    let v = kv.slice(eq + 1);
    if ((a === '-F' || a === '--field') && v.startsWith('@')) v = readFileSync(v.slice(1), 'utf8');
    else if (a === '-F' || a === '--field') v = v === 'true' ? true : v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v;
    fields[kv.slice(0, eq)] = v;
  } else if (a === '--input') {
    // A raw JSON body (what the deliver phase sends, so no text is read as a glab placeholder or a typed field).
    Object.assign(fields, JSON.parse(readFileSync(args[++i], 'utf8')));
    method ??= 'POST';
  } else if (a.startsWith('-')) {
    process.stderr.write(`glab stub: unexpected flag ${a}\n`);
    process.exit(2);
  } else endpoint = a;
}
method ??= Object.keys(fields).length > 0 ? 'POST' : 'GET';
const [path, query] = (endpoint ?? '').split('?');
for (const [k, v] of new URLSearchParams(query ?? '')) fields[k] = v;

const file = process.env.GL_STUB_STATE;
const st = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(st));
// GitLab runs a line that starts with `/close`, `/merge` or `/target_branch <b>` in a description or note as a quick
// action. The stub does too, so a delivery that lets one through shows up as a changed merge request.
const quickActions = (mr, text) => {
  for (const m of String(text ?? '').matchAll(/^[ \t]*\/(close|merge|target_branch)(?:[ \t]+(\S+))?/gm)) {
    if (m[1] === 'close') mr.state = 'closed';
    else if (m[1] === 'merge') mr.state = 'merged';
    else if (m[2]) mr.target_branch = m[2];
  }
};
const web = (mr) => `https://${host}/${st.project}/-/merge_requests/${mr.iid}`;
const view = (mr) => ({
  id: 1000 + mr.iid,
  iid: mr.iid,
  project_id: mr.target_project_id,
  title: mr.title,
  description: mr.description,
  state: mr.state,
  source_branch: mr.source_branch,
  target_branch: mr.target_branch,
  source_project_id: mr.source_project_id,
  target_project_id: mr.target_project_id,
  author: { id: 7, username: 'tester', web_url: `https://${host}/tester` },
  web_url: web(mr),
});

if (path === 'user') {
  out({ id: 7, username: 'tester', web_url: `https://${host}/tester` });
  process.exit(0);
}
const pre = `projects/${encodeURIComponent(st.project)}/`;
if (!path.startsWith(pre)) fail(404, '404 Project Not Found');
const rest = path.slice(pre.length);
let m;
if (rest === 'merge_requests' && method === 'GET') {
  out(st.mrs.filter((mr) => (!fields.state || fields.state === 'all' || mr.state === fields.state) && (!fields.source_branch || mr.source_branch === fields.source_branch) && (!fields.target_branch || mr.target_branch === fields.target_branch)).map(view));
} else if (rest === 'merge_requests' && method === 'POST') {
  for (const k of ['source_branch', 'target_branch', 'title']) if (!fields[k]) fail(400, `${k} is missing`);
  // GitLab's conflict check is per source PROJECT: a fork's open merge request on the same branch names is no conflict.
  const open = st.mrs.find((mr) => mr.state === 'opened' && mr.source_project_id === 42 && mr.source_branch === fields.source_branch && mr.target_branch === fields.target_branch);
  if (open) fail(409, [`Another open merge request already exists for this source branch: !${open.iid}`]);
  const mr = { iid: st.mrs.length + 1, state: 'opened', source_branch: fields.source_branch, target_branch: fields.target_branch, title: fields.title, description: fields.description ?? '', remove_source_branch: fields.remove_source_branch, source_project_id: 42, target_project_id: 42 };
  st.mrs.push(mr);
  quickActions(mr, mr.description);
  save();
  if (process.env.GL_STUB_CREATE_TIMEOUT) {
    process.stderr.write('glab: Post "https://' + host + '/api/v4/' + path + '": context deadline exceeded\n');
    process.exit(1);
  }
  out(view(mr));
} else if ((m = /^merge_requests\/(\d+)$/.exec(rest)) !== null) {
  const mr = st.mrs.find((x) => x.iid === Number(m[1]));
  if (!mr) fail(404, '404 Not found');
  if (method === 'PUT') {
    if (fields.description !== undefined) mr.description = fields.description;
    if (fields.title !== undefined) mr.title = fields.title;
    quickActions(mr, fields.description);
    save();
  }
  out(view(mr));
} else if ((m = /^merge_requests\/(\d+)\/notes$/.exec(rest)) !== null && method === 'POST') {
  st.notes.push({ iid: Number(m[1]), body: fields.body });
  const mr = st.mrs.find((x) => x.iid === Number(m[1]));
  if (mr) quickActions(mr, fields.body);
  save();
  out({ id: 1, body: fields.body });
} else fail(404, '404 Not found');
