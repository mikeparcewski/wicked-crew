/**
 * (crew#2011 C2) The environment every glab child of crew's runs in: a forge token in the daemon's environment
 * (GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN, CI_JOB_TOKEN), which glab would read before its own sign-in, is
 * dropped, so glab's sign-in for the host is the one credential, as the deliver script reads it (it unsets them).
 * `base` is the crew child env the CALL SITE builds with `childEnvWithBootEstateDb(process.env)`. Returns a copy.
 * A leaf module (it imports nothing), so the in-process GitLab tracker server (knowledge/trackers/gitlab-glab.ts), which
 * the MCP transport imports, shares it with delivery without importing the deliver module graph.
 */
export const GLAB_ENV_TOKENS = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN'] as const;
export function glabChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const n of GLAB_ENV_TOKENS) delete env[n];
  return env;
}
