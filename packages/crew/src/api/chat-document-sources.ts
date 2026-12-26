/** A completed create in THIS conversation can be an input to another draft.
 * The person's words only select a candidate. The accepted identity and live run,
 * project, document head and packet checks determine whether it can be read. */
import type { FoldedProposal } from './chat-proposals.js';
import { chatMount, parseArtifactRef } from './chat-context.js';

export interface ChatOutput {
  ref: string;
  runId: string;
  title: string;
  kind: 'page' | 'document' | 'slides';
}

/** Use the accepted revision, never a suggestion in a seat's reply. A title is
 * only a display and matching hint. It is never a path or a grant. */
export function chatOutputs(chatId: string, mount: string | null, prior: Iterable<FoldedProposal>): ChatOutput[] {
  const out: ChatOutput[] = [];
  if (mount === null) return out;
  for (const f of prior) {
    const a = f.accepting;
    const result = f.result;
    if (a === undefined || f.state !== 'decided' || f.decision !== 'go' || !result || result.stub || !result.artifactRef) continue;
    const p = a.resolution;
    if (p.kind !== 'create' || p.chatId !== chatId || p.pid !== a.pid || chatMount(p.filedIn.projectId) !== mount) continue;
    if (a.identity.runId !== result.runId || a.identity.artifactRef !== result.artifactRef) continue;
    const ref = parseArtifactRef(result.artifactRef);
    if (ref?.mount !== mount) continue;
    const kind = p.shape?.card === 'interactive-page' ? 'page' : p.shape?.option === 'presentation' ? 'slides' : 'document';
    const literal = /\b(?:titled|named|called)\s+["“]?([^"”.!?\n]{2,100})(?=["”.!?\n]|$)/iu.exec(p.words ?? '')?.[1];
    const title = (p.namedTitle ?? literal ?? p.what.title).trim().slice(0, 100);
    out.push({ ref: ref.ref, runId: result.runId, title, kind });
  }
  return out;
}

function normalized(text: string): string {
  return ' ' + text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';
}

/** A reference to a title or its distinctive suffix, a format, or the most
 * recent output. An ordinary new request must not quietly add prior files. */
export function selectedOutputs(words: string, outputs: readonly ChatOutput[]): string[] {
  if (outputs.length === 0) return [];
  // A title for the NEW draft, example code or a quoted message does not select
  // an input. Keep quotations in a direct instruction such as “use "the guide"”.
  const request = words.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/gu, ' ')
    .replace(/`[^`]*`/gu, ' ').replace(/^\s*>.*$/gmu, ' ')
    .replace(/\b(?:titled|named|called)\s+(?:"[^"]*"|“[^”]*”|[^.!?,\n]+?(?=\s+(?:from|using|based on)\s|[.!?,\n]|$))/giu, ' ');
  if (/\b(?:from scratch|start fresh|ignore|exclude|omit|disregard|skip|(?:never|without|do not|don[’']t|avoid)\s+(?:re)?(?:us(?:e|ing)|read(?:ing)?|includ(?:e|ing)|refer(?:ring)?|draw(?:ing)?|copy(?:ing)?|import(?:ing)?))\b/iu.test(request)) return [];
  const text = normalized(request);
  const tokens = (items: readonly ChatOutput[]): string[] => [...new Set(items.map((o) => 'doc:' + o.ref))].slice(-20);
  const titled = outputs.filter((o) => ![' interactive document ', ' interactive page ', ' slide deck '].includes(normalized(o.title))
    && normalized(o.title).trim().includes(' '));
  const exact = titled.filter((o) => text.includes(normalized(o.title)));
  if (exact.length) {
    // Same title, different files: only an explicit selection can disambiguate.
    const byTitle = new Map<string, string>();
    for (const o of exact) {
      const title = normalized(o.title);
      if (byTitle.has(title) && byTitle.get(title) !== o.ref) return [];
      byTitle.set(title, o.ref);
    }
    return tokens(exact.filter((o) => !exact.some((other) => other !== o && normalized(other.title) !== normalized(o.title)
      && normalized(other.title).includes(normalized(o.title)))));
  }
  const short = titled.filter((o) => {
    const parts = normalized(o.title).trim().split(' ');
    return parts.length > 2 && text.includes(' ' + parts.slice(-2).join(' ') + ' ');
  });
  if (short.length) return tokens(short).length === 1 ? tokens(short) : [];
  // Match an input role. “Write the document from the page” selects the page.
  const pattern = /\b(?:from|based on|using|use|turn|adapt|convert|summarize|reuse|draw on|pull from|build on|reference|include|read|take|with) (?:our|the|that|this|last|previous|earlier|above) (?:last |previous |earlier )?(page|deck|slides|presentation|handout|doc|document)\b/gu;
  const types = [...text.matchAll(pattern)].map((m) => m[1]!);
  if (types.length) {
    const sources: ChatOutput[] = [];
    for (const t of types) {
      const kind = ['deck', 'slides', 'presentation'].includes(t) ? 'slides' : t === 'page' ? 'page' : 'document';
      const source = [...outputs].reverse().find((o) => o.kind === kind);
      if (source === undefined) return [];
      sources.push(source);
    }
    return tokens(sources);
  }
  const latest = /\b(?:turn|use|adapt|convert|from|based on|summarize) (?:that|it|this|what we (?:just )?(?:made|wrote|built))(?= (?:into|as|for|to|and|in|again)\b| $)/u.test(text);
  return latest ? tokens(outputs.slice(-1)) : [];
}
