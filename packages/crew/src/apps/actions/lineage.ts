/**
 * Conversation lineage (weekly review, W-PR8; JOURNEY.md section 17): which chat continues which. A model switch that opens a
 * new chat is linked by the PERSON to the chat it continues; the oldest chat is the lineage ROOT, and the root is the
 * conversation id a staged write is scoped by, so staging the same write from the continuing chat answers the same stage and key.
 *
 *  - Links are kept PER PERSON (`links[person][chat] = parent`): one person cannot move another's scope.
 *  - A chat with no link is its own root: every existing chat id (and every existing stage key) is unchanged.
 *  - One parent per chat (the same link again is a no-op), no cycle, at most {@link MAX_DEPTH} deep, ids validated.
 * Durable in `daemon-conversation-lineage.json` (the same atomic write as the other apps state files); a damaged file turns
 * lineage off with its cause, never silently empty.
 */

import { existsSync, readFileSync } from 'node:fs';

import { AppWriteError } from './write-path.js';
import { writeJsonDurable } from './store.js';

export const CONVERSATION_LINEAGE_FILENAME = 'daemon-conversation-lineage.json';
export const CONVERSATION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const MAX_DEPTH = 64;

interface LineageFile {
  version: 1;
  links: Record<string, Record<string, string>>;
}

export class ConversationLineage {
  private state: LineageFile;

  constructor(readonly file: string) {
    this.state = { version: 1, links: {} };
    if (!existsSync(file)) return;
    let parsed: LineageFile;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8')) as LineageFile;
    } catch (err) {
      throw new Error(`${file} could not be read as a conversation lineage (${err instanceof Error ? err.message : 'unreadable'}); lineage is off until it is fixed or removed`);
    }
    if (parsed.version !== 1 || typeof parsed.links !== 'object' || parsed.links === null) throw new Error(`${file} is not a conversation lineage this daemon can read`);
    this.state = parsed;
  }

  /** The root of `chat` for `person`: itself when it continues nothing. A walk past {@link MAX_DEPTH} stops there. */
  rootOf(person: string, chat: string): string {
    return this.chain(person, chat)[0]!;
  }

  /** root ... chat, as `person` linked them. */
  chain(person: string, chat: string): string[] {
    const mine = Object.hasOwn(this.state.links, person) ? this.state.links[person]! : {};
    const out = [chat];
    for (let i = 0; i < MAX_DEPTH; i++) {
      const parent = Object.hasOwn(mine, out[0]!) ? mine[out[0]!] : undefined;
      if (parent === undefined || out.includes(parent)) break;
      out.unshift(parent);
    }
    return out;
  }

  /** Every chat of the lineage `chat` belongs to, as `person` linked them: the root, every chat that continues it, and `chat` itself. */
  membersOf(person: string, chat: string): Set<string> {
    const root = this.rootOf(person, chat);
    const members = new Set<string>([root, chat]);
    for (const c of Object.keys(Object.hasOwn(this.state.links, person) ? this.state.links[person]! : {})) if (this.rootOf(person, c) === root) members.add(c);
    return members;
  }

  /** The number of chats on the longest chain that hangs under `chat` (itself included), as `person` linked them. */
  height(person: string, chat: string): number {
    const mine = Object.hasOwn(this.state.links, person) ? this.state.links[person]! : {};
    const kids = new Map<string, string[]>();
    for (const [c, p] of Object.entries(mine)) kids.set(p, [...(kids.get(p) ?? []), c]);
    const walk = (c: string, seen: Set<string>): number => (seen.has(c) ? 0 : 1 + Math.max(0, ...(kids.get(c) ?? []).map((k) => walk(k, new Set([...seen, c])))));
    return walk(chat, new Set());
  }

  /**
   * `chat` continues `parent`, as `person` says. Idempotent; refuses a second parent, a cycle, a bad id, a joined chain too deep (the
   * parent's chain PLUS everything already hanging under `chat`), and a chat that already staged writes under its own id
   * (`ownsStages`): linking it under another would give the same write a second stage and key.
   */
  link(person: string, chat: string, parent: string, opts: { ownsStages?: (chat: string) => boolean } = {}): void {
    for (const id of [chat, parent]) if (!CONVERSATION_ID_RE.test(id)) throw new AppWriteError(400, 'bad_conversation', 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -');
    if (chat === parent) throw new AppWriteError(409, 'lineage_cycle', 'a conversation cannot continue itself');
    const mine = (this.state.links[person] ??= {});
    if (Object.hasOwn(mine, chat)) {
      if (mine[chat] === parent) return;
      throw new AppWriteError(409, 'lineage_has_parent', `${chat} already continues ${mine[chat]}; a conversation has one parent`);
    }
    if (this.chain(person, parent).includes(chat)) throw new AppWriteError(409, 'lineage_cycle', `${parent} already continues ${chat}: that would be a loop`);
    if (this.chain(person, parent).length + this.height(person, chat) > MAX_DEPTH) throw new AppWriteError(409, 'lineage_too_deep', `a lineage is at most ${MAX_DEPTH} conversations`);
    if (opts.ownsStages?.(chat) === true) throw new AppWriteError(409, 'lineage_scope_has_stages', `${chat} already staged writes under its own id; linking it under ${parent} would give the same write a second stage and key. Nothing was linked.`);
    mine[chat] = parent;
    try {
      writeJsonDurable(this.file, this.state);
    } catch (err) {
      delete mine[chat];
      throw err;
    }
  }
}
