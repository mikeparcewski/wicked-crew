/**
 * Which Apps a conversation built (weekly review; JOURNEY.md): a durable, per-person association between a chat and the app
 * slug (and the app-turn run ids) it made, written when the person starts a Build App turn from that chat (or by an explicit
 * human call), so History can reopen the App with no local UI storage. Listed across the WHOLE lineage of the chat (the chat,
 * its ancestors and the chats that continue it), so a model switch that opened a new chat still finds the App.
 *
 *  - Human only, scoped to the person: no model, seat or plugin writes it, and one person never sees another's.
 *  - One chat can hold several apps. Bounded: {@link MAX_APPS} apps per chat, {@link MAX_RUNS} runs per app (the oldest dropped),
 *    {@link MAX_CHATS} chats per person (the oldest chat dropped).
 *  - A new optional file `daemon-conversation-apps.json`: nothing to migrate. A damaged file turns it off with its cause.
 */

import { existsSync, readFileSync } from 'node:fs';

import { writeJsonDurable } from './store.js';

export const CONVERSATION_APPS_FILENAME = 'daemon-conversation-apps.json';
export const MAX_APPS = 50;
export const MAX_RUNS = 20;
export const MAX_CHATS = 200;

interface AppEntry {
  app: string;
  firstAt: number;
  runs: Array<{ runId: string; at: number }>;
}
interface ChatEntry {
  chat: string;
  at: number;
  apps: AppEntry[];
}
interface AppsFile {
  version: 1;
  people: Record<string, ChatEntry[]>;
}

export interface ConversationAppRow {
  app: string;
  firstAt: number;
  runs: Array<{ runId: string; at: number }>;
}

export class ConversationApps {
  private state: AppsFile = { version: 1, people: {} };

  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!existsSync(file)) return;
    let parsed: AppsFile;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8')) as AppsFile;
    } catch (err) {
      throw new Error(`${file} could not be read as a conversation-apps file (${err instanceof Error ? err.message : 'unreadable'}); reopening an app from a conversation is off until it is fixed or removed`);
    }
    if (parsed.version !== 1 || typeof parsed.people !== 'object' || parsed.people === null) throw new Error(`${file} is not a conversation-apps file this daemon can read`);
    this.state = parsed;
  }

  /** `person`'s chat built `app` (optionally in turn `run`). Idempotent per (chat, app, run). */
  record(person: string, chat: string, app: string, run?: string): void {
    const at = this.now();
    const before = structuredClone(this.state);
    const chats = (this.state.people[person] ??= []);
    let c = chats.find((x) => x.chat === chat);
    if (c === undefined) {
      c = { chat, at, apps: [] };
      chats.push(c);
      while (chats.length > MAX_CHATS) chats.shift();
    }
    let a = c.apps.find((x) => x.app === app);
    if (a === undefined) {
      a = { app, firstAt: at, runs: [] };
      c.apps.push(a);
      while (c.apps.length > MAX_APPS) c.apps.shift();
    }
    if (run !== undefined && !a.runs.some((r) => r.runId === run)) {
      a.runs.push({ runId: run, at });
      while (a.runs.length > MAX_RUNS) a.runs.shift();
    }
    try {
      writeJsonDurable(this.file, this.state);
    } catch (err) {
      this.state = before; // the file was not written: neither is the in-memory record
      throw err;
    }
  }

  /** The chat `person` associated with turn `run` (the newest such record), or `null`. */
  chatOfRun(person: string, run: string): string | null {
    let best: { chat: string; at: number } | null = null;
    for (const c of this.state.people[person] ?? []) {
      for (const a of c.apps) for (const r of a.runs) if (r.runId === run && (best === null || r.at >= best.at)) best = { chat: c.chat, at: r.at };
    }
    return best?.chat ?? null;
  }

  /** Every app `person` associated with ANY of `chats` (a lineage), newest first, runs merged. */
  list(person: string, chats: ReadonlySet<string>): ConversationAppRow[] {
    const merged = new Map<string, ConversationAppRow>();
    for (const c of this.state.people[person] ?? []) {
      if (!chats.has(c.chat)) continue;
      for (const a of c.apps) {
        const m = merged.get(a.app) ?? { app: a.app, firstAt: a.firstAt, runs: [] };
        m.firstAt = Math.min(m.firstAt, a.firstAt);
        for (const r of a.runs) if (!m.runs.some((x) => x.runId === r.runId)) m.runs.push({ ...r });
        merged.set(a.app, m);
      }
    }
    return [...merged.values()].map((m) => ({ ...m, runs: m.runs.sort((x, y) => y.at - x.at) })).sort((x, y) => Math.max(0, ...y.runs.map((r) => r.at), y.firstAt) - Math.max(0, ...x.runs.map((r) => r.at), x.firstAt));
  }
}
