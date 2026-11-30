/**
 * Resource bindings with response projectors (DES-PM-001 §3.1): what keeps every agent call to a PM system's own MCP
 * server inside the unit's linked set L(u, S), whatever the credential can reach.
 *
 * One credential usually reads every project on a Jira site, and often several sites; a GitHub token reads every repo
 * its owner can. So a source-level switch is not enough. For each PM tool crew knows, a binding says:
 *
 * - `bindArgs`: which arguments name the tenant and the project or repo. The gate SETS the tenant itself (Jira's
 *   `cloudId`; GitHub's host is the server's), and REWRITES or REFUSES the project argument so it stays inside L:
 *   a key must be a linked key, a repo a linked repo; a JQL query gets `project in (<linked keys>) AND (<jql>)`; a
 *   GitHub issue search gets the linked `repo:` qualifiers when it names none, and is refused when it names another.
 *   Arguments a binding does not name are dropped, never sent (an allowlist). JQL functions such as
 *   `projectsLeadByUser()` cannot be judged without a full parser, so the rewrite is defence in depth only.
 * - `project`: the RESPONSE PROJECTOR, which is the boundary. The answer is rebuilt from admitted items only: an item
 *   whose identity (the Jira issue key's project on the tenant crew set; a GitHub `html_url`'s owner/repo) is outside
 *   L is dropped; totals are recomputed from what was admitted, pagination is kept only when nothing was dropped,
 *   every other field is left out unless the binding keeps it, and an answer whose shape the projector does not know
 *   is refused. Text and structured copies are never passed through: the one answer is built from the items.
 *
 * A tool with no binding here (Rovo `search`, `executeRead`, Confluence, Teamwork Graph, every write, `get_me`, …) is
 * unavailable to agents. Jira's account metadata (`atlassianUserInfo`, `getAccessibleAtlassianResources`) is bound as
 * `structure`: the account id, and the sites of the linked trackers only.
 * Vendor text (titles, bodies, comments, labels) is untrusted: it rides inside the gate's envelope as data.
 *
 * (crew#2011) Each vendor's bindings live in its PROFILE (./profiles/<system>.ts), and `PROFILES` (./profiles/index.ts)
 * is the one list of PM systems: `bindingFor`, `boundToolNames` and the policy version read it. The generic parts
 * every profile uses (the payload reader, vendor text, outlines, error words) are in ./binding-kit.ts, a leaf module
 * re-exported here, so no importer changes.
 */

import type { PmSystem, ToolBinding } from '../registry/entry.js';
import { type PayloadRead, type PmToolBinding, readPayloadWith } from './binding-kit.js';
import { PROFILES } from './profiles/index.js';
import type { PmProfile, ToolUse } from './profiles/types.js';

export * from './binding-kit.js';

// The vendor halves moved to their profiles (crew#2011 P1): re-exported here, so no importer changes.
export { ATLASSIAN_MCP_ORIGIN, atlassianSiteIdsOf, boundJql, JIRA_ISSUE_KEY, jiraCategory, jiraProof, jiraSitesOf } from './profiles/jira.js';
export { GITHUB_TENANT, githubUrlIdentity, repoKey, searchQualifiers } from './profiles/github.js';

/**
 * Whether an entry's server is its vendor's own remote MCP server (an https `mcp-http` entry on one of the profile's
 * `tenant.vendorOrigins`, Atlassian's for Jira): the only kind that runs each call against the tenant crew set.
 */
export function vendorBindsTenant(config: { kind: string; url?: string | null }, system: PmSystem): boolean {
  const tenant = profileFor(system)?.tenant;
  // Only a profile whose tenant is a call argument the gate sets has a vendor server that proves it.
  if (tenant === undefined || tenant.proof !== 'arg' || config.kind !== 'mcp-http' || typeof config.url !== 'string') return false;
  try {
    const u = new URL(config.url);
    return u.protocol === 'https:' && tenant.vendorOrigins.includes(u.origin) && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/**
 * The ONE payload of a tool answer (binding-kit's `readPayloadWith`), with the advice `system`'s profile gives an error
 * answer; `null`: the vendor-neutral words only.
 */
export function readPayload(result: Record<string, unknown>, who = 'the tracker', system: PmSystem | null = null): PayloadRead {
  return readPayloadWith(result, who, system === null ? null : (profileFor(system)?.errors ?? null));
}

/**
 * The arguments crew sends for a verb: the profile's built object with the tool's `fixed` arguments set last. A built
 * object that names a fixed argument with another value is refused (`pm_arg_fixed`), never overwritten in silence.
 */
export function toolArgs(use: ToolUse, built: Record<string, unknown>): { ok: true; args: Record<string, unknown> } | { ok: false; code: 'pm_arg_fixed'; reason: string } {
  const fixed = use.fixed ?? {};
  for (const [k, v] of Object.entries(fixed)) {
    if (k in built && JSON.stringify(built[k]) !== JSON.stringify(v)) return { ok: false, code: 'pm_arg_fixed', reason: `${use.tool}'s ${k} is fixed by its profile` };
  }
  return { ok: true, args: { ...built, ...fixed } };
}

/**
 * (crew#2011 G1) The host an entry's server proves, for a profile whose tenant is its server's host (`proof: 'origin'`):
 * the profile's fixed `tenant.host`, or else the host of an https `mcp-http` entry's URL with no userinfo or port.
 * `null` for any other profile or entry (a stdio server, plain http): it proves no host.
 */
export function tenantHostOf(config: { kind: string; url?: string | null }, system: PmSystem): string | null {
  const tenant = profileFor(system)?.tenant;
  if (tenant === undefined || tenant.proof !== 'origin') return null;
  if (tenant.host !== undefined) return tenant.host;
  if (config.kind !== 'mcp-http' || typeof config.url !== 'string') return null;
  try {
    const u = new URL(config.url);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '' ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * (crew#2011 A2) The tenant an entry's server is started for, for a profile whose tenant is fixed at launch
 * (`proof: 'launch'`, Azure DevOps' organization): read by the profile from the entry's own command and arguments.
 * `null` for any other profile, or a descriptor that names none crew can read (it then proves none).
 */
export function launchTenantOf(config: { kind: string; command?: string | null; args?: readonly string[] | null }, system: PmSystem): string | null {
  const tenant = profileFor(system)?.tenant;
  return tenant === undefined || tenant.proof !== 'launch' ? null : tenant.of(config);
}

/** The profile of a PM system, or `null`: a system with no profile is no PM system. */
export function profileFor(system: PmSystem): PmProfile | null {
  return PROFILES.find((p) => p.system === system) ?? null;
}

/** Crew's binding for a PM tool, or `null`: such a tool is unavailable to agents. */
export function bindingFor(system: PmSystem, tool: string): PmToolBinding | null {
  return profileFor(system)?.bindings.find((b) => b.system === system && b.tool === tool) ?? null;
}

/** The policy string a binding is stored under (`jira/getJiraIssue@1`): its profile's version. */
export function bindingPolicy(b: Pick<PmToolBinding, 'system' | 'tool'>): string {
  const p = bindingFor(b.system, b.tool) === null ? null : profileFor(b.system);
  // A tool no profile binds has no policy in force: a version no profile has, so no stored binding matches it.
  return `${b.system}/${b.tool}@${p === null ? 'none' : p.version}`;
}

/** The binding a save stores for a tool of a PM entry: crew's current one, bound to the saved schema; `null` = none. */
export function bindingOnSave(system: PmSystem, tool: { name: string; schemaHash: string }): ToolBinding | null {
  const b = bindingFor(system, tool.name);
  return b === null ? null : { policy: bindingPolicy(b), schemaHash: tool.schemaHash };
}

/** The binding in force for a stored tool: crew's binding, when the stored one is its current policy on the saved schema. */
export function bindingInForce(system: PmSystem, t: { name: string; schemaHash: string | null; binding?: ToolBinding | null }): PmToolBinding | null {
  const b = bindingFor(system, t.name);
  const stored = t.binding ?? null;
  if (b === null || stored === null || t.schemaHash === null) return null;
  return stored.policy === bindingPolicy(b) && stored.schemaHash === t.schemaHash ? b : null;
}

/** Every tool name crew binds for `system` (the sheet and the tests). */
export function boundToolNames(system: PmSystem): string[] {
  return (profileFor(system)?.bindings ?? []).filter((b) => b.system === system).map((b) => b.tool);
}
