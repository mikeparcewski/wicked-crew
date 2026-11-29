/**
 * A PM system's profile (crew#2011, DES-2011 §1.2): everything crew knows about one vendor's tracker, as plain data and
 * pure functions. No I/O, no credentials, no network: the gate (gate-pm.ts) owns those, and calls the profile. The
 * one exception is the picker's gate-mediated io (`picker`), a person's own reads of the profile's named tools.
 *
 * The gate enforces; a profile only names. Adding a system is adding a profile to `PROFILES` (./index.ts), with no
 * gate edit. Later parts of crew#2011 add publish (P3), and references and PR links (P4) to this shape.
 */

import type { PmSystem, TrackerStructure } from '../../registry/entry.js';
import type { PickerIo, PmErrorWords, PmToolBinding } from '../binding-kit.js';

/** What crew itself does on a tracker (an agent's calls go through `bindings`, by tool name). */
export type PmVerb = 'read' | 'search' | 'account' | 'comment' | 'transition' | 'transitions';

/**
 * The tool a verb calls, by name. `fixed` arguments are set last: a built argument object that names one of them
 * otherwise is refused.
 */
export interface ToolUse {
  tool: string;
  fixed?: Readonly<Record<string, unknown>>;
}

/**
 * The transitions list's tool. `via: 'op'` names an operation the vendor's server may list directly or only through
 * its read meta-tool (Atlassian's `executeRead`), with the tenant as its own argument; `call` (the default) calls the
 * tool by name. Only this verb has a `via`: the others are always called by name.
 */
export interface ListUse extends ToolUse {
  via?: 'call' | 'op';
}

/** The tracker a verb acts on: its tenant (Jira's cloudId, GitHub's host) and key (`PROJA`, `owner/repo`). */
export interface PmTrackerRef {
  tenant: string;
  key: string;
}

/** An issue as crew shows it, read from a projected item's value (vendor text: the caller keeps it inert). */
export interface PmIssueView {
  title: unknown;
  state: string | null;
  category: 'todo' | 'doing' | 'done' | null;
  body: unknown;
}

/** A transition a person asked for, as the tracker allows it now; or why it cannot be offered. */
export type PmTransitionPick =
  | { ok: true; to: string; category: 'todo' | 'doing' | 'done' | null; id: string }
  | { ok: false; status: number; code: string; error: string };

/** One tracker a source lists now: its tenant (and that tenant's label), key and label. */
export interface PickerRow {
  tenant: string;
  tenantLabel?: string;
  key: string;
  label: string;
}

type PickerFail = { ok: false; code: string; reason: string };

/** One page of the trackers a source lists now; `next` is the cursor of the page after it. */
export type PickerPage = { ok: true; rows: PickerRow[]; next: string | null } | PickerFail;

/** The direct live lookup a link needs: the tracker's label, or why it cannot be linked (with the route's status). */
export type PickerFound =
  | { ok: true; key: string; label: string; tenantLabel: string | null; siteHost?: string | null }
  | { ok: false; code: string; reason: string; status: number; cause?: string };

/**
 * How the vendor's server proves the tenant a call ran on:
 * - `origin`: the server's own host is the tenant (GitHub, GitLab);
 * - `arg`: a call argument the gate sets from the linked tracker (Jira's `cloudId`), trusted only on `vendorOrigins`;
 * - `launch`: fixed when the server starts (Azure DevOps' organization).
 */
export type PmTenantProof =
  | { proof: 'launch' }
  | {
      proof: 'origin';
      /** The one host every server of this system runs on (GitHub's `github.com`); absent: the entry URL's host. */
      host?: string;
    }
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
  /**
   * The tool each of crew's own verbs calls: read and search through their bindings above; account, comment and
   * transition as a person's own act; transitions (optional) lists the moves an issue has now.
   */
  tools: Readonly<Record<Exclude<PmVerb, 'transitions'>, ToolUse> & { transitions?: ListUse }>;
  issue: {
    /** The vendor's own name for issue `n` of tracker `t`: `PROJA-12`, `owner/repo#42`. */
    key(n: number, t: PmTrackerRef): string;
    /** The arguments `tools.read` takes for issue `n` (then bound by its binding). */
    readArgs(n: number, t: PmTrackerRef): Record<string, unknown>;
    /** The arguments `tools.search` takes for a person's search text (cleaned by the caller), at most 20 issues. */
    searchArgs(text: string, t: PmTrackerRef): Record<string, unknown>;
    view(value: Record<string, unknown>): PmIssueView;
  };
  actions: {
    commentArgs(n: number, t: PmTrackerRef, body: string): Record<string, unknown>;
    transitionArgs(n: number, t: PmTrackerRef, id: string): Record<string, unknown>;
    /** With `tools.transitions` (and only with it): the arguments that list issue `n`'s transitions now. */
    transitionsArgs?(n: number, t: PmTrackerRef): Record<string, unknown>;
    /**
     * The transition to `want`, from the list `tools.transitions` answered (`undefined`: the profile has none; `null`:
     * it could not be read). `issue` and `source` name them in a refusal.
     */
    pickTransition(want: string, listed: unknown, words: { issue: string; source: string }): PmTransitionPick;
  };
  /**
   * The tracker picker: a PERSON's own reads, never an agent's. Each flow gets the gate's {@link PickerIo} (no
   * credential, env, URL or client), which refuses a tool outside `tools`.
   */
  picker: {
    /** The only tools the picker's io calls (by name, or as an `op`); any other is refused before it is sent. */
    tools: readonly string[];
    /** Whether `key` names one tracker of this system (no wildcard, query or whole tenant). */
    validKey(key: string): boolean;
    /** One page of the trackers the source lists now. `cursor` is this profile's own (the route checks its shape). */
    list(io: PickerIo, q: string, cursor: Readonly<Record<string, unknown>>, onlyTenant: string | null): Promise<PickerPage>;
    lookup(io: PickerIo, tenant: string, key: string): Promise<PickerFound>;
    /** The tracker's value-free structure, best-effort: a part the source cannot answer is left empty. */
    structure(io: PickerIo, tenant: string, key: string): Promise<TrackerStructure>;
  };
  /** The vendor-specific advice an error answer may carry (the generic words are the gate's). */
  errors: PmErrorWords;
}
