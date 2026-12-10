/** Pure git address identity and display rules, shared by onboarding and Estate graph selection. */
export type GitUrlReading = { ok: true; url: string; key: string; name: string } | { ok: false; reason: string };

// User and host start with a letter or digit (never `-`: an ssh option).
const SCP = /^([A-Za-z0-9][A-Za-z0-9._-]*)@([A-Za-z0-9][A-Za-z0-9.-]*):(?!\/)([A-Za-z0-9._~/-]+)$/;

/** The ssh transport's spellings (`git+ssh://`, `ssh+git://` are git's aliases for `ssh://`). */
const SSH_PROTOCOLS: ReadonlySet<string> = new Set(['ssh:', 'git+ssh:', 'ssh+git:']);

/** Hosts whose repository paths are case-insensitive: only there do two spellings that differ in case name one repo. */
const CASELESS_HOSTS: ReadonlySet<string> = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

/**
 * An address as it may be shown or stored: any `user:password@` / `token@` removed (crew-0182 review: a rejected
 * address carrying a token was copied into the card, and a registered `origin` with one reached every chat's statement).
 */
export function withoutCredentials(raw: string): string {
  const t = raw.trim();
  // A backslash spelling a URL parser does not read as user information: everything before the authority's `@` goes.
  if (t.includes('\\')) return t.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1').replace(/[?#].*$/, '');
  try {
    const u = new URL(t);
    // A query or fragment can carry a token too (`?access_token=`): never shown.
    const plain = u.search === '' && u.hash === '';
    u.search = '';
    u.hash = '';
    // An ssh user without a password is part of the address (which account's repository), not a secret; git spells the
    // ssh transport three ways.
    const ssh = SSH_PROTOCOLS.has(u.protocol);
    if (u.password === '' && (u.username === '' || ssh)) return plain ? t : u.toString();
    if (!ssh) u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    // Not a URL (an scp spelling keeps its `git@`; anything else loses whatever sits before an `@` in its authority).
    return SCP.test(t) ? t : t.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1');
  }
}

/** Transports `GET /repos` shows a `git_url` for. */
const SHOWN_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'http:', 'git:', 'file:', ...SSH_PROTOCOLS]);
/** An ssh login as an scp address spells it (no `%`, no `:`). */
const SSH_USER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A recorded or checkout address as `GET /repos` may send it (`git_url`, studio#1012): {@link withoutCredentials}, then
 * only a shape it can vouch for holds no secret — an scp address, an absolute local path, or a URL on a git transport with
 * a parsed host (`file:` none), no password, no `@` in its path and at most an ssh login. Anything else (a remote-helper
 * `https::…`, an opaque `scheme:user:token@…`, a query left on an scp address, an encoded login) gives `null`, never the
 * raw text.
 */
export function shownGitUrl(raw: string): string | null {
  const s = withoutCredentials(raw);
  if (s === '' || /[?#\s\\]/.test(s)) return null;
  if (SCP.test(s)) return s;
  if (s.startsWith('/')) return s.includes('@') ? null : s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!SHOWN_PROTOCOLS.has(u.protocol) || u.password !== '' || u.pathname.includes('@')) return null;
  if (u.protocol === 'file:') return u.hostname === '' && !s.includes('@') ? s : null;
  if (u.hostname === '') return null;
  return u.username === '' || (SSH_PROTOCOLS.has(u.protocol) && SSH_USER.test(u.username)) ? s : null;
}

/**
 * A git address crew will clone: `https://host/owner/repo(.git)`, `ssh://[user@]host[:port]/path` or
 * `user@host:owner/repo(.git)`. Anything else (a local path, `file://`, `ext::`, plain `http://`, an address carrying a
 * password or token, a backslash) is refused with its reason. `key` compares two spellings of one repository: on GitHub,
 * GitLab and Bitbucket every spelling of a path is one repository (user, `.git` and case dropped); on any other host the
 * transport, the ssh user (when given, `git` included) and the exact path with its `.git` are kept. `name` is the last
 * path segment without `.git`.
 */
export function readGitUrl(raw: string): GitUrlReading {
  const url = raw.trim();
  if (url === '' || /[\s\u0000-\u001f\u007f]/.test(url)) return { ok: false, reason: 'the address has spaces or control characters in it' };
  // A URL parser reads `\` as a path separator; git does not (it can hide a user and password from the checks below).
  if (url.includes('\\')) return { ok: false, reason: 'the address has a backslash in it' };
  let host: string;
  let path: string;
  const scp = SCP.exec(url);
  if (scp !== null) {
    // An scp path is relative to that user's home: the user is part of which repository it is.
    host = `${scp[1]}@${scp[2]!.toLowerCase()}`;
    path = scp[3]!;
  } else {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return { ok: false, reason: 'it is not a git address (use https://host/owner/repo or git@host:owner/repo)' };
    }
    if (u.protocol === 'http:') return { ok: false, reason: 'plain http is not used: give the https:// address' };
    if (u.protocol !== 'https:' && u.protocol !== 'ssh:') {
      return { ok: false, reason: `a ${u.protocol.replace(/:$/, '')} address can't be cloned from a chat (use https:// or ssh)` };
    }
    if (u.password !== '' || (u.protocol === 'https:' && u.username !== '')) {
      return { ok: false, reason: 'the address carries a user name or token; give it without one (git uses your own sign-in)' };
    }
    if (u.search !== '' || u.hash !== '') return { ok: false, reason: 'the address has a query or fragment; give the plain repository address' };
    // An explicit ssh user (git included) is kept; an omitted one is the operator's own, a different account.
    host = `${u.username !== '' ? `${u.username}@` : ''}${u.hostname.toLowerCase()}${u.port !== '' ? `:${u.port}` : ''}`;
    try {
      path = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    } catch {
      return { ok: false, reason: 'the address has a broken %-escape in its path' };
    }
  }
  // On the known hosts the user (always `git`) and `.git` say nothing about which repository; elsewhere both do.
  const bare = host.replace(/^[^@]*@/, '');
  const caseless = CASELESS_HOSTS.has(bare);
  if (caseless) host = bare;
  const trimmed = path.replace(/\/+$/, '');
  const segments = (caseless ? trimmed.replace(/\.git$/i, '') : trimmed).split('/');
  if (host === '' || segments.length === 0 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    return { ok: false, reason: 'the address names no repository path' };
  }
  // The default name drops `.git` everywhere (it names a folder, not the repository).
  const name = segments[segments.length - 1]!.replace(/\.git$/i, '');
  const repoPath = segments.join('/');
  // On GitHub, GitLab and Bitbucket every spelling names one repository (case too). Elsewhere an scp path is relative to
  // the user's home and an ssh:// one absolute: `host:repo` and `host/repo` are different repositories.
  if (caseless) return { ok: true, url, key: `${host}/${repoPath.toLowerCase()}`, name };
  // Elsewhere the transport is part of it too (an https and an ssh path may map to different repositories).
  return { ok: true, url, key: `${scp !== null ? 'scp' : url.slice(0, url.indexOf(':'))}://${host}${scp !== null ? ':' : '/'}${repoPath}`, name };
}
