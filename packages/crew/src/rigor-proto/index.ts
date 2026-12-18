/**
 * PROTOTYPE (branch proto/rigor-onecli, DRAFT, never merged): rigor profiles, ONE readiness resolver, checkpoint lead
 * handoff, advisory-vs-governed recording, requested-vs-actual evidence, compact gate view. Entirely behind
 * WICKED_PROTO_RIGOR=1: with the flag off nothing here registers and every default behaviour is unchanged.
 *
 * It reads the daemon's own services through `app.inject` (the real roster, run events, chats, gates, settings) and
 * keeps its own durable record in `<stateHome>/rigor-proto.json` (audit-derived design: the record is the source for
 * lead/profile/handoffs; the engine's receipts stay the source for evidence).
 */
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PLANNED_ROLES, PROFILES, autoEscalate, changeProfile, floorLevelOf, levelAtUnit, planReadiness, requirementsFor, seatsFromRoster, startRigor,
  type ActionableStop, type Consent, type Profile, type RigorPolicy, type RigorState, type Signals,
} from './policy.js';
import { buildReport, foldUnits, type EvEvent, type JobRecord } from './evidence.js';
import { buildPacket, type Packet } from './packet.js';

const V = '/api/v1';
export const protoRigorEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env['WICKED_PROTO_RIGOR'] === '1';

interface FileShape { jobs: Record<string, JobRecord>; prefaces: Record<string, { text: string; packet: string }>; savedConsent: Consent | null }

export class RigorProto {
  private data: FileShape;
  constructor(private readonly app: FastifyInstance, private readonly file: string, private readonly policyFile: string) {
    this.data = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as FileShape) : { jobs: {}, prefaces: {}, savedConsent: null };
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.file);
  }

  policy(): RigorPolicy {
    try { return existsSync(this.policyFile) ? (JSON.parse(readFileSync(this.policyFile, 'utf8')) as RigorPolicy) : { workflow: {}, org: {} }; } catch { return { workflow: {}, org: {} }; }
  }

  private async api<T = Record<string, unknown>>(method: 'GET' | 'POST', url: string, payload?: unknown): Promise<{ status: number; body: T }> {
    const res = await this.app.inject({ method, url: `${V}${url}`, ...(payload !== undefined ? { payload: payload as object } : {}), headers: { 'x-wicked-proto-rigor': '1' } });
    let body: unknown = null;
    try { body = JSON.parse(res.body); } catch { body = { raw: res.body.slice(0, 200) }; }
    return { status: res.statusCode, body: body as T };
  }

  async roster() {
    const r = await this.api<{ roster?: unknown[] }>('GET', '/roster');
    return seatsFromRoster(r.body.roster ?? []);
  }

  async consent(): Promise<Consent | null> {
    const s = await this.api<{ settings?: Record<string, unknown> }>('GET', '/settings');
    if (s.body.settings?.['standInReview'] === 'always') return { scope: 'always', by: 'the standInReview setting' };
    return this.data.savedConsent;
  }

  static workflowOf(jobId: string): string { return jobId.startsWith('app:') ? 'apps-turn' : 'chat'; }

  async job(jobId: string, workflow?: string): Promise<JobRecord> {
    let j = this.data.jobs[jobId];
    if (j === undefined) {
      const wf = workflow ?? RigorProto.workflowOf(jobId);
      const seats = await this.roster();
      const lead = seats.find((s) => s.usable)?.key ?? 'claude';
      const st = startRigor(this.policy(), wf, 'auto');
      j = { workflow: wf, profile: 'auto', lead, authored: [], consent: null, segments: st.segments, escalations: [], level: st.level, start: st.start, ceiling: st.ceiling, floorLevel: st.floorLevel, runs: [], handoffs: [], advisory: [], createdAt: Date.now(), setBy: 'default' };
      this.data.jobs[jobId] = j;
      this.save();
    }
    return j;
  }

  private stateOf(j: JobRecord): RigorState { return { profile: j.profile, start: j.start, ceiling: j.ceiling, floorLevel: j.floorLevel, level: j.level, segments: j.segments, escalations: j.escalations }; }
  private apply(j: JobRecord, s: RigorState): void { j.level = s.level; j.segments = s.segments; j.escalations = s.escalations; j.start = s.start; j.ceiling = s.ceiling; j.floorLevel = s.floorLevel; }

  leadFor(jobId: string): string | null { return this.data.jobs[jobId]?.lead ?? null; }

  async readiness(jobId: string, workflow?: string, leadOverride?: string, partiesOverride?: string[]) {
    const j = await this.job(jobId, workflow);
    const wf = workflow ?? j.workflow;
    const consent = j.consent ?? (await this.consent());
    return planReadiness({ workflow: wf, roster: await this.roster(), lead: leadOverride ?? j.lead, parties: partiesOverride ?? j.authored, profile: j.profile, level: j.level, consent, policy: this.policy() });
  }

  /** Called by the Apps routes before a launch. A stop is returned as the route's 409 body; null = go ahead. */
  async beforeLaunch(workflow: 'apps-turn' | 'apps-publish', jobId: string): Promise<{ stop: ActionableStop; readiness_line: string | null } | null> {
    const j = await this.job(jobId);
    if (workflow === 'apps-publish') {
      const s = autoEscalate(this.stateOf(j), { publishGate: true }, j.runs.length + 1);
      this.apply(j, s);
      this.save();
    }
    const r = await this.readiness(jobId, workflow);
    return r.state === 'blocked' && r.stop !== null ? { stop: r.stop, readiness_line: r.line } : null;
  }

  /** A launch happened: link the run to the job; the lead is an author from now on. */
  noteLaunch(jobId: string, workflow: string, runId: string): void {
    const j = this.data.jobs[jobId];
    if (j === undefined) return;
    j.runs.push({ runId, workflow, at: Date.now() });
    if (workflow === 'apps-turn' && !j.authored.includes(j.lead)) j.authored.push(j.lead);
    this.save();
  }

  async putProfile(jobId: string, profile: Profile, currentUnit: number, by: string) {
    const j = await this.job(jobId);
    const { state, effective_from_unit } = changeProfile(this.stateOf(j), this.policy(), j.workflow, profile, currentUnit, by);
    j.profile = profile; j.setBy = by; this.apply(j, state); this.save();
    return { profile, effective_from_unit, applied: 'later_units_only' as const, level: j.level, floor_level: j.floorLevel, segments: j.segments };
  }

  async signals(jobId: string, sig: Signals) {
    const j = await this.job(jobId);
    const before = j.level;
    this.apply(j, autoEscalate(this.stateOf(j), sig, j.runs.length + 1));
    this.save();
    return { profile: j.profile, from: before, to: j.level, escalations: j.escalations, ignored: sig.missingSeats !== undefined ? 'missingSeats is never a trigger' : undefined };
  }

  private async runState(runId: string): Promise<{ status: string | null; events: EvEvent[] }> {
    const r = await this.api<{ run?: { session?: { status?: string } } }>('GET', `/runs/${encodeURIComponent(runId)}`);
    const ev = await this.api<{ events?: EvEvent[] }>('GET', `/runs/${encodeURIComponent(runId)}/events?limit=5000`);
    return { status: r.body.run?.session?.status ?? null, events: ev.body.events ?? [] };
  }

  async checkpoints(jobId: string) {
    const j = await this.job(jobId);
    const out: Array<{ id: string; kind: string; unit: number; safe: boolean; why_not?: string }> = [];
    let inFlight: string | null = null;
    for (const r of j.runs) { const s = await this.runState(r.runId); if (s.status !== null && !['completed', 'failed', 'cancelled', 'rejected', 'refused'].includes(s.status)) inFlight = r.runId; }
    if (!jobId.startsWith('app:')) {
      const m = await this.api<{ messages?: Array<{ kind: string }> }>('GET', `/chats/${encodeURIComponent(jobId)}/messages`);
      const msgs = m.body.messages ?? [];
      const last = [...msgs].reverse().find((x) => x.kind === 'user' || x.kind === 'seat');
      const turnOpen = last !== undefined && last.kind === 'user';
      out.push({ id: `cp:turn:${msgs.length}`, kind: 'turn_boundary', unit: j.runs.length, safe: !turnOpen && inFlight === null, ...(turnOpen ? { why_not: 'a turn is in flight (the last message has no seat answer yet)' } : {}) });
    } else {
      out.push({ id: `cp:apps:${j.runs.length}`, kind: j.runs.length === 0 ? 'before_first_unit' : 'post_run', unit: j.runs.length, safe: inFlight === null, ...(inFlight !== null ? { why_not: `run ${inFlight} is still executing` } : {}) });
    }
    return out;
  }

  /** User-driven lead switch at a SAFE checkpoint. `authoredBy` is what the job record already knows (who authored). */
  async handoff(jobId: string, body: { to: string; at?: string }) {
    const j = await this.job(jobId);
    const cps = await this.checkpoints(jobId);
    const cp = body.at === undefined || body.at === 'next_safe' ? cps.find((c) => c.safe) : cps.find((c) => c.id === body.at);
    if (cp === undefined || !cp.safe) return { http: 409, body: { state: 'refused', refused: { code: 'not_a_safe_checkpoint', why: cp?.why_not ?? 'no safe checkpoint now' }, checkpoints: cps } };
    const roster = await this.roster();
    const to = roster.find((s) => s.key === body.to);
    if (to === undefined || !to.usable) return { http: 409, body: { state: 'refused', refused: { code: 'seat_not_ready', why: `${body.to} is not a signed-in seat on this daemon` } } };
    if (to.key === j.lead) return { http: 409, body: { state: 'refused', refused: { code: 'already_lead', why: `${body.to} already leads` } } };
    // the switch adds the old lead to the parties only when it authored work; the card warns against the ACTUAL planned role
    const partiesAfter = [...new Set([...j.authored])];
    const warn = await this.readiness(jobId, undefined, body.to, partiesAfter);
    const warning = warn.state === 'blocked' && warn.stop !== null ? { code: 'switch_leaves_nobody_independent', role: warn.stop.role, workflow: j.workflow, why: `${warn.stop.role} must be independent of the seats that wrote the work (${partiesAfter.join(', ') || 'none'}), and no other signed-in seat is left`, stop: warn.stop } : null;
    let packet: Packet | null = null;
    let newChat: string | null = null;
    const t0 = Date.now();
    if (!jobId.startsWith('app:')) {
      const m = await this.api<{ messages?: Array<{ kind: string; text?: string }> }>('GET', `/chats/${encodeURIComponent(jobId)}/messages`);
      const messages = (m.body.messages ?? []).filter((x) => (x.kind === 'user' || x.kind === 'seat') && typeof x.text === 'string').map((x) => ({ kind: x.kind === 'user' ? 'person' : 'seat', text: x.text as string }));
      packet = buildPacket({
        chatId: jobId, scopeStatement: `a ${j.workflow} conversation; read-only unless a run is launched`, messages, openItems: [], plan: '', workState: j.authored.length === 0 ? 'no authored work yet (read-only checkpoint)' : `authored by ${j.authored.join(', ')}`,
        gateHistory: [], rules: [], evidenceIndex: j.runs.map((r) => `${r.workflow} run ${r.runId}`), attachments: [],
        constraints: { profile: j.profile, level: j.level, parties: j.authored, barred_as_reviewers: j.authored, from: j.lead, to: body.to },
      });
      const opened = await this.api<{ chatId?: string }>('POST', '/chats', { primary: body.to, clis: [body.to], scopeKind: 'none' });
      newChat = opened.body.chatId ?? null;
      if (newChat !== null) { this.data.prefaces[newChat] = { text: packet.text, packet: packet.id }; }
    }
    const record = { at: Date.now(), from: j.lead, to: body.to, checkpoint: cp.id, authored_before: [...j.authored], new_chat: newChat, packet: packet === null ? null : { id: packet.id, bytes: packet.bytes, tokens_est: packet.tokens_est, fields: packet.fields }, build_ms: Date.now() - t0, warning: warning?.code ?? null };
    j.handoffs.push(record);
    j.lead = body.to;
    if (newChat !== null) { this.data.jobs[newChat] = { ...j, handoffs: [...j.handoffs], runs: [] }; }
    this.save();
    return { http: 200, body: { state: 'done', checkpoint: cp, lead: j.lead, new_chat: newChat, packet: record.packet, not_carried: packet?.not_carried ?? [], warning, parties: j.authored, lineage_recorded: true } };
  }

  /** First message of a handed-off chat: the packet is prepended once. */
  takePreface(chatId: string): { text: string; packet: string } | null {
    const p = this.data.prefaces[chatId];
    if (p === undefined) return null;
    delete this.data.prefaces[chatId];
    this.save();
    return p;
  }

  /** Advisory opinion: a side thread on another seat, recorded as advisory, never evidence. */
  async advisory(jobId: string, body: { seat: string; question: string }) {
    const j = await this.job(jobId);
    const opened = await this.api<{ chatId?: string }>('POST', '/chats', { primary: body.seat, clis: [body.seat], scopeKind: 'none' });
    const chatId = opened.body.chatId ?? null;
    if (chatId !== null) await this.api('POST', `/chats/${chatId}/messages`, { text: `[second opinion, not a review; you see only this question and cannot change anything]\n${body.question}` });
    const rec = { id: `adv_${randomUUID().slice(0, 8)}`, seat: body.seat, question: body.question.slice(0, 500), at: Date.now(), thread: chatId, kind: 'advisory' as const, counted: false as const };
    j.advisory.push(rec);
    this.save();
    return { advisory: rec };
  }

  async evidence(jobId: string) {
    const j = await this.job(jobId);
    const units = [];
    let offset = 0;
    for (const r of j.runs) {
      const s = await this.runState(r.runId);
      const folded = foldUnits(r.runId, s.events, j, (u) => levelAtUnit(this.stateOf(j), u), offset);
      units.push(...folded);
      offset += Math.max(0, ...folded.map((f) => f.unit - offset), 0);
    }
    const minimum = (PLANNED_ROLES[j.workflow] ?? []).flatMap((role) => { const f = requirementsFor(this.policy(), j.workflow, role); return f === null ? [] : [{ role, class: f.cls, source: f.source }]; });
    const r = await this.readiness(jobId);
    return buildReport(jobId, j, units, minimum, r.stop !== null ? [r.stop] : []);
  }

  /** The existing gate payload plus a compact block. consequential keeps the strong card. */
  async compactGate(runId: string) {
    const g = await this.api<Record<string, unknown>>('GET', `/runs/${encodeURIComponent(runId)}/gate`);
    if (g.status !== 200) return { http: g.status, body: g.body };
    const gate = g.body;
    const kind = String(gate['gateKind'] ?? '');
    const actions = Array.isArray(gate['actions']) ? (gate['actions'] as Array<Record<string, unknown>>) : [];
    const humanOnly = actions.some((a) => a['humanOnly'] === true);
    const consequential = humanOnly || ['deliver', 'consent', 'publish'].includes(kind) || /publish/.test(runId);
    const rec = String(gate['prompt'] ?? gate['summary'] ?? '').split('\n')[0]!.slice(0, 220);
    const ids = actions.map((a) => String(a['id'] ?? a['action'] ?? '')).filter(Boolean);
    return { http: 200, body: { ...gate, compact: { recommendation: rec, primary_action: ids[0] !== undefined ? { id: ids[0], label: ids[0] } : null, secondary: ids.slice(1).map((id) => ({ id, label: id })), consequential, confirm: consequential ? 'strong_card' : 'inline', details_ref: `GET /api/v1/rigor/jobs/${runId}/evidence` } } };
  }

  async discovery(q: { workflow?: string; job?: string }) {
    const seats = await this.roster();
    const wf = q.workflow ?? 'apps-turn';
    const jobId = q.job ?? `app:__plan__`;
    const lead = this.data.jobs[jobId]?.lead ?? seats.find((s) => s.usable)?.key ?? 'claude';
    const r = planReadiness({ workflow: wf, roster: seats, lead, parties: this.data.jobs[jobId]?.authored ?? [], profile: this.data.jobs[jobId]?.profile ?? 'auto', consent: await this.consent(), policy: this.policy() });
    const floor = r.roles.map((x) => ({ role: x.role, class: x.floor, source: x.floorSource })).filter((x) => x.class !== null);
    return {
      version: 1, prototype: true, profiles: Object.keys(PROFILES), default: 'auto',
      floor: { workflow: wf, level: floorLevelOf(this.policy(), wf), requires_independent_review: r.roles.some((x) => x.floor === 'independent'), roles: floor, explain: 'the minimum is the strictest of workflow and org policy; a profile, Auto and consent can only add to it or substitute within labelled_ok' },
      seats: { ready: seats.filter((s) => s.usable).map((s) => s.key), missing_for_plan: r.stop !== null ? [{ role: r.stop.role, need: r.stop.required_class }] : [], line: r.line },
      readiness: { state: r.state, stop: r.stop },
      handoff: { supported: true, modes: ['user'], failover: false, packet_budget_tokens: { soft: 6000, hard: 10000 } },
    };
  }
}

let instance: RigorProto | null = null;
export const getRigorProto = (): RigorProto | null => instance;

export function registerRigorProto(app: FastifyInstance, stateHome: string): RigorProto {
  const rp = new RigorProto(app, join(stateHome, 'rigor-proto.json'), join(stateHome, 'rigor-policy.json'));
  instance = rp;
  // The packet is the first-turn preface of a handed-off chat: prepended once, before validation.
  app.addHook('preValidation', async (req) => {
    if (req.method !== 'POST') return;
    const m = /^\/api\/v1\/chats\/([^/]+)\/messages$/.exec(req.url.split('?')[0]!);
    if (m === null) return;
    const body = req.body as { text?: unknown } | undefined;
    if (body === undefined || body === null || typeof body.text !== 'string') return;
    const pre = rp.takePreface(decodeURIComponent(m[1]!));
    if (pre !== null) body.text = `${pre.text}\n\nThe person now says:\n${body.text}`;
  });
  app.get(`${V}/rigor`, async (req) => rp.discovery(req.query as { workflow?: string; job?: string }));
  app.get(`${V}/rigor/readiness`, async (req) => { const q = req.query as { job?: string; workflow?: string }; return rp.readiness(q.job ?? 'app:__plan__', q.workflow); });
  app.get(`${V}/rigor/jobs/:id`, async (req) => { const { id } = req.params as { id: string }; return { job: id, ...(await rp.job(id)) }; });
  app.put(`${V}/rigor/jobs/:id/rigor`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as { profile?: string; current_unit?: number } | null;
    if (b === null || !b.profile || !(b.profile in PROFILES)) return reply.code(400).send({ error: 'profile must be auto|low|medium|high' });
    const j = await rp.job(id);
    return rp.putProfile(id, b.profile as Profile, typeof b.current_unit === 'number' ? b.current_unit : j.runs.length, 'operator');
  });
  app.post(`${V}/rigor/jobs/:id/signals`, async (req) => { const { id } = req.params as { id: string }; return rp.signals(id, (req.body ?? {}) as Signals); });
  app.get(`${V}/rigor/jobs/:id/checkpoints`, async (req) => { const { id } = req.params as { id: string }; return { checkpoints: await rp.checkpoints(id) }; });
  app.post(`${V}/rigor/jobs/:id/handoff`, async (req, reply) => { const { id } = req.params as { id: string }; const r = await rp.handoff(id, (req.body ?? {}) as { to: string; at?: string }); return reply.code(r.http).send(r.body); });
  app.get(`${V}/rigor/jobs/:id/evidence`, async (req) => { const { id } = req.params as { id: string }; return rp.evidence(id); });
  app.post(`${V}/rigor/jobs/:id/advisory`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as { seat?: string; question?: string } | null;
    if (!b?.seat || !b.question) return reply.code(400).send({ error: 'seat and question are required' });
    return rp.advisory(id, { seat: b.seat, question: b.question });
  });
  app.get(`${V}/rigor/gate/:runId`, async (req, reply) => { const { runId } = req.params as { runId: string }; const r = await rp.compactGate(runId); return reply.code(r.http).send(r.body); });
  app.put(`${V}/rigor/consent`, async (req) => { const b = (req.body ?? {}) as { scope?: 'job' | 'always' }; return { consent: { scope: b.scope ?? 'job', by: 'operator' } }; });
  return rp;
}
