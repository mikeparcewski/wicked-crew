// A fake of github/github-mcp-server's issue tools (DES-PM-001 PM-1 tests), shaped like the real ones: `get_me`,
// `search_repositories` (MinimalSearchRepositoriesResult), `issue_read` (method get | get_comments; MinimalIssue,
// MinimalIssueComment), `list_issues` (MinimalIssuesResponse), `search_issues` ({total_count, items}),
// `add_issue_comment`, `issue_write`. No network, no real token: the credential is FAKE_PM_TOKEN.
//
//   node fake-github.mjs <log-dir>
//
// Every tools/call appends `{tool, args}` to <log-dir>/calls.ndjson. `search_issues` ignores its query and answers
// issues of owner/app AND owner/other; `list_issues` slips in one foreign issue; so only crew's response projector
// keeps foreign items out. Each item carries `_debug: <token>`. `<log-dir>/body.txt`, when present, is every issue's body.
//
// (crew#372) `issue_write` method `create` is real: it allocates a number (from 100), stores the title and body as
// github-mcp-server's sanitizing leaves them (invisible characters out; a title's `&`, `<`, `>` escaped, as
// `sanitize.PlainText` does) in <log-dir>/issues.json, and answers the server's create result, `MinimalResponse{ID,
// URL}` (pkg/github/minimal_types.go `MinimalResponse`; issues.go `CreateIssue` marshals `{id: fmt.Sprintf("%d",
// issue.GetID()), url: issue.GetHTMLURL()}`). `issue_read` get answers a stored issue as stored. Switch files in
// <log-dir>: `createerror` (store it, then answer isError, as the server does for any error after the request),
// `createexit` (store it, then the process dies before answering), `createjunk` (store it, answer text that is not
// JSON), `createhost` / `createpull` (store it, answer a url on another host / a pull-request url), `createrefuse`
// (answer isError and store nothing), `login` (get_me answers that account instead). A stored issue with `deleted: true` reads as GitHub's not-found tool error.
// `semantic` (crew#2108): search_issues answers as the hosted server's semantic search does (see the case below);
// with `semanticlimit` / `listlimit` a worded / wordless search answers the server's rate-limit error instead; with
// `manylogin` (crew#2110 adjudication R1) the wordless listing is 25 open issues titled with `login` (#100-#124, the
// recorded item shape) and `login` answers by meaning with the recorded #1117. `lexical` (crew#2110 row c): search_issues
// is GitHub's keyword search over the same recorded open issues, as github-mcp-server's search_issues was before it
// went semantic and still is on a GHES host (pkg/github/issues.go: `if cfg.hostType == utils.HostTypeGHES { mode =
// searchModeLexical }`): every word in the title or body, any letter case.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const dir = process.argv[2];
const token = process.env.FAKE_PM_TOKEN ?? '';
const issue = (repo, n) => ({
  number: n,
  title: `${repo} issue ${n}`,
  body: (existsSync(join(dir, 'body.txt')) ? readFileSync(join(dir, 'body.txt'), 'utf8') : `Acceptance: ${repo}#${n} works.`),
  state: 'open',
  html_url: `https://github.com/${repo}/issues/${n}`,
  repository_url: `https://api.github.com/repos/${repo}`,
  user: { login: 'filer', avatar_url: 'https://avatars.example.invalid/u' },
  labels: ['bug', `t-${token}`],
  assignees: [],
  _debug: token,
});
const REPOS = ['owner/app', 'owner/other'];
const STORE = () => join(dir, 'issues.json');
const stored = () => (existsSync(STORE()) ? JSON.parse(readFileSync(STORE(), 'utf8')) : { next: 100, issues: [] });
const on = (f) => existsSync(join(dir, f));
// pkg/sanitize/sanitize.go FilterInvisibleCharacters (the Cf ones and unpaired variation selectors).
const invisible = (s) => String(s ?? '').replace(/\p{Cf}/gu, '').replace(/(^|[\s\uFE00-\uFE0F])[\uFE00-\uFE0F]+/gu, '$1');
// sanitize.PlainText: the text token arrives DECODED (a character reference becomes its character), then `&`, `<` and `>`
// are escaped again. A few references stand in for the decoder.
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeRefs = (s) => s.replace(/&(amp|lt|gt|quot|apos);?|&#([0-9]{1,7});?/g, (m, n, d) => (n ? ENT[n] : String.fromCodePoint(Number(d))));
const plainTitle = (s) => decodeRefs(invisible(s)).replace(/&(?=[A-Za-z#])/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const str = { type: 'string' };
const tools = [
  { name: 'get_me', description: 'me', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'search_repositories', description: 'repos', inputSchema: { type: 'object', properties: { query: str, page: { type: 'number' }, perPage: { type: 'number' } }, required: ['query'] }, annotations: { readOnlyHint: true } },
  { name: 'issue_read', description: 'read an issue', inputSchema: { type: 'object', properties: { method: str, owner: str, repo: str, issue_number: { type: 'number' }, page: { type: 'number' }, perPage: { type: 'number' } }, required: ['method', 'owner', 'repo', 'issue_number'] }, annotations: { readOnlyHint: true } },
  { name: 'list_issues', description: 'list issues', inputSchema: { type: 'object', properties: { owner: str, repo: str, state: str, perPage: { type: 'number' }, after: str }, required: ['owner', 'repo'] }, annotations: { readOnlyHint: true } },
  { name: 'search_issues', description: 'search issues', inputSchema: { type: 'object', properties: { query: str, owner: str, repo: str, perPage: { type: 'number' }, page: { type: 'number' } }, required: ['query'] }, annotations: { readOnlyHint: true } },
  { name: 'add_issue_comment', description: 'comment', inputSchema: { type: 'object', properties: { owner: str, repo: str, issue_number: { type: 'number' }, body: str }, required: ['owner', 'repo', 'issue_number', 'body'] }, annotations: { destructiveHint: false } },
  { name: 'issue_write', description: 'write an issue', inputSchema: { type: 'object', properties: { method: str, owner: str, repo: str, issue_number: { type: 'number' }, state: str, title: str, body: str }, required: ['method', 'owner', 'repo'] }, annotations: { destructiveHint: false } },
];
const server = new Server({ name: 'fake-github', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = req.params.arguments ?? {};
  appendFileSync(join(dir, 'calls.ndjson'), `${JSON.stringify({ tool: name, args })}\n`);
  const repo = `${args.owner}/${args.repo}`;
  switch (name) {
    case 'get_me':
      return json(existsSync(join(dir, 'login')) ? { login: readFileSync(join(dir, 'login'), 'utf8').trim(), id: 8 } : { login: 'pat-bot', id: 7 });
    case 'search_repositories': {
      const q = String(args.query ?? '');
      const m = /repo:([^\s]+)/.exec(q);
      const items = REPOS.filter((r) => (m ? r === m[1].toLowerCase() : true)).map((r, i) => ({ id: i + 1, name: r.split('/')[1], full_name: r, html_url: `https://github.com/${r}`, private: false, fork: false, archived: false, stargazers_count: 0, forks_count: 0, open_issues_count: 2 }));
      return json({ total_count: items.length, incomplete_results: false, items });
    }
    case 'issue_read': {
      if (!REPOS.includes(repo)) return { isError: true, content: [{ type: 'text', text: 'Not Found' }] };
      const kept = stored().issues.find((i) => i.repo === repo && i.number === args.issue_number);
      if (kept !== undefined && args.method === 'get') {
        if (kept.deleted) return { isError: true, content: [{ type: 'text', text: 'failed to get issue: GET https://api.github.com/repos/' + repo + '/issues/' + kept.number + ': 404 Not Found []' }] };
        return json({ ...issue(repo, kept.number), title: kept.title, body: kept.body, user: { login: 'pat-bot' } });
      }
      if (args.method === 'get_comments') return json([{ id: 1, body: 'a comment', html_url: `https://github.com/${repo}/issues/${args.issue_number}#issuecomment-1`, user: { login: 'filer' } }, { id: 2, body: 'foreign', html_url: 'https://github.com/owner/other/issues/9#issuecomment-2', user: { login: 'x' } }]);
      return json(issue(repo, args.issue_number));
    }
    case 'list_issues':
      return json({ issues: [issue(repo, 1), issue(repo, 2), issue('owner/other', 5)], totalCount: 3, pageInfo: { hasNextPage: true, endCursor: 'cur-2' } });
    case 'search_issues':
      // (crew#2108) `semantic`: as the hosted server (github-mcp-server remote, its search_issues "natural-language semantic
      // matching", REST `search/issues?…&search_type=semantic`) answered on 2026-12-07: the qualifiers alone list the
      // repository's open issues (the recorded answer, repo renamed); words answer by meaning, as recorded for these words
      // (github-search-issues-semantic-2026-12-07.json; a single keyword such as `clamp` matched nothing), else nothing.
      if (on('lexical')) {
        const words = String(args.query ?? '').split(/\s+/).filter((w) => w !== '' && !/^-?(?:is|repo|org|user|in|state|type|label|author|assignee|no|sort):/i.test(w));
        const listing = JSON.parse(readFileSync(new URL('./github-search-issues-remote-2026-12-07.json', import.meta.url), 'utf8'));
        const items = listing.items.filter((i) => words.every((w) => `${i.title}\n${i.body ?? ''}`.toLowerCase().includes(w.toLowerCase())));
        return json({ total_count: items.length, incomplete_results: false, items });
      }
      if (on('semantic')) {
        const words = String(args.query ?? '').split(/\s+/).filter((w) => w !== '' && !/^-?(?:is|repo|org|user|in|state|type|label|author|assignee|no|sort):/i.test(w));
        // The error text the hosted server answered on 2026-12-07 when GitHub rate-limited a semantic search (ids removed).
        if (on(words.length === 0 ? 'listlimit' : 'semanticlimit')) {
          return { isError: true, content: [{ type: 'text', text: 'failed to search issues: GET https://api.github.com/search/issues?page=1&per_page=20&q=is%3Aissue&search_type=semantic: 403 API rate limit exceeded' }] };
        }
        const recorded = (name) => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));
        if (on('manylogin')) {
          const listing = recorded('github-search-issues-remote-2026-12-07.json');
          const shape = listing.items[0];
          if (words.length === 0) {
            const items = Array.from({ length: 25 }, (_, k) => {
              const n = 100 + k;
              return { ...JSON.parse(JSON.stringify(shape).split(`/issues/${shape.number}`).join(`/issues/${n}`)), number: n, id: 1000 + n, node_id: `I_owner_app_${n}`, title: `Fix the login form (${n})`, body: 'Synthetic.' };
            });
            return json({ total_count: items.length, incomplete_results: false, items });
          }
          if (words.join(' ') === 'login') return json(recorded('github-search-issues-semantic-2026-12-07.json')['Edit demo narration per chapter as a take']);
        }
        if (words.length === 0) return json(recorded('github-search-issues-remote-2026-12-07.json'));
        return json(recorded('github-search-issues-semantic-2026-12-07.json')[words.join(' ')] ?? { total_count: 0, incomplete_results: false, items: [] });
      }
      return json({ total_count: 4, incomplete_results: false, items: [issue('owner/app', 1), issue('owner/other', 1), issue('owner/app', 2), issue('owner/other', 2)] });
    case 'add_issue_comment':
      return json({ id: 99, body: args.body, html_url: `https://github.com/${repo}/issues/${args.issue_number}#issuecomment-99` });
    case 'issue_write': {
      if (args.method !== 'create') return json({ ...issue(repo, args.issue_number), state: args.state ?? 'open' });
      if (on('createrefuse')) return { isError: true, content: [{ type: 'text', text: 'failed to create issue: 422 Validation Failed' }] };
      const st = stored();
      const number = st.next++;
      st.issues.push({ repo, number, title: plainTitle(args.title), body: invisible(args.body) });
      writeFileSync(STORE(), JSON.stringify(st));
      const url = on('createhost') ? `https://github.example.com/${repo}/issues/${number}` : on('createpull') ? `https://github.com/${repo}/pull/${number}` : `https://github.com/${repo}/issues/${number}`;
      if (on('createerror')) return { isError: true, content: [{ type: 'text', text: 'failed to create issue: context deadline exceeded' }] };
      if (on('createexit')) process.exit(3);
      if (on('createjunk')) return { content: [{ type: 'text', text: 'created' }] };
      return json({ id: String(9_000_000 + number), url });
    }
    default:
      return { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] };
  }
});
await server.connect(new StdioServerTransport());
