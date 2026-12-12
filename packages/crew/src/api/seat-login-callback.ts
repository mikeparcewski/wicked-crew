/**
 * A host sign-in's browser callback, pasted back and replayed on the daemon host (core#2202 PR2).
 *
 * codex, pi and opencode sign in through this host's own CLI (`containerSignInOn`), and their browser logins end on
 * a loopback callback whose address the vendor's OAuth client fixes (`http://localhost:1455/auth/callback?code=…`).
 * When studio runs in a browser on another machine than the daemon, that page fails to load there: the CLI's
 * listener is on the daemon host. The person pastes the address into studio and crew sends it, once, to the
 * listener on this host.
 *
 * Threat model: the route sits behind the daemon's origin guard (crew#1048) and bearer auth in required mode, and is
 * open only while that seat's host sign-in terminal is. It reaches only a fixed loopback port and path from
 * {@link HOST_LOGIN_CALLBACKS} (no other host, port or path, so it cannot be used to reach anything else), sends one
 * GET that follows no redirect, and answers only the status. The code is bound to the CLI's own PKCE verifier and
 * state. The address holds a one-time code, so it is never logged or repeated: every refusal is a fixed text.
 */
import { request as httpRequest } from 'node:http';

export interface LoginCallback {
  port: number;
  path: string;
}

/** The loopback listeners each host sign-in's browser login calls back on, read from the CLIs the seats run:
 *  - codex 0.175: "Starting local login server on http://localhost:1455", `/auth/callback`;
 *  - opencode 2.0.25 (OpenAI "Codex browser (legacy)"): `listen(1455, "localhost")`, or 1457 when 1455 is taken;
 *  - pi 1.1.0: OpenAI `http://localhost:1455/auth/callback` and Anthropic `http://localhost:53692/callback`. When
 *    53692 is taken pi listens on a random port: that address is refused here, and pi takes it in its own prompt.
 *  claude, copilot and agy sign in inside a login container with no browser callback. */
export const HOST_LOGIN_CALLBACKS: Readonly<Record<string, readonly LoginCallback[]>> = {
  codex: [{ port: 1455, path: '/auth/callback' }],
  opencode: [{ port: 1455, path: '/auth/callback' }, { port: 1457, path: '/auth/callback' }],
  pi: [{ port: 1455, path: '/auth/callback' }, { port: 53692, path: '/callback' }],
};

/** One replay, connection and answer included. */
export const LOGIN_CALLBACK_TIMEOUT_MS = 10_000;
/** Longer than any callback address a vendor sends (a code, a state and a scope list). */
const MAX_URL_CHARS = 4096;
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export type ParsedLoginCallback =
  | { ok: true; port: number; target: string; host: string }
  | { ok: false; error: string };

function accepted(cli: string): string {
  const forms = (HOST_LOGIN_CALLBACKS[cli] ?? []).map(({ port, path }) => `http://localhost:${port}${path}`);
  return forms.join(' or ');
}

/** The pasted address as one of `cli`'s listed callbacks: its port, its path and query (`target`), and the Host the
 *  browser would have sent. Refusals are fixed texts that never repeat the address. */
export function parseLoginCallback(cli: string, raw: unknown): ParsedLoginCallback {
  const entries = HOST_LOGIN_CALLBACKS[cli];
  if (entries === undefined) return { ok: false, error: `${cli} signs in without a browser callback` };
  const refuse = (why: string): ParsedLoginCallback => ({
    ok: false,
    error: `That is not ${cli}'s sign-in address (${why}). Paste the whole address of the page your browser ended on after you signed in; it starts with ${accepted(cli)}.${cli === 'pi' ? ' If pi shows another address, paste it into pi\'s own prompt in the terminal.' : ''}`,
  });
  if (typeof raw !== 'string' || raw.trim() === '') return refuse('nothing was pasted');
  if (raw.length > MAX_URL_CHARS) return refuse('it is too long');
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return refuse('it is not a web address'); }
  if (url.protocol !== 'http:') return refuse('it must start with http://');
  if (url.username !== '' || url.password !== '') return refuse('it names a user');
  if (!LOOPBACK_NAMES.has(url.hostname)) return refuse('it must be on localhost');
  const port = Number(url.port);
  if (url.port === '' || !entries.some((e) => e.port === port && e.path === url.pathname)) return refuse('its port or path is not one the sign-in listens on');
  if (url.search.length <= 1) return refuse('it carries no sign-in answer');
  return { ok: true, port, target: `${url.pathname}${url.search}`, host: `${url.hostname}:${port}` };
}

export type LoginCallbackDelivery =
  | { delivered: true; status: number }
  | { delivered: false; reason: 'refused' | 'timeout' | 'failed' };

/** Send the callback once to the listener on this host: 127.0.0.1 first, then ::1 only when 127.0.0.1 refused the
 *  connection (nothing was sent, and a CLI listening on "localhost" may hold the IPv6 address). One GET, no redirect
 *  followed, the body read and dropped, all within `timeoutMs`. */
export async function deliverLoginCallback(
  port: number,
  target: string,
  host: string,
  opts: { timeoutMs?: number } = {},
): Promise<LoginCallbackDelivery> {
  const deadline = Date.now() + (opts.timeoutMs ?? LOGIN_CALLBACK_TIMEOUT_MS);
  for (const address of ['127.0.0.1', '::1']) {
    const result = await once(address, port, target, host, deadline - Date.now());
    if (result.delivered || result.reason !== 'refused') return result;
  }
  return { delivered: false, reason: 'refused' };
}

function once(address: string, port: number, target: string, host: string, ms: number): Promise<LoginCallbackDelivery> {
  if (ms <= 0) return Promise.resolve({ delivered: false, reason: 'timeout' });
  return new Promise((resolve) => {
    let settled = false;
    const settle = (r: LoginCallbackDelivery): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve(r);
    };
    const req = httpRequest({ host: address, port, path: target, method: 'GET', agent: false, headers: { host, connection: 'close' } }, (res) => {
      const status = res.statusCode ?? 0;
      res.on('error', () => settle({ delivered: true, status }));
      res.on('end', () => settle({ delivered: true, status }));
      res.on('close', () => settle({ delivered: true, status }));
      res.resume();
    });
    const timer = setTimeout(() => settle({ delivered: false, reason: 'timeout' }), ms);
    req.on('error', (err: NodeJS.ErrnoException) => {
      settle({ delivered: false, reason: err.code === 'ECONNREFUSED' || err.code === 'EADDRNOTAVAIL' ? 'refused' : 'failed' });
    });
    req.end();
  });
}

/** The person-facing reason a replay did not reach the sign-in. */
export function undeliveredReason(cli: string, port: number, reason: 'refused' | 'timeout' | 'failed'): string {
  if (reason === 'refused') return `Nothing is listening on port ${port} on the daemon host: ${cli}'s sign-in may already have finished or closed. Check its terminal, or start the sign-in again.`;
  if (reason === 'timeout') return `${cli}'s sign-in did not answer within ${LOGIN_CALLBACK_TIMEOUT_MS / 1000} s. Check its terminal, or start the sign-in again.`;
  return `The address could not be sent to ${cli}'s sign-in on the daemon host. Check its terminal, or start the sign-in again.`;
}
