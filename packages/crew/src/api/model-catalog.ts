import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { probeCommand } from './seat-probe.js';
import { resolveOnPath } from './seat-version.js';
import { childEnvWithBootEstateDb } from '../core/governance-store.js';
import { managedSeatProvider } from '../core/managed-seat-key.js';
import { chatModelId } from './chat-model.js';

type Frame = Record<string, unknown>;
// The picker can display an alias. A review needs a provider-resolved identity.
// Document pins have a narrower model grammar than chat or launch catalogs.
type Purpose = 'picker' | 'stand-in' | 'document';
type CatalogProvider = (purpose: Purpose) => Promise<AgentModelCatalog>;

export interface ReviewModels {
  defaultModel: string;
  models: string[];
}

export interface AgentModelCatalog {
  defaultModel: string | null;
  models: Array<{ id: string; label: string; alias?: string }>;
}

function fromCliSeat(seat: string, read: (env: NodeJS.ProcessEnv, purpose: Purpose) => Promise<AgentModelCatalog>): CatalogProvider {
  return async (purpose) => {
    const probe = probeCommand(seat, process.env['WICKED_WORKER_HOME']);
    if (probe === null) throw new Error('CLI seat configuration is unavailable');
    return read(probe.env, purpose);
  };
}

const record = (value: unknown): Frame =>
  typeof value === 'object' && value !== null ? value as Frame : {};
const isModelId = (value: unknown, purpose: Purpose): value is string =>
  typeof value === 'string' && chatModelId.test(value) && (purpose !== 'document' || value.length <= 64);

function labelOf(value: unknown, id: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 100) : id;
}

/** Read only the catalog protocol. No prompt, tools, or terminal automation. */
function readFrames(
  cmd: string, args: string[], env: NodeJS.ProcessEnv, first: Frame,
  onFrame: (frame: Frame, send: (frame: Frame) => void) => AgentModelCatalog | undefined,
): Promise<AgentModelCatalog> {
  const path = [env['PATH'], '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')].filter(Boolean).join(delimiter);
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

const claudeCatalog = fromCliSeat('claude', (env, purpose) => readFrames(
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
      if (!isModelId(value, purpose)) continue;
      const resolved = row['resolvedModel'];
      const known = isModelId(resolved, purpose) && resolved !== 'default';
      if (!known && purpose !== 'picker') continue;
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
        catalog.models.push({ id, label, ...(id !== value ? { alias: value } : {}) });
      }
    }
    return catalog;
  },
));

const codexCatalog = fromCliSeat('codex', (env, purpose) => {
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
        if (!isModelId(id, purpose) || row['hidden'] === true) continue;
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

export function readModelCatalog(seat: string, purpose: Purpose = 'picker'): Promise<AgentModelCatalog> | undefined {
  return providers.get(catalogProviderKey(seat))?.(purpose);
}

const catalogProviderKey = (seat: string): string => managedSeatProvider(seat) ?? seat;

const pendingReviewCatalogs = new Map<string, Promise<ReviewModels | null>>();

function reviewCatalog(seat: string): Promise<ReviewModels | null> {
  const provider = catalogProviderKey(seat);
  const pending = pendingReviewCatalogs.get(provider);
  if (pending !== undefined) return pending;
  const read = Promise.resolve(readModelCatalog(seat, 'stand-in')).then((catalog) => {
    if (catalog?.defaultModel == null) return null;
    const { defaultModel } = catalog;
    const models = catalog.models.map((model) => model.id).slice(0, 100);
    return models.some((id) => id.toLowerCase() !== defaultModel.toLowerCase())
      ? { defaultModel, models }
      : null;
  }).catch(() => null).finally(() => { pendingReviewCatalogs.delete(provider); });
  pendingReviewCatalogs.set(provider, read);
  return read;
}

/**
 * Check the lead on each routing key, even when two profiles share one provider read.
 * Core reads these four forms before the separator (standin.rs::model_option). A
 * pin unknown to the canonical list cannot support a different-model claim. An
 * absent catalog changes no consent, operator pin or explicit review policy.
 */
function hasKnownLead(seat: Frame, catalog: ReviewModels): boolean {
  const template = seat['headless_invocation'];
  const words = typeof template === 'string' ? template.split(/\s+/u) : [];
  let pinned: string | undefined;
  for (const [index, word] of words.entries()) {
    if (word === '--') break;
    const pin = word === '--model' || word === '-m' ? words[index + 1] ?? '' : /^(?:--model|-m)=(.*)$/u.exec(word)?.[1];
    if (pin === undefined) continue;
    if (pinned !== undefined) return false;
    pinned = pin;
  }
  const configured = record(seat['seat_defaults'])['model'];
  if (configured != null && configured !== pinned) return false;
  const lead = pinned ?? catalog.defaultModel;
  return (lead === catalog.defaultModel || catalog.models.includes(lead))
    && catalog.models.some((id) => id.toLowerCase() !== lead.toLowerCase());
}

/** Capture only catalog data for the exact signed-in credentials this launch can use. */
export async function readStandInReviewModels(clisJson: string): Promise<Record<string, ReviewModels>> {
  let parsed: unknown;
  try { parsed = JSON.parse(clisJson); } catch { return {}; }
  if (!Array.isArray(parsed)) return {};
  const seats = new Map<string, Frame>();
  for (const entry of parsed) {
    const seat = record(entry);
    const key = seat['key'];
    if (typeof key === 'string' && providers.has(catalogProviderKey(key)) && seat['auth'] === 'signed_in' && seat['work_eligible'] === true) {
      seats.set(key, seat);
    }
  }
  const choices = await Promise.all([...seats].map(async ([key, seat]) => {
    const catalog = await reviewCatalog(key);
    return [key, catalog !== null && hasKnownLead(seat, catalog) ? catalog : null] as const;
  }));
  return Object.fromEntries(choices.filter((pair): pair is readonly [string, ReviewModels] => pair[1] !== null));
}
