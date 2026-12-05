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
 * The import graph is a DAG: ../binding-kit.ts (a leaf) <- ../publish-kit.ts (a leaf over it) <- ./<system>.ts <- this
 * file <- ../bindings.ts.
 */

import { adoProfile } from './ado.js';
import { githubProfile } from './github.js';
import { gitlabProfile } from './gitlab.js';
import { jiraProfile } from './jira.js';
import type { PmProfile } from './types.js';

const SYSTEMS: ReadonlySet<string> = new Set(['github', 'jira', 'gitlab', 'ado']);

/** The registry's invariants; throws on the first one a list breaks. */
export function checkProfiles(list: readonly PmProfile[]): void {
  if (list.length === 0) throw new Error('PM profiles: the list is empty');
  // (crew#2011 P3) A publish card that names no system is the ONE publisher's whose cards never name it.
  if (list.filter((p) => p.publish !== undefined && !p.publish.named).length > 1) throw new Error('PM profiles: two profiles publish without naming their system');
  const systems = new Set<string>();
  for (const p of list) {
    if (!SYSTEMS.has(p.system)) throw new Error(`PM profiles: ${String(p.system)} is not a PM system`);
    if (systems.has(p.system)) throw new Error(`PM profiles: ${p.system} has two profiles`);
    systems.add(p.system);
    if (!Number.isSafeInteger(p.version) || p.version < 1) throw new Error(`PM profiles: ${p.system} has no valid version`);
    if (p.tenant.proof === 'origin' && (typeof p.tenant.host !== 'string' || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(p.tenant.host))) throw new Error(`PM profiles: ${p.system}'s tenant host is not a host`);
    if (p.tenant.proof === 'arg' && (p.tenant.arg === '' || p.tenant.vendorOrigins.some((o) => !o.startsWith('https://')))) throw new Error(`PM profiles: ${p.system}'s tenant argument or vendor origins are not valid`);
    if (p.tenant.proof === 'launch' && typeof p.tenant.of !== 'function') throw new Error(`PM profiles: ${p.system} proves its tenant at launch with no way to read it`);
    const tools = new Set<string>();
    for (const b of p.bindings) {
      if (b.system !== p.system) throw new Error(`PM profiles: ${p.system} holds a binding of ${b.system}`);
      if (tools.has(b.tool)) throw new Error(`PM profiles: ${p.system} binds ${b.tool} twice`);
      tools.add(b.tool);
    }
    // Every verb crew uses names a tool; only the transitions list may be an `op`.
    for (const verb of ['read', 'search', 'comment', 'transition'] as const) {
      const use = p.tools?.[verb];
      if (use === undefined || typeof use.tool !== 'string' || use.tool === '') throw new Error(`PM profiles: ${p.system} names no ${verb} tool`);
      if ('via' in use) throw new Error(`PM profiles: ${p.system}'s ${verb} tool is always called by name`);
    }
    // (crew#2011 A2) The optional account (no account: no governed write, nor a publish) and comments reads, by name.
    for (const verb of ['account', 'comments'] as const) {
      const use = p.tools?.[verb];
      if (use === undefined) continue;
      if (typeof use.tool !== 'string' || use.tool === '') throw new Error(`PM profiles: ${p.system} names no ${verb} tool`);
      if ('via' in use) throw new Error(`PM profiles: ${p.system}'s ${verb} tool is always called by name`);
    }
    if (p.publish !== undefined && p.tools.account === undefined) throw new Error(`PM profiles: ${p.system} publishes with no account to say who posts`);
    if ((p.tools.comments !== undefined) !== (p.issue?.commentsArgs !== undefined) || (p.tools.comments !== undefined) !== (p.issue?.commentsOf !== undefined)) throw new Error(`PM profiles: ${p.system} reads comments with no arguments for them, or has arguments with no read`);
    const list = p.tools.transitions;
    if (list !== undefined && (typeof list.tool !== 'string' || list.tool === '')) throw new Error(`PM profiles: ${p.system} names no transitions tool`);
    if ((list !== undefined) !== (p.actions?.transitionsArgs !== undefined)) throw new Error(`PM profiles: ${p.system} lists transitions with no arguments for them, or has arguments with no list`);
    // Crew's own reads go through a binding (the agent's rules): a read or search verb names a bound tool.
    for (const verb of ['read', 'search'] as const) {
      if (!tools.has(p.tools[verb].tool)) throw new Error(`PM profiles: ${p.system}'s ${verb} tool ${p.tools[verb].tool} has no binding`);
    }
    // (crew#2011 A2) The comments read, too: crew calls it only while that tool's binding is in force.
    if (p.tools.comments !== undefined && !tools.has(p.tools.comments.tool)) throw new Error(`PM profiles: ${p.system}'s comments tool ${p.tools.comments.tool} has no binding`);
    // A write is a person's governed act, never an agent's, and never a read's: no binding, read verb or transitions
    // list names a write verb's tool, nor publish's create (crew#2011 P3).
    if (p.publish !== undefined && (typeof p.publish.write?.tool !== 'string' || p.publish.write.tool === '')) throw new Error(`PM profiles: ${p.system} publishes with no create tool`);
    const writes = new Set([p.tools.comment.tool, p.tools.transition.tool, ...(p.publish !== undefined ? [p.publish.write.tool] : [])]);
    for (const w of writes) if (tools.has(w)) throw new Error(`PM profiles: ${p.system}'s write tool ${w} is bound for agents`);
    for (const [verb, use] of [['read', p.tools.read], ['comments', p.tools.comments], ['search', p.tools.search], ['account', p.tools.account], ['transitions', list]] as const) {
      if (use !== undefined && writes.has(use.tool)) throw new Error(`PM profiles: ${p.system}'s ${verb} tool ${use.tool} is a write tool`);
    }
    // Publish's issue types are read while a card is only shown: a read, never a write. A create proven by reading it
    // back needs the read checked before the card is offered.
    const types = p.publish?.types;
    if (types !== undefined && (typeof types.tool !== 'string' || types.tool === '')) throw new Error(`PM profiles: ${p.system} reads publish types with no tool`);
    if (types !== undefined && writes.has(types.tool)) throw new Error(`PM profiles: ${p.system}'s publish types tool ${types.tool} is a write tool`);
    if (p.publish !== undefined && p.publish.write.prove && !p.publish.write.needsRead) throw new Error(`PM profiles: ${p.system} proves a create by a read it does not check`);
    // (crew#2011 P4) How a PR names its issues: a known family, a ref test, and a title flag, a track line and a bare flag.
    const link = p.link;
    if (link !== undefined && (!['key', 'path'].includes(link.family) || typeof link.isRef !== 'function' || typeof link.titleKey !== 'boolean' || typeof link.bareAs !== 'boolean' || (link.trackLine !== null && typeof link.trackLine !== 'function'))) {
      throw new Error(`PM profiles: ${p.system}'s link is not a valid one`);
    }
    // The picker reads: named tools, each once, none of them a write verb's.
    const picks = p.picker?.tools;
    if (!Array.isArray(picks) || picks.length === 0 || picks.some((t) => typeof t !== 'string' || t === '') || new Set(picks).size !== picks.length) throw new Error(`PM profiles: ${p.system}'s picker tools are not a list of distinct tool names`);
    for (const w of writes) if (picks.includes(w)) throw new Error(`PM profiles: ${p.system}'s picker may call its write tool ${w}`);
  }
}

/** A value frozen all the way down (a profile is plain data and functions; a RegExp is left as it is). */
function deepFrozen<T>(v: T): T {
  if (typeof v !== 'object' || v === null || v instanceof RegExp || Object.isFrozen(v)) return v;
  for (const x of Object.values(v as Record<string, unknown>)) deepFrozen(x);
  return Object.freeze(v);
}

const LIST: readonly PmProfile[] = [githubProfile, jiraProfile, gitlabProfile, adoProfile];
checkProfiles(LIST);

export const PROFILES: readonly PmProfile[] = Object.freeze(LIST.map(deepFrozen));
