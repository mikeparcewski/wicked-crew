// SPDX-License-Identifier: MIT
// (crew#2011, DES-2011 §4.2) How a resolved secret is shaped before it is sent, and how a scrub gets back the value it
// was made from. Its own module, with no imports but a type, so the Apps image (packages/apps-server, bundled from
// crew's source) shares it without pulling in the secret store.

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

const BASIC_USER = 'crew:';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * The stored value an `encode: 'basic-user'` value was made from, or `null` when `sent` is not one (it is not
 * canonical base64 of `crew:<something>`). Every scrub (`scrubSecrets`) takes this form out too, so an upstream that
 * DECODES the pair and echoes the value inside it is scrubbed on every path, with no caller holding the stored value.
 */
export function storedFormOf(sent: string): string | null {
  if (sent.length < 8 || !BASE64.test(sent)) return null;
  const decoded = Buffer.from(sent, 'base64');
  if (decoded.toString('base64') !== sent) return null;
  const text = decoded.toString('utf8');
  return text.startsWith(BASIC_USER) && text.length > BASIC_USER.length ? text.slice(BASIC_USER.length) : null;
}
