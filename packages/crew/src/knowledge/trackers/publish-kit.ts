/**
 * The text rules product publish shares across profiles (crew#372, crew#1901; moved for crew#2011 P3): what a vendor's
 * server would take out of a text, and a text's words. A LEAF module, as ./binding-kit.ts is: the profiles import it.
 */

import { createHash } from 'node:crypto';

import { vendorText } from './binding-kit.js';

/** sha256 of `s`, hex. */
export const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** A text as a projector keeps it (`vendorText` with no length cap). */
export const normal = (s: string): string => vendorText(s, Number.POSITIVE_INFINITY) ?? '';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const isSelector = (cp: number): boolean => (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * The first character github-mcp-server would take out of `s` before crew reads it back, or `null`. Its
 * `sanitize.FilterInvisibleCharacters` (pkg/sanitize/sanitize.go, applied to titles by `sanitize.PlainText` and to
 * bodies by `sanitize.Content`, pkg/github/minimal_types.go) removes U+200B, U+200C, U+200E, U+200F, U+061C, U+00AD,
 * U+FEFF, U+180E, U+2060..U+2064, U+202A..U+202E, U+2066..U+2069, U+E0001 and U+E0020..U+E007F (all Unicode category
 * Cf; crew refuses the whole category), and a variation selector (U+FE00..U+FE0F, U+E0100..U+E01EF) unless it follows
 * a graphic, non-space base that is not itself a selector: a Han base for U+E0100 and up, and only `#`, `*` or a digit
 * with U+FE0E or U+FE0F for an ASCII base. Invalid UTF-16 (a lone surrogate) would become U+FFFD.
 */
export function strippedCharacter(s: string): string | null {
  const cf = /\p{Cf}/u.exec(s);
  if (cf !== null) return hex(cf[0].codePointAt(0)!);
  const lone = LONE_SURROGATE.exec(s);
  if (lone !== null) return hex(lone[0].charCodeAt(0));
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]!.codePointAt(0)!;
    if (!isSelector(cp)) continue;
    const prev = i > 0 ? chars[i - 1]! : null;
    const pcp = prev === null ? -1 : prev.codePointAt(0)!;
    const base = prev !== null && !isSelector(pcp) && /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(prev);
    const kept = base && (cp >= 0xe0100 ? /^\p{Script=Han}$/u.test(prev!) : pcp < 0x80 ? /^[#*0-9]$/.test(prev!) && (cp === 0xfe0e || cp === 0xfe0f) : true);
    if (!kept) return hex(cp);
  }
  return null;
}

/** A link, left out of the word comparison on both sides: a server may turn it into a card with no text. */
const LINK = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S*/giu;

/** The character references a markdown conversion decodes, as their characters. */
const REFS: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeRefs = (s: string): string =>
  s.replace(/&(#[0-9]{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (m, r: string) => {
    if (r[0] !== '#') return REFS[r.toLowerCase()] ?? m;
    const cp = r[1] === 'x' || r[1] === 'X' ? parseInt(r.slice(2), 16) : parseInt(r.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });

/**
 * (crew#1901) The words of a text: its runs of letters and digits (NFC), one space apart, with character references
 * and markdown escapes decoded, links left out, and inline markup that can join two runs (`*`, `_`, `~`, a backtick) dropped, so `**can**not`
 * is `cannot` on both sides (codex on #1997). A Jira description is compared by its words because markdown to ADF and
 * back is the server's conversion, which may change markup, escapes and line breaks but not the words.
 */
export function publishWords(s: string): string {
  // A markdown escape (`\_`) is its character; then the joining marks go.
  return (decodeRefs(s.normalize('NFC')).replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(LINK, ' ').replace(/[*_~`]/g, '').match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
}

