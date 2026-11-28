/**
 * A PM system's profile (crew#2011, DES-2011 §1.2): everything crew knows about one vendor's tracker, as plain data and
 * pure functions. No I/O, no credentials, no network: the gate (gate-pm.ts) owns those, and calls the profile.
 *
 * The gate enforces; a profile only names. Adding a system is adding a profile to `PROFILES` (./index.ts), with no
 * gate edit. Later parts of crew#2011 add the verb-to-tool map and error words (P2), publish (P3), and references
 * and PR links (P4) to this shape.
 */

import type { PmSystem } from '../../registry/entry.js';
import type { PmToolBinding } from '../binding-kit.js';

/**
 * How the vendor's server proves the tenant a call ran on:
 * - `origin`: the server's own host is the tenant (GitHub, GitLab);
 * - `arg`: a call argument the gate sets from the linked tracker (Jira's `cloudId`), trusted only on `vendorOrigins`;
 * - `launch`: fixed when the server starts (Azure DevOps' organization).
 */
export type PmTenantProof =
  | { proof: 'origin' | 'launch' }
  | {
      proof: 'arg';
      /** The argument that names the tenant. */
      arg: string;
      /** The vendor's own server origins (https), the only ones that run each call against the tenant crew set. */
      vendorOrigins: readonly string[];
    };

export interface PmProfile {
  system: PmSystem;
  /**
   * The profile's binding policy version: its tools are stored as `<system>/<tool>@<version>`. Bumped when a binding's
   * rules change, so a stored binding of an older version is no longer in force (it fails closed until a person saves
   * the source again).
   */
  version: number;
  tenant: PmTenantProof;
  /**
   * The tools an agent may call, by the MCP tool name the vendor's server lists: each argument binding and response
   * projector. A tool not named here is unavailable to agents.
   */
  bindings: readonly PmToolBinding[];
}
