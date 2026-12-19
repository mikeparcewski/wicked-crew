/**
 * Same CLI, different model: the review a ONE-seat roster can still get (c-xmodel-review).
 *
 * With a single signed-in seat that wrote a document or deck, the review seam used to refuse ("every
 * available seat wrote part of this document"). This module decides whether that seat can check its own
 * work on a DIFFERENT model, and builds the one roster record the review runs on. It is a labelled
 * stand-in, never an independent review: nothing here makes a verdict count as independent, and it never
 * falls back to the model that wrote the work.
 *
 * What is known, and what is not (nothing is guessed):
 *  - the models a seat can be pinned to: the record's own `review_models`, else the discovered catalog
 *    ({@link ModelCatalog}); aliases are resolved to canonical ids before two models are compared;
 *  - the author's model: only what crew recorded when it pinned the author run ({@link AuthorModelStore}).
 *    A run nobody pinned has an UNKNOWN model, and an unknown author model refuses, because "different"
 *    could not be proved;
 *  - the pin flag: claude, codex, pi, opencode and copilot take it on their wrapped template; agy strips
 *    `--model`, so it refuses.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { ModelCatalog } from './model-catalog.js';

/** A roster seat as the engine's `clisJson` carries it (only the fields this module reads or rewrites). */
export interface SeatRecord {
  key: string;
  headless_invocation?: string;
  acp?: unknown;
  review_models?: unknown;
  [field: string]: unknown;
}

/** CLI -> the flag its wrapped template takes. agy is absent on purpose: it strips `--model`. */
const PIN_FLAG: Readonly<Record<string, string>> = { claude: '--model', codex: '-m', pi: '--model', opencode: '--model', copilot: '--model' };
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u;

export const cliOf = (seat: string): string => (seat.includes('#') ? seat.slice(0, seat.indexOf('#')) : seat);

/** The models this seat can be pinned to, canonical, in preference order: the record's declared list, else the catalog's. */
export function modelsOf(record: SeatRecord, catalog?: ModelCatalog): string[] {
  const declared = Array.isArray(record.review_models) ? record.review_models.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m)) : [];
  const raw = declared.length > 0 ? declared : (catalog?.models(record.key) ?? []);
  const canon = raw.map((m) => catalog?.canonical(record.key, m) ?? m);
  return [...new Set(canon)];
}

/** Where an effective model id came from: crew pinned it by canonical id, or the CLI/provider reported it. */
export type ModelSource = 'explicit_pin' | 'provider_report';

export type ReviewPick =
  | { ok: true; reviewerModel: string; authorModels: string[]; authorSource: ModelSource; reviewerSource: ModelSource }
  | { ok: false; blocker: string };

/** The reviewer's model for `record`, given the models that wrote the work (`null` = not recorded). */
export function pickReviewModel(record: SeatRecord, authorModels: readonly string[] | null, name = record.key, catalog?: ModelCatalog): ReviewPick {
  const cli = cliOf(record.key);
  if (PIN_FLAG[cli] === undefined) return { ok: false, blocker: `${name} cannot be told which model to use, so it cannot check its own work on a different one. Sign in a second helper and ask again.` };
  const models = modelsOf(record, catalog);
  if (models.length < 2) {
    return { ok: false, blocker: `${name} wrote this and I know only one model for it, so a check by ${name} would use the same model. Declare a second model for it (review_models), or sign in a second helper.` };
  }
  if (authorModels === null || authorModels.length === 0) {
    return { ok: false, blocker: `${name} wrote this, but which model it used was not recorded, so I cannot show that a check would use a different one. Make the document again with this helper to record it, or sign in a second helper.` };
  }
  // Aliases are resolved first; an author id the catalog cannot resolve cannot be shown to differ, so it stops.
  const resolved = authorModels.map((m) => catalog?.canonical(record.key, m) ?? (catalog === undefined ? m : null));
  if (resolved.some((m) => m === null)) {
    return { ok: false, blocker: `${name} wrote this on a model I cannot identify (${authorModels.join(', ')}), so I cannot show that a check would use a different one. Sign in a second helper, or make the document again with this helper.` };
  }
  const wrote = new Set((resolved as string[]).map((m) => m.toLowerCase()));
  const reviewerModel = models.find((m) => !wrote.has(m.toLowerCase()));
  if (reviewerModel === undefined) {
    return { ok: false, blocker: `${name} wrote this on ${[...wrote].join(', ')}, which is every model I know for it. Declare another model for it (review_models), or sign in a second helper.` };
  }
  return { ok: true, reviewerModel, authorModels: [...wrote], authorSource: 'explicit_pin', reviewerSource: 'explicit_pin' };
}

export type SameSeatPlan =
  | { ok: true; writerModel: string; reviewerModel: string }
  | { ok: false; blocker: string };

/** The two canonical models a ONE-seat card pins: the writer's and, later, the checker's. Never the same model. */
export function planSameSeatCheck(record: SeatRecord, catalog: ModelCatalog, name = record.key): SameSeatPlan {
  if (PIN_FLAG[cliOf(record.key)] === undefined) return { ok: false, blocker: `${name} cannot be told which model to use, so it cannot check its own work on a different one` };
  const models = modelsOf(record, catalog);
  if (models.length < 2) return { ok: false, blocker: `${name} offers only one model, so a check by ${name} would not be a different model` };
  return { ok: true, writerModel: models[0]!, reviewerModel: models[1]! };
}

/**
 * `record` pinned to `model`: the pin flag goes before the prompt on the wrapped template and the ACP bridge is
 * dropped, so the unit runs on the wrapped carrier (the governed fallback) where the flag applies. Throws on a model
 * id outside the grammar, an unpinnable CLI, or a template that already pins a model (a pin of someone else's is
 * never silently kept).
 */
export function pinSeatRecord(record: SeatRecord, model: string): SeatRecord {
  const flag = PIN_FLAG[cliOf(record.key)];
  if (flag === undefined) throw new Error(`${record.key} cannot be pinned to a model`);
  if (!MODEL_ID.test(model)) throw new Error(`"${model.slice(0, 40)}" is not a model id`);
  const template = record.headless_invocation;
  if (typeof template !== 'string' || template.trim() === '') throw new Error(`${record.key} has no invocation to pin`);
  const tokens = template.split(/\s+/u);
  if (tokens.some((t) => t === '-m' || t === '--model' || t.startsWith('--model='))) throw new Error(`${record.key}'s invocation already pins a model`);
  const at = tokens.findIndex((t) => t.includes('{PROMPT}'));
  tokens.splice(at === -1 ? tokens.length : at, 0, flag, model);
  const pinned: SeatRecord = { ...record, headless_invocation: tokens.join(' ') };
  delete pinned.acp;
  return pinned;
}

/** `runId -> {seat, model}`: the model crew pinned an author run to. A run with no entry has an unknown model. */
export class AuthorModelStore {
  constructor(private readonly path: string) {}
  private read(): Record<string, { seat: string; model: string }> {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, { seat: string; model: string }>) : {};
    } catch {
      return {};
    }
  }
  record(runId: string, seat: string, model: string): void {
    const all = this.read();
    all[runId] = { seat: cliOf(seat), model };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, 'utf8');
    renameSync(tmp, this.path);
  }
  /** The models `seat` wrote `runIds` on; `null` when ANY of its runs has no record (unknown beats a partial answer). */
  modelsOf(runIds: readonly string[], seat: string): string[] | null {
    const all = this.read();
    const out: string[] = [];
    for (const id of runIds) {
      const e = all[id];
      if (e === undefined) return null;
      if (e.seat === cliOf(seat)) out.push(e.model);
    }
    return out.length > 0 ? [...new Set(out)] : null;
  }
}

/**
 * The launch roster for a card's seats, as `clisJson`; `null` when a seat is not on the roster. A ONE-seat card's
 * writer is pinned to the card's canonical writer model (the ACP bridge dropped), so the model that wrote the work is
 * known by construction and the later review can prove its own differs.
 */
export function oneSeatClisJson(roster: readonly SeatRecord[], seats: readonly string[], check?: { writerModel: string }): string | null {
  const picked = seats.map((k) => roster.find((s) => s.key === k));
  if (picked.some((s) => s === undefined)) return null;
  const records = picked as SeatRecord[];
  if (check !== undefined && records.length === 1) return JSON.stringify([pinSeatRecord(records[0]!, check.writerModel)]);
  return JSON.stringify(records);
}
