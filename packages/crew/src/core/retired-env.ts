// Retired environment variables (crew#2013, DES-2013 §7): each was a second path for one concern,
// or a hatch that contradicted a guard, and none is read any more. A host that still sets one is
// told once at boot, by name, with what replaced it. This is a notice, not a fallback: the value is
// never used. The engine runs in this process, so its retired names are listed here too.

interface Retired {
  name: string;
  /** What to do instead, in the operator's words. */
  instead: (value: string) => string;
}

const RETIRED: Retired[] = [
  {
    name: 'WICKED_CODEX_WORKTREE_OK',
    instead: () =>
      'codex seats follow the worktree bench on every host-floor run bound to a repository; run seats on the ' +
      'container floor (WICKED_SEAT_FLOOR=container, the default) to keep codex there',
  },
  {
    name: 'WICKED_ESTATE_EXE',
    instead: (v) => `set WICKED_ESTATE_BIN instead (the one name crew and the engine both read), e.g. WICKED_ESTATE_BIN=${v}`,
  },
  {
    name: 'WICKED_INTERACTIVE_ROOT',
    instead: (v) =>
      `bind each project's interactiveRoot (project settings) to ${v} to keep serving the documents there; ` +
      'unbound projects use the default docs root under the state home',
  },
  { name: 'WICKED_CREW_INSIGHTS', instead: () => 'the insights file lives under the state home (follows --db)' },
  { name: 'WICKED_CREW_SCHEDULES', instead: () => 'the schedules file lives under the state home (follows --db)' },
  { name: 'WICKED_CREW_LEARN_SCHEDULES', instead: () => 'the learn schedules file lives under the state home (follows --db)' },
  { name: 'WICKED_CREW_SKILL_USAGE', instead: () => 'the skill usage file lives under the state home (follows --db)' },
];

/** One line per retired variable that `env` sets (non-blank), naming it and its replacement. */
export function retiredEnvNotices(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const r of RETIRED) {
    const v = env[r.name];
    if (v === undefined || v.trim() === '') continue;
    out.push(`${r.name} is set but no longer read (crew#2013): ${r.instead(v.trim())}.`);
  }
  return out;
}
