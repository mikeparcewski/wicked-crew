// crew#2013 (DES-2013 §7, coord ruling 1): the project graphs live under the daemon's state home and
// follow `--db`; `WICKED_CREW_PROJECT_GRAPH_ROOT` was a second path for that one concern and is no
// longer read. (`WICKED_ESTATE_REPO_GRAPH_ROOT`, the engine's per-repo graph root, stays.)
import { join, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectGraphDb, projectGraphRoot } from '../src/projects/graph-paths.js';
import { outsideDirs } from '../src/projects/repo-watch.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';

const armedStateHome = crewStateHome();
afterEach(() => {
  vi.unstubAllEnvs();
  setCrewStateHome(armedStateHome);
});

describe('WICKED_CREW_PROJECT_GRAPH_ROOT is retired (crew#2013)', () => {
  it('no longer moves the project graphs: the state home owns them', () => {
    vi.stubEnv('WICKED_CREW_PROJECT_GRAPH_ROOT', join(sep, 'ci', 'pg'));
    setCrewStateHome(join(sep, 'scratch', 'daemon-a'));
    expect(projectGraphRoot()).toBe(join(sep, 'scratch', 'daemon-a', 'project-graphs'));
    expect(projectGraphDb('proj_1')).toBe(join(sep, 'scratch', 'daemon-a', 'project-graphs', 'proj_1', 'code-graph.db'));
  });

  it('is no longer a checkout-watch exclusion; the state home and the estate repo-graph root still are', () => {
    const state = join(sep, 'scratch', 'daemon-a');
    const out = outsideDirs(state, {
      WICKED_CREW_PROJECT_GRAPH_ROOT: join(sep, 'elsewhere', 'graphs'),
      WICKED_ESTATE_REPO_GRAPH_ROOT: join(sep, 'estate', 'graphs'),
    });
    expect(out).not.toContain(resolve(join(sep, 'elsewhere', 'graphs')));
    expect(out).toContain(resolve(state));
    expect(out).toContain(resolve(join(sep, 'estate', 'graphs')));
  });
});
