/**
 * (crew#2105) The Azure DevOps connection a delivery may push with: the Azure DevOps source (`@azure-devops/mcp`, crew#2011
 * A2) started with a personal access token for the organization the origin names, holding it in the OS secret store. Only
 * its REFERENCE leaves here (`keychain:wicked-mcp/<account>`, never a value): the deliver script's helper resolves it at the
 * moment it mints the auth header, as the GitHub arm reads `gh auth token` (ado-deliver-helper.ts `connectionSecret`).
 */

import { McpRegistryStore, type McpServerRecord } from '../mcp/registry-store.js';
import { platformSecretStore, secretIsSet } from '../mcp/secrets.js';
import { adoLaunchOrg } from '../knowledge/trackers/profiles/ado.js';
import { ADO_CONNECTION_REF, type AdoConnection, adoRepoOf } from './deliver-credentials.js';
import { deliverAdapterFor } from './deliver-adapters.js';
import type { ForgeHost } from './providers.js';

export type { AdoConnection };

/**
 * The server's own start options name personal-access-token auth (`-a pat`, `--authentication pat`, or the `=` forms): the
 * only kind whose stored credential is a PAT the helper can send as `Basic`. Any other kind (`azcli`, `env`, `interactive`)
 * holds something else, or nothing.
 */
function startsWithPat(args: readonly string[] | null | undefined): boolean {
  const a = Array.isArray(args) ? args : [];
  return a.some((x, i) => ((x === '-a' || x === '--authentication') && a[i + 1] === 'pat') || x === '-a=pat' || x === '--authentication=pat');
}

/**
 * The connections for `org` among `servers`, first by name so the choice is stable: enabled entries that start the Azure
 * DevOps server for exactly that organization (its own start arguments, `adoLaunchOrg`) with PAT auth, and name their
 * credential by a reference the helper resolves.
 */
export function adoConnectionsOf(servers: readonly McpServerRecord[], org: string): AdoConnection[] {
  const want = org.toLowerCase();
  return servers
    .filter((s) => s.enabled && adoLaunchOrg(s) === want && startsWithPat(s.args) && typeof s.auth?.ref === 'string' && ADO_CONNECTION_REF.test(s.auth.ref))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({ name: s.name, ref: s.auth!.ref, org: want }));
}

/**
 * The connection a delivery to `originUrl` uses, when it is an Azure DevOps origin: the first for its organization whose
 * credential is set on this machine (the store's own `has()`: on macOS the entry's attributes, on Linux `secret-tool
 * lookup`, which reads the value and keeps it in that call; nothing of it leaves this module). `null` otherwise, and whenever
 * the sources cannot be read: the delivery then reads the daemon's environment, as before.
 */
export async function adoDeliverConnection(
  originUrl: string | null | undefined,
  forgeHosts: readonly ForgeHost[] | null,
  read: () => Promise<{ servers: McpServerRecord[] }> = () => new McpRegistryStore().read(),
  isSet: (ref: string) => Promise<boolean> = (ref) => secretIsSet(ref, platformSecretStore()),
): Promise<AdoConnection | null> {
  if (deliverAdapterFor(originUrl, forgeHosts ?? [])?.adapter.provider !== 'azure_devops') return null;
  const ado = adoRepoOf(originUrl);
  if (ado === null) return null;
  try {
    for (const conn of adoConnectionsOf((await read()).servers, ado.org)) if (await isSet(conn.ref)) return conn;
    return null;
  } catch {
    return null;
  }
}
