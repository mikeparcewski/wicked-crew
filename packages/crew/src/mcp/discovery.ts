/**
 * "Discovered, not managed" (DES-MCP-TOOLS-001 §7, §8 `GET /mcp/servers`): the MCP servers the
 * seats' CLIs are configured with, by NAME only.
 *
 * - Read-only. Each CLI's own config file is parsed and only the server names leave this module:
 *   never a command, URL, header or env value, because those are where a pasted token lives.
 * - Seat roots only: each seat's own root under the worker home, `<worker home>/<cli>` and every
 *   instance root `<worker home>/<cli>-<n>` (the layout of wicked-apps-core `seat_config_for_seat`,
 *   core#591). Discovery no longer reads the daemon user's own CLI config paths, which seats never
 *   load (crew#2009). It is a directory scan, not core's resolver: a symlinked config directory inside
 *   a seat root is still followed, where core would refuse it.
 *   A worker-home server is invariant I1's finding: no wicked-handed native MCP server may sit in a
 *   worker home, so studio lists these in red.
 * - A file that is absent or does not parse contributes nothing; discovery never fails a request.
 */

import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

import type { McpDiscoveredServer } from '../core/types.js';

type Parser = (text: string) => string[];

/** Keys of a JSON object at `path`, or `[]`. */
function jsonKeys(...path: string[]): Parser {
  return (text) => {
    let node: unknown = JSON.parse(text);
    for (const key of path) {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) return [];
      node = (node as Record<string, unknown>)[key];
    }
    return node !== null && typeof node === 'object' && !Array.isArray(node) ? Object.keys(node) : [];
  };
}

/**
 * opencode server names: each key of `mcp` (1.x), except a `servers` key whose value is the 2.x wrapper
 * `mcp.servers.<name>` (as wicked-installer writes it), whose keys are the names (crew#2009).
 * The wrapper is told apart by its values, not its key names: every value of the wrapper is a server
 * entry (an object), while a 1.x server that is itself named `servers` holds a string `type`. So a 2.x
 * server named `type` or `command` is still one name in the wrapper.
 */
export function opencodeServerNames(text: string): string[] {
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  const parsed: unknown = JSON.parse(text);
  const mcp = isObject(parsed) ? parsed['mcp'] : undefined;
  if (!isObject(mcp)) return [];
  const names: string[] = [];
  for (const [key, value] of Object.entries(mcp)) {
    if (key !== 'servers') names.push(key);
    else if (!isObject(value)) continue;
    else if (Object.values(value).every(isObject)) names.push(...Object.keys(value));
    else names.push(key);
  }
  return [...new Set(names)];
}

/** `[mcp_servers.<id>]` table headers in a codex `config.toml` (bare or quoted ids; sub-tables folded). */
export function codexServerNames(text: string): string[] {
  const names = new Set<string>();
  // The id must be followed by the table's end or a sub-table dot: a torn header names nothing.
  const re = /^\s*\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*[.\]]/gm;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) names.add(m[1] ?? m[2] ?? m[3] ?? '');
  names.delete('');
  return [...names];
}

interface Source {
  cli: string;
  /** Path relative to a seat's root in the worker home (`<worker home>/<cli>` or `<cli>-<n>`). */
  worker: string;
  parse: Parser;
}

const SOURCES: ReadonlyArray<Source> = [
  { cli: 'claude', worker: '.claude.json', parse: jsonKeys('mcpServers') },
  { cli: 'codex', worker: 'config.toml', parse: codexServerNames },
  { cli: 'copilot', worker: 'mcp-config.json', parse: jsonKeys('mcpServers') },
  { cli: 'opencode', worker: 'config/opencode/opencode.json', parse: opencodeServerNames },
  { cli: 'agy', worker: '.gemini/config/mcp_config.json', parse: jsonKeys('mcpServers') },
];

/** A seat's root dirs in the worker home: `<cli>`, and each instance root `<cli>-<n>` (core#591). */
function seatRoots(workerHome: string, cli: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(workerHome, { withFileTypes: true });
  } catch {
    return [];
  }
  // core `seat_instance_root_name` / `instance_root_base`: `<cli>-<n>` and an alias seat's `<cli>-<alias>-<n>`, all
  // `[a-z0-9_-]` (uppercase is refused there). A symlinked root is skipped: core refuses one (`refuse_symlinked_home`),
  // so no seat loads what it points at.
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => n === cli || (n.startsWith(`${cli}-`) && /^[a-z0-9_-]+$/.test(n.slice(cli.length + 1))))
    .sort();
}

export interface DiscoveryRoots {
  /** The worker home base the engine resolves (`WICKED_WORKER_HOME`, else `~/.wicked-worker`: `engineWorkerHome`);
   *  `null` = none. */
  workerHome: string | null;
}

function namesIn(file: string, parse: Parser): string[] {
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

/** Every server name configured in a seat's CLI root; `managed` is set by the caller against the registry. */
export function discoverMcpServers(roots: DiscoveryRoots, managed: ReadonlySet<string>): McpDiscoveredServer[] {
  const out: McpDiscoveredServer[] = [];
  for (const src of SOURCES) {
    for (const seat of roots.workerHome === null ? [] : seatRoots(roots.workerHome, src.cli)) {
      for (const name of namesIn(join(roots.workerHome as string, seat, src.worker), src.parse)) {
        out.push({ name, cli: src.cli, origin: 'worker', source: `<worker home>/${seat}/${src.worker}`, managed: managed.has(name) });
      }
    }
  }
  return out;
}
