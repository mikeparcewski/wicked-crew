/**
 * What a privileged subprocess (`cluster install`, `seat-image build`) printed, made safe to keep on a row every
 * observer reads. Line by line, because the runner hands lines: so the scrubber keeps the one fact a line cannot carry,
 * whether it is INSIDE a PEM block (a private key or certificate spread over many lines), and drops those lines whole.
 * A line the runner had to cut (it reached the cap) is cut again at its last space BEFORE scrubbing, so a credential
 * the cut would have split never reaches a pattern as a fragment.
 */
import { publicText } from './cluster-status.js';

/** The runner's per-line cap (`seat-images.ts` `LINE_MAX`): a line this long was cut. */
export const RUNNER_LINE_CAP = 240;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]+-----/;
const PEM_END = /-----END [A-Z0-9 ]+-----/;

export class OutputScrubber {
  private inPem = false;

  /** The text to keep for one output line, or `null` to keep nothing. */
  line(raw: string): string | null {
    let text = raw;
    if (this.inPem) {
      if (PEM_END.test(text)) this.inPem = false;
      return null;
    }
    if (PEM_BEGIN.test(text)) {
      this.inPem = !PEM_END.test(text);
      return '[key or certificate block redacted]';
    }
    if (text.length >= RUNNER_LINE_CAP) {
      const cut = text.lastIndexOf(' ');
      if (cut <= 0) return '[long line omitted]';
      text = text.slice(0, cut);
    }
    const out = publicText(text).trim();
    return out === '' ? null : out;
  }
}
