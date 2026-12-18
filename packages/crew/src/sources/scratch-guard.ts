/**
 * The source routes a recording's throwaway daemon takes (`POST /sources/:name/{test,check,ask,query}`, DES-DEMO-WRITEPATH
 * extension, R-B F1/F2): only a SQLite upload snapshot may be read. The rule keys on the stored row's kind and driver,
 * never on a name, and is called by each handler on the row it is about to use (one registry read, no gap for a swap).
 * On an ordinary daemon it is armed by nothing and does nothing.
 */
import { McpRegistryError } from '../mcp/registry.js';

let armed = false;
/** Called by `registerScratchMode` on a scratch daemon only. */
export function armScratchSources(): void { armed = true; }
/** Tests: back to an ordinary daemon. */
export function disarmScratchSourcesForTest(): void { armed = false; }
export const scratchSourcesArmed = (): boolean => armed;

export interface GuardedSource { kind?: unknown; sql?: { driver?: unknown; snapshot?: unknown } | null | undefined }

/** Throws 403 `scratch_source_refused` unless the saved source is a SQLite snapshot (what `POST /apps/uploads` makes). */
export function scratchSourceGuard(config: GuardedSource): void {
  if (!armed) return;
  if (config.kind === 'sql' && config.sql?.driver === 'sqlite' && typeof config.sql.snapshot === 'string' && config.sql.snapshot !== '') return;
  throw new McpRegistryError(403, 'scratch_source_refused', 'a recording\'s throwaway copy reads only an uploaded file: this source is not one');
}
