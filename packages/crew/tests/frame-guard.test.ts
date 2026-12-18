// Clickjacking guard (src/api/frame-guard.ts): who may frame the daemon's pages, merged into any
// policy a route already sets and kept on hijacked responses.
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { bundleHeaders } from '../src/editors/csp.js';
import { frameAncestors, guardUpgrades, keepFrameGuard, mergeFrameAncestors, registerFrameGuard } from '../src/api/frame-guard.js';
import { corsAllowed } from '../src/api/origin-guard.js';

const DEV = "frame-ancestors 'self' http://127.0.0.1:4200 http://localhost:4200";

describe('frameAncestors', () => {
  it("is 'self' plus studio's dev server when no origins are allowed", () => {
    expect(frameAncestors({ allowedOrigins: null })).toBe(DEV);
    expect(frameAncestors({ allowedOrigins: [] })).toBe(DEV);
  });

  it('adds the allowed origins exactly as allowed, de-duplicated (a trailing dot is a different origin and is kept)', () => {
    expect(frameAncestors({ allowedOrigins: ['https://studio.example.com', 'http://localhost:4200', 'http://10.0.0.5:8080', 'https://skin.example.', 'http://[::1]:5173'] }))
      .toBe(`${DEV} https://studio.example.com http://10.0.0.5:8080 https://skin.example. http://[::1]:5173`);
  });

  it('drops an entry a browser never sends as an Origin (mixed case, default port): CSP would match the canonical page the API refuses', () => {
    expect(frameAncestors({ allowedOrigins: ['https://Studio.Example.com', 'https://studio.example.com:443', 'http://skin.example:80', 'http://[::1]:80', 'http://[0:0::1]:5173'] }))
      .toBe(DEV);
  });

  it('drops any entry that is not a serialized origin, checked as written (never reduced to an origin first)', () => {
    const d = frameAncestors({
      allowedOrigins: [
        '*',
        'https://*.example',
        "https://a.example; script-src 'unsafe-inline'",
        'https://evil.example/#; frame-ancestors *',
        'https://evil.example/path',
        'https://evil.example/',
        'https://evil.example?x=1',
        'https://user:pw@evil.example',
        ' https://evil.example ',
        'javascript:alert(1)',
        'ftp://x.example',
        'not a url',
        'https://ok.example',
      ],
    });
    expect(d).toBe(`${DEV} https://ok.example`);
    expect(d).not.toContain('evil');
    expect(d).not.toContain(';');
    expect(d).not.toContain('*');
  });

  it('every origin it lets frame is one the API already accepts from that page (origin-guard corsAllowed)', () => {
    const allowedOrigins = [
      'https://ok.example', 'https://skin.example.', 'https://evil.example/#; x', 'https://evil.example/', 'https://u:p@evil.example',
      'https://Mixed.example', 'https://port.example:443',
    ];
    const granted = frameAncestors({ allowedOrigins }).split(' ').slice(2);
    expect(granted).toEqual(['http://127.0.0.1:4200', 'http://localhost:4200', 'https://ok.example', 'https://skin.example.']);
    for (const origin of granted) {
      // Each grant is what the browser sends as Origin for that page, and the API accepts it.
      expect(new URL(origin).origin, origin).toBe(origin);
      expect(corsAllowed(origin, { mode: 'off', allowedOrigins }), origin).toBe(true);
    }
    // The canonical pages behind the dropped mixed-case / default-port entries are refused by the API and not granted.
    for (const page of ['https://mixed.example', 'https://port.example']) {
      expect(corsAllowed(page, { mode: 'off', allowedOrigins }), page).toBe(false);
      expect(granted).not.toContain(page);
    }
  });
});

describe('mergeFrameAncestors', () => {
  it('sets the directive alone when there is no policy', () => {
    expect(mergeFrameAncestors(undefined, DEV)).toBe(DEV);
    expect(mergeFrameAncestors('  ', DEV)).toBe(DEV);
  });

  it('appends to an existing policy instead of replacing it', () => {
    expect(mergeFrameAncestors('frame-src blob: data:', DEV)).toBe(`frame-src blob: data:; ${DEV}`);
    expect(mergeFrameAncestors("default-src 'none';", DEV)).toBe(`default-src 'none'; ${DEV}`);
    const bundle = bundleHeaders({ manifest: { permissions: [] } as never, firstParty: true })['Content-Security-Policy']!;
    const merged = mergeFrameAncestors(bundle, DEV) as string;
    expect(merged.startsWith(bundle)).toBe(true);
    expect(merged).toContain('sandbox allow-scripts');
    expect(merged).toContain("connect-src 'none'");
    expect(merged.endsWith(DEV)).toBe(true);
  });

  it('keeps a policy that already names its frame ancestors (it can only be stricter)', () => {
    expect(mergeFrameAncestors("default-src 'self'; frame-ancestors 'none'", DEV)).toBe("default-src 'self'; frame-ancestors 'none'");
    expect(mergeFrameAncestors(["img-src 'self'", "frame-ancestors 'none'"], DEV)).toEqual(["img-src 'self'", "frame-ancestors 'none'"]);
  });

  it('adds a separate policy beside an array of policies', () => {
    expect(mergeFrameAncestors(["img-src 'self'", 'sandbox allow-scripts'], DEV)).toEqual(["img-src 'self'", 'sandbox allow-scripts', DEV]);
  });
});

describe('registerFrameGuard', () => {
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  async function app() {
    const a = Fastify({ logger: false });
    registerFrameGuard(a, { allowedOrigins: ['https://skin.example'] });
    a.get('/plain', async () => ({ ok: true }));
    a.get('/shell', async (_req, reply) => reply.header('Content-Security-Policy', 'frame-src blob:').type('text/html').send('<p>hi</p>'));
    a.get('/strict', async (_req, reply) => reply.header('Content-Security-Policy', "frame-ancestors 'none'").send('x'));
    a.get('/boom', async () => { throw new Error('boom'); });
    // A hijacked reply that writes its own head without a policy (the ask MCP route's shape).
    a.get('/hijack', async (_req, reply) => {
      reply.hijack();
      reply.raw.writeHead(401, { 'content-type': 'application/json' });
      reply.raw.end('{}');
    });
    // A hijacked reply that writes its OWN policy, the interactive proxy's shape.
    a.get('/hijack-csp', async (_req, reply) => {
      reply.hijack();
      const head: Record<string, string | string[]> = { 'content-type': 'text/html', 'content-security-policy': keepFrameGuard(reply.raw, 'sandbox allow-scripts')! };
      reply.raw.writeHead(200, head);
      reply.raw.end('<p>doc</p>');
    });
    await a.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => a.close());
    const addr = a.server.address();
    return typeof addr === 'object' && addr !== null ? addr.port : 0;
  }

  function get(port: number, path: string): Promise<{ status: number; headers: IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      }).on('error', reject).end();
    });
  }

  const D = `${DEV} https://skin.example`;

  it('guards plain, merged, strict, error and 404 replies', async () => {
    const port = await app();
    const plain = await get(port, '/plain');
    expect(plain.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(plain.headers['content-security-policy']).toBe(D);
    const shell = await get(port, '/shell');
    expect(shell.headers['content-security-policy']).toBe(`frame-src blob:; ${D}`);
    expect(shell.headers['x-frame-options']).toBe('SAMEORIGIN');
    const strict = await get(port, '/strict');
    expect(strict.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    const boom = await get(port, '/boom');
    expect(boom.status).toBe(500);
    expect(boom.headers['content-security-policy']).toBe(D);
    expect(boom.headers['x-frame-options']).toBe('SAMEORIGIN');
    const missing = await get(port, '/nope');
    expect(missing.status).toBe(404);
    expect(missing.headers['content-security-policy']).toBe(D);
    expect(missing.headers['x-frame-options']).toBe('SAMEORIGIN');
  });

  it('guards hijacked replies, and keeps the guard beside a policy a hijacked reply writes', async () => {
    const port = await app();
    const hijack = await get(port, '/hijack');
    expect(hijack.status).toBe(401);
    expect(hijack.headers['content-security-policy']).toBe(D);
    expect(hijack.headers['x-frame-options']).toBe('SAMEORIGIN');
    const doc = await get(port, '/hijack-csp');
    // node joins repeated headers with ", ": two policies, both enforced.
    expect(doc.headers['content-security-policy']).toBe(`${D}, sandbox allow-scripts`);
    expect(doc.headers['x-frame-options']).toBe('SAMEORIGIN');
  });

  it('guardUpgrades adds both headers to a WebSocket upgrade response', () => {
    let listener: ((headers: string[]) => void) | undefined;
    guardUpgrades({ on: (_e: 'headers', l: (headers: string[]) => void) => { listener = l; } }, DEV);
    const headers = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket'];
    listener!(headers);
    expect(headers).toEqual(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'X-Frame-Options: SAMEORIGIN', `Content-Security-Policy: ${DEV}`]);
  });

  it('keepFrameGuard leaves a response with no guard as it was', () => {
    const raw = { getHeader: () => undefined } as unknown as Parameters<typeof keepFrameGuard>[0];
    expect(keepFrameGuard(raw, 'sandbox allow-scripts')).toBe('sandbox allow-scripts');
    expect(keepFrameGuard(raw, undefined)).toBeUndefined();
  });
});

describe('a scratch daemon (a recording\'s throwaway copy) is framed by its own page only (R-B F8)', () => {
  it('drops studio\'s dev origins and the allowed origins, on responses made after it armed', async () => {
    const { armScratchSources, disarmScratchSourcesForTest } = await import('../src/sources/scratch-guard.js');
    const a = Fastify({ logger: false });
    registerFrameGuard(a, { allowedOrigins: ['https://skin.example'] }); // registered BEFORE the scratch mode arms, as on a real daemon
    a.get('/x', async () => ({ ok: true }));
    await a.ready();
    try {
      const before = await a.inject({ method: 'GET', url: '/x' });
      expect(before.headers['content-security-policy']).toContain('http://127.0.0.1:4200');
      armScratchSources();
      const after = await a.inject({ method: 'GET', url: '/x' });
      expect(after.headers['content-security-policy']).toBe("frame-ancestors 'self'");
      expect(frameAncestors({ allowedOrigins: ['https://skin.example'] })).toBe("frame-ancestors 'self'");
    } finally { disarmScratchSourcesForTest(); await a.close(); }
    // The WebSocket 101 says the same as the documents (it is computed when the upgrade is answered).
    const { armScratchSources: arm, disarmScratchSourcesForTest: disarm } = await import('../src/sources/scratch-guard.js');
    let listener: ((h: string[]) => void) | null = null;
    guardUpgrades({ on: (_e: 'headers', l: (h: string[]) => void) => { listener = l; } }, frameAncestors({ allowedOrigins: null }));
    const h1: string[] = []; listener!(h1);
    arm(); const h2: string[] = []; listener!(h2); disarm();
    expect(h1.join()).toContain('4200');
    expect(h2.join()).toContain("Content-Security-Policy: frame-ancestors 'self'");
    expect(h2.join()).not.toContain('4200');
    expect(frameAncestors({ allowedOrigins: null })).toBe(DEV);
  });
});
