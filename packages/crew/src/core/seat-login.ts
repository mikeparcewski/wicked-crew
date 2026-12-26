/**
 * WHICH SEATS RUN ONE CLI, and the rule that follows: two seats of one CLI are one helper for every check.
 *
 * The engine picks an evaluator by seat KEY, so a second name for one CLI (a Studio profile, a second instance, or an
 * alias record that runs the same program) would be taken as an independent reviewer. Crew therefore hands the engine at
 * most one seat per CLI on a full-assurance launch. What is left is short of a reviewer when it should be, and the
 * launch asks the stand-in question (`core/stand-in.ts`) instead of starting a review that is not independent.
 *
 * What counts as one CLI:
 *  - every seat of one family: a Studio profile (`claude#studio_<id>`), a configured second instance (`claude#2`) and a
 *    stand-in (`claude~1`) beside `claude`. The engine admits `claude#2` as `claude`'s reviewer at launch and then refuses
 *    that review at the gate (`same_seat_evaluator`), after the work is paid for; the other way round it can pass;
 *  - two records that run the same program (`my-claude` running `claude -p` beside `claude`).
 * Such seats may use one account or several. No seat record names its account, so the words here say "the same CLI",
 * never "the same sign-in". Two different CLIs signed in to one provider account cannot be seen for the same reason.
 *
 * {@link loginKey} is the one place to change if two accounts of one CLI are ever to count as two helpers.
 */
import type { SeatLeftOut } from 'wicked-crew-api-types';
import { BUILTIN_SIGNIN_SEATS, eligibleSeatKeys, hasUnverifiedSeat } from './engine-roster.js';
import type { CampaignDef } from './types.js';

/** The part of a seat record this rule reads. `runs` is {@link programOf}, for a caller that kept no record. */
export interface LoginSeat {
  key: string;
  headless_invocation?: unknown;
  runs?: string | undefined;
}

/** Programs that start another one: two records behind the same one may be two different CLIs. */
const LAUNCHERS: ReadonlySet<string> = new Set([
  'env', 'sh', 'bash', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh', 'node', 'bun', 'deno', 'python', 'python3',
  'uv', 'uvx', 'npx', 'npm', 'pnpm', 'yarn', 'docker', 'podman', 'ssh', 'sudo', 'nice', 'nohup', 'timeout',
]);

/** The program a seat's invocation runs, spelled as the engine compares it (basename, lower case, no Windows suffix);
 *  `undefined` when the record names none, or names a program that only starts another. */
export function programOf(seat: { headless_invocation?: unknown }): string | undefined {
  if (typeof seat.headless_invocation !== 'string') return undefined;
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(seat.headless_invocation);
  const first = m?.[1] ?? m?.[2] ?? m?.[3];
  if (first === undefined || first.includes('=')) return undefined;
  const name = (first.split(/[/\\]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  return name === '' || LAUNCHERS.has(name) ? undefined : name;
}

/** The CLI a seat key names: everything before an instance's `#` or a stand-in's `~` (the engine's `seat_id::family`). */
export function loginKey(key: string): string {
  return key.split(/[#~]/, 1)[0]!;
}

function logins(seat: LoginSeat): string[] {
  const key = loginKey(seat.key);
  const program = seat.runs ?? programOf(seat);
  return program === undefined ? [key] : [key, program];
}

/** Whether two seats run one CLI, so neither can check the other's work independently. */
export function shareLogin(a: LoginSeat | string, b: LoginSeat | string): boolean {
  const of = (s: LoginSeat | string): string[] => logins(typeof s === 'string' ? { key: s } : s);
  const other = of(b);
  return of(a).some((l) => other.includes(l));
}

type SeatRecord = LoginSeat & Record<string, unknown>;

function isSeat(v: unknown): v is SeatRecord {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as { key?: unknown }).key === 'string';
}

/** Every record in `known` of the seats `keys` name (by CLI, as authorship is recorded), and the bare keys. */
function recordsOf(keys: readonly string[], known: readonly unknown[]): LoginSeat[] {
  const families = new Set(keys.map(loginKey));
  return [...keys.map((key) => ({ key })), ...known.filter(isSeat).filter((s) => families.has(loginKey(s.key)))];
}

/** Whether `seat` runs the CLI of one of `authors`, whose records are looked up in `known`. */
export function runsCliOf(seat: LoginSeat, authors: readonly string[], known: readonly unknown[]): boolean {
  return recordsOf(authors, known).some((a) => shareLogin(a, seat));
}

/** `authors` and every other name for the CLIs they run, in `known`: what an engine exclusion must name when the author's
 *  own record is not on the roster it gets. */
export function sameCliKeys(authors: readonly string[], known: readonly unknown[]): string[] {
  const records = recordsOf(authors, known);
  const twins = known.filter(isSeat).filter((s) => records.some((a) => shareLogin(a, s))).map((s) => s.key);
  return [...new Set([...authors, ...records.flatMap((r) => logins(r).slice(1)), ...twins])];
}

/** {@link sameCliKeys} over a launch's `clisJson`; `authors` as they are when it cannot be read. */
export function sameCliKeysJson(authors: readonly string[], clisJson: string): string[] {
  try {
    const known: unknown = JSON.parse(clisJson);
    return Array.isArray(known) ? sameCliKeys(authors, known) : [...authors];
  } catch {
    return [...authors];
  }
}

/** The `authors` nothing says the CLI of: a custom seat that is no longer installed. */
export function unknownCliAuthors(authors: readonly string[], known: readonly unknown[]): string[] {
  const seen = new Set(known.filter(isSeat).map((s) => loginKey(s.key)));
  return authors.filter((a) => !BUILTIN_SIGNIN_SEATS.has(loginKey(a)) && !seen.has(loginKey(a)));
}

/** Who to keep of one CLI's seats when the launch named none: one that can work now, before one nobody verified,
 *  before one that only votes. `null`: the engine would not use it at all. */
function rank(seat: SeatRecord): number | null {
  if (eligibleSeatKeys([seat]).length === 0) return null;
  if (seat['seat_eligible_for_work'] === false || seat['work_eligible'] === false) return 2;
  return hasUnverifiedSeat(JSON.stringify([seat])) ? 1 : 0;
}

const nameOf = (s: SeatRecord): string => (typeof s['display_name'] === 'string' && s['display_name'] !== '' ? s['display_name'] : s.key);

/**
 * `seats` with at most one seat per CLI, in roster order, and the seats that were left out. The seats in `named`
 * (the lead first, then a chosen reviewer) win over the others of their CLI; `named` seats that share one are
 * reduced too, the first staying. A seat is DROPPED, not benched, so nothing later in the run can move work onto it. A
 * seat the engine would not use stays as it was, for the engine to name, unless a usable one of its CLI is kept.
 */
export function oneSeatPerLogin(seats: readonly unknown[], named: readonly (string | undefined)[] = []): { seats: unknown[]; leftOut: SeatLeftOut[] } {
  const records = seats.filter(isSeat);
  const first = named.flatMap((key) => records.filter((s) => s.key === key));
  const rest = records
    .map((seat) => ({ seat, at: rank(seat) }))
    .filter((r): r is { seat: SeatRecord; at: number } => r.at !== null)
    .sort((a, b) => a.at - b.at)
    .map((r) => r.seat);
  const kept: SeatRecord[] = [];
  // Two records with ONE key are the engine's to refuse (a duplicate key), never crew's to repair.
  for (const s of [...first, ...rest]) if (!kept.some((k) => k.key !== s.key && shareLogin(k, s))) kept.push(s);
  const leftOut: SeatLeftOut[] = [];
  const out = seats.filter((s) => {
    if (!isSeat(s) || kept.includes(s)) return true;
    const by = kept.find((k) => k.key !== s.key && shareLogin(k, s));
    if (by === undefined) return true;
    if (rank(s) !== null) {
      leftOut.push({
        seat: s.key,
        sharesWith: by.key,
        why: `${nameOf(s)} runs the same CLI as ${nameOf(by)}, so Crew does not count it as an independent reviewer and it is not on this job.`,
      });
    }
    return false;
  });
  return { seats: out, leftOut };
}

/** {@link oneSeatPerLogin} over a launch's `clisJson`. A string that is not a JSON array is left to the engine. */
export function oneSeatPerLoginJson(clisJson: string, named: readonly (string | undefined)[] = []): { clisJson: string; leftOut: SeatLeftOut[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(clisJson);
  } catch {
    return { clisJson, leftOut: [] };
  }
  if (!Array.isArray(parsed)) return { clisJson, leftOut: [] };
  const r = oneSeatPerLogin(parsed, named);
  return r.seats.length === parsed.length ? { clisJson, leftOut: [] } : { clisJson: JSON.stringify(r.seats), leftOut: r.leftOut };
}

/** {@link oneSeatPerLogin} over every node of a campaign (its nodes always run at full assurance). The caller's def is
 *  not changed. */
export function campaignOneSeatPerLogin(def: CampaignDef): CampaignDef {
  return {
    ...def,
    nodes: def.nodes.map((node) => {
      const clis: unknown = node.run_spec.clis;
      return Array.isArray(clis) ? { ...node, run_spec: { ...node.run_spec, clis: oneSeatPerLogin(clis).seats as typeof node.run_spec.clis } } : node;
    }),
  };
}

/** The sentences for the seats a launch left out, or `''`. */
export function leftOutWords(leftOut: readonly SeatLeftOut[]): string {
  return leftOut.map((s) => s.why).join(' ');
}
