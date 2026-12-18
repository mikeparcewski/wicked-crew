// The files a scratch recording may attach (R-B F5): named at launch by the person, copied out of the repository copies crew
// already made, hashed from the SAME bytes that are copied, and kept beside `launch.json` (outside the scratch directory the
// daemon, its tools and seats see). The recorder resolves a fixture only by exact name from launch.json and re-hashes it.

import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, extname, join, sep } from 'node:path';

export const FIXTURE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** json is left out on purpose: a committed credentials file is a .json. */
export const FIXTURE_EXTENSIONS = new Set(['.csv', '.sqlite', '.txt', '.md', '.pdf', '.pptx']);
export const FIXTURE_MAX_FILES = 5;
export const FIXTURE_MAX_BYTES = 1024 * 1024;
export const FIXTURE_MAX_TOTAL = 4 * 1024 * 1024;

export interface FixtureRequest { from: string; name: string }
export interface FixtureRecord { name: string; sha256: string; bytes: number; from: string }

export class FixtureRefused extends Error {}

/** Read one regular file under `copyRoot` once: no link at the end, no link on the way, the opened file is the one the path names. */
function readOnce(copyRoot: string, rel: string, afterRead?: (full: string) => void): Buffer {
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\') || p.includes('\0') || p === '.git')) throw new FixtureRefused(`${rel} is not a plain path inside the repository copy`);
  const root = realpathSync(copyRoot);
  const full = join(root, ...parts);
  let real: string;
  try { real = realpathSync(full); } catch { throw new FixtureRefused(`${rel} does not exist in the repository copy`); }
  if (real !== full || !real.startsWith(root + sep)) throw new FixtureRefused(`${rel} goes through a link`);
  let fd: number;
  try { fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { throw new FixtureRefused(`${rel} cannot be opened (a link?)`); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new FixtureRefused(`${rel} is not a regular file`);
    if (st.size > FIXTURE_MAX_BYTES) throw new FixtureRefused(`${rel} is larger than ${FIXTURE_MAX_BYTES} bytes`);
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, got); if (n === 0) break; got += n; }
    afterRead?.(full); // test seam: swap the path after the bytes are read
    // The path still names the file that was opened (not swapped for another between the checks and the open).
    const now = lstatSync(full);
    if (now.isSymbolicLink() || now.ino !== st.ino || now.dev !== st.dev || got !== st.size) throw new FixtureRefused(`${rel} changed while it was read`);
    return buf;
  } finally { closeSync(fd); }
}

/**
 * Validate and copy the named fixtures. `repos` are the basenames of the copies, in the order crew made them (`<dir>/repos/<n>`).
 * `from` is `<repo name>/<path inside it>`. Writes `<fixturesDir>/<name>` (0600) from the bytes it hashed.
 */
export function prepareScratchFixtures(fixturesDir: string, scratchDir: string, repos: readonly string[], req: readonly FixtureRequest[], afterRead?: (full: string) => void): FixtureRecord[] {
  if (req.length > FIXTURE_MAX_FILES) throw new FixtureRefused(`at most ${FIXTURE_MAX_FILES} fixtures`);
  const seen = new Set<string>();
  const out: FixtureRecord[] = [];
  let total = 0;
  for (const f of req) {
    if (!FIXTURE_NAME_RE.test(f.name) || seen.has(f.name)) throw new FixtureRefused(`fixture name ${JSON.stringify(f.name)} is not a unique plain name`);
    seen.add(f.name);
    const slash = f.from.indexOf('/');
    const repo = slash < 0 ? '' : f.from.slice(0, slash);
    const rel = slash < 0 ? '' : f.from.slice(slash + 1);
    const idx = repos.findIndex((r) => r === repo);
    if (idx < 0 || rel === '') throw new FixtureRefused(`${f.from}: name a file as <repository>/<path> inside one of the named repositories`);
    if (!FIXTURE_EXTENSIONS.has(extname(rel).toLowerCase())) throw new FixtureRefused(`${basename(rel)}: only ${[...FIXTURE_EXTENSIONS].join(', ')} files can be attached`);
    const bytes = readOnce(join(scratchDir, 'repos', String(idx + 1)), rel, afterRead);
    total += bytes.length;
    if (total > FIXTURE_MAX_TOTAL) throw new FixtureRefused(`fixtures total more than ${FIXTURE_MAX_TOTAL} bytes`);
    mkdirSync(fixturesDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(fixturesDir, f.name), bytes, { mode: 0o600, flag: 'wx' });
    out.push({ name: f.name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, from: f.from });
  }
  return out;
}
