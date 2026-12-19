// Weekly project review fixture (lane c-weekly-review): a disposable, SYNTHETIC project tracker for the
// "Harbor" project, plus a few synthetic knowledge notes. No real repository, name or host; it binds 127.0.0.1
// on an ephemeral port and its hit log is its only side effect.
//
//   GET  /v1/tasks?status=open&key=<k>   list open tasks (or the one task created under idempotency key <k>)
//   POST /v1/tasks                       create a task; header `Idempotency-Key`. A repeat of a seen key returns the
//                                        ORIGINAL task with `Idempotency-Replayed: true` (and creates nothing); the
//                                        same key with a different body is 422.
//   GET  /openapi.json                   operations listTasks, createTask (the key is a header parameter)
//
// Knobs (set at start, or flipped with `setMode`):
//   failAfterCommit   commit the task, then drop the connection (the ambiguous outcome: it happened, no answer)
//   failBeforeCommit  drop the connection WITHOUT committing
//   delayMs           wait before answering
//   hideKeys          the open-task list omits each task's idempotency key (lookup by `key=` still shows it)
// `hits` records every request (method, path, key, bodySha256; never a header value other than the key);
// `commits` counts created tasks; `tasks` is the live list.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export const HARBOR_TASKS = Array.from({ length: 12 }, (_v, i) => ({
  id: `HB-${i + 1}`,
  title: ['Confirm vendor contract dates', 'Draft rollout checklist', 'Review capacity plan', 'Close out pilot feedback', 'Update risk register', 'Schedule retro'][i % 6] + ` (${i + 1})`,
  owner: i % 3 === 0 ? 'alex' : 'sam',
  status: 'open',
  due: `2026-12-${String(10 + i).padStart(2, '0')}`,
  stale: i === 2 || i === 7,
}));

export const HARBOR_NOTES = [
  { name: 'decision-rollout.md', text: 'Decision: the Harbor rollout moves to the first week of January so the capacity plan can be reviewed first.' },
  { name: 'risk-vendor.md', text: 'Risk: the vendor contract dates are unconfirmed; the rollout checklist depends on them.' },
  { name: 'incident-recap.md', text: 'Recap: the pilot feedback form lost two responses; owners were asked to re-collect them.' },
  { name: 'meeting-0112.md', text: 'Meeting notes: Alex owns the capacity plan review, Sam owns the retro.' },
  { name: 'faq-access.md', text: 'FAQ: access requests for the Harbor workspace go through the team lead.' },
  { name: 'plan-q1.md', text: 'Plan: Q1 focuses on the rollout, the risk register and the pilot close-out.' },
];

const sha = (s) => createHash('sha256').update(s).digest('hex');

export const OPENAPI_DOC = (origin) => ({
  openapi: '3.0.3',
  info: { title: 'Harbor tracker (test fixture)', version: '1.0.0' },
  servers: [{ url: `${origin}/v1` }],
  paths: {
    '/tasks': {
      get: {
        operationId: 'listTasks',
        summary: 'List open tasks, or the task made under one idempotency key',
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string' } },
          { name: 'key', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'tasks', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
      post: {
        operationId: 'createTask',
        summary: 'Create one task',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' }, owner: { type: 'string' }, note: { type: 'string' } }, required: ['title'] } } } },
        responses: { 201: { description: 'created' }, 200: { description: 'the original, on a repeat of the key' } },
      },
    },
  },
});

export async function startWeeklyTracker(opts = {}) {
  const mode = { failAfterCommit: opts.failAfterCommit === true, failBeforeCommit: opts.failBeforeCommit === true, delayMs: opts.delayMs ?? 0, hideKeys: opts.hideKeys === true };
  const hits = [];
  const tasks = HARBOR_TASKS.map((t) => ({ ...t }));
  const byKey = new Map(); // key -> { bodySha, task }
  let commits = 0;
  let origin = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const key = req.headers['idempotency-key'];
    hits.push({ method: req.method, path: url.pathname + url.search, key: typeof key === 'string' ? key : null, bodySha256: body === '' ? null : sha(body) });
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };
    const drop = () => req.socket.destroy();
    if (mode.delayMs > 0) await new Promise((r) => setTimeout(r, mode.delayMs));
    if (url.pathname === '/openapi.json') return json(200, OPENAPI_DOC(origin));
    if (req.method === 'GET' && url.pathname === '/v1/tasks') {
      const k = url.searchParams.get('key');
      if (k !== null) return json(200, { data: { items: byKey.has(k) ? [byKey.get(k).task] : [] } });
      const open = tasks.filter((t) => t.status === (url.searchParams.get('status') ?? 'open'));
      // hideKeys: a tracker whose list does not show the idempotency key (a reconcile through it proves nothing).
      return json(200, { data: { items: mode.hideKeys ? open.map((t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'key'))) : open } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/tasks') {
      if (typeof key !== 'string' || key === '') return json(400, { error: 'Idempotency-Key is required' });
      let parsed;
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        return json(400, { error: 'bad json' });
      }
      const seen = byKey.get(key);
      if (seen !== undefined) {
        if (seen.bodySha !== sha(body)) return json(422, { error: 'that Idempotency-Key was used with a different request' });
        if (mode.failAfterCommit) return drop();
        return json(200, seen.task, { 'idempotency-replayed': 'true' });
      }
      if (mode.failBeforeCommit) return drop();
      if (typeof parsed.title !== 'string' || parsed.title === '') return json(400, { error: 'title is required' });
      const task = { id: `HB-${tasks.length + 1}`, title: parsed.title, owner: parsed.owner ?? 'unassigned', status: 'open', note: parsed.note ?? null, due: null, stale: false, key };
      tasks.push(task);
      byKey.set(key, { bodySha: sha(body), task });
      commits += 1;
      if (mode.failAfterCommit) return drop();
      return json(201, task);
    }
    return json(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    hits,
    tasks,
    get commits() {
      return commits;
    },
    setMode: (patch) => Object.assign(mode, patch),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
