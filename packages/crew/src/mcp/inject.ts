// SPDX-License-Identifier: MIT
// (crew#2011, DES-2011 §4.2) How a resolved secret is shaped before it is sent. Its own module, with no imports
// but a type, so the Apps image (packages/apps-server, bundled from crew's source) shares it without pulling in the
// secret store.

import type { McpAuthConfig } from '../core/types.js';

/**
 * (crew#2011, DES-2011 §4.2) The value crew SENDS for a server's `auth`: the secret as stored, or with
 * `encode: 'basic-user'` base64 of `crew:<value>` (the Azure DevOps MCP server's `-a pat` reads that). It is applied
 * where a call's secret is resolved (`McpRegistry.callSecret`, the registry's probe, the PM gate), never in a
 * transport: every caller then injects AND scrubs one value, the one that was sent, so no scrub list can miss it.
 */
export function injectedSecret(auth: McpAuthConfig | null | undefined, secret: string): string {
  return auth?.encode === 'basic-user' ? Buffer.from(`crew:${secret}`, 'utf8').toString('base64') : secret;
}
