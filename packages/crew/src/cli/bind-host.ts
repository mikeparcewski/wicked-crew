/**
 * `wicked-crew serve --host <addr>` (settings design Q1): which address the daemon binds.
 *
 * OPT-IN. With no `--host` the daemon binds `127.0.0.1` exactly as before (the caller passes `undefined` to
 * `startServer`, whose default it is) and nothing here reads a token file or the auth mode. Only a request to bind
 * somewhere other than loopback is judged, and it is REFUSED at boot unless every request will have to prove who it
 * is: auth=required AND at least one token registered. A non-loopback bind with auth off would hand the API (and a
 * terminal that runs programs) to the network, and the Host/Origin guard (`api/origin-guard.ts`) exists only for the
 * loopback case: in required mode it steps aside because a bearer token carries no ambient credential.
 */
import { isIP } from 'node:net';

import type { AuthMode } from '../api/auth.js';

/** The only non-loopback binds: every interface. */
const WILDCARDS: ReadonlySet<string> = new Set(['0.0.0.0', '::']);

/** Loopback only: `localhost`, `127.0.0.1` and `::1` (written any way the URL parser reads as `::1`). Nothing else:
 *  the Host guard and the local CLI clients know exactly these names, and a look-alike must never read as loopback. */
export function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1') return true;
  if (isIP(h) !== 6) return false;
  try {
    return new URL(`http://[${h}]`).hostname === '[::1]';
  } catch {
    return false;
  }
}

export interface BindDeps {
  authMode: () => AuthMode;
  /** How many tokens are registered (the token file's entries). Read only for a non-loopback bind. */
  tokenCount: () => number;
}

export type BindDecision = { host: string | undefined } | { refusal: string };

/**
 * `host` is the `--host` value (`undefined` = not given: the default loopback bind, untouched).
 * Returns the address to hand `startServer`, or why the boot is refused (the message names the fix).
 */
export function resolveBindHost(host: string | undefined, deps: BindDeps, given = host !== undefined): BindDecision {
  // `given` without a value (`serve --host` last on the line) is a refusal, never the default bind.
  if (host === undefined) return given ? { refusal: '--host needs 0.0.0.0 (every interface) or :: , for example --host 0.0.0.0' } : { host: undefined };
  const h = host.trim();
  if (h === '' || h.startsWith('-')) return { refusal: '--host needs 0.0.0.0 (every interface) or ::, for example --host 0.0.0.0' };
  if (isLoopbackBind(h)) return { host: h.replace(/^\[|\]$/g, '') };
  if (!WILDCARDS.has(h.replace(/^\[|\]$/g, ''))) {
    return {
      refusal:
        `--host ${h}: only 127.0.0.1 (this machine) or a wildcard (0.0.0.0, ::) can be bound. A bind to one specific address is not served on ` +
        '127.0.0.1, which the daemon\'s own `wicked-crew status`, `gate` and `mcp` and its install workers dial, so they would stop working. ' +
        'Bind --host 0.0.0.0 and restrict who can reach it with a firewall, or put a TLS reverse proxy in front (docs/auth.md, "Reaching the daemon from another machine").',
    };
  }
  if (deps.authMode() !== 'required') {
    return {
      refusal:
        `--host ${h} would open the daemon to the network with authentication off. ` +
        'Turn authentication on first: set WICKED_CREW_AUTH=required (or WICKED_RUNTIME=team) and register a token, then start again. ' +
        'Without --host the daemon stays on 127.0.0.1.',
    };
  }
  if (deps.tokenCount() < 1) {
    return {
      refusal:
        `--host ${h} would open the daemon to the network with no token registered, so every request would be refused. ` +
        'Register a token first (`wicked-crew token create` where your build has it; otherwise docs/auth.md, "Workload tokens"), then start again.',
    };
  }
  return { host: h.replace(/^\[|\]$/g, '') };
}

/**
 * Where `--host` stands on a command line, read AS AN OPTION: never the value of a preceding value-taking option (so
 * `start --problem --host` is a problem text), and the `--host=addr` spelling, which the CLI does not read, is named
 * rather than silently ignored (an ignored bind option would start the daemon where the person did not ask).
 */
export function hostOption(args: string[], valueFlags: ReadonlySet<string>): { present: boolean; value: string | undefined; equalsForm: boolean } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--host') {
      const v = args[i + 1];
      return { present: true, value: v === undefined || v.startsWith('--') ? undefined : v, equalsForm: false };
    }
    if (a.startsWith('--host=')) return { present: true, value: undefined, equalsForm: true };
    if (valueFlags.has(a)) i++;
  }
  return { present: false, value: undefined, equalsForm: false };
}
