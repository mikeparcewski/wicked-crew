import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { probeCommand } from '../api/seat-probe.js';
import { childEnvWithBootEstateDb } from '../core/governance-store.js';
import { resolveOnPath } from '../api/seat-version.js';

/**
 * Per-seat model discovery (claude: the CLI's own `initialize` control response; codex: app-server `model/list`).
 * Reads only the catalog protocol: no prompt, no tools. The provider below is the rigor preview's
 * `readModelCatalog` (wicked-crew prototype branch `proto/rigor-onecli`), copied here so the preview can later import it
 * from one shared place; it is not imported from the prototype. `chatModelId` there is the model-id grammar below.
 */
export interface AgentModelCatalog {
  /** The canonical id the CLI resolves its default to, or `null` when it did not say. */
  defaultModel: string | null;
  /** `unresolved`: the CLI gave an alias and no resolved id for it, so `id` is the alias itself, not a canonical id. */
  models: Array<{ id: string; label: string; alias?: string; unresolved?: boolean }>;
}
/**
 * Where a seat's models come from, read synchronously by a consumer. `canonical` turns an alias or id into the
 * catalog's canonical id BEFORE two models are compared, and returns `null` for one it does not know (an unknown id is
 * never assumed to differ). `ensure` reads the seat's catalog first (discovery is asynchronous).
 */
export interface ModelCatalog {
  /** The seat's models as canonical ids, in preference order; `null` when discovery failed or found none. */
  models(seat: string): string[] | null;
  canonical(seat: string, idOrAlias: string): string | null;
  ensure?(seat: string): Promise<void>;
}
const chatModelId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u;

type Frame = Record<string, unknown>;
type CatalogProvider = () => Promise<AgentModelCatalog>;

function fromCliSeat(seat: string, read: (env: NodeJS.ProcessEnv) => Promise<AgentModelCatalog>): CatalogProvider {
  return async () => {
    const probe = probeCommand(seat, process.env['WICKED_WORKER_HOME']);
    if (probe === null) throw new Error('CLI seat configuration is unavailable');
    return read(probe.env);
  };
}

const record = (value: unknown): Frame =>
  typeof value === 'object' && value !== null ? value as Frame : {};
const isModelId = (value: unknown): value is string => typeof value === 'string' && chatModelId.test(value);

function labelOf(value: unknown, id: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 100) : id;
}

/** Read only the catalog protocol. No prompt, tools, or terminal automation. */
function readFrames(
  cmd: string, args: string[], env: NodeJS.ProcessEnv, first: Frame,
  onFrame: (frame: Frame, send: (frame: Frame) => void) => AgentModelCatalog | undefined,
): Promise<AgentModelCatalog> {
  const path = [env['PATH'], '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')].filter(Boolean).join(delimiter);
  // The child never receives the daemon's own credentials (crew#1843 / crew#495): the seat's probe env goes through crew's
  // child-env helper, which drops them.
  const childEnv = childEnvWithBootEstateDb({ ...env, PATH: path });
  const binary = resolveOnPath(cmd, childEnv);
  if (binary === null) return Promise.reject(new Error('CLI is missing'));
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: tmpdir(), env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let buffer = '';
    let bytes = 0;
    const finish = (result?: AgentModelCatalog) => {
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      if (result === undefined) reject(new Error('CLI model catalog did not answer'));
      else resolve(result);
    };
    const timer = setTimeout(finish, 8000);
    const send = (frame: Frame) => { child.stdin.write(JSON.stringify(frame) + '\n'); };
    child.once('error', () => finish());
    child.once('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) { finish(); return; }
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const result = onFrame(record(JSON.parse(line)), send);
          if (result !== undefined) { finish(result); return; }
        } catch {
          // Ignore non-protocol output.
        }
      }
    });
    send(first);
  });
}

const claudeCatalog = fromCliSeat('claude', (env) => readFrames(
  'claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--tools', '', '--disable-slash-commands'], env,
  { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } },
  (frame) => {
    if (frame['type'] !== 'control_response') return;
    const response = record(frame['response']);
    if (response['request_id'] !== 'models') return;
    const rows = record(response['response'])['models'];
    if (!Array.isArray(rows)) return;
    const catalog: AgentModelCatalog = { defaultModel: null, models: [] };
    for (const row of rows.map(record)) {
      const value = row['value'];
      if (!isModelId(value)) continue;
      const resolved = row['resolvedModel'];
      const known = isModelId(resolved) && resolved !== 'default';
      const id = known ? resolved : value;
      if (value === 'default') {
        catalog.defaultModel = id === 'default' ? null : id;
        continue;
      }
      const name = labelOf(row['displayName'], id);
      const description = typeof row['description'] === 'string' ? row['description'].split(' · ', 1)[0] : undefined;
      const label = description?.startsWith(name + ' ') && /\d/.test(description)
        ? description.slice(0, 100) : name === id ? id : name + ' (' + id + ')';
      if (!catalog.models.some((model) => model.id === id)) {
        // A row with no resolved id carries only the alias: flagged, so one model is never listed under two ids.
        catalog.models.push({ id, label, ...(id !== value ? { alias: value } : {}), ...(known ? {} : { unresolved: true }) });
      }
    }
    return catalog;
  },
));

const codexCatalog = fromCliSeat('codex', (env) => {
  const catalog: AgentModelCatalog = { defaultModel: null, models: [] };
  return readFrames(
    'codex', ['app-server', '--listen', 'stdio://'], env,
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'wicked-studio', version: '1.0.0' } } },
    (frame, send) => {
      if (frame['id'] === 1 && frame['result'] !== undefined) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'model/list', params: { limit: 100 } });
      }
      if (frame['id'] !== 2) return;
      const result = record(frame['result']);
      if (!Array.isArray(result['data'])) return;
      for (const row of result['data'].map(record)) {
        const id = row['model'];
        if (!isModelId(id) || row['hidden'] === true) continue;
        if (row['isDefault'] === true) catalog.defaultModel = id;
        if (!catalog.models.some((model) => model.id === id)) {
          catalog.models.push({ id, label: labelOf(row['displayName'], id) });
        }
      }
      if (typeof result['nextCursor'] !== 'string' || result['nextCursor'] === '') return catalog;
      send({ id: 2, method: 'model/list', params: { limit: 100, cursor: result['nextCursor'] } });
      return undefined;
    },
  );
});

// Each agent maps its own catalog to the same UI contract.
const providers: ReadonlyMap<string, CatalogProvider> = new Map([
  ['claude', claudeCatalog], ['codex', codexCatalog],
]);

export const modelCatalogClis = [...providers.keys()];

export function readModelCatalog(seat: string): Promise<AgentModelCatalog> | undefined {
  return providers.get(seat)?.();
}

/**
 * The synchronous {@link ModelCatalog} the review seam reads, filled from {@link readModelCatalog}. `ensure` reads a
 * seat's catalog once (a failed read is not cached, and leaves the seat with no models, which stops the review with
 * the actionable message rather than guessing).
 */
export class DiscoveredModelCatalog implements ModelCatalog {
  private readonly seen = new Map<string, AgentModelCatalog>();
  constructor(private readonly read: (seat: string) => Promise<AgentModelCatalog> | undefined = readModelCatalog) {}
  async ensure(seat: string): Promise<void> {
    const cli = seat.includes('#') ? seat.slice(0, seat.indexOf('#')) : seat;
    if (this.seen.has(cli)) return;
    try {
      const found = await this.read(cli);
      // An empty or alias-only answer is not cached (a transient failure must not stand until restart).
      if (found !== undefined && found.models.some((m) => m.unresolved !== true)) this.seen.set(cli, found);
    } catch {
      // Not cached: the next review asks again.
    }
  }
  private of(seat: string): AgentModelCatalog | undefined {
    return this.seen.get(seat.includes('#') ? seat.slice(0, seat.indexOf('#')) : seat);
  }
  models(seat: string): string[] | null {
    const c = this.of(seat);
    const ids = c?.models.filter((m) => m.unresolved !== true).map((m) => m.id) ?? [];
    return ids.length === 0 ? null : ids;
  }
  /** An id or alias the catalog lists, as its canonical id; `null` for anything else (never assumed). */
  canonical(seat: string, idOrAlias: string): string | null {
    const c = this.of(seat);
    if (c === undefined) return null;
    const hit = c.models.find((m) => m.unresolved !== true && (m.id === idOrAlias || m.alias === idOrAlias)) ?? (c.defaultModel === idOrAlias ? { id: idOrAlias } : undefined);
    return hit?.id ?? null;
  }
}
