/**
 * A PM system's profile (crew#2011, DES-2011 §1.2): everything crew knows about one vendor's tracker, as plain data and
 * pure functions. No I/O, no credentials, no network: the gate (gate-pm.ts) owns those, and calls the profile. The
 * one exception is the picker's gate-mediated io (`picker`), a person's own reads of the profile's named tools.
 *
 * The gate enforces; a profile only names. Adding a system is adding a profile to `PROFILES` (./index.ts), with no
 * gate edit, and a system that publishes adds `publish` (crew#2011 P3), with no product-publish edit; one whose issues a
 * PR names adds `link` (P4), with no deliver-text edit.
 */

import type { PmSystem, TrackerStructure } from '../../registry/entry.js';
import type { PickerIo, PmErrorWords, PmToolBinding } from '../binding-kit.js';

/** What crew itself does on a tracker (an agent's calls go through `bindings`, by tool name). */
export type PmVerb = 'read' | 'comments' | 'search' | 'account' | 'comment' | 'transition' | 'transitions';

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
 * - `origin`: the server's own host is the tenant (GitHub);
 * - `arg`: a call argument the gate sets from the linked tracker (Jira's `cloudId`), trusted only on `vendorOrigins`;
 * - `launch`: fixed when the server starts (Azure DevOps' organization, GitLab's host), read from the entry's own start
 *   arguments.
 */
export type PmTenantProof =
  | {
      proof: 'launch';
      /**
       * (crew#2011 A2) The tenant the entry's server is started for, read from its execution descriptor (an `mcp-stdio`
       * entry's command and arguments), lower-cased; `null` when it names none crew can read (it then proves none).
       */
      of(config: { kind: string; command?: string | null; args?: readonly string[] | null }): string | null;
    }
  | {
      proof: 'origin';
      /** The one host every server of this system runs on (GitHub's `github.com`). */
      host: string;
    }
  | {
      proof: 'arg';
      /** The argument that names the tenant. */
      arg: string;
      /** The vendor's own server origins (https), the only ones that run each call against the tenant crew set. */
      vendorOrigins: readonly string[];
    };

/**
 * How a PR names this system's issues (crew#2011 P4, DES-2011 §3.3, §6 IDENTITY REUSE): read by the deliver text, which
 * writes the run's addressed issues (its `addresses` record) into the PR title and body. The closing verbs are the
 * forge's, never a profile's. Absent: the system's refs are written nowhere beyond the intent's own words.
 */
export interface PmLink {
  /**
   * How an intent names an issue: by a project key (`KEY-N`: Jira) or by a path (`owner/repo#N`: GitHub). Every key-family
   * system reads the same `KEY-N`, so two of them never link one key to one project (409 `tracker_key_ambiguous`), and
   * a launch reads a key across all of them (two = `ambiguous`).
   */
  family: 'key' | 'path';
  /** Whether a recorded ref is this system's issue as the deliver text may write it (`PROJA-12`, `owner/repo#12`). */
  isRef(ref: string): boolean;
  /** Lead the PR title (and so the commit subject) with the ref: Jira links a pull request whose title names its key. */
  titleKey: boolean;
  /** The body line naming the refs the PR tracks (Jira's `Tracks: PROJA-1 (Jira)`), or `null` for none. */
  trackLine: ((refs: readonly string[]) => string) | null;
  /** A bare `#N` the launch resolved through the run repo's tracker is written as that recorded ref (GitHub). */
  bareAs: boolean;
}

/** A publish target as a person names it: one tracker key on one tenant, through the source named (`null`: any). */
export interface PublishSel {
  source: string | null;
  key: string;
  tenant: string;
}

/** The tracker a publication goes to, as the gate's tracker set holds it. */
export interface PublishTracker extends PmTrackerRef {
  /** The host link time confirmed (Jira's site), or `null`. */
  siteHost: string | null;
}

/** One plan item as publish sends it (the wire's `PublishItem`). */
export interface PublishDraft {
  key: string;
  kind: 'epic' | 'feature' | 'story';
  title: string;
  /** The body as approved; a profile may hold a placeholder for the parent in it (GitHub's `{{parent}}`). */
  body: string;
  parentKey: string | null;
  issueType?: string;
}

/** A created issue as the profile's bound read shows it (vendor text: compared, never shown). */
export interface PublishRead {
  title: string;
  body: string;
  url: string | null;
  type: string | null;
  parent: string | null;
}

/** An issue's name in a publication: a number (GitHub `#12`) or a key (Jira `PROJA-12`), per `PmPublish.ref`. */
export type PublishRef = number | string;

/**
 * How a profile publishes a composed plan (crew#372, crew#1901; DES-2011 §10 P3): everything about the vendor that
 * product publish needs. Publish keeps the card, the hash a person confirms, the journal, the slot, the admission
 * re-read before each create and the read-back's freshness; the profile names the target, its text rules, the create
 * and how an answer and a read are taken. Pure: no I/O (the calls are publish's, through the gate).
 */
export interface PmPublish {
  /** How an issue is named, and so which field the journal keeps it in (`number` or `ref`). */
  ref: 'number' | 'key';
  /** Whether a card, a publication and a listed target name the system. GitHub's (the first publish target) do not. */
  named: boolean;
  words: {
    /** `GitHub`, `Jira`. */
    vendor: string;
    /** `GitHub repository`, `Jira project`. */
    noun: string;
    /** How a person names a target, for a request that names none crew reads. */
    hint: string;
    /** How a person names an issue of `sel` when resolving one: `its number`, `its key (PROJA-12)`. */
    refHint(sel: PublishSel): string;
    /** The parts of an issue a resolve compares: `title or body`. */
    fields: string;
  };
  target: {
    /**
     * `owner/repo` or `<source>:owner/repo`; `KEY@<cloudId>` or `<source>:KEY@<cloudId>`; `null` when it is not one.
     * Publish asks the profiles in the registry's order and takes the first that reads `raw`, so no two publishers'
     * target forms may overlap.
     */
    parse(raw: string): PublishSel | null;
    /** The one string the target is named by: on the wire, in a card and in a publication's id. */
    name(key: string, tenant: string): string;
    /** Whether a tracker of this system can be a publish target at all (GitHub: one on github.com). */
    reaches(t: PmTrackerRef): boolean;
    /** Whether a tracker is the target a person named. */
    matches(t: PmTrackerRef, sel: PublishSel): boolean;
    /** What a listed target carries beside its name and source. */
    listed(t: PublishTracker): Record<string, unknown>;
  };
  text: {
    /** A checklist line's prefix. */
    box: string;
    /** The end of "… has an invisible character (U+…) that …". */
    invisible: string;
    /** Why a title would not read back as written, or `null`, beyond an invisible character (publish checks that first). */
    title(t: string): string | null;
    /** Why a line of text would not, beyond an invisible character, or `null`: the words after the item's key. */
    line(t: string): string | null;
    /** An item's body: its lines, its parent (by item key) and its footer; `null` when it is too long to publish. */
    body(lines: readonly string[], runId: string, key: string, parentKey: string | null): string | null;
  };
  write: {
    /** The create tool, a person's governed write (never bound for agents). */
    tool: string;
    /**
     * The argument names the saved create takes, from its stored input schema (a server drops a name it does not
     * know), or what it lacks. `w: null`: the profile's names are fixed. A non-null `w` is part of the hash a person
     * confirms, and its `schemaHash` must still be the saved tool's when each item is sent.
     */
    shape(tool: { inputSchema: Record<string, unknown> | null; schemaHash: string | null }, needParent: boolean): { ok: true; w: (Readonly<Record<string, unknown>> & { schemaHash: string | null }) | null } | { ok: false; missing: string[] };
    /** Whether the bound read must be saved and on before a card is offered (the create is proven by reading it). */
    needsRead: boolean;
    /** The create's arguments for one item, under its parent's issue. */
    args(t: PublishTracker, it: PublishDraft, parent: PublishRef | null, w: Readonly<Record<string, unknown>> | null): Record<string, unknown>;
    /** The new issue an answer names, or why crew cannot take it as this tracker's (crew's own words). */
    created(result: Record<string, unknown>, who: string, t: PublishTracker): { ok: true; ref: PublishRef; url: string | null } | { ok: false; why: string };
    /** Read the answered issue back, and see it is THIS item, before it is journaled as created (needs `needsRead`). */
    prove: boolean;
  };
  /** The issue type each level of the plan is created as, read from the tracker now (Jira). Absent: no types. */
  types?: {
    /** An operation on the tracker's tenant (the gate's person read). */
    tool: string;
    args(t: PublishTracker): Record<string, unknown>;
    /** The types an answer lists, or `null` for a shape crew does not know. */
    of(payload: unknown): unknown[] | null;
    pick(types: unknown[], kind: PublishDraft['kind']): string | null;
    /** Why a level has no type. */
    missing(kind: PublishDraft['kind'], key: string): string;
  };
  /** Who the account answer says posts: shown on the card, and the principal the hash pins. */
  identity(payload: unknown): { identity: string; principal: string } | null;
  /**
   * What a card carries beside the common fields: the site it names (Jira's). Publish sets the card's `system` itself,
   * for a `named` profile, and takes nothing else from here. (crew#1999) A profile that names a site builds every issue
   * page from the tracker alone (`readBack.url(t, ref, null)`), so a publication's pages are addressed on its site.
   */
  card(t: PublishTracker): { site?: string };
  read: {
    /** The issue number `tools.read` takes for `ref`, or `null` when `ref` is not an issue of `t`. */
    number(ref: PublishRef, t: PmTrackerRef): number | null;
    /** A projected issue's value as publish compares it, or `null` when it is not the issue `ref`. */
    view(v: Record<string, unknown>, ref: PublishRef): PublishRead | null;
    /** `#12`, `PROJA-12`. */
    show(ref: PublishRef): string;
  };
  readBack: {
    /** What a read-back of `it` (under `parent`) is judged against: a memo key, never sent. */
    expect(it: PublishDraft, parent: PublishRef | null): string;
    /** Whether an issue reads back as approved. */
    judge(read: PublishRead, it: PublishDraft, parent: PublishRef | null): boolean;
    /** Whether an issue is THIS item (a create's proof; a person's resolve). */
    isItem(read: PublishRead, runId: string, it: PublishDraft, parent: PublishRef | null): boolean;
    /** The issue's address, as crew shows it. */
    url(t: PublishTracker | null, ref: PublishRef, read: PublishRead | null): string | null;
  };
}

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
   * transition as a person's own act; transitions (optional) lists the moves an issue has now. (crew#2011 A2) `comments`
   * (optional) reads an issue's comments when the read does not carry them (Azure DevOps), through a bound tool;
   * `account` (optional): a system whose server names no signed-in account offers no governed write (no card names who
   * would post it).
   */
  tools: Readonly<Record<Exclude<PmVerb, 'transitions' | 'comments' | 'account'>, ToolUse> & { account?: ToolUse; comments?: ToolUse; transitions?: ListUse }>;
  /**
   * (DES-MCP-OAUTH) The OAuth scopes a browser sign-in asks for: exactly what `bindings`, `tools` and `publish` call
   * (and staying signed in). A system whose server has no sign-in names none.
   */
  oauthScopes?: readonly string[];
  issue: {
    /** The vendor's own name for issue `n` of tracker `t`: `PROJA-12`, `owner/repo#42`. */
    key(n: number, t: PmTrackerRef): string;
    /** The arguments `tools.read` takes for issue `n` (then bound by its binding). */
    readArgs(n: number, t: PmTrackerRef): Record<string, unknown>;
    /** With `tools.comments` (and only with it): the arguments that read issue `n`'s comments (then bound). */
    commentsArgs?(n: number, t: PmTrackerRef): Record<string, unknown>;
    /** With `tools.comments`: issue `n`'s comments as an answer lists them (vendor text), or `null` for a shape crew does not know. */
    commentsOf?(payload: unknown, n: number, t: PmTrackerRef): Array<{ author: string | null; created: string | null; body: string | null }> | null;
    /** The arguments `tools.search` takes for a person's search text (cleaned by the caller), at most 20 issues. */
    searchArgs(text: string, t: PmTrackerRef): Record<string, unknown>;
    /**
     * (crew#2108) `true` when `tools.search` is no keyword search, so the person's words are also matched here: the issue
     * picker still searches with the words (`searchArgs(text, t)`), also lists with no text (`searchArgs('', t)`, which may
     * ask for more than 20), and answers the search's hits first, all of them in its order, then the listed issues not
     * among them whose title or body holds every word, or whose number one names (`#12`), up to 20.
     */
    wordsMatchedHere?: true;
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
  /** How crew publishes a composed plan here; absent: the system is no publish target. */
  publish?: PmPublish;
  /** How a PR names this system's issues (crew#2011 P4); absent: none is written. */
  link?: PmLink;
  /** The vendor-specific advice an error answer may carry (the generic words are the gate's). */
  errors: PmErrorWords;
}
