/**
 * crew#720: the Azure DevOps half of the deliver script — a small node program the script writes
 * into its temp dir and runs with the node that runs crew. It does the three things bash cannot do
 * safely: mint the auth header (an Entra client-credentials token for a service principal, or
 * `Basic base64(":"+PAT)`), compare origin's URLs with the consented repository, and open (or
 * adopt) the pull request through the REST API with a JSON body.
 *
 * Rules it keeps:
 *  - (crew#2105) the credential is the Azure DevOps connection's own, named by REFERENCE only (the last
 *    argument of `header` and `view`: `keychain:wicked-mcp/<account>`, read with the OS store's own
 *    command, or `env:<NAME>`), else the environment's (`CREW_ADO_*` / `AZURE_DEVOPS_EXT_PAT`); the
 *    minted header is written to stdout for the script to capture into an UNEXPORTED shell
 *    variable — never to a file, argv or the log;
 *  - the `pr` call reads the header from `WICKED_ADO_AUTH`, set one-shot on that one child;
 *  - every request uses `redirect: 'manual'`, so the header never follows a redirect to another
 *    host, and a 3xx is a failure;
 *  - every message is redacted (each secret, its base64 Basic forms, JWTs, Authorization values,
 *    URL userinfo) before it is printed.
 *
 * (crew#933) It also links Azure Boards work items (`AB#<id>` in the intent) on the pull request it
 * opens (`workItemRefs`), updates the title and description of the one it adopts on a re-deliver,
 * and serves the revision mode: `view` (launch: the PR's head branch and state, minting its own
 * header), `state` and `comment` (the deliver phase: a thread carrying the run record). (crew#2011 A2) A launch reads
 * an `AB#<id>` through the Azure DevOps PM source, no longer here (crew#1838's `workitem` is deleted).
 *
 * Plain JavaScript in a string on purpose: the script must not depend on where crew's dist lives
 * (a run waits at its gate across a crew upgrade), and the same text is what the tests run.
 */

export const ADO_HELPER_JS = String.raw`
const [, , cmd, ...args] = process.argv;
const env = process.env;
const secrets = [];
const keep = (s) => { if (typeof s === 'string' && s.length >= 4) secrets.push(s); return s; };
for (const n of ['AZURE_DEVOPS_EXT_PAT', 'CREW_ADO_CLIENT_SECRET', 'WICKED_ADO_AUTH']) keep(env[n]);
if (env.WICKED_ADO_AUTH) keep(env.WICKED_ADO_AUTH.replace(/^(Basic|Bearer) /, ''));
function redact(text) {
  let out = String(text ?? '');
  for (const s of secrets) {
    for (const f of [s, Buffer.from(':' + s).toString('base64'), Buffer.from(s).toString('base64')]) out = out.split(f).join('[REDACTED]');
  }
  return out
    .replace(/(authorization\s*:\s*)(basic|bearer)\s+\S+/gi, '$1$2 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+/g, '[REDACTED-JWT]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');
}
function fail(msg, code = 3) { process.stderr.write('deliver: ' + redact(msg) + '\n'); process.exit(code); }
const v = (n) => (typeof env[n] === 'string' ? env[n].trim() : '');
async function call(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(30000) });
  } catch (e) {
    fail('Azure DevOps request to ' + new URL(url).host + ' failed (' + (e && e.name ? e.name : 'error') + ')');
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.status >= 200 && res.status < 300, json, text };
}
// The canonical form of a remote URL: an Azure DevOps spelling becomes
// https://dev.azure.com/<org>/<project>/_git/<repo>; anything else loses its userinfo, a trailing
// slash and .git, and has its scheme and host lowercased. Two URLs name one repository when their
// canonical forms are equal (case-insensitively: Azure DevOps names are).
function canon(raw) {
  const s = String(raw).trim();
  const e = (x) => encodeURIComponent(decodeURIComponent(x));
  let m = /^(?:ssh:\/\/)?[^@\/\s]+@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)[:\/]v3\/([^\/]+)\/([^\/]+)\/([^\/]+?)\/?$/i.exec(s);
  if (m) return ('https://dev.azure.com/' + e(m[1]) + '/' + e(m[2]) + '/_git/' + e(m[3].replace(/\.git$/i, ''))).toLowerCase();
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);
  const g = segs.indexOf('_git');
  if (host === 'dev.azure.com' && g === 2 && segs.length === 4) return ('https://dev.azure.com/' + e(segs[0]) + '/' + e(segs[1]) + '/_git/' + e(segs[3].replace(/\.git$/i, ''))).toLowerCase();
  if (host.endsWith('.visualstudio.com') && g >= 1 && g === segs.length - 2) {
    const rest = segs.slice(0, g).filter((x, i) => !(i === 0 && x.toLowerCase() === 'defaultcollection'));
    if (rest.length !== 1) return null;
    return ('https://dev.azure.com/' + e(host.slice(0, -'.visualstudio.com'.length)) + '/' + e(rest[0]) + '/_git/' + e(segs[g + 1].replace(/\.git$/i, ''))).toLowerCase();
  }
  return (u.protocol + '//' + u.host + u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')).toLowerCase();
}
// (crew#2105) The connection's credential, by reference: the OS secret store's own command (the one crew writes it with:
// security on macOS, secret-tool on Linux, found on PATH as gh and git are). '' = none here. The store's command gets the
// account name only, and an environment without the raw credentials. A store that has the entry but will not hand it over
// (a locked keychain, a timeout) is said on stderr by exit status alone, so the refusal that follows is not a mystery.
async function connectionSecret(ref) {
  const kc = /^keychain:wicked-mcp\/([a-z0-9][a-z0-9_-]{0,62})$/.exec(String(ref || ''));
  if (!kc) return '';
  const cmd = process.platform === 'darwin' ? ['security', ['find-generic-password', '-s', 'wicked-mcp', '-a', kc[1], '-w']]
    : process.platform === 'linux' ? ['secret-tool', ['lookup', 'service', 'wicked-mcp', 'account', kc[1]]] : null;
  if (!cmd) return '';
  const { execFile } = await import('node:child_process');
  const childEnv = { ...env };
  for (const n of Object.keys(childEnv)) if (/^(azure_devops_ext_pat|crew_ado_(tenant_id|client_id|client_secret)|wicked_ado_auth)$/i.test(n)) delete childEnv[n];
  const out = await new Promise((resolve) => execFile(cmd[0], cmd[1], { timeout: 15000, encoding: 'utf8', env: childEnv }, (err, stdout) => {
    if (err) {
      // security: 44 = no such item; secret-tool: 1 with nothing printed. Anything else is the store refusing.
      const notFound = err.code === (cmd[0] === 'security' ? 44 : 1);
      if (!notFound) process.stderr.write('ado: the secret store did not hand over the Azure DevOps connection\'s credential (' + cmd[0] + (err.killed ? ' timed out' : ' exit ' + String(err.code)) + '; a locked keychain does this)\n');
      resolve('');
    } else resolve(String(stdout || ''));
  }));
  return out.replace(/\r?\n$/, '').trim();
}
async function header(loginBase, ref) {
  const conn = await connectionSecret(ref);
  if (conn) return 'Basic ' + keep(Buffer.from(':' + keep(conn)).toString('base64'));
  const tenant = v('CREW_ADO_TENANT_ID'), client = v('CREW_ADO_CLIENT_ID'), secret = v('CREW_ADO_CLIENT_SECRET');
  if (tenant && client && secret) {
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: secret, scope: '499b84ac-1321-427f-aa17-267ca6975798/.default' }).toString();
    const r = await call(loginBase.replace(/\/+$/, '') + '/' + encodeURIComponent(tenant) + '/oauth2/v2.0/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
    const tok = r.json && typeof r.json.access_token === 'string' ? keep(r.json.access_token) : '';
    if (!r.ok || !tok) fail('Entra refused the Azure DevOps service-principal credential (HTTP ' + r.status + (r.json && typeof r.json.error === 'string' ? ', ' + r.json.error : '') + ')');
    return 'Bearer ' + tok;
  }
  const pat = v('AZURE_DEVOPS_EXT_PAT');
  if (pat) return 'Basic ' + keep(Buffer.from(':' + pat).toString('base64'));
  fail('Azure DevOps credentials not configured: no Azure DevOps connection for this organization holds a credential on this machine, and the daemon has no service principal or AZURE_DEVOPS_EXT_PAT', 4);
}
const API = 'api-version=7.1';
async function findPr(apiBase, auth, source, target) {
  const q = new URLSearchParams({ 'searchCriteria.sourceRefName': 'refs/heads/' + source, 'searchCriteria.targetRefName': 'refs/heads/' + target, 'searchCriteria.status': 'active' });
  const r = await call(apiBase + '/pullrequests?' + q + '&' + API, { method: 'GET', headers: { Authorization: auth, Accept: 'application/json' } });
  if (!r.ok) return null;
  const list = r.json && Array.isArray(r.json.value) ? r.json.value : [];
  const mine = list.filter((p) => p && p.sourceRefName === 'refs/heads/' + source && p.targetRefName === 'refs/heads/' + target && p.status === 'active' && typeof p.pullRequestId === 'number');
  return mine.length === 1 ? mine[0] : null;
}
function fitDescription(body) {
  const MAX = 4000;
  if (body.length <= MAX) return body;
  const note = '\n\n_(description truncated to Azure DevOps\' 4000-character limit)_';
  const tail = body.slice(-600);
  return body.slice(0, MAX - tail.length - note.length) + note + tail;
}
async function pr(apiBase, webUrl, source, target, titleFile, bodyFile, workItems) {
  const fs = await import('node:fs');
  const auth = env.WICKED_ADO_AUTH || '';
  if (!auth) fail('no Azure DevOps auth header was handed to the pull-request step');
  let title = fs.readFileSync(titleFile, 'utf8').replace(/\n+$/, '');
  if (title.length > 400) title = title.slice(0, 399) + '…';
  const description = fitDescription(fs.readFileSync(bodyFile, 'utf8'));
  const r = await call(apiBase + '/pullrequests?' + API, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ sourceRefName: 'refs/heads/' + source, targetRefName: 'refs/heads/' + target, title, description, workItemRefs: ids(workItems).map((id) => ({ id })) }),
  });
  if (r.ok && r.json && typeof r.json.pullRequestId === 'number') {
    process.stdout.write(webUrl + '/pullrequest/' + r.json.pullRequestId + '\n');
    return;
  }
  // A PR for this branch pair may already exist (a retry after the push landed, a rework): adopt
  // it only when exactly one ACTIVE PR has this source AND target branch.
  const existing = await findPr(apiBase, auth, source, target);
  if (existing) {
    process.stdout.write('deliver: ADO-PR-EXISTS ' + webUrl + '/pullrequest/' + existing.pullRequestId + '\n');
    // A re-deliver: the adopted PR now describes THIS attempt (the GitHub path comments the record;
    // Azure DevOps has one description, so it is replaced). A failed update is said, not fatal.
    const u = await call(apiBase + '/pullrequests/' + existing.pullRequestId + '?' + API, {
      method: 'PATCH',
      headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ title, description }),
    });
    process.stdout.write(u.ok ? 'deliver: updated the title and description of pull request ' + existing.pullRequestId + ' for this attempt\n' : 'deliver: could not update pull request ' + existing.pullRequestId + ' (HTTP ' + u.status + ') — the push landed; the record is in the commit message\n');
    return;
  }
  const why = r.json && typeof r.json.message === 'string' ? r.json.message : r.text.slice(0, 300);
  fail('Azure DevOps refused the pull request (HTTP ' + r.status + '): ' + why);
}
// The work-item ids baked by the composer ('12,34'): digits only, deduplicated.
function ids(list) { return [...new Set(String(list || '').split(',').filter((x) => /^[0-9]+$/.test(x)))]; }
function prState(p) { return p && p.status === 'active' ? 'OPEN' : String((p && p.status) || 'unknown').toUpperCase(); }
async function readPr(apiBase, auth, id) {
  const r = await call(apiBase + '/pullrequests/' + encodeURIComponent(id) + '?' + API, { method: 'GET', headers: { Authorization: auth, Accept: 'application/json' } });
  if (!r.ok || !r.json || typeof r.json.pullRequestId !== 'number') fail('Azure DevOps could not read pull request ' + id + ' (HTTP ' + r.status + ')');
  return r.json;
}
// Launch time (the daemon, no deliver phase yet): mint the header, read the PR, print what the
// revision needs as the JSON gh pr view would have answered.
async function view(loginBase, apiBase, webUrl, id, ref) {
  const p = await readPr(apiBase, await header(loginBase, ref), id);
  const head = typeof p.sourceRefName === 'string' && p.sourceRefName.startsWith('refs/heads/') ? p.sourceRefName.slice('refs/heads/'.length) : null;
  process.stdout.write(JSON.stringify({ headRefName: head, state: prState(p), isCrossRepository: Boolean(p.forkSource), url: webUrl + '/pullrequest/' + p.pullRequestId }) + '\n');
}
async function state(apiBase, id) {
  const auth = env.WICKED_ADO_AUTH || '';
  if (!auth) fail('no Azure DevOps auth header was handed to the state step');
  process.stdout.write(prState(await readPr(apiBase, auth, id)) + '\n');
}
async function comment(apiBase, id, bodyFile) {
  const fs = await import('node:fs');
  const auth = env.WICKED_ADO_AUTH || '';
  if (!auth) fail('no Azure DevOps auth header was handed to the comment step');
  const content = fitDescription(fs.readFileSync(bodyFile, 'utf8'));
  const r = await call(apiBase + '/pullRequests/' + encodeURIComponent(id) + '/threads?' + API, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ comments: [{ parentCommentId: 0, content, commentType: 1 }], status: 1 }),
  });
  if (!r.ok) fail('Azure DevOps refused the comment on pull request ' + id + ' (HTTP ' + r.status + ')');
}
(async () => {
  if (cmd === 'header') process.stdout.write((await header(args[0], args[1])) + '\n');
  else if (cmd === 'view') await view(...args);
  else if (cmd === 'state') await state(...args);
  else if (cmd === 'comment') await comment(...args);
  else if (cmd === 'same') {
    const want = canon(args[0]);
    const urls = args.slice(1).join('\n').split(/\s+/).filter(Boolean);
    if (!want || urls.length === 0 || urls.some((u) => canon(u) !== want)) process.exit(1);
  } else if (cmd === 'pr') await pr(...args);
  else fail('unknown helper command ' + cmd);
})().catch((e) => fail(e && e.message ? e.message : String(e)));
`;
