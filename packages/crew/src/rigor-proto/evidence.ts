/**
 * PROTOTYPE (branch proto/rigor-onecli, never merged): the requested-versus-actual evidence report. A READ-ONLY fold of
 * run events (the engine's own receipts) and the job's rigor record; nothing is stored separately. Advisory opinions are
 * listed apart and NEVER appear in `actual.units` (they bind to no tree).
 */
import type { AssuranceClass, EvidenceClass, Level, RoleId, Segment, Escalation, ActionableStop, FloorSource, Profile } from './policy.js';

export interface EvEvent { type: string; ord?: number; ts?: number; [k: string]: unknown }
export interface JobRecord {
  workflow: string;
  profile: Profile;
  lead: string;
  /** every seat that authored (or co-authored) work in this job: barred from E3 on it */
  authored: string[];
  consent: { scope: 'job' | 'always'; by: string; at: number } | null;
  segments: Segment[];
  escalations: Escalation[];
  level: Level;
  start: Level;
  ceiling: Level;
  floorLevel: Level;
  runs: Array<{ runId: string; workflow: string; at: number; /** highest unit ordinal the run reached (set when folded): job-wide unit numbers are cumulative */ units?: number }>;
  handoffs: Array<Record<string, unknown>>;
  advisory: Array<{ id: string; seat: string; question: string; at: number; thread: string | null; kind: 'advisory'; counted: false }>;
  createdAt: number;
  setBy: string;
  /** self/machine records a client POSTed (E0/E1 only; the service refuses to store anything that claims more) */
  publishAttempts?: Array<{ at: number; outcome: 'refused'; code: string; stop: ActionableStop }>;
  records?: Array<{ at: number; class: 'E0' | 'E1'; role: string; seat: string; what: string; seconds: number | null; fresh_tokens: number | null }>;
}

export interface UnitActual {
  run: string;
  unit: number;
  role: string;
  /** the seat that ACTUALLY answered (from the answered assessor record); the planned one is `planned_seat` */
  seat: string;
  planned_seat: string;
  substituted: boolean;
  cli: string;
  model: null;
  model_unknown_reason: string;
  seconds: number | null;
  /** ALL attempts summed (every cliUsage row; a unit cancelled before its cliUsage falls back to its last usageProgress and says so) */
  tokens: { fresh: number; cache_read: number; out: number; attempts: number; partial: boolean } | null;
  /** `unverified` = the seat was distributed but no ANSWERED real governing record proves it judged: never counted. */
  evidence: EvidenceClass | 'unverified';
  record: 'governing';
  counted_as_independent: boolean;
  /** why independence is or is not claimed */
  proof: string;
  verdict: string | null;
  level: Level;
}

const roleOf = (description: unknown): string => String(description ?? '').split(' \u2014 ')[0]!.trim().toLowerCase();
interface AssessorRow { role: string; seat: string; filled: string; state: string; ord: number }

export function foldUnits(runId: string, ev: readonly EvEvent[], job: JobRecord, levelAt: (unit: number) => Level, unitOffset: number): UnitActual[] {
  type Acc = Partial<UnitActual> & { tStart?: number; tEnd?: number; assessors: AssessorRow[]; usage: Array<{ i: number; r: number; w: number; attempt: number }>; progress: Map<number, { i: number; w: number }>; denied?: boolean; gateSeen?: boolean };
  const by = new Map<number, Acc>();
  const u = (o: number): Acc => { let x = by.get(o); if (x === undefined) { x = { assessors: [], usage: [], progress: new Map() }; by.set(o, x); } return x; };
  for (const e of ev) {
    const o = typeof e.ord === 'number' ? e.ord : null;
    if (o === null) continue;
    if (e.type === 'unitPlanned') u(o).role = roleOf(e['description']);
    else if (e.type === 'unitDistributed') { u(o).seat = String(e['cli']); }
    else if (e.type === 'unitExecuting') u(o).tStart = u(o).tStart ?? Number(e.ts);
    else if (e.type === 'unitDone') u(o).tEnd = Number(e.ts);
    else if (e.type === 'unitDenied') { u(o).tEnd = Number(e.ts); u(o).denied = true; }
    else if (e.type === 'cliUsage') u(o).usage.push({ i: Number(e['inputTokens'] ?? 0), r: Number(e['cacheReadTokens'] ?? 0), w: Number(e['outputTokens'] ?? 0), attempt: Number(e['attempt'] ?? 0) });
    else if (e.type === 'usageProgress') { const at = Number(e['attempt'] ?? 0); const prev = u(o).progress.get(at); const i = Number(e['inputTokens'] ?? 0); if (prev === undefined || i >= prev.i) u(o).progress.set(at, { i, w: Number(e['outputTokens'] ?? 0) }); }
    else if (e.type === 'gateEvaluated') {
      const x = u(o);
      x.gateSeen = true;
      const a = e['assurance'] as { roles?: Array<{ role: string; seat: string; filled: string; state: string }> } | undefined;
      // the LATEST gate evaluation of the unit speaks for it (a retry's verdict is never read against an earlier attempt's assessors)
      x.assessors = [];
      delete x.verdict;
      for (const r of a?.roles ?? []) x.assessors.push({ role: r.role, seat: r.seat, filled: r.filled, state: r.state, ord: o });
      const v = e['agentVerdict'];
      if (typeof v === 'string') x.verdict = v;
    }
  }
  const out: UnitActual[] = [];
  for (const [o, x] of [...by.entries()].sort((a, b) => a[0] - b[0])) {
    if (x.role === undefined || x.seat === undefined) continue;
    const isTool = x.seat === 'wicked-crew';
    const builder = x.role === 'build';
    const unit = unitOffset + o;
    let evidence: UnitActual['evidence'];
    let counted = false;
    let proof: string;
    let actualSeat = x.seat;
    const answered = x.assessors.filter((r) => r.state === 'answered');
    const baseOf = (k: string): string => k.split('~')[0]!;
    const classify = (rec: AssessorRow): { evidence: UnitActual['evidence']; counted: boolean; proof: string } => {
      if (rec.filled === 'stand_in') return { evidence: 'E2', counted: false, proof: `a labelled stand-in (${rec.seat}) answered the ${rec.role}: never independent` };
      if (rec.filled !== 'real') return { evidence: 'unverified', counted: false, proof: `record filled=${rec.filled}` };
      if (job.authored.includes(baseOf(rec.seat))) return { evidence: 'E1', counted: false, proof: `${rec.seat} authored work in this job: its ${rec.role} is self, never counted` };
      return { evidence: 'E3', counted: true, proof: `answered real ${rec.role} record by ${rec.seat}, who did not author work in this job` };
    };
    if (isTool) { evidence = 'E0'; proof = 'machine check'; }
    else if (builder) { evidence = 'E1'; proof = 'the builder: authored this work (self)'; }
    else {
      // INDEPENDENCE needs PROOF: an ANSWERED, REAL (not stand-in) assessor record on THIS unit. Distribution alone proves nothing
      // (the unit may have been denied, cancelled, or never answered), and the seat that answered may differ from the planned one.
      const own = answered.find((r) => r.role === 'evaluator' || r.role === 'qe');
      if (own === undefined) { evidence = 'unverified'; proof = x.denied === true ? 'the unit was denied before an answered record' : x.gateSeen === true ? 'the gate holds no answered record for this unit' : 'no verdict recorded (running, cancelled before the verdict, or no assurance block)'; }
      else { const c = classify(own); evidence = c.evidence; counted = c.counted; proof = c.proof; actualSeat = own.seat; }
    }
    // per attempt: the final cliUsage where an attempt has it, else that attempt's last usageProgress (a cancelled retry still counts)
    const attempts = new Set<number>([...x.usage.map((r) => r.attempt), ...x.progress.keys()]);
    let tokens: UnitActual['tokens'] = null;
    if (attempts.size > 0) {
      let fresh = 0, cacheRead = 0, outTok = 0, partial = false;
      for (const at of attempts) {
        const finals = x.usage.filter((r) => r.attempt === at);
        if (finals.length > 0) for (const r of finals) { fresh += r.i - r.r + r.w; cacheRead += r.r; outTok += r.w; }
        else { const pr = x.progress.get(at)!; fresh += pr.i + pr.w; outTok += pr.w; partial = true; }
      }
      tokens = { fresh, cache_read: cacheRead, out: outTok, attempts: attempts.size, partial };
    }
    out.push({
      run: runId, unit, role: x.role, seat: actualSeat, planned_seat: x.seat, substituted: actualSeat !== x.seat, cli: actualSeat, model: null,
      model_unknown_reason: 'not recorded by the engine (cliUsage carries no model or effort)',
      seconds: x.tStart !== undefined && x.tEnd !== undefined ? Math.round((x.tEnd - x.tStart) / 1000) : null,
      tokens, evidence, record: 'governing', counted_as_independent: counted, proof, verdict: x.verdict ?? null, level: levelAt(unit),
    });
    // the OTHER answered assessors of this unit's gate (e.g. the judge of the build, a stand-in judge of the review) are governing records too
    for (const rec of answered) {
      if (!isTool && !builder && (rec.role === 'evaluator' || rec.role === 'qe') && rec.seat === actualSeat) continue;
      if (!builder && rec.role === 'judge' && evidence !== 'unverified' && rec.seat === actualSeat && (answered.find((r) => r.role === 'evaluator' || r.role === 'qe') === undefined)) continue;
      const c = classify(rec);
      out.push({ run: runId, unit, role: rec.role, seat: rec.seat, planned_seat: rec.seat, substituted: false, cli: rec.seat, model: null, model_unknown_reason: 'not recorded by the engine', seconds: null, tokens: null, evidence: c.evidence, record: 'governing', counted_as_independent: c.counted, proof: c.proof, verdict: null, level: levelAt(unit) });
    }
  }
  return out;
}

export interface EvidenceReport {
  job: string;
  prototype: true;
  requested: { profile: Profile; start: Level; ceiling: Level; set_by: string; set_at: number; segments: Segment[] };
  minimum: Array<{ role: RoleId; class: AssuranceClass; source: FloorSource; workflow?: string }>;
  consent: JobRecord['consent'];
  actual: { units: UnitActual[]; parties: string[]; lead: string };
  advisory: JobRecord['advisory'];
  handoffs: JobRecord['handoffs'];
  escalations: Escalation[];
  missing: ActionableStop[];
  /** optional rigor Auto wanted but could not seat (the minimum was kept): recorded, not a failure */
  omitted: Array<{ role: string; wanted: string; kept: string; why: string; workflow?: string }>;
  /** `build_only` until a publish run exists: this report must not imply a publish passed */
  scope: 'build_only' | 'build_and_publish';
  publish: { state: 'none' | 'refused' | 'launched'; attempts: NonNullable<JobRecord['publishAttempts']>; readiness_stop: ActionableStop | null };
  budget: { seconds: number; fresh_tokens: number; cache_read_tokens: number; units: number; attempts: number };
  /** the floor held: nothing below the minimum was COUNTED as meeting it (an unproven or self review is listed, never counted) */
  floor_held: boolean;
  /** per role the minimum requires independent: is there a counted independent unit yet? false = the requirement is UNMET (shown as missing, never faked) */
  required_met: Record<string, boolean>;
  /** requirements the RECEIPTS do not meet (distinct from a missing available seat): role + why */
  unmet_evidence: Array<{ role: string; why: string }>;
  counts: { counted_as_independent: number; self: number; unverified: number; stand_in: number; machine: number };
}

export function buildReport(jobId: string, job: JobRecord, units: UnitActual[], minimum: EvidenceReport['minimum'], missing: ActionableStop[], publishStop: ActionableStop | null = null, omitted: Array<{ role: string; wanted: string; kept: string; why: string; workflow?: string }> = []): EvidenceReport {
  const launched = job.runs.some((r) => r.workflow === 'apps-publish');
  const attempts = job.publishAttempts ?? [];
  const independentNeeded = new Set(minimum.filter((m) => m.class === 'independent').map((m) => m.role));
  const roleKey = (r: string): RoleId | null => (r === 'review' ? 'reviewer' : r === 'judge' ? 'judge' : r === 'qe' ? 'qe' : null);
  const requiredMet: Record<string, boolean> = {};
  for (const role of independentNeeded) requiredMet[role] = units.some((x) => roleKey(x.role) === role && x.counted_as_independent);
  // the floor holds when no unit that is not provably independent was counted as independent (by construction counted === proven)
  const floorHeld = units.every((x) => !x.counted_as_independent || x.evidence === 'E3');
  return {
    job: jobId, prototype: true,
    requested: { profile: job.profile, start: job.start, ceiling: job.ceiling, set_by: job.setBy, set_at: job.createdAt, segments: job.segments },
    minimum, consent: job.consent,
    actual: { units, parties: job.authored, lead: job.lead },
    advisory: job.advisory, handoffs: job.handoffs, escalations: job.escalations, missing: [...missing, ...(publishStop !== null && !launched ? [publishStop] : [])],
    omitted,
    scope: launched ? 'build_and_publish' : 'build_only', publish: { state: launched ? 'launched' : attempts.length > 0 ? 'refused' : 'none', attempts, readiness_stop: publishStop },
    budget: { seconds: units.reduce((a, x) => a + (x.seconds ?? 0), 0), fresh_tokens: units.reduce((a, x) => a + (x.tokens?.fresh ?? 0), 0), cache_read_tokens: units.reduce((a, x) => a + (x.tokens?.cache_read ?? 0), 0), units: units.length, attempts: units.reduce((a, x) => a + (x.tokens?.attempts ?? 0), 0) },
    floor_held: floorHeld, required_met: requiredMet,
    unmet_evidence: Object.entries(requiredMet).filter(([, met]) => !met).map(([role]) => ({ role, why: units.some((x) => roleKey(x.role) === role) ? 'a unit ran but no answered real independent record proves it' : 'no unit has run for this role yet' })),
    counts: { counted_as_independent: units.filter((x) => x.counted_as_independent).length, self: units.filter((x) => x.evidence === 'E1').length, unverified: units.filter((x) => x.evidence === 'unverified').length, stand_in: units.filter((x) => x.evidence === 'E2').length, machine: units.filter((x) => x.evidence === 'E0').length },
  };
}
