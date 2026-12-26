/**
 * Optional portable modules can advertise a capability in their existing
 * SKILL.md. Resolve from the enabled generation the engine actually sees.
 * Publication is the trust boundary. Neither metadata nor the request names a
 * file to open, a server to fetch from, an executable or a tool permission.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CapabilityGuide } from 'wicked-crew-api-types';
import { parseFrontmatter, bodyWithFrontmatterBlanked } from './frontmatter.js';
import type { SkillsRuntime } from './runtime.js';
import { budgetPacer, readFileNoFollowAsync } from './tree.js';

export interface ResolvedGuide {
  guide: CapabilityGuide;
  body: string;
}

export interface CapabilitySelection {
  state: 'available' | 'unavailable' | 'ambiguous';
  choices: ResolvedGuide[];
}

const unavailable = (): CapabilitySelection => ({ state: 'unavailable', choices: [] });
const key = /^[a-z][a-z0-9-]{0,47}$/;
const labelText = /^[\p{L}\p{N}][\p{L}\p{N} .,/&()·+_-]{0,63}$/u;

/** References are displayed as external links only. Never read their contents at selection time. */
function publicReference(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300 || /[\s\\]/.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash
      && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) && !u.hostname.endsWith('.local')
      && (!u.search || /^\?topic=[A-Za-z0-9_-]+$/.test(u.search));
  } catch {
    return false;
  }
}

function extract(text: string, name: string, generation: number, capability: string): ResolvedGuide | null {
  if (Buffer.byteLength(text) > 16_384 || !text.includes('metadata:')) return null;
  const parsed = parseFrontmatter(text);
  if (!parsed.ok || parsed.fields['name'] !== name || !parsed.fields['metadata']) return null;
  let meta: unknown;
  try { meta = JSON.parse(parsed.fields['metadata']); } catch { return null; }
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return null;
  const fields = meta as Record<string, unknown>;
  const provider = fields['provider'];
  const label = fields['label'];
  const reference = fields['reference'];
  if (fields['role'] !== 'module' || fields['capability'] !== capability
    || typeof provider !== 'string' || !key.test(provider)
    || typeof label !== 'string' || !labelText.test(label)
    || !publicReference(reference)) return null;
  const body = bodyWithFrontmatterBlanked(text).trim();
  if (!body || Buffer.byteLength(body) > 8192 || body.includes('\0')) return null;
  const sha256 = createHash('sha256').update(text).digest('hex');
  return { guide: { name, provider, label, reference, generation, sha256 }, body };
}

export async function capabilityGuides(runtime: SkillsRuntime | undefined, capability: string): Promise<CapabilitySelection> {
  if (!runtime || !key.test(capability)) return unavailable();
  try {
    await runtime.bootSettled();
    if (runtime.health().state !== 'published' || runtime.store.isPublishing()) return unavailable();
    const current = await runtime.store.currentSnapshotPaced(budgetPacer());
    if (!current) return unavailable();
    const valid = (): boolean => {
      const health = runtime.health();
      return health.state === 'published' && !runtime.store.isPublishing()
        && health.current?.path === current.path && health.current.gen === current.gen
        && health.engineInput === current.path;
    };
    if (!valid()) return unavailable();
    const manifest = runtime.store.readSnapshotManifest(current.path);
    if (manifest.gen !== current.gen) return unavailable();
    const drift = new Set(current.drift.map((r) => r.name));
    const rows = manifest.skills.filter((row) =>
      row.kind === 'module' && row.portable && !row.nested && !drift.has(row.name)
      && row.dir === 'skills/' + row.name.replace(/^wicked-garden-/, ''));
    const selected = new Map<string, ResolvedGuide>();
    const ambiguous = new Set<string>();
    // Bounded batches keep permission checks and ordinary chat responsive on large catalogs.
    for (let i = 0; i < rows.length; i += 12) {
      const batch = await Promise.all(rows.slice(i, i + 12).map(async (row) => {
        const bytes = await readFileNoFollowAsync(join(current.path, row.dir, 'SKILL.md'));
        return extract(bytes.toString('utf8'), row.name, current.gen, capability);
      }));
      for (const hit of batch) {
        if (!hit) continue;
        if (selected.has(hit.guide.provider)) ambiguous.add(hit.guide.provider);
        selected.set(hit.guide.provider, hit);
      }
    }
    if (!valid()) return unavailable();
    for (const provider of ambiguous) selected.delete(provider);
    const choices = [...selected.values()].sort((a, b) => a.guide.label.localeCompare(b.guide.label));
    return { state: ambiguous.size ? 'ambiguous' : choices.length ? 'available' : 'unavailable', choices };
  } catch {
    // No fallback to a mutable working tree, earlier snapshot or untrusted catalog.
    return unavailable();
  }
}
