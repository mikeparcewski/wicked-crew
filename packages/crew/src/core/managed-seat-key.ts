/** Managed profiles retain their routing key and use the base CLI connection. */
export function managedSeatProvider(key: string): string | null {
  return /^(claude|codex|copilot|opencode|pi)#studio_[0-9a-f]{32}$/.exec(key)?.[1] ?? null;
}
