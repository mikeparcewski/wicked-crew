import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { writeJsonDurable } from '../apps/actions/store.js';
import { textHash } from '../apps/check.js';
import type { Packet } from './chat-handoff-packet.js';

export const CHAT_LEAD_CHANGES_FILENAME = 'daemon-chat-lead-changes.json';

export interface LeadAssignment {
  seat: string;
  model: string | null;
  modelSource: 'unknown' | 'explicit_pin';
}

export interface LeadChange {
  id: string;
  event: 'chat.lead.changed';
  conversationId: string;
  from: Omit<LeadAssignment, 'seat'> & { seat: string | null };
  to: LeadAssignment;
  checkpoint: string;
  packetSha256: string;
  packetBytes: number;
  partiesAfter: string[];
  seatsRemainingIndependent: string[];
  runId?: string;
  turnId?: string;
}

interface ChangeEntry {
  owner: string;
  instance: string;
  change: LeadChange;
  packet: string;
}

export class ChatLeadChanges {
  private entries: ChangeEntry[] = [];

  constructor(private readonly file: string) {
    try {
      const state = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; entries?: ChangeEntry[] };
      if (state.version !== 1 || !Array.isArray(state.entries)) throw new Error('invalid lead-change state');
      this.entries = state.entries;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(entries: ChangeEntry[]): void {
    writeJsonDurable(this.file, { version: 1, entries });
    this.entries = entries;
  }

  list(owner: string, conversation: string, instance: string): LeadChange[] {
    return this.entries.filter((entry) => entry.owner === owner && entry.instance === instance && entry.change.conversationId === conversation)
      .map((entry) => structuredClone(entry.change));
  }

  latest(owner: string, conversation: string, instance: string): ChangeEntry | undefined {
    return this.entries.filter((entry) => entry.owner === owner && entry.instance === instance && entry.change.conversationId === conversation).at(-1);
  }

  append(owner: string, instance: string, change: Omit<LeadChange, 'id' | 'event' | 'packetSha256' | 'packetBytes'>, packet: Packet): LeadChange {
    const recorded: LeadChange = { ...change, id: randomUUID(), event: 'chat.lead.changed', packetSha256: textHash(packet.text), packetBytes: packet.bytes };
    this.save([...this.entries, { owner, instance, change: recorded, packet: packet.text }]);
    return recorded;
  }

  launched(id: string, runId: string, turnId: string): void {
    this.save(this.entries.map((entry) => entry.change.id === id ? { ...entry, change: { ...entry.change, runId, turnId } } : entry));
  }
}
