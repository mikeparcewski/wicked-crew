// (B2) The composer block the one-click action returns: capped, sanitised, no run id, editable plain text.

import { describe, expect, it } from 'vitest';

import { followUpBlock, followUpLabel } from '../src/api/followup-block.js';
import { BRIEF_FOLLOW_UPS_MAX } from '../src/api/run-brief.js';

describe('followUpBlock', () => {
  it('is a heading naming the job by its label and one line per follow-up; no run id, no markup', () => {
    const b = followUpBlock('Fix the login page', ['Rename the helper in tests/a.js.', '<b>Add</b> a `negative` case.\u0007']);
    expect(b).toMatchObject({ count: 2, shown: 2 });
    expect(b.text).toBe('Review follow-ups from "Fix the login page" (2):\n- Rename the helper in tests/a.js.\n- Add a \'negative\' case.');
    expect(b.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it('caps at 12 items of 300 characters and counts the rest', () => {
    const items = Array.from({ length: 15 }, (_, i) => `item ${i} ${'x'.repeat(400)}`);
    const b = followUpBlock('job', items);
    expect(b.count).toBe(15);
    expect(b.shown).toBe(BRIEF_FOLLOW_UPS_MAX);
    const lines = b.text.split('\n');
    expect(lines).toHaveLength(1 + BRIEF_FOLLOW_UPS_MAX + 1);
    for (const l of lines.slice(1, -1)) expect(l.length).toBeLessThanOrEqual(2 + 300);
    expect(lines.at(-1)).toBe("(3 more are in the job's own reports)");
  });

  it('drops empties and duplicates, and is empty when there is nothing', () => {
    expect(followUpBlock('j', ['', '  ', '<br>'])).toEqual({ text: '', count: 0, shown: 0 });
    expect(followUpBlock('j', ['same', 'same ', 'other']).count).toBe(2);
  });

  it('keeps a hostile label to one short plain line that cannot close its quotes', () => {
    const l = followUpLabel('x" injected\n"\u2028 <script>' + 'y'.repeat(100));
    expect(l.length).toBeLessThanOrEqual(60);
    expect(l).not.toMatch(/["\n<>\u2028]/);
  });
});
