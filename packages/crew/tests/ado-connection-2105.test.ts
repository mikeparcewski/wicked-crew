// crew#2105 — an Azure DevOps delivery uses the credential the Azure DevOps connection already holds for the origin's
// organization (its reference only), and falls back to the daemon environment.

import { describe, expect, it } from 'vitest';
import { adoConnectionsOf, adoDeliverConnection } from '../src/core/ado-connection.js';
import { adoCredentials, deliverCredentialsProbe } from '../src/core/deliver-credentials.js';
import { deliverGateInstructions } from '../src/core/deliver.js';
import type { McpServerRecord } from '../src/mcp/registry-store.js';

const stamp = '2026-12-07T00:00:00.000Z';

/**
 * An Azure DevOps source as the product saves it: started as `npx -y @azure-devops/mcp@2.11.1 <org> -a pat …`
 * (knowledge/trackers/profiles/ado.ts header) with the auth the `POST /mcp/servers` route answers back
 * (tests/mcp-auth-encode-2011.test.ts: `{ ref: 'keychain:wicked-mcp/ado', env: 'PERSONAL_ACCESS_TOKEN', encode: 'basic-user' }`).
 */
function adoSource(name: string, org: string, over: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: `id-${name}`,
    name,
    kind: 'mcp-stdio',
    command: 'npx',
    args: ['-y', '@azure-devops/mcp@2.11.1', org, '-a', 'pat', '-d', 'core', 'work-items', 'search'],
    url: null,
    auth: { ref: `keychain:wicked-mcp/${name}`, env: 'PERSONAL_ACCESS_TOKEN', encode: 'basic-user' },
    pm: { system: 'ado' },
    enabled: true,
    health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null },
    registeredAt: stamp,
    updatedAt: stamp,
    tools: [],
    ...over,
  } as McpServerRecord;
}

const ORIGIN = 'https://dev.azure.com/Contoso/proj/_git/repo';

describe('crew#2105 the Azure DevOps connection for an organization', () => {
  it('are the enabled sources started with a PAT for that organization (any letter case), by reference, by name', () => {
    const servers = [adoSource('zeta', 'contoso'), adoSource('fabrikam', 'fabrikam'), adoSource('alpha', 'Contoso')];
    expect(adoConnectionsOf(servers, 'Contoso')).toEqual([
      { name: 'alpha', ref: 'keychain:wicked-mcp/alpha', org: 'contoso' },
      { name: 'zeta', ref: 'keychain:wicked-mcp/zeta', org: 'contoso' },
    ]);
    expect(adoConnectionsOf(servers, 'fabrikam')).toEqual([{ name: 'fabrikam', ref: 'keychain:wicked-mcp/fabrikam', org: 'fabrikam' }]);
    expect(adoConnectionsOf(servers, 'other')).toEqual([]);
  });

  it('never a disabled source, another program, another auth kind, or a reference the helper cannot read', () => {
    const none = (over: Partial<McpServerRecord>) => expect(adoConnectionsOf([adoSource('a', 'contoso', over)], 'contoso'), JSON.stringify(over)).toEqual([]);
    none({ enabled: false });
    none({ command: 'node', args: ['other.js', 'contoso'] });
    none({ auth: null });
    none({ auth: { ref: 'gh-cli:alice', env: 'T' } });
    // A variable of the daemon's environment: the script could not keep it from its other children.
    none({ auth: { ref: 'env:ADO_PAT', env: 'T' } });
    // Not PAT auth: what the entry holds is not a PAT the helper can send.
    none({ args: ['-y', '@azure-devops/mcp@2.11.1', 'contoso', '-a', 'azcli'] });
    none({ args: ['-y', '@azure-devops/mcp@2.11.1', 'contoso'] });
    for (const pat of [['--authentication', 'pat'], ['-a=pat'], ['--authentication=pat']]) {
      expect(adoConnectionsOf([adoSource('a', 'contoso', { args: ['-y', '@azure-devops/mcp@2.11.1', 'contoso', ...pat] })], 'contoso')).toHaveLength(1);
    }
  });

  it('a delivery reads it only for an Azure DevOps origin, and only when its credential is set here (presence only)', async () => {
    const read = async () => ({ servers: [adoSource('ado', 'contoso')] });
    const asked: string[] = [];
    const isSet = async (ref: string) => (asked.push(ref), true);
    expect(await adoDeliverConnection(ORIGIN, [], read, isSet)).toEqual({ name: 'ado', ref: 'keychain:wicked-mcp/ado', org: 'contoso' });
    expect(asked).toEqual(['keychain:wicked-mcp/ado']);
    expect(await adoDeliverConnection('https://github.com/o/r', [], read, isSet)).toBeNull();
    expect(asked).toHaveLength(1);
    expect(await adoDeliverConnection(ORIGIN, [], read, async () => false)).toBeNull();
    // The first by name holds nothing here, the second does: the second is used.
    const two = async () => ({ servers: [adoSource('zeta', 'contoso'), adoSource('alpha', 'contoso')] });
    expect(await adoDeliverConnection(ORIGIN, [], two, async (ref) => ref.endsWith('/zeta'))).toEqual({ name: 'zeta', ref: 'keychain:wicked-mcp/zeta', org: 'contoso' });
    expect(
      await adoDeliverConnection(ORIGIN, [], async () => {
        throw new Error('corrupt');
      }, isSet),
    ).toBeNull();
  });

  it('configured through the connection with nothing in the environment; the card names the connection', async () => {
    const conn = { name: 'ado', ref: 'keychain:wicked-mcp/ado', org: 'contoso' };
    expect(adoCredentials({}, conn)).toMatchObject({ provider: 'azure_devops', status: 'configured', source: 'pat', missing: [] });
    expect((await deliverCredentialsProbe(ORIGIN, {}, async () => [], null, [], undefined, conn))?.status).toBe('configured');
    expect((await deliverCredentialsProbe(ORIGIN, {}, async () => [], null, [], undefined, null))?.status).toBe('missing');
    const card = deliverGateInstructions({ originUrl: ORIGIN, credentials: adoCredentials({}, conn) });
    expect(card).toContain('the Azure DevOps connection ado');
    expect(card).not.toContain('not configured');
  });

  it('missing: the words point at the connection first, the environment as the fallback', () => {
    const m = adoCredentials({});
    expect(m).toMatchObject({ status: 'missing', missing: ['CREW_ADO_TENANT_ID', 'CREW_ADO_CLIENT_ID', 'CREW_ADO_CLIENT_SECRET', 'AZURE_DEVOPS_EXT_PAT'] });
    expect(m.message).toContain('Connect Azure DevOps for the organization under Data sources');
  });
});
