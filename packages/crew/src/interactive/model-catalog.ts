import { readModelCatalog as readProviderCatalog } from '../api/model-catalog.js';

export { modelCatalogClis } from '../api/model-catalog.js';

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

/** Use the same provider protocol as the picker and launch, with the document pin limit. */
export function readModelCatalog(seat: string): Promise<AgentModelCatalog> | undefined {
  return readProviderCatalog(seat, 'document');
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
