/**
 * The profile registry (crew#2011, DES-2011 §1.2): the one list of the PM systems crew governs. A system with no profile
 * here is no PM system: its entries are plain MCP entries, and none of its tools reaches an agent.
 *
 * A frozen module constant with no per-tenant state (DES-2011 §6, SHARED/CACHED READS). The order is the order
 * registration names the systems in.
 *
 * Profiles import the gate's generic helpers from ../bindings.ts, which re-exports them back: a module cycle. A profile
 * must therefore not READ any of bindings.ts's values at its own top level (only inside its functions).
 */

import { githubProfile } from './github.js';
import { jiraProfile } from './jira.js';
import type { PmProfile } from './types.js';

export const PROFILES: readonly PmProfile[] = Object.freeze([githubProfile, jiraProfile]);
