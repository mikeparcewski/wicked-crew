/**
 * (crew#2011 C2, operator order 2026-12-05) The environment every glab child of crew's runs in, and the words that come
 * back from a forge. A leaf module (it imports nothing), so the in-process GitLab tracker server
 * (knowledge/trackers/gitlab-glab.ts), which the MCP transport imports, shares it with delivery without importing the
 * deliver module graph.
 */

/** A forge token glab would read before its own sign-in. Never in {@link glabChildEnv}; the deliver script unsets them. */
export const GLAB_ENV_TOKENS = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN'] as const;

/**
 * What glab is handed, and nothing else: the names the MCP SDK hands a stdio server (its `DEFAULT_INHERITED_ENV_VARS`
 * on POSIX and Windows, as mcp/env.ts lists them), where glab keeps its sign-in, and how it reaches GitLab (proxy, CA).
 * So no forge token, cloud key, other daemon secret or `GLAB_DEBUG_HTTP` reaches glab, and glab's sign-in for the host
 * is the one credential.
 */
export const GLAB_ENV_NAMES: readonly string[] = [
  'HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER',
  'APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES',
  'GLAB_CONFIG_DIR', 'XDG_CONFIG_HOME', 'TMPDIR', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

/**
 * glab's environment: the {@link GLAB_ENV_NAMES} that `base` holds. `base` is the crew child env the CALL SITE builds
 * with `childEnvWithBootEstateDb(process.env)`; this reads nothing else. Windows names are matched in any case (`Path`).
 */
export function glabChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const win = process.platform === 'win32';
  const names = new Set(win ? GLAB_ENV_NAMES.map((n) => n.toUpperCase()) : GLAB_ENV_NAMES);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && names.has(win ? k.toUpperCase() : k)) env[k] = v;
  return env;
}

/**
 * Known credential formats masked in `text`: GitLab tokens (`glpat-…`, `gldt-…`, routable `glpat-<a>.<b>.<c>`), GitHub
 * tokens (`ghp_…`, `github_pat_…`), a URL's userinfo password (`https://user:pass@host`), an Authorization /
 * PRIVATE-TOKEN / access_token value (header, JSON key or query parameter), and a `Bearer`/`Basic`/`token` value that is
 * not a plain word (it has a digit, an inner capital or base64 padding), and (crew#2083) a run of exactly 64 hex
 * characters: the shape of a GitLab OAuth access or refresh token, which glab's browser sign-in holds and which carries
 * no prefix (crew never reads glab's token, so it cannot scrub it by value). A git commit SHA (40 hex) is kept: this
 * runs on the issues a successful read answers ({@link maskStrings}).
 */
export function maskKnownCredentials(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[…]@')
    .replace(/\b(authorization|private[-_]token|job[-_]token|access[-_]token)("?\s*[:=]\s*"?)[^\s",}&]+(?:\s+[^\s",}&]+)?/gi, '$1$2[…]')
    // Case-sensitive on purpose: `[a-z][A-Z]` (an inner capital) is what tells a credential from a plain word.
    .replace(/\b([Bb]earer|BEARER|[Bb]asic|BASIC|[Tt]oken|TOKEN)(\s+)(?=[A-Za-z0-9+/=._~-]*(?:\d|[a-z][A-Z]|=))[A-Za-z0-9+/=._~-]{8,}/g, '$1$2[…]')
    .replace(/\bgl(?:pat|dt|rt|rtr|ft|oas|cbt|ptt|soat|imt|agent|ffct)-[A-Za-z0-9._-]{8,}/g, '[…]')
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g, '[…]')
    .replace(/(?<![0-9A-Fa-f])[0-9A-Fa-f]{64}(?![0-9A-Fa-f])/g, '[…]');
}

/** (crew#2083) Whether `text` holds a value {@link maskKnownCredentials} would mask: a write refuses to send it. */
export function holdsCredential(text: string): boolean {
  return maskKnownCredentials(text) !== text;
}

/**
 * (crew#2083) Whether `text` holds an opaque token of no known shape (a legacy GitLab PAT: 20 characters, no prefix).
 * A run of 20 or more token characters, its separators (`-`, `_`, `+`, `=`) dropped, counts when it mixes letters and
 * digits, is not a hex hash of 40 or fewer (a commit SHA, a UUID), is not repetitive (Shannon entropy of at least 3
 * bits per character), and is not made of words: under half its characters sit in runs of 3 or more lower-case letters,
 * capitals or digits. An identifier, a branch name or a version tag is mostly such runs (`getUserProfileByExternalIdV2`,
 * `release-2026-12-05-hotfix`, `x86_64-unknown-linux-gnu`); a random token has few. Used on WRITES only: masking read
 * text this way would mangle IDs and URLs.
 */
export function holdsOpaqueToken(text: string): boolean {
  for (const [run] of text.matchAll(/[A-Za-z0-9_+=-]{20,}/g)) {
    const s = run.replace(/[-_+=]/g, '');
    if (s.length < 16 || !/[A-Za-z]/.test(s) || !/\d/.test(s)) continue;
    if (s.length <= 40 && /^[0-9a-f]+$/i.test(s)) continue;
    const words = (s.match(/[a-z]{3,}|[A-Z]{3,}|\d{3,}/g) ?? []).join('').length;
    if (words / s.length >= 0.5) continue;
    const counts = new Map<string, number>();
    for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    let bits = 0;
    for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
    if (bits >= 3) return true;
  }
  return false;
}

/**
 * A forge's or CLI's ERROR words, masked BEFORE any cut (a cut must never leave half a token that no longer matches):
 * {@link maskKnownCredentials}, and any other run of 32 or more token or base64 characters (an opaque OAuth token).
 */
export function maskCredentials(text: string): string {
  return maskKnownCredentials(text).replace(/[A-Za-z0-9+/=_-]{32,}/g, '[…]');
}

/** Every string inside `v` passed through `mask` (object keys too), so nothing is masked across a JSON escape. */
export function maskStrings(v: unknown, mask: (s: string) => string): unknown {
  if (typeof v === 'string') return mask(v);
  if (Array.isArray(v)) return v.map((x) => maskStrings(x, mask));
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [mask(k), maskStrings(x, mask)]));
  return v;
}
