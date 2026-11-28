/**
 * "Discovered, not managed" (DES-MCP-TOOLS-001 §7, §8 `GET /mcp/servers`): the MCP servers the
 * seats' CLIs are configured with, by NAME only.
 *
 * - Read-only. Each CLI's own config file is parsed and only the server names leave this module:
 *   never a command, URL, header or env value, because those are where a pasted token lives.
 * - Only what seats load: each seat's own root under the worker home, `<worker home>/<cli>` and every
 *   instance root `<worker home>/<cli>-<n>` (the layout of wicked-apps-core `seat_config_for_seat`,
 *   core#591). The daemon user's own CLI homes are never read: seats never load them (crew#2009).
 *   A worker-home server is invariant I1's finding: no wicked-handed native MCP server may sit in a
 *   worker home, so studio lists these in red.
 * - A file that is absent or does not parse contributes nothing; discovery never fails a request.
 */

import { readdirSync, readFileSync } from 'node:fs';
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

/** Keys an opencode server entry has; a `servers` value with none of them is opencode 2.x's wrapper. */
const OPENCODE_SERVER_KEYS = ['type', 'command', 'url', 'enabled', 'environment', 'headers', 'oauth', 'timeout'];

/**
 * opencode server names: each key of `mcp` (1.x), except a `servers` key whose value is the 2.x wrapper
 * `mcp.servers.<name>` (as wicked-installer writes it), whose keys are the names (crew#2009).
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
    else if (OPENCODE_SERVER_KEYS.some((k) => k in value)) names.push(key);
    else names.push(...Object.keys(value));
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
