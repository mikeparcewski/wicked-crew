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
 * (crew#2083) A token prefix a self-managed GitLab's administrator set in place of `glpat-` (Admin > Settings > General >
 * Account and limit; project and group access tokens inherit it). GitLab exposes it to administrators only
 * (`GET /application/settings`), so the GitLab source names it (`wicked-crew-gitlab --token-prefix <p>`). Two to 20
 * characters, starting with a letter or digit.
 */
export const TOKEN_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,19}$/;

/**
 * (crew#2083) A token with an instance's own prefix ({@link TOKEN_PREFIX}) masked in `text`: the prefix, not right after a
 * letter, digit, `.` or `-` (so not inside `my-acme-…` or a host name, but after `_`, as in Markdown `_acme-…_`), then
 * 20 or more token characters with a capital letter among them. GitLab's token bodies are random mixed-case
 * characters, while a project path, branch or host name that starts with the same word is lower-case. A prefix that is
 * not a {@link TOKEN_PREFIX} is ignored.
 */
export function maskInstanceTokens(text: string, prefixes: readonly string[]): string {
  const own = [...new Set(prefixes.filter((x) => TOKEN_PREFIX.test(x)))];
  if (own.length === 0) return text;
  // One pass over each run of token characters (a lookahead per candidate would rescan the rest of a long run each
  // time: quadratic on text an issue's author controls). Within a run only `_` may precede the prefix; the earliest such
  // start has the longest tail, so it is the only one to check.
  return text.replace(/[A-Za-z0-9._-]+/g, (run) => {
    for (let i = 0; i < run.length; i++) {
      if (i > 0 && run[i - 1] !== '_') continue;
      const p = own.find((x) => run.startsWith(x, i));
      if (p === undefined) continue;
      const tail = run.slice(i + p.length);
      return tail.length >= 20 && /[A-Z]/.test(tail) ? `${run.slice(0, i)}[…]` : run;
    }
    return run;
  });
}

/**
 * Known credential formats masked in `text`: GitLab tokens (`glpat-…`, `gldt-…`, routable `glpat-<a>.<b>.<c>`), GitHub
 * tokens (`ghp_…`, `github_pat_…`), a URL's userinfo password (`https://user:pass@host`), an Authorization /
 * PRIVATE-TOKEN / access_token value (header, JSON key or query parameter), and a `Bearer`/`Basic`/`token` value that is
 * not a plain word (it has a digit, an inner capital or base64 padding), and (crew#2083) a run of exactly 64 hex
 * characters: the shape of a GitLab OAuth access or refresh token, which glab's browser sign-in holds and which carries
 * no prefix (crew never reads glab's token, so it cannot scrub it by value). A git commit SHA (40 hex) is kept: this
 * runs on the issues a successful read answers ({@link maskStrings}). `prefixes` are an instance's own token prefixes
 * ({@link maskInstanceTokens}).
 */
export function maskKnownCredentials(text: string, prefixes: readonly string[] = []): string {
  const masked = maskInstanceTokens(text, prefixes);
  return masked
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[…]@')
    .replace(/\b(authorization|private[-_]token|job[-_]token|access[-_]token)("?\s*[:=]\s*"?)[^\s",}&]+(?:\s+[^\s",}&]+)?/gi, '$1$2[…]')
    // Case-sensitive on purpose: `[a-z][A-Z]` (an inner capital) is what tells a credential from a plain word.
    .replace(/\b([Bb]earer|BEARER|[Bb]asic|BASIC|[Tt]oken|TOKEN)(\s+)(?=[A-Za-z0-9+/=._~-]*(?:\d|[a-z][A-Z]|=))[A-Za-z0-9+/=._~-]{8,}/g, '$1$2[…]')
    .replace(/\bgl(?:pat|dt|rt|rtr|ft|oas|cbt|ptt|soat|imt|agent|ffct|jsrt|wt)-[A-Za-z0-9._-]{8,}/g, '[…]')
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g, '[…]')
    .replace(/(?<![0-9A-Fa-f])[0-9A-Fa-f]{64}(?![0-9A-Fa-f])/g, '[…]');
}

/** (crew#2083) Whether `text` holds a value {@link maskKnownCredentials} would mask: a write refuses to send it. */
export function holdsCredential(text: string, prefixes: readonly string[] = []): boolean {
  return maskKnownCredentials(text, prefixes) !== text;
}

/** Name segments that say a value is a secret (a name is split on `_`, `.` and `-`). */
const SECRET_NAME = new Set(['token', 'secret', 'password', 'passwd', 'pwd', 'pat', 'key', 'apikey', 'credential', 'credentials']);

/**
 * (crew#2083) Whether `text` holds a labelled secret: a name with a segment that says secret (token, secret, password,
 * pwd, pat, key, credential, or one ending in token or secret, as in authtoken), then `:` or `=`, then a value of 16
 * or more token characters (`GITLAB_TOKEN=…`, `private_token: …`, `ACCESS_TOKEN_FOR_GITLAB=…`, a `.env` line). A pasted
 * token usually comes with its name. A bare one with no known shape cannot be told from an identifier in prose, so it is
 * not judged by shape: two shape rules were tried, and both refused identifiers and passed tokens. Used on WRITES only.
 */
export function holdsLabelledSecret(text: string): boolean {
  for (const [, name] of text.matchAll(/([A-Za-z0-9_.-]+)["']?[ \t]*[:=][ \t]*["']?[A-Za-z0-9_+/.~=-]{16,}/g)) {
    if (name!.toLowerCase().split(/[_.-]+/).some((seg) => SECRET_NAME.has(seg) || /(?:token|secret)$/.test(seg))) return true;
  }
  return false;
}

/**
 * A forge's or CLI's ERROR words, masked BEFORE any cut (a cut must never leave half a token that no longer matches):
 * {@link maskKnownCredentials}, and any other run of 32 or more token or base64 characters (an opaque OAuth token).
 */
export function maskCredentials(text: string, prefixes: readonly string[] = []): string {
  return maskKnownCredentials(text, prefixes).replace(/[A-Za-z0-9+/=_-]{32,}/g, '[…]');
}

/** Every string inside `v` passed through `mask` (object keys too), so nothing is masked across a JSON escape. */
export function maskStrings(v: unknown, mask: (s: string) => string): unknown {
  if (typeof v === 'string') return mask(v);
  if (Array.isArray(v)) return v.map((x) => maskStrings(x, mask));
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [mask(k), maskStrings(x, mask)]));
  return v;
}
