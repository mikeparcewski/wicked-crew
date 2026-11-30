/**
 * Linked issues through the registry (DES-PM-001 §3.2 "Linked issues at launch", §6 step 1; Q-PM5).
 *
 * Once a PM source of a system is registered, a reference of that system in a launch's intent resolves ONLY through
 * the launch's tracker set T(u) (its project and repo), through the source's own bound tool and response projector,
 * never through the daemon's `gh`. What cannot be read is reported, with a code, never read another way:
 *
 * - `#N`: the run repo's GitHub tracker (a GitHub tracker of T(u) linked to that repo); none = `not_linked`.
 * - `owner/repo#N`: only when `owner/repo` is a GitHub tracker of T(u).
 * - `PROJ-N` (Jira): only keys some registered Jira tracker has are references at all (so `UTF-8` is not one). Exactly
 *   one tracker of T(u) with that key resolves it; two (two sites, or two sources) = `ambiguous`, with the candidates,
 *   and the person picks, which writes the source-qualified `<source>:PROJ-N`.
 * - A tracker linked to the project or repo whose source's Agents switches keep the project out = `hidden`; one the
 *   project may see but not query = `query_off`; a vendor that cannot be read = `unavailable`.
 */

import type { LinkedIssue, PmSystem } from '../../core/types.js';
import { agentMay } from '../gate/access.js';
import { configOf, pmDescriptorHash } from '../../mcp/registry.js';
import { bindingInForce, GITHUB_TENANT, type PmItem, profileFor, readPayload, toolArgs } from './bindings.js';
import { liveTool, type PmGate, projectOptsVia } from './gate-pm.js';
import { effectiveDisclosure } from '../registry/entry.js';
import { gitlabUrlIdentity } from './profiles/gitlab.js';
import { linkedSetOf, type PmEntry, type TrackerScope, type TrackerSetEntry, trackerSetOf, unitRepos } from './set.js';

/** One issue reference of a PM system, as parsed from an intent. */
export type PmRef =
  /** `githubOnly`: (crew#2011 G1b) named only inside a URL (a github.com issue URL), so never a GitLab project of that path. */
  | { system: 'github'; ref: string; repo: string | null; number: number; source: null; githubOnly?: true }
  | { system: 'jira'; ref: string; key: string; number: number; source: string | null; tenant?: string | null }
  /** `tenant`: the organization of the run's Azure DevOps repository, whose work item an `AB#` there names. */
  | { system: 'ado'; ref: string; number: number; source: null; tenant?: string | null }
  /** (crew#2011 G1b) A GitLab issue: `key` is the project's full path, lower-cased; `host` is set when a URL named it. */
  | { system: 'gitlab'; ref: string; key: string; number: number; host: string | null; source: null };

/** What a PM read of one reference gives the linked-issues block. */
export interface PmIssueRead {
  issue: LinkedIssue;
  /** The block section for it (issue text: the caller makes it inert). */
  text: string;
  /** The tracker that admitted it, for the run's `addresses` record. */
  address?: { trackerId: string; source: string; system: PmSystem; ref: string; asked: string };
}

/**
 * The Jira references an intent names: `PROJ-12` whose key a registered Jira tracker has; `<source>:PROJ-12` (one
 * source of several); `<source>@<cloudId>:PROJ-12` (one site of a source that reaches several). A tenant may be a
 * host name (`gl@gl.example:KAN-7`, crew#2011 P4), so it is read whole; a reference never starts after a `.`, so a
 * qualifier that does not parse (a tenant over 64 characters) is no reference, never one of a source named after its
 * last label.
 */
export function jiraRefs(intent: string, knownKeys: ReadonlySet<string>): PmRef[] {
  const out: PmRef[] = [];
  const seen = new Set<string>();
  for (const m of intent.matchAll(/(?<![\w@:.-])(?:([a-z0-9][a-z0-9_-]{0,62})(?:@([A-Za-z0-9.-]{1,64}))?:)?([A-Z][A-Z0-9_]{0,19})-([1-9][0-9]{0,9})(?![\w-])/g)) {
    const key = m[3]!;
    if (!knownKeys.has(key)) continue;
    const source = m[1] ?? null;
    const tenant = source !== null ? (m[2] ?? null) : null;
    const ref = `${source !== null ? `${source}${tenant !== null ? `@${tenant}` : ''}:` : ''}${key}-${m[4]}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push({ system: 'jira', ref, key, number: Number(m[4]), source, tenant });
  }
  return out;
}

/**
 * (crew#2011 G1b) The GitLab references an intent names, of projects a registered GitLab tracker has (`knownKeys`, full
 * paths lower-cased), so a path in prose is no reference while no GitLab tracker has it:
 * - `group/sub/project#N` (three or more segments; a two-segment `group/project#N` is {@link githubRef}'s, and
 *   {@link candidatesFor} finds it in either system);
 * - a work item URL, `https://<host>/<path>/-/issues/N` or `/-/work_items/N` (a `#note_…`, query or trailing `/` kept),
 *   which also names the host. The reference is the whole URL as written, less trailing prose punctuation; a URL that
 *   goes on to another page (`/-/issues/1/designs`) is none. A path inside any URL is never read as a bare reference,
 *   so another host's URL never names a linked project.
 */
const URL_SPAN = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;

/** `text` with every URL (any scheme) blanked to spaces of its length, so a bare-reference scan never reads inside one. */
export const withoutUrls = (text: string): string => text.replace(URL_SPAN, (u) => ' '.repeat(u.length));

export function gitlabRefs(intent: string, knownKeys: ReadonlySet<string>): PmRef[] {
  const out: PmRef[] = [];
  const seen = new Set<string>();
  const add = (ref: string, key: string, number: number, host: string | null): void => {
    if (!knownKeys.has(key) || seen.has(ref)) return;
    seen.add(ref);
    out.push({ system: 'gitlab', ref, key, number, host, source: null });
  };
  for (const m of withoutUrls(intent).matchAll(/(?<![\w/#.:@-])((?:[A-Za-z0-9_][\w.-]{0,254}\/){2,20}[A-Za-z0-9_][\w.-]{0,254})#([1-9][0-9]{0,9})(?![\w-])/g)) {
    add(m[0], m[1]!.toLowerCase(), Number(m[2]), null);
  }
  for (const u of intent.matchAll(URL_SPAN)) {
    const url = u[0].replace(/[.,;:!?)\]}]+$/, '');
    const id = gitlabUrlIdentity(url);
    if (id !== null) add(url, id.key, id.iid, id.host);
  }
  return out;
}

/** A GitHub reference as `issueRefs` normalized it (`#41`, `owner/repo#41`), or `null` for one PM cannot read (`repo#41`). */
export function githubRef(ref: string): Extract<PmRef, { system: 'github' }> | null {
  const m = /^(?:([\w.-]+\/[\w.-]+))?#([1-9][0-9]{0,9})$/.exec(ref);
  if (m === null) return null;
  return { system: 'github', ref, repo: m[1] === undefined ? null : m[1].toLowerCase(), number: Number(m[2]), source: null };
}

/** (crew#2011 A2) An Azure Boards reference as `issueRefs` normalized it (`AB#12`), or `null`. */
export function adoRef(ref: string): PmRef | null {
  const m = /^AB#([1-9][0-9]{0,9})$/.exec(ref);
  return m === null ? null : { system: 'ado', ref, number: Number(m[1]), source: null };
}

/**
 * Whether a system's issues are named by a project key (`KEY-N`), as its profile's `link` says (crew#2011 P4). Every
 * key-family system reads the same `KEY-N`, so a key reference is read across all of them: the names `jiraRefs`,
 * `jiraKeys` and the `jira` tag of a key `PmRef` stay from when Jira was the only one.
 */
export const keyFamily = (system: PmSystem): boolean => profileFor(system)?.link?.family === 'key';

/**
 * Every registered system, every key a registered key-family tracker (Jira's) has (any link), and (crew#2011 G1b) every
 * GitLab tracker's project path and every repository a GitLab tracker is linked to, from one registry read.
 */
export function pmRegistered(entries: readonly PmEntry[]): { systems: Set<PmSystem>; jiraKeys: Set<string>; gitlabKeys: Set<string>; gitlabRepos: Set<string> } {
  const systems = new Set<PmSystem>();
  const jiraKeys = new Set<string>();
  const gitlabKeys = new Set<string>();
  const gitlabRepos = new Set<string>();
  for (const e of entries) {
    systems.add(e.system);
    if (keyFamily(e.system)) for (const t of e.trackers) jiraKeys.add(t.key);
    if (e.system === 'gitlab') {
      for (const t of e.trackers) {
        gitlabKeys.add(t.key.toLowerCase());
        for (const l of t.links) if (l.target.kind === 'repo') gitlabRepos.add(l.target.id);
      }
    }
  }
  return { systems, jiraKeys, gitlabKeys, gitlabRepos };
}

const fail = (ref: string, code: NonNullable<LinkedIssue['code']>, error: string, extra: Partial<LinkedIssue> = {}): PmIssueRead => ({
  issue: { ref, resolved: false, code, error, ...extra },
  text: `### ${ref}: not read (${error})`,
});

/**
 * The reference a launch or a governed action takes for issue `ref` of tracker `t`: qualified as
 * `<source>@<tenant>:<ref>` when another key-family tracker of the set has the same key, so it names `t` alone
 * ({@link candidatesFor}).
 */
export function takenRef(t: TrackerSetEntry, set: readonly TrackerSetEntry[], ref: string): string {
  const shared = keyFamily(t.system) && set.filter((y) => keyFamily(y.system) && y.key === t.key).length > 1;
  if (shared) return `${t.source}@${t.tenant}:${ref}`;
  // (crew#2011 G1b) A GitLab issue whose path another tracker of the set shares (the project on a second GitLab host,
  // or a GitHub repository of the same two-segment name) is taken by its own work item URL, which names its host.
  if (t.system === 'gitlab') {
    const m = /#([1-9][0-9]{0,9})$/.exec(ref);
    const key = t.key.toLowerCase();
    const sharing = set.filter((y) => y.key.toLowerCase() === key && (y.system === 'gitlab' || (y.system === 'github' && !key.slice(key.indexOf('/') + 1).includes('/'))));
    if (m !== null && sharing.length > 1) return `https://${t.tenant.toLowerCase()}/${key}/-/issues/${m[1]}`;
  }
  // A GitHub issue whose repository path a GitLab tracker of the set shares is taken by its github.com issue URL, which
  // names GitHub alone, so its card is never ambiguous (main gave it a card on `owner/repo#N`).
  if (t.system === 'github' && t.tenant === GITHUB_TENANT) {
    const m = /#([1-9][0-9]{0,9})$/.exec(ref);
    const key = t.key.toLowerCase();
    if (m !== null && set.some((y) => y.system === 'gitlab' && y.key.toLowerCase() === key)) return `https://github.com/${key}/issues/${m[1]}`;
  }
  return ref;
}

/**
 * Whether an issue a launch read is one the run delivers (its address is `closing`) without a closing word: a profile
 * whose PR title leads with the issue's key (`link.titleKey`, Jira's) names it as the PR's own.
 */
export const titleKeyed = (system: PmSystem): boolean => profileFor(system)?.link?.titleKey === true;

/** The trackers of a set that a reference names. */
export function candidatesFor(r: PmRef, set: readonly TrackerSetEntry[], repoRef: string | null): TrackerSetEntry[] {
  // A key reference: every key-family tracker with that key, so two families sharing one is `ambiguous`, never a guess.
  if (r.system === 'jira') return set.filter((t) => keyFamily(t.system) && t.key === r.key && (r.source === null || t.source === r.source) && (r.tenant == null || t.tenant === r.tenant));
  // `AB#N`: an id of one organization, so the run's Azure DevOps trackers (two are `ambiguous`: crew reads one project).
  // On an Azure DevOps repository it is that organization's (the pull request links it there): only its trackers.
  if (r.system === 'ado') return set.filter((t) => t.system === 'ado' && (r.tenant == null || t.tenant.toLowerCase() === r.tenant.toLowerCase()));
  // (crew#2011 G1b) A GitLab path or URL: the GitLab trackers of that project (on that host, when a URL named one).
  if (r.system === 'gitlab') return set.filter((t) => t.system === 'gitlab' && t.key.toLowerCase() === r.key && (r.host === null || t.tenant.toLowerCase() === r.host));
  // `owner/repo#N`: a GitHub tracker of that repository, or a GitLab tracker of that two-segment project; one of each
  // is two candidates (`ambiguous`), never a guess.
  if (r.repo !== null) return set.filter((t) => (t.system === 'github' && t.tenant === GITHUB_TENANT && t.key.toLowerCase() === r.repo) || (r.githubOnly !== true && t.system === 'gitlab' && t.key.toLowerCase() === r.repo));
  // `#N`: the GitHub or GitLab tracker(s) linked to the run's own repo.
  if (repoRef === null) return [];
  return set.filter((t) => (t.system === 'github' || t.system === 'gitlab') && t.via.some((v) => v.kind === 'repo' && v.id === repoRef));
}

/** Why a GitHub or GitLab reference names more than one tracker, in words a person acts on. */
export function ambiguousWords(cands: readonly TrackerSetEntry[]): string {
  if (cands.every((c) => c.system === 'github')) return `${cands.length} GitHub sources link this repository: a person unlinks it from all but one`;
  const names: Partial<Record<PmSystem, string>> = { github: 'GitHub', gitlab: 'GitLab' };
  const each = cands.map((c) => `${names[c.system] ?? c.system} on ${c.tenant} (source ${c.source})`);
  return `${cands.length} linked trackers have it (${each.join('; ')}): name the issue by its URL (a github.com issue URL, or a GitLab work item URL, which names its host), or a person unlinks all but one`;
}

/** One issue rendered for the block (vendor text; the caller makes the whole block inert). */
function render(ref: string, system: PmSystem, item: PmItem): { title: string; text: string } {
  const v = item.value;
  const shown = profileFor(system)!.issue.view(v);
  const title = String(shown.title ?? '').replace(/\s+/g, ' ').trim();
  const state = shown.state;
  const body = String(shown.body ?? '').trim();
  const lines = [`### ${ref}: ${title}${state !== null ? ` (${state})` : ''}`, '', body === '' ? '_(no description)_' : body];
  const comments = Array.isArray(v['comments']) ? (v['comments'] as Array<Record<string, unknown>>) : [];
  if (comments.length > 0) {
    lines.push('', `Comments (${comments.length}):`);
    for (const c of comments) lines.push('', `- ${typeof c['author'] === 'string' ? c['author'] : 'unknown'}: ${String(c['body'] ?? '').replace(/\n/g, '\n  ')}`);
  }
  if (v['commentsRead'] === false) lines.push('', '_(its comments could not be read)_');
  return { title, text: lines.join('\n') };
}

/**
 * Read the PM references of a launch through its tracker set (module doc). `scope` is the launch's project and repo;
 * `entries` one registry read. Never throws for one reference: each is a `resolved: false` entry with a code.
 */
export async function readPmIssues(
  pm: Pick<PmGate, 'vendorRead'>,
  entries: readonly PmEntry[],
  scope: TrackerScope,
  members: ((projectId: string) => Promise<string[]>) | undefined,
  refs: readonly PmRef[],
  /** The registry read again once the issues were read: a link removed or a switch turned off meanwhile withholds. */
  fresh?: () => Promise<PmEntry[]>,
): Promise<PmIssueRead[]> {
  const repos = await unitRepos(scope, members);
  const set = trackerSetOf(entries, scope.projectId, repos);
  // The same links with every source's switches open: what a person linked, so a hidden one is told apart.
  const linkedOnly = trackerSetOf(entries.map((e) => ({ ...e, enabled: true, access: { ...e.access, see: true, everyProject: true } })), scope.projectId, repos);
  const out: PmIssueRead[] = [];
  for (const r of refs) {
    const cands = candidatesFor(r, set, scope.repoId);
    if (cands.length === 0) {
      const linked = candidatesFor(r, linkedOnly, scope.repoId);
      if (linked.length > 0) out.push(fail(r.ref, 'hidden', `${linked[0]!.source}'s Agents switches keep this project out, so it is not read`));
      else out.push(fail(r.ref, 'not_linked', r.system === 'github' && r.repo === null ? "no GitHub tracker is linked to this run's repository" : r.system === 'ado' ? (r.tenant == null ? "no Azure DevOps project is linked to this run's project or repositories: link one on the Projects or Repositories page" : `this repository is in the Azure DevOps organization ${r.tenant}, and no project of ${r.tenant} is linked to this run's project or repositories: link one on the Projects or Repositories page`) : 'no tracker of this project or its repositories has it: link it on the Projects or Repositories page'));
      continue;
    }
    if (cands.length > 1) {
      out.push(
        fail(r.ref, 'ambiguous', r.system === 'jira' ? `${cands.length} linked trackers have it: pick one (write ${new Set(cands.map((c) => c.source)).size === cands.length ? '<source>' : '<source>@<site>'}:${r.key}-${r.number})` : r.system === 'ado' ? `${cands.length} Azure DevOps projects are linked to this run's project and repositories, and crew reads AB# through one: a person unlinks all but one` : ambiguousWords(cands), {
          candidates: cands.map((c) => ({ source: c.source, tenant: c.tenant, ...(c.tenantLabel !== null ? { tenantLabel: c.tenantLabel } : {}), key: c.key, trackerId: c.trackerId })),
        }),
      );
      continue;
    }
    const t = cands[0]!;
    const e = entries.find((x) => x.id === t.sourceId)!;
    if (!agentMay(e.access, { enabled: e.enabled, queryable: true }, scope.projectId, 'query')) {
      out.push(fail(r.ref, 'query_off', `${e.name}: "Agents can query this source" is off for this project, so issue text is not read`));
      continue;
    }
    const profile = profileFor(e.system)!;
    const tool = profile.tools.read.tool;
    const stored = e.record.tools.find((x) => x.name === tool && x.present);
    // The same tool a unit's read needs: saved as seen, switched on, a reviewed class, crew's binding in force.
    const binding = stored === undefined || !liveTool(stored) || effectiveDisclosure(stored) === null ? null : bindingInForce(e.system, stored);
    if (binding === null) {
      out.push(fail(r.ref, 'unavailable', `${e.name} has no bound ${tool} tool: a person saves the source again`));
      continue;
    }
    const linked = linkedSetOf(set, e.id);
    const args = toolArgs(profile.tools.read, profile.issue.readArgs(r.number, t));
    if (!args.ok) {
      // The profile's own arguments disagree with its fixed ones: crew's fault, not the link's.
      out.push(fail(r.ref, 'unavailable', args.reason));
      continue;
    }
    const prepared = binding.bindArgs(args.args, linked);
    if (!prepared.ok) {
      out.push(fail(r.ref, 'not_linked', prepared.reason));
      continue;
    }
    const read = await pm.vendorRead(e, tool, prepared.args, 'person');
    if (!read.ok) {
      out.push(fail(r.ref, 'unavailable', read.reason));
      continue;
    }
    const projected = binding.project(read.result, prepared, await projectOptsVia(pm, e, read.credential));
    if (!projected.ok || projected.items.length !== 1) {
      out.push(fail(r.ref, projected.ok ? 'not_found' : projected.code === 'vendor_error' ? 'not_found' : 'unavailable', projected.ok ? 'the tracker answered no such issue' : projected.reason));
      continue;
    }
    const item = read.scrub?.(projected.items[0]!) ?? projected.items[0]!;
    // (crew#2011 A2) A read that carries no comments (Azure DevOps): they are read now, for THIS admitted item only, with
    // the same tracker's arguments; a failed read says so in the block, never drops them silently.
    const comments = profile.tools.comments;
    if (comments !== undefined && profile.issue.commentsArgs !== undefined && profile.issue.commentsOf !== undefined) {
      // The same tool rules as the read: saved as seen, switched on, a reviewed class, crew's binding in force.
      const ctool = e.record.tools.find((x) => x.name === comments.tool && x.present);
      const cbound = ctool !== undefined && liveTool(ctool) && effectiveDisclosure(ctool) !== null && bindingInForce(e.system, ctool) !== null;
      const cargs = toolArgs(comments, profile.issue.commentsArgs(r.number, t));
      const cr = cbound && cargs.ok ? await pm.vendorRead(e, comments.tool, cargs.args, 'person') : null;
      const cp = cr !== null && cr.ok && cr.credential === read.credential ? readPayload(cr.result, e.name, e.system) : null;
      const list = cp !== null && cp.ok ? profile.issue.commentsOf(cp.payload, r.number, t) : null;
      const scrubbed = list === null || cr === null || !cr.ok ? list : (cr.scrub?.(list) ?? list);
      if (scrubbed === null) item.value['commentsRead'] = false;
      else item.value['comments'] = scrubbed;
    }
    const shown = render(item.ref, e.system, item);
    if (shown.title === '') {
      out.push(fail(r.ref, 'not_found', 'the tracker answered no title'));
      continue;
    }
    out.push({
      issue: { ref: r.ref, resolved: true, title: shown.title, chars: shown.text.length, trackerId: t.trackerId, source: e.name, system: e.system },
      text: shown.text,
      address: { trackerId: t.trackerId, source: e.name, system: e.system, ref: item.ref, asked: r.ref },
    });
  }
  if (fresh === undefined || !out.some((r) => r.address !== undefined)) return out;
  // The release check: T(u) and the query switch read again NOW, before any issue text enters the launch.
  const now = await fresh();
  const again = trackerSetOf(now, scope.projectId, await unitRepos(scope, members));
  return out.map((r) => {
    if (r.address === undefined) return r;
    const t = again.find((x) => x.trackerId === r.address!.trackerId);
    const e = t === undefined ? undefined : now.find((x) => x.id === t.sourceId);
    const was = entries.find((x) => x.id === t?.sourceId);
    const tool = e === undefined ? '' : (profileFor(e.system)?.tools.read.tool ?? '');
    const nt = e?.record.tools.find((x) => x.name === tool && x.present);
    // The same conditions the read was admitted under, read again: the link, the switch, the source's descriptor,
    // and the read tool saved as seen, switched on, reviewed and bound.
    const holds =
      t !== undefined &&
      e !== undefined &&
      was !== undefined &&
      agentMay(e.access, { enabled: e.enabled, queryable: true }, scope.projectId, 'query') &&
      pmDescriptorHash(configOf(e.record)) === pmDescriptorHash(configOf(was.record)) &&
      nt !== undefined &&
      liveTool(nt) &&
      effectiveDisclosure(nt) !== null &&
      bindingInForce(e.system, nt) !== null;
    if (holds) return r;
    return fail(r.issue.ref, 'not_linked', 'its tracker link, the source or its read tool changed while it was read, so it is not included');
  });
}

