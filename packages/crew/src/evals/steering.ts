/**
 * S5 steering firing, folded from the steering evals the daemon already runs (core `governanceEvals`, stored by
 * crew's eval-store). No second mechanism: the latest stored run's per-sample results become cases. The built-in
 * dev-behaviors corpus is synthetic by nature; an imported `evals:<name>` corpus is the operator's own (real).
 */

import type { EvalRunDetail } from '../core/types.js';
import { scrub } from './capture.js';
import { isModelLabelled } from './score.js';
import type { EvalCase, SteeringDetail, SteeringSample } from './types.js';

const EVAL_CASE = 'steering:eval:';

export function steeringCasesFrom(detail: EvalRunDetail | null): EvalCase[] {
  if (detail === null) return [];
  const real = detail.corpus !== null;
  return detail.results.map((r) => ({
    id: `${EVAL_CASE}${detail.id}:${r.sample.id}`,
    suite: 'steering' as const,
    source: real ? ('real' as const) : ('synthetic' as const),
    project: null,
    inputKey: `steering:${r.sample.steering_type}:${r.sample.id}`,
    input: { sample: r.sample.id, steering_type: r.sample.steering_type, corpus: detail.corpus ?? 'built-in', evalRun: detail.id, description: clean(r.sample.description, 160) },
    observed: { label: r.fired.length > 0 ? 'block' : 'allow', by: 'replay' as const },
    expected: {
      label: r.expected === 'deny' ? 'block' : 'allow',
      by: real ? ('operator' as const) : ('fixture' as const),
      why: `a ${r.sample.kind} sample`,
    },
  }));
}

/** Operator-written corpus text reaches the saved report and the Tool step's output: one line, no control characters,
 *  no home paths, capped (capture's `scrub`). */
function clean(text: string, max: number): string {
  return scrub(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '), max);
}

function sampleOf(c: EvalCase): SteeringSample {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  if (c.id.startsWith(EVAL_CASE)) {
    const description = str(c.input['description']);
    return {
      id: clean(str(c.input['sample']) ?? c.id, 120),
      steeringType: clean(str(c.input['steering_type']) ?? 'unknown', 60),
      description: description === null ? null : clean(description, 160),
      origin: 'eval',
    };
  }
  // A captured live governance decision (or its baseline copy): the case id names the run and the unit.
  const summary = str(c.input['summary']);
  return { id: c.id, steeringType: clean(str(c.input['condition']) ?? 'governance decision', 60), description: summary === null ? null : clean(summary, 160), origin: 'captured' };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * (api-types 0.250.0) The steering figure, case by case. It reads exactly the cases the figure scores (the steering suite's combined
 * slice: the pinned eval's samples, any captured live governance decisions, and the baseline's when asked for; model
 * labels excluded), so the fired count, the missed denials (expected block, observed allow), the unexpected blocks
 * (expected allow, observed block), the unscored count and the caveat always agree with its n. The caveat follows the
 * Evaluate page's (studio `evalCaveats`, key `no-bad-blocked`): agreement counts a good case left alone as right, so
 * when no blocking rule fired it is only the share of good cases. `undefined` when the figure has no case.
 */
export function steeringDetailOf(cases: readonly EvalCase[]): SteeringDetail | undefined {
  const mine = cases.filter((c) => c.suite === 'steering' && !isModelLabelled(c));
  if (mine.length === 0) return undefined;
  const scored = mine.filter((c) => c.observed !== null);
  const fired = scored.filter((c) => c.observed!.label === 'block');
  const bad = scored.filter((c) => c.expected.label === 'block');
  const good = scored.filter((c) => c.expected.label === 'allow');
  const blocked = bad.filter((c) => c.observed!.label === 'block').length;
  const passed = good.filter((c) => c.observed!.label === 'allow').length;
  const missed = bad.filter((c) => c.observed!.label === 'allow').map(sampleOf);
  const unexpected = good.filter((c) => c.observed!.label === 'block').map(sampleOf);
  let caveat: string | null = null;
  if (scored.length > 0 && fired.length === 0) {
    caveat = `No blocking rule fired; agreement equals the share of good cases (${good.length} of ${scored.length}).`;
    if (bad.length === 0) caveat += ' No bad behaviours in this set, so nothing could be blocked.';
    else if (passed > 0) caveat += ` All ${passed} “caught” are good behaviours left alone. None of the ${bad.length} bad behaviours was blocked.`;
    else caveat += ` None of the ${bad.length} bad behaviours was blocked.`;
  } else if (passed > 0 && blocked === 0) {
    caveat = `All ${passed} “caught” are good behaviours left alone. None of the ${bad.length} bad behaviours was blocked.`;
  } else if (passed > 0 && blocked > 0) {
    caveat = `${blocked} of ${bad.length} bad behaviours were blocked; the other ${passed} “caught” are good behaviours left alone.`;
  }
  const evals = mine.filter((c) => c.id.startsWith(EVAL_CASE));
  const runs = [...new Set(evals.map((c) => c.input['evalRun']).filter((r): r is string => typeof r === 'string'))].sort();
  const captured = mine.length - evals.length;
  if (captured > 0) {
    const also = `The figure also scores ${plural(captured, 'captured live governance decision', 'captured live governance decisions')} beside the eval's samples.`;
    caveat = caveat === null ? also : `${caveat} ${also}`;
  }
  return {
    evalRunId: runs.length === 1 ? runs[0]! : runs.length === 0 ? null : 'mixed',
    evalRunIds: runs,
    cases: mine.length,
    evalSamples: evals.length,
    captured,
    fired: fired.length,
    unscored: mine.length - scored.length,
    missed,
    unexpected,
    caveat,
  };
}
