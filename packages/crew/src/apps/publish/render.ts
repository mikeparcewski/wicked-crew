/**
 * (CONTRACT-CS2 §P2) The publish check's fixture RENDER: crew's conformance Python drives the standalone
 * runtime over a loopback server, showing every page, every filter change and every prepared action's card at
 * two viewports, and records PNGs + a report. It is the QE evidence a publish run's `check` step carries.
 *
 * The harness:
 *  - copies B's `appsRuntime().dir` (`runtime.js`, `runtime.css`, `fixture.html`, `fixture.js`) into a temp dir and writes
 *    `fixture.json` = `{ spec, cards }` beside them (the cards from the pure builder, apps/actions/card.ts);
 *  - runs `scripts/apps-render.py --dir <tmp> --out <tmp>/out`, which serves `<tmp>` on a loopback port with a
 *    strict CSP and drives `window.__wkFixture` (§P4) at 1440x900 and 390x844;
 *  - reads `out/report.json` and the PNGs beside it as the evidence.
 *
 * Any failure — no Python interpreter, no browser, the script's own non-zero exit, a missing or malformed
 * report, a runtime error or a page that did not render — answers `{ ok: false }`: the publish check never
 * passes on a render it could not run. The whole render is capped (3 minutes) and never touches a source.
 */

import { cpSync, lstatSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AppActionCard, AppSpec } from '../../core/types.js';
import { execCapped } from '../../core/exec.js';
import { CONFORMANCE_PLAYWRIGHT_PY39_VERSION, CONFORMANCE_PLAYWRIGHT_VERSION, conformancePin, conformanceRuntimeReady, conformanceRuntimeRoot, conformanceVenvDir, ENGINE_CONFORMANCE_PYTHON_ENV, managedChromium, sharedConformanceProvisioner, venvPython } from '../../editors/conformance-runtime.js';

/** How long the whole render may take (DES §9.3: capped at 3 minutes). */
export const RENDER_TIMEOUT_MS = 3 * 60 * 1000;

/** One rendered page at one viewport. */
export interface RenderPage {
  page: string;
  width: number;
  shot: string;
  /** Set when the content was taller than the shot cap, so the picture stops short of the page's end. */
  truncated?: boolean;
  errors: string[];
}

/** The render script's own report (`out/report.json`). */
export interface RenderReport {
  pages: RenderPage[];
  filters: unknown[];
  actions: unknown[];
  errors: string[];
}

export interface RenderInput {
  /** B's `appsRuntime()`: the standalone runtime dir and JS/CSS contents. */
  runtime: { dir: string; js: string; css: string };
  fixture: { spec: AppSpec; cards: Record<string, AppActionCard> };
  env?: NodeJS.ProcessEnv;
  /** TESTS: override the interpreter and the script path. */
  python?: string;
  scriptPath?: string;
}

export type RenderResult =
  | { ok: true; report: RenderReport; evidence: Array<{ path: string; base64: string }> }
  | { ok: false; reason: string };

/** `scripts/apps-render.py`, resolved from this module (`dist/apps/publish/render.js` → package root → `scripts/`). */
export function appsRenderScript(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'apps-render.py');
}

/**
 * The Python interpreter that runs the render: the engine's conformance interpreter when it is set
 * ({@link ENGINE_CONFORMANCE_PYTHON_ENV}), else crew's own provisioned runtime when it is ready. `null` when
 * neither exists (the host has no headless browser): the caller answers `render_unavailable`.
 */
export function renderPython(env: NodeJS.ProcessEnv = process.env, strict = true): string | null {
  const root = conformanceRuntimeRoot(env);
  const managed = venvPython(conformanceVenvDir(root, env));
  const named = (env[ENGINE_CONFORMANCE_PYTHON_ENV] ?? '').trim();
  // The daemon exports crew's OWN managed path at boot, before the venv exists: only a value that differs from it is
  // the operator's. The managed venv counts only when its provisioned marker is there and its browser exists (a
  // half-made venv, a killed provisioning or a pruned browser cache is not ready; crew#2252 review B1/F1).
  if (named !== '' && named !== managed) return existsSync(named) ? named : null;
  // `strict` (the check's "is it made?") also wants the recorded headless shell; the render itself (loose) does not, so a
  // host whose shell path was never recorded keeps rendering as it did.
  if (conformanceRuntimeReady(root, env) && (!strict || managedChromium(root, env) !== null) && existsSync(managed)) return managed;
  return null;
}

export const PAGE_RENDERER_NOTICE = 'preparing the page renderer (one-time download from PyPI and the Playwright CDN, about 720 MB on disk; kept in the OS cache dir and reused)';

/**
 * The fix by hand, setting first (crew#2250). A venv made by hand has no provisioned marker, so crew trusts it only
 * through the setting, in a directory beside its own; the pin is the one that interpreter can install.
 */
export function renderFixLine(env: NodeJS.ProcessEnv = process.env, pin: string = conformancePin(env)): string {
  const venv = join(conformanceRuntimeRoot(env), 'venv-manual');
  const py = venvPython(venv);
  return `To fix it, set ${ENGINE_CONFORMANCE_PYTHON_ENV} to a Python that has Playwright and its Chromium, and restart crew. For example: python3 -m venv "${venv}" && "${py}" -m pip install playwright==${pin} && "${py}" -m playwright install chromium, then set ${ENGINE_CONFORMANCE_PYTHON_ENV}="${py}" (playwright ${CONFORMANCE_PLAYWRIGHT_VERSION} needs Python 3.10 or newer; Python 3.9 takes ${CONFORMANCE_PLAYWRIGHT_PY39_VERSION}; crew does not trust a hand-made venv at its own cache path, which has no provisioned marker)`;
}

/**
 * (crew#2250) Make the page renderer when this host has none: crew's own shared provisioner (the editor-install one:
 * pinned Playwright in a private venv, OS cache dir). Never when the operator named their own interpreter: a named
 * one that is missing is refused with the fact, not replaced by a download. A failure names the fix commands.
 */
export async function prepareRenderer(
  env: NodeJS.ProcessEnv = process.env,
  provision: () => Promise<{ ok: true; python: string } | { ok: false; error: string; pin?: string }> = sharedConformanceProvisioner,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const named = (env[ENGINE_CONFORMANCE_PYTHON_ENV] ?? '').trim();
  const managed = venvPython(conformanceVenvDir(conformanceRuntimeRoot(env), env));
  if (named !== '' && named !== managed && existsSync(named)) return { ok: true };
  if (named !== '' && named !== managed) return { ok: false, error: `${ENGINE_CONFORMANCE_PYTHON_ENV} names a Python that does not exist, so crew did not download one` };
  let r: Awaited<ReturnType<typeof provision>>;
  try {
    r = await provision();
  } catch (err) {
    r = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (r.ok) return { ok: true };
  return { ok: false, error: `${r.error.replace(/\. On this host, run: .*$/, '')}. ${renderFixLine(env, r.pin)}` };
}

/** Run the fixture render; `{ ok: false }` on any failure (the caller maps it to `render_unavailable`). */
export async function renderFixture(input: RenderInput): Promise<RenderResult> {
  const env = input.env ?? process.env;
  const python = input.python ?? renderPython(env, false);
  if (python === null) return { ok: false, reason: 'no conformance Python runtime (no headless browser to render the fixture)' };
  const script = input.scriptPath ?? appsRenderScript();
  if (!existsSync(script)) return { ok: false, reason: `the render script is missing (${script})` };
  const dir = input.runtime.dir;
  for (const f of ['runtime.js', 'runtime.css', 'fixture.html', 'fixture.js']) {
    if (!existsSync(join(dir, f)) || !lstatSync(join(dir, f)).isFile()) return { ok: false, reason: `the standalone runtime has no ${f}` };
  }

  const work = mkdtempSync(join(tmpdir(), 'wicked-apps-render-'));
  try {
    // The resolver's js/css are contents, not names. Copy only the fixed fixture asset set.
    for (const name of ['runtime.js', 'runtime.css', 'fixture.html', 'fixture.js']) cpSync(join(dir, name), join(work, name));
    writeFileSync(join(work, 'fixture.json'), JSON.stringify(input.fixture), 'utf8');
    const out = join(work, 'out');
    mkdirSync(out, { recursive: true });

    try {
      await execCapped(python, [script, '--dir', work, '--out', out], { timeout: RENDER_TIMEOUT_MS, env, maxBuffer: 8 * 1024 * 1024 });
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      return { ok: false, reason: `the render script failed: ${(stderr || (err instanceof Error ? err.message : String(err))).slice(0, 600)}` };
    }

    const reportPath = join(out, 'report.json');
    if (!existsSync(reportPath)) return { ok: false, reason: 'the render produced no report.json' };
    let report: RenderReport;
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8')) as RenderReport;
    } catch {
      return { ok: false, reason: 'the render report.json is not JSON' };
    }
    if (!Array.isArray(report.pages) || report.pages.length === 0) return { ok: false, reason: 'the render rendered no page' };
    if (!Array.isArray(report.errors) || !Array.isArray(report.filters) || !Array.isArray(report.actions)) return { ok: false, reason: 'the render report is incomplete' };
    if (report.errors.length > 0) return { ok: false, reason: `the render reported errors: ${report.errors.slice(0, 5).join('; ').slice(0, 400)}` };
    for (const p of report.pages) {
      if (typeof p.shot !== 'string' || !/^[a-z0-9._-]+\.png$/.test(p.shot) || !existsSync(join(out, p.shot)) || !lstatSync(join(out, p.shot)).isFile()) return { ok: false, reason: `the render named a shot it did not write (${p.page} at ${p.width})` };
      if (!Array.isArray(p.errors)) return { ok: false, reason: 'a page has no error report' };
      if (p.errors.length > 0) return { ok: false, reason: `the ${p.page} page reported errors at ${p.width}: ${p.errors.slice(0, 3).join('; ').slice(0, 300)}` };
    }

    for (const width of [1440, 390]) {
      for (const page of input.fixture.spec.pages) {
        if (!report.pages.some((p) => p.page === page.id && p.width === width)) return { ok: false, reason: `the render missed page ${page.id} at ${width}` };
      }
      for (const action of input.fixture.spec.actions) {
        if (!report.actions.some((a) => typeof a === 'object' && a !== null && 'id' in a && a.id === action.id && 'width' in a && a.width === width)) return { ok: false, reason: `the render missed action ${action.id} at ${width}` };
      }
    }

    // The evidence: report.json and every file beside it (the PNGs), each base64.
    const evidence: Array<{ path: string; base64: string }> = [];
    for (const name of readdirSync(out).sort()) {
      if (!/^(?:report\.json|[a-z0-9._-]+\.png)$/.test(name) || !lstatSync(join(out, name)).isFile()) return { ok: false, reason: 'the render wrote an unexpected evidence entry' };
      evidence.push({ path: `out/${name}`, base64: readFileSync(join(out, name)).toString('base64') });
    }
    return { ok: true, report, evidence };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
