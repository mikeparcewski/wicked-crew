/**
 * "Discovered, not managed" (DES-MCP-TOOLS-001 §7, §8 `GET /mcp/servers`): the MCP servers the
 * CLIs on this machine are configured with, by NAME only.
 *
 * - Read-only. Each CLI's own config file is parsed and only the server names leave this module:
 *   never a command, URL, header or env value, because those are where a pasted token lives.
 * - Only what seats load: each seat's own root under the worker home, `<worker home>/<cli>` and
 *   every instance root `<worker home>/<cli>-<n>` (the layout of wicked-apps-core
 *   `seat_config_for_seat`, core#591). The daemon user's own CLI homes (`~/.claude.json`,
 *   `~/.codex/config.toml`, ...) are never read: a seat runs with its own config root, so a server
 *   there is not one any helper has (crew#2009). A worker-home server is invariant I1's finding: no
 *   wicked-handed native MCP server may sit in a worker home, so studio lists these in red.
 * - A file that is absent or does not parse contributes nothing; discovery never fails a request.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { McpDiscoveredServer } from '../core/types.js';

type Parser = (text: string) => string[];

/** A JSON object, or `undefined`. */
function asObject(node: unknown): Record<string, unknown> | undefined {
  return node !== null && typeof node === 'object' && !Array.isArray(node) ? (node as Record<string, unknown>) : undefined;
}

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

/** `[mcp_servers.<id>]` table headers in a codex `config.toml` (bare or quoted ids; sub-tables folded). */
export function codexServerNames(text: string): string[] {
  const names = new Set<string>();
  // The id must be followed by the table's end or a sub-table dot: a torn header names nothing.
  const re = /^\s*\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*[.\]]/gm;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) names.add(m[1] ?? m[2] ?? m[3] ?? '');
  names.delete('');
  return [...names];
}

/**
 * The servers in an `opencode.json`: 2.x's `mcp.servers.<name>` (what `opencode mcp add --global`
 * writes) and 1.x's flat `mcp.<name>` (deprecated, still read by 2.x). `mcp.servers` is the 2.x map
 * unless it is itself a 1.x entry literally named "servers" (it then carries a `type`), the rule
 * wicked-installer's `opencodeMcpRead` uses.
 */
export function opencodeServerNames(text: string): string[] {
  const mcp = asObject(asObject(JSON.parse(text))?.['mcp']);
  if (mcp === undefined) return [];
  const servers = asObject(mcp['servers']);
  const serversIsMap = servers !== undefined && typeof servers['type'] !== 'string';
  const names = new Set(serversIsMap ? Object.keys(servers) : []);
  for (const key of Object.keys(mcp)) if (!(serversIsMap && key === 'servers')) names.add(key);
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
  let entries: string[];
  try {
    entries = readdirSync(workerHome);
  } catch {
    return [];
  }
  return entries.filter((e) => e === cli || (e.startsWith(`${cli}-`) && /^[A-Za-z0-9_]+$/.test(e.slice(cli.length + 1)))).sort();
}

export interface DiscoveryRoots {
  /** The worker home (`WICKED_WORKER_HOME`); `null` = none configured. */
  workerHome: string | null;
}

function namesIn(file: string, parse: Parser): string[] {
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

/** Every server name configured in a seat's root; `managed` is set by the caller against the registry. */
export function discoverMcpServers(roots: DiscoveryRoots, managed: ReadonlySet<string>): McpDiscoveredServer[] {
  const out: McpDiscoveredServer[] = [];
  const workerHome = roots.workerHome;
  if (workerHome === null) return out;
  for (const src of SOURCES) {
    for (const seat of seatRoots(workerHome, src.cli)) {
      for (const name of namesIn(join(workerHome, seat, src.worker), src.parse)) {
        out.push({ name, cli: src.cli, origin: 'worker', source: `<worker home>/${seat}/${src.worker}`, managed: managed.has(name) });
      }
    }
  }
  return out;
}
