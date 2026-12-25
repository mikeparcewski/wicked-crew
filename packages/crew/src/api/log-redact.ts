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

const isCredentialParam = (name: string): boolean => CREDENTIAL_PARAMS.has(name.replace(/[_-]/g, '').toLowerCase());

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
      return isCredentialParam(name) && eq < pair.length - 1 ? `${pair.slice(0, eq)}=${MASK}` : pair;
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
 * The names are {@link redactUrl}'s, percent-decoded as the request serializer decodes them (crew#2199: a request to an
 * unrouted path may spell one `access%5Ftoken`). A name's last word counts too, so `csrf-token` is a `token`.
 */
export function redactLogLine(line: string): string {
  let out = '';
  let from = 0;
  for (let eq = line.indexOf('='); eq >= 0; eq = line.indexOf('=', Math.max(from, eq + 1))) {
    // Read back from the `=`, a bounded stretch: a line is scanned once, however long its words are.
    const name = NAME_BEFORE.exec(line.slice(Math.max(from, eq - NAME_MAX_CHARS), eq))?.[0];
    if (name === undefined || !isCredentialWord(name)) continue;
    VALUE_AT.lastIndex = eq + 1;
    const value = VALUE_AT.exec(line)?.[0];
    if (value === undefined) continue;
    out += line.slice(from, eq + 1) + MASK;
    from = eq + 1 + value.length;
  }
  return scrubBridgeKey(out + line.slice(from));
}

const NAME_MAX_CHARS = 64;
const NAME_BEFORE = /[A-Za-z0-9_.~%-]+$/;
const VALUE_AT = /[^&\s"\\]+/y;

function isCredentialWord(raw: string): boolean {
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    /* a malformed name is compared as written */
  }
  // As written too: decoding can swallow a name's first letters (`%C3%access_token` holds the escape `%C3%ac`).
  return isCredentialParam(name) || [name, raw].some((n) => isCredentialParam(/\w*$/.exec(n)![0]));
}

/** The daemon's log destination with {@link redactLogLine} applied to every chunk before it reaches `inner`. */
export function redactingStream(inner: { write(chunk: string): unknown }): { write(chunk: string): void } {
  return {
    write(chunk: string): void {
      inner.write(typeof chunk === 'string' ? redactLogLine(chunk) : chunk);
    },
  };
}
