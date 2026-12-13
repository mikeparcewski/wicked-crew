/**
 * `wicked-crew token create [--label L] [--trust admin|operator|observer] [--kind human|agent] [--actor ID] [--file PATH]`:
 * the headless first token (settings slice C3). It adds one entry to `tokens.json` (the daemon's token file:
 * `WICKED_CREW_TOKENS` or `~/.config/wicked-crew/tokens.json`) and prints the bearer ONCE on stdout, alone, so
 * `TOKEN=$(wicked-crew token create)` works. Everything else goes to stderr. Opt-in: nothing runs it for you, and a daemon in
 * local mode never needs the file. A running team daemon sees the new token on its next request (no restart).
 * Exit 0: minted. Exit 1: refused (the reason is printed). Exit 2: usage.
 */

import { defaultTokensPath } from '../api/auth.js';
import { TokenError, TokenStore, parseMint } from '../api/auth-tokens.js';

export interface TokenCliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
}

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function runToken(args: string[], io: TokenCliIo): Promise<number> {
  if (args[0] !== 'create') {
    io.err('usage: wicked-crew token create [--label L] [--trust admin|operator|observer] [--kind human|agent] [--actor ID] [--file PATH]');
    return 2;
  }
  const rest = args.slice(1);
  const file = opt(rest, '--file') ?? defaultTokensPath(io.env);
  try {
    const input = parseMint({
      label: opt(rest, '--label') ?? 'first admin',
      trust: opt(rest, '--trust') ?? 'admin',
      ...(opt(rest, '--kind') !== undefined ? { kind: opt(rest, '--kind') } : {}),
      ...(opt(rest, '--actor') !== undefined ? { actor: opt(rest, '--actor') } : {}),
    });
    const { token, entry } = await new TokenStore(file, (m) => io.err(m)).mint(input);
    io.out(token);
    io.err(`token ${entry.id} (${entry.actor.kind}/${entry.actor.trust}, label "${entry.label}") added to ${file.replace(io.env['HOME'] ?? '\0', '~')}.`);
    io.err('This is the only time it is shown: only its hash is stored. Auth is enforced only when WICKED_RUNTIME=team or WICKED_CREW_AUTH=required.');
    return 0;
  } catch (e) {
    io.err(`token: ${e instanceof TokenError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
