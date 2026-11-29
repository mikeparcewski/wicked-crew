/**
 * crew#2011 (DES-2011 §0, §3.1, §3.2): the ONE place a provider's two halves are declared.
 *
 * A provider has a **code** half (the deliver adapter a repository's pull or merge requests go through), a **pm** half
 * (the tracker profile a project links), or both. A repository resolves its code half from its origin's host: the
 * built-in host table answers first, then the hosts the operator declared in the `forgeHosts` setting (a self-hosted
 * forge is never guessed from a URL's shape). A host neither names keeps today's behaviour: gh is tried, and its
 * "not a known GitHub host" refusal is the push-only verdict (deliver.ts). Push-only is not a provider; it is what a
 * repository with no code half gets.
 *
 * Pure: no I/O, no credentials. The table is frozen module data with no per-tenant state.
 */

// Function-only imports (no module-evaluation use), so the cycles with deliver.ts and deliver-credentials.ts are inert.
import { originRemoteHost } from './deliver.js';
import { isAdoHost } from './deliver-credentials.js';
import type { PmSystem } from '../knowledge/registry/entry.js';
import type { ForgeHost } from 'wicked-crew-api-types';

/** The deliver adapters crew has. Each one is a code half (`core/deliver-adapters.ts`). */
export type CodeAdapterId = 'github' | 'ado' | 'gitlab';

export type ProviderId = 'github' | 'ado' | 'gitlab' | 'bitbucket' | 'jira';

export interface Provider {
  id: ProviderId;
  /** The deliver adapter, or `null`: no code half, so a repository on it is delivered push-only. */
  code: CodeAdapterId | null;
  /** The tracker system a project links, or `null`. */
  pm: PmSystem | null;
  /** The hosts that name this provider with no declaration (lowercase). `*.` matches any subdomain. */
  hosts: readonly string[];
  /** Whether an operator can declare a host of their own as this provider (`forgeHosts`). Only a provider with a code
   *  half can be declared: a declared host routes a delivery, and a provider without an adapter has none to route. */
  selfHosted: boolean;
}

const frozen = (rows: Provider[]): readonly Provider[] => Object.freeze(rows.map((r) => Object.freeze({ ...r, hosts: Object.freeze([...r.hosts]) })));

/** DES-2011 §0. GitLab's code half is its merge-request adapter through `glab api` (crew#2011 C2): gitlab.com is built
 *  in and a self-managed host is declared. Bitbucket's lands with C3; until then a repository there is delivered
 *  push-only, exactly as before this table existed. */
export const PROVIDERS: readonly Provider[] = frozen([
  { id: 'github', code: 'github', pm: 'github', hosts: ['github.com', 'ssh.github.com'], selfHosted: true },
  { id: 'ado', code: 'ado', pm: 'ado', hosts: ['dev.azure.com', 'ssh.dev.azure.com', 'visualstudio.com', '*.visualstudio.com'], selfHosted: false },
  { id: 'gitlab', code: 'gitlab', pm: 'gitlab', hosts: ['gitlab.com'], selfHosted: true },
  { id: 'bitbucket', code: null, pm: null, hosts: ['bitbucket.org'], selfHosted: false },
  { id: 'jira', code: null, pm: 'jira', hosts: [], selfHosted: false },
]);

/** One operator-declared host (api-types `SystemSettings.forgeHosts`): a lowercase host name, no scheme or port. */
export type { ForgeHost };
/** The kinds a `forgeHosts` entry may name: the providers an operator can declare a host of. */
export type ForgeHostKind = ForgeHost['kind'];

/** The most entries `forgeHosts` holds (a list an operator writes by hand, never a crawl). */
export const FORGE_HOSTS_MAX = 32;

export function declarableKinds(): string[] {
  return PROVIDERS.filter((p) => p.selfHosted && p.code !== null).map((p) => p.id);
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function hostMatches(pattern: string, host: string): boolean {
  return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern;
}

/** The built-in provider a host names, or `null`. */
export function builtInProviderOf(host: string): Provider | null {
  const h = host.toLowerCase();
  // ADO keeps its own matcher (`isAdoHost`), so the table and the ADO URL parser can never disagree.
  if (isAdoHost(h)) return PROVIDERS.find((p) => p.id === 'ado') ?? null;
  return PROVIDERS.find((p) => p.hosts.some((pat) => hostMatches(pat, h))) ?? null;
}

/**
 * The `forgeHosts` value as given → the list, or the reason it is refused. ONE validator: `PUT /settings` answers its
 * reason as a 400 and the settings.json loader drops a value it refuses (a hand-edited file must not enable what the API
 * refuses). A host is a lowercase DNS name (no scheme, port, path or userinfo; it is what the origin URL's host reads
 * as); a built-in host cannot be re-declared; a host is declared once; the kind must be one with an adapter.
 */
export function forgeHostsFrom(raw: unknown): { ok: true; value: ForgeHost[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'forgeHosts must be an array of {host, kind}' };
  if (raw.length > FORGE_HOSTS_MAX) return { ok: false, error: `forgeHosts holds at most ${FORGE_HOSTS_MAX} hosts` };
  const kinds = declarableKinds();
  const seen = new Set<string>();
  const out: ForgeHost[] = [];
  for (const [i, entry] of raw.entries()) {
    const e = entry as { host?: unknown; kind?: unknown } | null;
    if (e === null || typeof e !== 'object' || Array.isArray(e)) return { ok: false, error: `forgeHosts[${i}] must be an object {host, kind}` };
    const extra = Object.keys(e).filter((k) => k !== 'host' && k !== 'kind');
    if (extra.length > 0) return { ok: false, error: `forgeHosts[${i}] has unknown field(s): ${extra.join(', ')}` };
    const host = typeof e.host === 'string' ? e.host.trim().toLowerCase() : '';
    if (host === '' || host.length > 253 || !host.split('.').every((l) => HOST_LABEL.test(l))) {
      return { ok: false, error: `forgeHosts[${i}].host must be a host name (letters, digits, hyphens and dots; no scheme, port or path)` };
    }
    if (typeof e.kind !== 'string' || !kinds.includes(e.kind)) {
      return { ok: false, error: `forgeHosts[${i}].kind must be one of: ${kinds.join(', ')} (a provider crew can deliver to on a host of your own)` };
    }
    const builtIn = builtInProviderOf(host);
    if (builtIn !== null) return { ok: false, error: `forgeHosts[${i}].host ${host} is built in (${builtIn.id}) and cannot be declared` };
    if (seen.has(host)) return { ok: false, error: `forgeHosts[${i}].host ${host} is declared twice` };
    seen.add(host);
    out.push({ host, kind: e.kind as ForgeHostKind });
  }
  return { ok: true, value: out };
}

/** The code half a repository's origin resolves to. `declared` = the host came from `forgeHosts`. */
export interface CodeHalf {
  adapter: CodeAdapterId;
  provider: ProviderId;
  host: string;
  declared: boolean;
}

/**
 * crew#2032: the origin's host when the declared forge hosts are UNKNOWN (`forgeHosts === null`: settings.json could not
 * be read or parsed, or held a `forgeHosts` value the validator refuses) and the built-in table does not name that host,
 * so whether it is a declared forge cannot be told. A delivery there refuses ("settings unreadable, declared hosts
 * unknown") rather than compose as undeclared. `null` = nothing to refuse: the hosts are known, the host is built in, or
 * the origin names no host (a local path, an unread origin).
 */
export function unknownForgeHostOf(originUrl: string | null | undefined, forgeHosts: readonly ForgeHost[] | null): string | null {
  if (forgeHosts !== null) return null;
  const host = originRemoteHost((originUrl ?? '').trim());
  return host !== null && builtInProviderOf(host) === null ? host : null;
}

/**
 * The code half of `originUrl`: the built-in host table first, then `forgeHosts`; `null` = no code half (a local path,
 * an unread origin, a host neither names, or a provider whose adapter has not landed). Run at launch for the card and
 * the credential preflight; the script re-checks the origin's host before staging (DES-2011 §3.2).
 */
export function codeHalfOf(originUrl: string | null | undefined, forgeHosts: readonly ForgeHost[] = []): CodeHalf | null {
  const host = originRemoteHost((originUrl ?? '').trim());
  if (host === null) return null;
  const builtIn = builtInProviderOf(host);
  if (builtIn !== null) return builtIn.code === null ? null : { adapter: builtIn.code, provider: builtIn.id, host, declared: false };
  const decl = forgeHosts.find((f) => f.host === host);
  if (decl === undefined) return null;
  const p = PROVIDERS.find((x) => x.id === decl.kind && x.selfHosted && x.code !== null);
  return p === undefined || p.code === null ? null : { adapter: p.code, provider: p.id, host, declared: true };
}
