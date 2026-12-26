// crew#2186: the daemon's request log never holds a bearer. A browser WebSocket cannot set headers, so `/ws` takes the
// token as `?access_token=` (RFC 6750 2.3); Fastify's default request serializer printed `req.url` verbatim at info level.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createServer } from '../src/api/server.js';
import { redactLogLine, redactUrl } from '../src/api/log-redact.js';
import { CoreAdapter } from '../src/core/adapter.js';
import { removeScratch } from './setup/scratch.js';

const TOKEN = 'made-up-bearer-for-the-log-test'; // ggignore: a made-up test value

describe('redactUrl', () => {
  it('masks the value of every credential-named query parameter and nothing else', () => {
    expect(redactUrl(`/ws?access_token=${TOKEN}`)).toBe('/ws?access_token=%5Bredacted%5D');
    expect(redactUrl(`/api/v1/ws?x=1&access_token=${TOKEN}&y=2`)).toBe('/api/v1/ws?x=1&access_token=%5Bredacted%5D&y=2');
    expect(redactUrl(`/a?token=${TOKEN}&API_KEY=${TOKEN}&apikey=${TOKEN}&id_token=${TOKEN}&secret=${TOKEN}&password=${TOKEN}`)).not.toContain(TOKEN);
    expect(redactUrl('/runs?limit=10&cursor=abc')).toBe('/runs?limit=10&cursor=abc');
    expect(redactUrl('/health')).toBe('/health');
  });

  it('handles repeats, an empty value, a fragment and a malformed query without throwing or leaking', () => {
    expect(redactUrl(`/ws?access_token=${TOKEN}&access_token=${TOKEN}`)).not.toContain(TOKEN);
    expect(redactUrl('/ws?access_token=')).toBe('/ws?access_token=');
    expect(redactUrl(`/ws?access_token=${TOKEN}#frag`)).not.toContain(TOKEN);
    expect(redactUrl(`/ws?%zz&access_token=${TOKEN}`)).not.toContain(TOKEN);
    expect(redactUrl(`/ws?ACCESS_TOKEN=${TOKEN}`)).not.toContain(TOKEN);
  });
});

describe('redactLogLine', () => {
  it('masks a credential pair anywhere in a line (message text, a URL field, an escaped JSON string)', () => {
    const line = JSON.stringify({ msg: `Route GET:/api/v1/ws?access_token=${TOKEN} not found`, req: { url: `/ws?a=1&token=${TOKEN}&b=2` } });
    const out = redactLogLine(line);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain('a=1');
    expect(out).toContain('b=2');
    expect(JSON.parse(out).msg).toContain('access_token=%5Bredacted%5D not found');
  });

  it('crew#2199: masks a percent-encoded name and every name redactUrl masks, inside another value too', () => {
    for (const name of ['access%5Ftoken', '%61ccess_token', 'ACCESS%5ftoken', 'api-key', 'bearer', 'key', 'sig', 'signature', 'authorization', 'csrf-token']) {
      const out = redactLogLine(`{"msg":"Route GET:/nowhere?a=1&${name}=${TOKEN}&b=2 not found"}`);
      expect(out, name).toBe(`{"msg":"Route GET:/nowhere?a=1&${name}=%5Bredacted%5D&b=2 not found"}`);
    }
    expect(redactLogLine(`url=/ws?access%5Ftoken=${TOKEN} next=/x?token=${TOKEN}`)).toBe('url=/ws?access%5Ftoken=%5Bredacted%5D next=/x?token=%5Bredacted%5D');
    expect(redactLogLine(`%zz=1&%zztoken=${TOKEN}`)).not.toContain('%zz=%5B');
    expect(redactLogLine('token= token')).toBe('token= token');
    expect(redactLogLine(`%C3%access_token=${TOKEN}`)).toBe('%C3%access_token=%5Bredacted%5D');
  });

  it('leaves an ordinary line and a lookalike word alone', () => {
    const line = '{"msg":"tokenizer=fast rate_limit=10 keyboard=us"}';
    expect(redactLogLine(line)).toBe(line);
  });
});

describe('the daemon request log', () => {
  let dir: string;
  let adapter: CoreAdapter;
  let app: Awaited<ReturnType<typeof createServer>>;
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'request-log-'));
    adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    app = await createServer(adapter, { auditPath: join(dir, 'audit.log') });
    await app.ready();
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return (write as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    adapter.close();
    removeScratch(dir);
  });

  it('a request carrying ?access_token= (accepted or refused) leaves no token in any log line', async () => {
    for (const url of [`/ws?access_token=${TOKEN}`, `/api/v1/ws?access_token=${TOKEN}`, `/api/v1/health?access_token=${TOKEN}`, `/no/such/route?access%5Ftoken=${TOKEN}`]) {
      await app.inject({ method: 'GET', url });
    }
    const logged = lines.join('');
    expect(logged).toContain('incoming request'); // the request log is on, so this is not vacuous
    expect(logged.split('\n').filter((l) => l.includes(TOKEN)).map((l) => l.slice(0, 400))).toEqual([]);
    expect(logged).not.toContain(TOKEN);
  });
});
