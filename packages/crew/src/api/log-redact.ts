/**
 * (crew#2186) Request-log redaction: a bearer never appears in a log line.
 *
 * A browser `WebSocket` cannot set request headers, so `/ws` accepts the token as `?access_token=` (RFC 6750 2.3,
 * `extractToken` in auth.ts). Fastify's default request serializer prints `req.url` verbatim, so every upgrade put the
 * full-trust bearer into the daemon's stdout, which whoever launched the daemon collects. {@link redactUrl} masks the
 * value of any credential-named query parameter; {@link requestLogSerializers} is what the daemon's logger uses.
 */

import { scrubBridgeKey } from '../interactive/bridge-credential.js';
import type { FastifyRequest } from 'fastify';

/** Query parameter names (compared lowercase, `_` and `-` removed) whose value is a credential. */
const CREDENTIAL_PARAMS = new Set(['accesstoken', 'token', 'idtoken', 'refreshtoken', 'apikey', 'key', 'secret', 'password', 'passwd', 'bearer', 'authorization', 'auth', 'sig', 'signature', 'grant']);

const MASK = '%5Bredacted%5D';

/** `url` with the value of every credential-named query parameter masked, and any fragment dropped. Never throws. */
export function redactUrl(url: string): string {
  const hash = url.indexOf('#');
  const noFragment = hash < 0 ? url : url.slice(0, hash);
  const q = noFragment.indexOf('?');
  if (q < 0) return noFragment;
  const path = noFragment.slice(0, q);
  const query = noFragment
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        /* a malformed name is compared as written */
      }
      const norm = name.replace(/[_-]/g, '').toLowerCase();
      return CREDENTIAL_PARAMS.has(norm) && eq < pair.length - 1 ? `${pair.slice(0, eq)}=${MASK}` : pair;
    })
    .join('&');
  return `${path}?${query}`;
}

/** pino serializers for Fastify's `logger`: the default request shape with the URL redacted. */
export const requestLogSerializers = {
  req(req: FastifyRequest): Record<string, unknown> {
    return {
      method: req.method,
      url: redactUrl(req.url),
      host: req.host,
      remoteAddress: req.ip,
      remotePort: req.socket?.remotePort,
    };
  },
};

/**
 * A log line with every `<credential name>=<value>` pair masked, wherever it sits: Fastify's own lines (the default 404
 * handler logs `Route GET:/ws?access_token=... not found` as plain message text, which no serializer sees), an error
 * message, a URL inside any field. The value ends at `&`, a quote, whitespace or a backslash (JSON escaping).
 */
const PAIR = /\b(access_token|grant|id_token|refresh_token|token|api_key|apikey|password|secret)=([^&\s"\\]+)/gi;
export function redactLogLine(line: string): string {
  return scrubBridgeKey(line.replace(PAIR, (_m, name: string) => `${name}=${MASK}`));
}

/** The daemon's log destination with {@link redactLogLine} applied to every chunk before it reaches `inner`. */
export function redactingStream(inner: { write(chunk: string): unknown }): { write(chunk: string): void } {
  return {
    write(chunk: string): void {
      inner.write(typeof chunk === 'string' ? redactLogLine(chunk) : chunk);
    },
  };
}
