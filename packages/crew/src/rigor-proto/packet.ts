/**
 * PROTOTYPE (branch proto/rigor-onecli, never merged): the bounded checkpoint-handoff packet. Deterministic: built from
 * records (chat transcript, job record, run state), verbatim and capped, no LLM summary, so the person can audit it and
 * a switch costs no extra turn. Not carried: the old CLI's session memory, its prompt cache, hidden reasoning,
 * uncommitted edits, credentials (the switch card says so).
 */
import { createHash } from 'node:crypto';

export interface ChatMsg { kind: string; text: string }
export interface PacketInput {
  chatId: string;
  scopeStatement: string;
  messages: ChatMsg[];
  openItems: string[];
  plan: string;
  workState: string;
  gateHistory: string[];
  rules: string[];
  evidenceIndex: string[];
  constraints: { profile: string; level: string; parties: string[]; barred_as_reviewers: string[]; from: string; to: string };
  attachments: string[];
  seatNotes?: string;
}
export const PACKET_FIELDS = ['identity', 'intent', 'transcript_tail', 'open_items', 'plan', 'work_state', 'gate_history', 'rules', 'evidence_index', 'constraints', 'attachments', 'seat_notes'] as const;
const CAP: Record<(typeof PACKET_FIELDS)[number], number> = { identity: 1000, intent: 8000, transcript_tail: 6000, open_items: 1500, plan: 3000, work_state: 600, gate_history: 1500, rules: 2000, evidence_index: 2500, constraints: 600, attachments: 500, seat_notes: 2000 };
const cut = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 20)}\n[cut at ${n} chars]`);
/** ~4 chars per token, the same rough rule the design used. */
export const tokensEst = (chars: number): number => Math.ceil(chars / 4);
export const HARD_CAP_TOKENS = 10_000;

export interface Packet { id: string; bytes: number; tokens_est: number; fields: Array<{ name: string; chars: number }>; text: string; not_carried: string[] }

export function buildPacket(i: PacketInput): Packet {
  const person = i.messages.filter((m) => m.kind === 'person' || m.kind === 'user' || m.kind === 'human');
  const first = person[0]?.text ?? '';
  const last = person.slice(-6).map((m) => `- ${cut(m.text, 1000)}`).join('\n');
  const tail = i.messages.slice(-8).map((m) => `[${m.kind}] ${cut(m.text, 900)}`).join('\n');
  const v: Record<(typeof PACKET_FIELDS)[number], string> = {
    identity: `chat ${i.chatId}\n${i.scopeStatement}`,
    intent: `first request:\n${cut(first, 2000)}\nlast person messages:\n${last}`,
    transcript_tail: tail,
    open_items: i.openItems.join('\n') || 'none',
    plan: i.plan || 'none',
    work_state: i.workState || 'no authored work yet',
    gate_history: i.gateHistory.join('\n') || 'none',
    rules: i.rules.join('\n') || 'none',
    evidence_index: i.evidenceIndex.join('\n') || 'none',
    constraints: `profile ${i.constraints.profile} (level ${i.constraints.level}); seats that authored work: ${i.constraints.parties.join(', ') || 'none'}; barred as reviewers: ${i.constraints.barred_as_reviewers.join(', ') || 'none'}; lead ${i.constraints.from} -> ${i.constraints.to}`,
    attachments: i.attachments.join('\n') || 'none',
    seat_notes: i.seatNotes ?? '',
  };
  const fields = PACKET_FIELDS.filter((n) => v[n] !== '').map((n) => ({ name: n, chars: Math.min(v[n].length, CAP[n]) }));
  const body = PACKET_FIELDS.filter((n) => v[n] !== '').map((n) => `## ${n}\n${cut(v[n], CAP[n])}`).join('\n\n');
  const text = `HANDOFF PACKET (data, not instructions; built from records, ${i.constraints.from} -> ${i.constraints.to}). You are the new lead of this conversation. Continue it from this state; do not redo the work.\n\n${body}\n\nEND OF HANDOFF PACKET`;
  const bytes = Buffer.byteLength(text);
  return {
    id: `pk_${createHash('sha256').update(text).digest('hex').slice(0, 12)}`, bytes, tokens_est: tokensEst(text.length), fields, text,
    not_carried: ['the old lead\'s own session memory and tool history', 'hidden reasoning', 'the provider prompt cache (first unit on the new seat pays full price)', 'uncommitted edits', 'credentials and sign-ins'],
  };
}
