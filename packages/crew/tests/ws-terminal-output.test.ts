/**
 * crew#2144: a terminal's bytes reach only the socket attached to that terminal (`/ws/terminals/:id`, a human-only
 * route), never the general `/ws` stream. A container sign-in prints its link and, for some CLIs, a token into its
 * terminal; `/ws` admits every authenticated actor, agent tokens included, so the relay must not broadcast
 * `terminalOutput` there.
 *
 * Real `createServer` in required auth mode with a test verifier ('human' and 'agent' bearer tokens), and a stub engine
 * whose frames are emitted by hand. The sign-in output carries a made-up token, never a real one.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../src/api/server.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Actor, CoreEvent } from '../src/core/types.js';
import { withRunViews } from './support/run-views.js';
import { removeScratch } from './setup/scratch.js';

const HUMAN: Actor = { id: 'priya', kind: 'human', trust: 'operator' };
const AGENT: Actor = { id: 'seat-codex', kind: 'agent', trust: 'operator' };
const TOKENS: Record<string, Actor> = { human: HUMAN, agent: AGENT };

// A made-up sign-in token shape for the leak check; not a real credential.
const FAKE_TOKEN = 'sk-ant-oat01-FAKE0000000000000000000000000000000000000000'; // ggignore: made-up test value
const SIGN_IN_TEXT = `Paste this into your shell: CLAUDE_CODE_OAUTH_TOKEN=${FAKE_TOKEN}\r\n`;
const TERM = 'term-login-claude-1';

interface Observer {
  socket: WebSocket;
  frames: CoreEvent[];
  raw: string[];
}

let scratch: string;
let armedStateHome: string;
let app: FastifyInstance;
let port: number;
let emit: (frame: CoreEvent) => void;
const writes: { id: string; bytes: number }[] = [];

const waitUntil = async (pred: () => boolean, label: string, ms = 8_000): Promise<void> => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const observe = async (token: string): Promise<Observer> => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?access_token=${token}`);
  const o: Observer = { socket, frames: [], raw: [] };
  socket.on('message', (data: Buffer | string) => {
    const text = data.toString();
    o.raw.push(text);
    o.frames.push(JSON.parse(text) as CoreEvent);
  });
  await new Promise<void>((res, rej) => {
    socket.on('open', () => res());
    socket.on('error', rej);
  });
  return o;
};

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'ws-terminal-output-'));
  const home = join(scratch, 'state-home');
  mkdirSync(home);
  armedStateHome = crewStateHome();
  setCrewStateHome(home);

  const listeners = new Set<(e: CoreEvent) => void>();
  emit = (frame) => {
    for (const l of listeners) l(frame);
  };
  const adapter = {
    dbPath: join(home, 'core.db'),
    projectsSupported: () => false,
    getSettings: async () => ({}),
    onLaunch: (): (() => void) => () => undefined,
    onEvent: (l: (e: CoreEvent) => void): (() => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    listRepos: async () => [],
    // The attach liveness probe (an empty write) and the browser's keystrokes; the terminal is held.
    writeTerminal: async (id: string, bytes: Buffer) => {
      writes.push({ id, bytes: bytes.length });
    },
    closeTerminal: async () => undefined,
  } as unknown as CoreAdapter;

  app = await createServer(withRunViews(adapter), {
    auth: { mode: 'required', verifiers: [{ name: 'test', verify: async (t) => TOKENS[t] ?? null }] },
    seats: { signedIn: () => true },
    auditPath: join(scratch, 'audit.log'),
    evalStoreRoot: join(scratch, 'evals'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    skills: { disabled: true },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  port = typeof addr === 'object' && addr !== null ? addr.port : 0;
}, 60_000);

afterAll(async () => {
  await app.close();
  setCrewStateHome(armedStateHome);
  removeScratch(scratch);
});

describe('terminal output never reaches the general /ws stream (crew#2144)', () => {
  it('an agent and a human /ws client get the lifecycle frames but no terminal bytes; the attached terminal socket gets them', async () => {
    const agentWs = await observe('agent');
    const humanWs = await observe('human');

    emit({ type: 'terminalOpened', id: TERM, cwd: '/work' } as CoreEvent);
    // Output written before the terminal's socket attaches: the hub holds it for that socket.
    emit({ type: 'terminalOutput', id: TERM, seq: 0, bytesB64: Buffer.from(SIGN_IN_TEXT).toString('base64') } as CoreEvent);

    const term = new WebSocket(`ws://127.0.0.1:${port}/ws/terminals/${TERM}?access_token=human`);
    term.binaryType = 'nodebuffer';
    const got: Buffer[] = [];
    term.on('message', (d: Buffer) => got.push(d));
    await new Promise<void>((res, rej) => {
      term.on('open', () => res());
      term.on('error', rej);
    });
    const termText = (): string => Buffer.concat(got).toString('utf8');
    await waitUntil(() => termText().includes(FAKE_TOKEN), 'the held sign-in bytes on the terminal socket');

    // Output written while the socket is attached goes to it straight away.
    emit({ type: 'terminalOutput', id: TERM, seq: 1, bytesB64: Buffer.from('second-line\r\n').toString('base64') } as CoreEvent);
    await waitUntil(() => termText().includes('second-line'), 'live bytes on the terminal socket');
    expect(termText()).toBe(`${SIGN_IN_TEXT}second-line\r\n`);

    // A frame after every terminal frame: once both /ws clients hold it, everything before it was relayed.
    emit({ type: 'terminalExited', id: TERM } as CoreEvent);
    emit({ type: 'heartbeat', id: 'sync-1' } as unknown as CoreEvent);
    for (const o of [agentWs, humanWs]) {
      await waitUntil(() => o.frames.some((f) => f.type === 'heartbeat'), 'the sync frame on /ws');
      const types = o.frames.map((f) => f.type);
      expect(types).toContain('terminalOpened');
      expect(types).toContain('terminalExited');
      expect(types).not.toContain('terminalOutput');
      const all = o.raw.join('\n');
      expect(all).not.toContain(FAKE_TOKEN);
      expect(all).not.toContain(Buffer.from(SIGN_IN_TEXT).toString('base64'));
      expect(all).not.toContain('bytesB64');
    }

    term.close();
    agentWs.socket.close();
    humanWs.socket.close();
  });

  it('an agent token is refused on a terminal socket (human-only route, pinned)', async () => {
    const before = writes.length;
    const status = await new Promise<number>((resolve, reject) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/ws/terminals/${TERM}?access_token=agent`);
      s.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      s.on('open', () => reject(new Error('an agent opened a terminal socket')));
      s.on('error', () => undefined);
    });
    expect(status).toBe(403);
    // Refused before the route: it never touched the terminal.
    expect(writes.length).toBe(before);
  });
});
