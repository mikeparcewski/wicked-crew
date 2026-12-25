/** Model selection for the preview's headless chat launches. */
const prefixes = {
  claude: 'claude',
  codex: 'codex exec',
  copilot: 'copilot',
  opencode: 'opencode run',
  pi: 'pi',
} as const;

export const chatModelClis = Object.keys(prefixes);
export const chatModelId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function chatModelInvocation(seat: string, template: unknown, model: string, defaultModel?: string | null): string | null {
  const family = seat.split('#', 1)[0]!;
  if (!Object.hasOwn(prefixes, family) || !chatModelId.test(model) || typeof template !== 'string') return null;
  const prefix = prefixes[family as keyof typeof prefixes];
  // Only extend the known headless command. Leave custom wrappers and an operator-pinned model intact.
  if (defaultModel && template.startsWith(prefix + ' --model=' + defaultModel + ' ')) {
    return prefix + ' --model=' + model + template.slice(prefix.length + ' --model='.length + defaultModel.length);
  }
  if (!template.startsWith(prefix + ' ') || /(?:^|\s)(?:--model|-m)(?:[=\s]|$)/.test(template)) return null;
  // A glued option is self-contained when the engine adds the prompt's end-of-options guard.
  return `${prefix} --model=${model}${template.slice(prefix.length)}`;
}
