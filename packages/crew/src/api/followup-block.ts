/**
 * (B2) The review follow-ups of a finished job as an EDITABLE block of plain text for the person's composer: what the
 * one-click "include the review follow-ups" action returns. Nothing here sends anything. The person edits the block
 * and sends it as their own words, so it carries no run id (an id in a message would name the run and attach its
 * whole brief): the job is named by its label.
 *
 * Capped and sanitised exactly as the run brief's follow-ups are ({@link cleanFollowUp}): at most
 * {@link BRIEF_FOLLOW_UPS_MAX} items of {@link FOLLOW_UP_MAX_CHARS} characters, one line each, no markup.
 */

import { FOLLOW_UP_MAX_CHARS } from '../core/deliver-text.js';
import { BRIEF_FOLLOW_UPS_MAX, cleanFollowUp } from './run-brief.js';

/** The job's label, as it rides the block's first line. */
const LABEL_MAX = 60;

export interface FollowUpBlock {
  /** The block for the composer. */
  text: string;
  /** How many follow-ups the job has (after cleaning and de-duplication). */
  count: number;
  /** How many the block carries. */
  shown: number;
}

/** The job's label on one plain line, cut at {@link LABEL_MAX}; quotes are removed so it cannot close the heading's. */
export function followUpLabel(label: string): string {
  const flat = cleanFollowUp(label).replace(/["\u201c\u201d]/g, "'");
  return flat.length > LABEL_MAX ? `${flat.slice(0, LABEL_MAX - 1)}…` : flat;
}

/** The composer block for `items` (an evaluator's FOLLOW-UPS as extracted); `count` 0 yields an empty block. */
export function followUpBlock(label: string, items: readonly string[]): FollowUpBlock {
  const clean: string[] = [];
  for (const raw of items) {
    const t = cleanFollowUp(raw);
    if (t !== '' && !clean.includes(t)) clean.push(t);
  }
  const shown = clean.slice(0, BRIEF_FOLLOW_UPS_MAX);
  if (shown.length === 0) return { text: '', count: 0, shown: 0 };
  const lines = [`Review follow-ups from "${followUpLabel(label)}" (${clean.length}):`, ...shown.map((t) => `- ${t.length > FOLLOW_UP_MAX_CHARS ? t.slice(0, FOLLOW_UP_MAX_CHARS) : t}`)];
  if (clean.length > shown.length) lines.push(`(${clean.length - shown.length} more are in the job's own reports)`);
  return { text: lines.join('\n'), count: clean.length, shown: shown.length };
}
