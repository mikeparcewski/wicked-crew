/**
 * (crew#2105) The Azure DevOps connection a delivery may push with: the Azure DevOps source (`@azure-devops/mcp`, crew#2011
 * A2) started for the organization the origin names, holding a credential. Only its REFERENCE leaves here
 * (`keychain:wicked-mcp/<account>` or `env:<NAME>`, never a value): the deliver script's helper resolves it at the moment it
 * mints the auth header, as the GitHub arm reads `gh auth token` (ado-deliver-helper.ts `connectionSecret`).
 */

import { McpRegistryStore, type McpServerRecord } from '../mcp/registry-store.js';
import { platformSecretStore, secretIsSet } from '../mcp/secrets.js';
import { adoLaunchOrg } from '../knowledge/trackers/profiles/ado.js';
import { ADO_CONNECTION_REF, type AdoConnection, adoRepoOf } from './deliver-credentials.js';
import { deliverAdapterFor } from './deliver-adapters.js';
import type { ForgeHost } from './providers.js';

export type { AdoConnection };

/**
 * The connection for `org` among `servers`: an enabled entry that starts the Azure DevOps server for exactly that
 * organization (its own start arguments, `adoLaunchOrg`) and names its credential by a reference the helper resolves.
 * Several: the first by name, so the choice is stable.
 */
export function adoConnectionOf(servers: readonly McpServerRecord[], org: string): AdoConnection | null {
  const want = org.toLowerCase();
  const hits = servers
    .filter((s) => s.enabled && adoLaunchOrg(s) === want && typeof s.auth?.ref === 'string' && ADO_CONNECTION_REF.test(s.auth.ref))
    .sort((a, b) => a.name.localeCompare(b.name));
  const s = hits[0];
  return s === undefined ? null : { name: s.name, ref: s.auth!.ref };
}

/**
 * The connection a delivery to `originUrl` uses, when it is an Azure DevOps origin and the connection's credential is set
 * on this machine (presence only: the keychain entry's attributes, or the variable). `null` otherwise, and whenever the
 * sources cannot be read: the delivery then reads the daemon's environment, as before.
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
    const conn = adoConnectionOf((await read()).servers, ado.org);
    return conn !== null && (await isSet(conn.ref)) ? conn : null;
  } catch {
    return null;
  }
}
