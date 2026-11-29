/**
 * The profile registry (crew#2011, DES-2011 §1.2): the one list of the PM systems crew governs.
 *
 * A `pm` marker naming a system with no profile here fails closed: registration refuses it (api/mcp.ts), a stored
 * record carrying it is refused as one crew could not have written (registry.ts `recordShapeProblem`), and `pmOf`
 * reads it as no PM entry while `hasPmMarker` still keeps its tools off every plain path. None of its tools reaches an
 * agent. (An entry with NO marker is a plain MCP entry, under the plain MCP rules.)
 *
 * A deep-frozen module constant with no per-tenant state (DES-2011 §6, SHARED/CACHED READS), checked when it loads: a
 * malformed list throws at startup rather than binding something crew did not intend. The order is the order
 * registration names the systems in.
 *
 * The import graph is a DAG: ../binding-kit.ts (a leaf) <- ./<system>.ts <- this file <- ../bindings.ts.
 */

import { githubProfile } from './github.js';
import { jiraProfile } from './jira.js';
import type { PmProfile } from './types.js';

const SYSTEMS: ReadonlySet<string> = new Set(['github', 'jira', 'gitlab', 'ado']);

/** The registry's invariants; throws on the first one a list breaks. */
export function checkProfiles(list: readonly PmProfile[]): void {
  if (list.length === 0) throw new Error('PM profiles: the list is empty');
  const systems = new Set<string>();
  for (const p of list) {
    if (!SYSTEMS.has(p.system)) throw new Error(`PM profiles: ${String(p.system)} is not a PM system`);
    if (systems.has(p.system)) throw new Error(`PM profiles: ${p.system} has two profiles`);
    systems.add(p.system);
    if (!Number.isSafeInteger(p.version) || p.version < 1) throw new Error(`PM profiles: ${p.system} has no valid version`);
    if (p.tenant.proof === 'arg' && (p.tenant.arg === '' || p.tenant.vendorOrigins.some((o) => !o.startsWith('https://')))) throw new Error(`PM profiles: ${p.system}'s tenant argument or vendor origins are not valid`);
    const tools = new Set<string>();
    for (const b of p.bindings) {
      if (b.system !== p.system) throw new Error(`PM profiles: ${p.system} holds a binding of ${b.system}`);
      if (tools.has(b.tool)) throw new Error(`PM profiles: ${p.system} binds ${b.tool} twice`);
      tools.add(b.tool);
    }
  }
}

/** A profile frozen all the way down: the profile, its tenant and origins, its bindings list and each binding. */
function frozen(p: PmProfile): PmProfile {
  if (p.tenant.proof === 'arg') Object.freeze(p.tenant.vendorOrigins);
  Object.freeze(p.tenant);
  for (const b of p.bindings) Object.freeze(b);
  Object.freeze(p.bindings);
  return Object.freeze(p);
}

const LIST: readonly PmProfile[] = [githubProfile, jiraProfile];
checkProfiles(LIST);

export const PROFILES: readonly PmProfile[] = Object.freeze(LIST.map(frozen));
