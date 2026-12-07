/**
 * Studio OS behaviour 8, "Capture anything": transcripts, photos and notes become intents,
 * decisions and memories in the right project — PROPOSED, never silently learned.
 *
 *   POST /projects/:id/capture   notes + text files + photos land in a per-run inbox on the daemon
 *                                host, and a small repo-less team run is launched THROUGH `POST /runs`
 *                                (one launch path: membership, the state-home and roster checks, the
 *                                audit trail), filed to the project, one read-only `understand` step.
 *                                The run's only output is proposals in the EXISTING estate queue
 *                                (`proposal.submit`), reviewed on `/proposals` like everything else.
 *
 * And the review's "edit" verb, {@link approveEdited}: estate has no proposal edit, so an accept WITH
 * an edit submits the edited copy to the same queue, approves the copy, then rejects the original.
 *
 * Confidentiality ("patterns cross projects; client details never do") is estate's facet admission:
 * a memory faceted `project:<id>` is recalled only under an intent naming that project, and the
 * garden shim stamps the run's project onto every proposal it files. Crossing projects is therefore
 * only ever a human accept that names `reach: "pattern"`, on a memory-class capture — the copy then
 * drops its `project`/`repo` facets. Everything else (what is an intent, a decision, a memory; which
 * seat reads the photo) is the team's judgment, stated in the brief, not code here.
 */

import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { wickedHomeDir } from '../core/wicked-home.js';
import { z } from '../zod.js';
import { refuseStaleReplacement } from '../learnings/replacement-lineage.js';
import { API_PREFIX } from './api-prefix.js';

const V = API_PREFIX;

/** Notes are prose; a transcript is the biggest thing a person pastes. */
export const CAPTURE_NOTES_MAX_BYTES = 256 * 1024;
/** One dropped text file (a transcript, a meeting note). */
export const CAPTURE_TEXT_MAX_BYTES = 512 * 1024;
/** One decoded photo — a phone camera JPEG fits with room. */
export const CAPTURE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Every decoded byte of one capture together. */
export const CAPTURE_TOTAL_MAX_BYTES = 24 * 1024 * 1024;
export const CAPTURE_MAX_FILES = 8;
/** The route's JSON body limit: the decoded total as base64 (4/3) plus the JSON around it. */
export const CAPTURE_BODY_LIMIT = Math.ceil((CAPTURE_TOTAL_MAX_BYTES * 4) / 3) + 1024 * 1024;

/** The image types a vision-capable seat reads, and the extension each lands with. */
export const CAPTURE_IMAGE_TYPES: Readonly<Record<string, readonly string[]>> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
};

const NameSchema = z.string().min(1).max(128);
const CaptureTextFileSchema = z.strictObject({ name: NameSchema, text: z.string() });
const CaptureImageFileSchema = z.strictObject({ name: NameSchema, mediaType: z.string().min(1), dataBase64: z.string().min(1) });

export const CaptureSchema = z.strictObject({
  notes: z.string().optional(),
  files: z.array(z.union([CaptureTextFileSchema, CaptureImageFileSchema])).max(CAPTURE_MAX_FILES).optional(),
  /** wicked-core#850 — the explicit reduced-assurance opt-in, forwarded to `POST /runs` only when `true`. */
  reducedAssurance: z.boolean().optional(),
  /** (crew#1884) The person's stand-in choice, forwarded to `POST /runs` (which asks it and refuses it with
   *  `reducedAssurance` or from a worker's bearer). */
  standIns: z.literal(true).optional(),
});

/** `POST /proposals/:id/approve` body — present only for an accept WITH an edit. */
export const ApproveEditSchema = z.strictObject({
  content: z.string().trim().min(1).max(16 * 1024).optional(),
  reach: z.enum(['project', 'pattern', 'operator']).optional(),
});

/** The memory tiers a person may file into (studio#1095): a fact, a how-to, or something that happened. */
export const FILE_PROPOSAL_TIERS = ['semantic', 'procedural', 'episodic'] as const;

/** `POST /proposals` body — one memory a person files from a skin (studio's takes, the Memory page). Strict: the
 *  kind (`memory`) and the capture marker are the daemon's, never the caller's. The tier is one of
 *  {@link FILE_PROPOSAL_TIERS} (default `semantic`); `project` and `repo` become the matching facets. */
export const FileProposalSchema = z.strictObject({
  content: z.string().trim().min(1).max(4000),
  project: z.string().trim().min(1).max(128).optional(),
  repo: z.string().trim().min(1).max(256).optional(),
  tier: z.enum(FILE_PROPOSAL_TIERS).optional(),
  source: z.string().trim().min(1).max(256).optional(),
});

/** Where a capture's materials land: a per-run inbox on the daemon host (the steering-author
 *  pattern — runs read the daemon's filesystem; only paths ride the problem statement).
 *  `WICKED_CAPTURE_INBOX_DIR`, else `${WICKED_HOME:-~/.wicked}/capture-inbox` (crew#1802). */
export function captureInboxDir(runId: string): string {
  return join(wickedHomeDir('WICKED_CAPTURE_INBOX_DIR', 'capture-inbox'), runId);
}

/**
 * The capture inbox of each capture launch in flight, keyed by its run id. A worker's boundary is
 * {sandbox, extraWriteRoots, ~/.claude/plugins} — even READS outside it are denied — so the run must
 * declare its inbox as an extra root (the steering-author inbox does the same). `POST /runs` takes
 * no roots from its body; it reads this in-process entry for the run id the capture route minted
 * (a fresh UUID), so the root is never something a caller can ask for.
 */
export const captureLaunchRoots = new Map<string, string>();

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Caller names are display text, never paths: basename + charset scrub + an index prefix. */
function safeName(index: number, name: string, forceExt?: readonly string[]): string {
  let scrubbed = basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (forceExt !== undefined && !forceExt.includes(extname(scrubbed).toLowerCase())) {
    scrubbed = `${scrubbed}${forceExt[0]}`;
  }
  return `${index}-${scrubbed}`;
}

/** The brief the capture run reads: the materials and the filing contract, in one file so the
 *  problem statement stays one short line. */
export function captureBrief(projectId: string, paths: readonly string[]): string {
  const project = JSON.stringify({ project: projectId });
  return [
    `# Capture brief — project ${projectId}`,
    '',
    `The user dropped these materials on project ${projectId}. Read every one; an image needs a`,
    'vision-capable read (open the file and look at it — a whiteboard photo is text and diagrams).',
    '',
    ...paths.map((p) => `- ${p}`),
    '',
    "File what they contain as proposals for the user's review — nothing you file is used until",
    'the user accepts it. One proposal per item, through the estate proposal tool (the wicked-garden',
    "estate shim: `wicked-garden run scripts/_estate_client.py --readonly propose '<json>'`, or the",
    'wicked-estate `proposal.submit` tool), with kind_type "memory" and:',
    '',
    `- an INTENT — work the user wants done next, one sentence someone could launch: payload {"content":"…","tier":"episodic","capture":"intent"}, facets ${project}`,
    `- a CHOICE — something the team chose, and why (a memory, not a rule): payload {"content":"…","tier":"semantic","capture":"choice"}, facets ${project}`,
    `- a MEMORY about this project — a durable fact about its work: payload {"content":"…","tier":"semantic" or "procedural","capture":"memory"}, facets ${project}.`,
    '  If it is a general pattern that would help on ANY project, write it with no client names, people,',
    '  systems or data and add "reach":"pattern" to the payload — the user decides whether it crosses projects.',
    `- a MEMORY about how the user works — their style, preferences, the extra steps they always take: payload {"content":"…","tier":"semantic" or "procedural","capture":"memory","reach":"operator"}, facets ${project}. It stays in this project until the user, approving it, makes it apply to every project.`,
    `- a RULE the team must follow from now on (something a change can be checked against): kind_type "policy:<architecture|development|security|testing|operations|compliance|design-ux>", payload {"rule":"…","severity":"info|warn|error|critical","capture":"rule","reach":"operator"}, facets ${project}.`,
    '  A rule the user states applies to every project ("reach":"operator") unless the materials tie it to this',
    '  project or one of its repos: then "reach":"project" (add "repo":"<name>" to the facets for a repo).',
    '',
    'File only what the materials say; never invent. Never include secrets, credentials or personal',
    'data. Filing nothing is fine. Change no code and no file. Report what you filed.',
    '',
  ].join('\n');
}

type Material = { file: string; bytes: Buffer };

/** Validate and lay out the capture's materials, or name the first refusal (a 400). */
function materialsOf(body: z.infer<typeof CaptureSchema>): Material[] | string {
  const out: Material[] = [];
  let total = 0;
  const notes = body.notes ?? '';
  if (notes.trim() !== '') {
    const bytes = Buffer.from(notes, 'utf8');
    if (bytes.length > CAPTURE_NOTES_MAX_BYTES) {
      return `notes is ${bytes.length} bytes, over the ${CAPTURE_NOTES_MAX_BYTES}-byte cap — drop a long transcript as a file`;
    }
    out.push({ file: safeName(out.length, 'notes.md'), bytes });
    total += bytes.length;
  }
  for (const [i, f] of (body.files ?? []).entries()) {
    let bytes: Buffer;
    let file: string;
    if ('text' in f) {
      bytes = Buffer.from(f.text, 'utf8');
      if (bytes.length > CAPTURE_TEXT_MAX_BYTES) {
        return `files[${i}] is ${bytes.length} bytes, over the ${CAPTURE_TEXT_MAX_BYTES}-byte per-file cap`;
      }
      file = safeName(out.length, f.name);
    } else {
      const exts = CAPTURE_IMAGE_TYPES[f.mediaType];
      if (exts === undefined) {
        return `files[${i}]: mediaType ${JSON.stringify(f.mediaType)} is not one a vision seat reads — use one of ${Object.keys(CAPTURE_IMAGE_TYPES).join(', ')}`;
      }
      if (f.dataBase64.length % 4 !== 0 || !BASE64.test(f.dataBase64)) {
        return `files[${i}]: dataBase64 is not base64`;
      }
      bytes = Buffer.from(f.dataBase64, 'base64');
      if (bytes.length > CAPTURE_IMAGE_MAX_BYTES) {
        return `files[${i}] is ${bytes.length} bytes, over the ${CAPTURE_IMAGE_MAX_BYTES}-byte per-image cap`;
      }
      file = safeName(out.length, f.name, exts);
    }
    if (bytes.length === 0) return `files[${i}] is empty`;
    total += bytes.length;
    out.push({ file, bytes });
  }
  if (out.length === 0) return 'a capture needs notes or at least one file';
  if (total > CAPTURE_TOTAL_MAX_BYTES) {
    return `the capture is ${total} bytes, over the ${CAPTURE_TOTAL_MAX_BYTES}-byte total cap`;
  }
  return out;
}

export function registerCaptureRoutes(app: FastifyInstance): void {
  app.post(
    `${V}/projects/:id/capture`,
    {
      bodyLimit: CAPTURE_BODY_LIMIT,
      config: {
        manifest: {
          requestType: 'CaptureBody',
          responseType: 'CaptureResponse',
          // Every non-201 besides the body 400s is POST /runs' own answer, passed through.
          // 413: a body past CAPTURE_BODY_LIMIT, refused by the framework before the handler.
          statusCodes: [201, 400, 403, 404, 409, 413, 422, 501],
        },
      },
    },
    async (req, reply) => {
      const parsed = CaptureSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid capture body', details: parsed.error.issues });
      }
      const materials = materialsOf(parsed.data);
      if (typeof materials === 'string') return reply.code(400).send({ error: materials });
      const projectId = (req.params as { id: string }).id;
      const runId = randomUUID();
      const dir = captureInboxDir(runId);
      await fsp.mkdir(dir, { recursive: true });
      const paths: string[] = [];
      for (const m of materials) {
        const target = join(dir, m.file);
        await fsp.writeFile(target, m.bytes);
        paths.push(target);
      }
      const briefPath = join(dir, 'CAPTURE.md');
      await fsp.writeFile(briefPath, captureBrief(projectId, paths), 'utf8');
      // The launch IS `POST /runs` — injected, so this route owns no second launch path.
      const auth = req.headers.authorization;
      captureLaunchRoots.set(runId, dir);
      const launched = await app.inject({
        method: 'POST',
        url: `${V}/runs`,
        headers: { 'content-type': 'application/json', ...(auth !== undefined ? { authorization: auth } : {}) },
        payload: {
          problem: `Capture for project ${projectId}: follow the capture brief at ${briefPath} — read every material it lists and file what they contain as proposals for the user's review. Change no code and no file.`,
          sessionId: runId,
          projectId,
          plan: { steps: [{ catalog: 'understand', id: 'capture' }] },
          deliver: 'none',
          ...(parsed.data.reducedAssurance === true ? { reducedAssurance: true } : {}),
          ...(parsed.data.standIns === true ? { standIns: true } : {}),
        },
      }).finally(() => captureLaunchRoots.delete(runId));
      if (launched.statusCode !== 201) {
        await fsp.rm(dir, { recursive: true, force: true });
        return reply.code(launched.statusCode).type('application/json').send(launched.body);
      }
      // wicked-core#850: the launch's one-CLI assurance notice reaches the caller (codex r2 on crew#923).
      const { assuranceNotice } = launched.json() as { assuranceNotice?: unknown };
      return reply.code(201).send({ runId, ...(assuranceNotice !== undefined ? { assuranceNotice } : {}) });
    },
  );
}

type EstateTool = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

/** The outcome of {@link approveEdited}: an HTTP status and its body. */
export type EditedApproval = { status: number; body: Record<string, unknown> };

/**
 * Accept a pending MEMORY proposal WITH an edit — submit the edited copy, approve the copy, then
 * reject the original — and return the copy's approve outcome plus `edited: {from, to}`. The
 * original stays pending until the copy is approved, so a failed approve loses nothing (the copy is
 * withdrawn, so a retry leaves no duplicate pending); a reject
 * that fails AFTER the approve answers 200 with `edited.originalPending: true` (the edit landed;
 * the original is still in the queue for the person to reject), never a 502 inviting a retry that
 * would promote a second copy. A
 * `reach: "pattern"` copy drops the `project` and `repo` facets (it may now be recalled on any
 * project); it is refused on anything but a captured memory (`payload.capture: "memory"`) — a
 * decision or an intent is always the project's, and a memory no capture filed is not this verb's. A
 * `reach: "project"` row keeps (or, when the worker filed none, gains) the project facet — the
 * capture run's project, read from `projectOf(provenance.run_id)`. When nothing changes, the
 * original is approved as filed (no copy).
 */
export async function approveEdited(
  estateTool: EstateTool,
  id: string,
  edit: z.infer<typeof ApproveEditSchema>,
  projectOf: (runId: string) => string | undefined,
  /** (crew#1261) Told of each rejection this accept makes: the original replaced by its copy, or the copy withdrawn. */
  decided?: (proposalId: string, reason: 'replaced-by-edit' | 'withdrawn-copy' | 'stale', copyId?: string) => void,
): Promise<EditedApproval> {
  // estate has no compare-and-swap: two accepts of one proposal racing (a double click, two tabs)
  // would each promote a copy. One daemon, so one accept per proposal at a time is enough.
  if (editsInFlight.has(id)) {
    return { status: 409, body: { error: `proposal ${id} is already being accepted` } };
  }
  editsInFlight.add(id);
  try {
    return await acceptEdited(estateTool, id, edit, projectOf, decided);
  } finally {
    editsInFlight.delete(id);
  }
}

/** The proposal ids with an accept-with-edit in flight (see {@link approveEdited}). */
const editsInFlight = new Set<string>();

/** A plain approve or a reject of a proposal whose accept-with-edit is in flight is refused (409):
 *  it would decide the original while the edit is promoting its copy. */
export function editInFlight(id: string): boolean {
  return editsInFlight.has(id);
}

async function acceptEdited(
  estateTool: EstateTool,
  id: string,
  edit: z.infer<typeof ApproveEditSchema>,
  projectOf: (runId: string) => string | undefined,
  decided?: (proposalId: string, reason: 'replaced-by-edit' | 'withdrawn-copy' | 'stale', copyId?: string) => void,
): Promise<EditedApproval> {
  const listed = (await estateTool('proposal.list', { state: 'pending' })) as {
    proposals?: {
      id: string;
      kind_type: string;
      payload: unknown;
      facets: Record<string, string>;
      provenance?: Record<string, string>;
    }[];
  };
  const row = (listed.proposals ?? []).find((p) => p.id === id);
  if (row === undefined) return { status: 404, body: { error: `no pending proposal ${id}` } };
  if (row.kind_type !== 'memory') {
    return {
      status: 400,
      body: { error: `only a memory proposal can be accepted with an edit (this is ${row.kind_type}); accept or reject it as filed` },
    };
  }
  // crew#1546: a stale replacement of an edited learning is refused and rejected here too (see the plain approve).
  const stale = await refuseStaleReplacement(estateTool, id, row.payload, (pid) => decided?.(pid, 'stale'));
  if (stale !== null) return { status: 409, body: { error: stale, code: 'stale_replacement' } };
  const payload = { ...(typeof row.payload === 'object' && row.payload !== null ? row.payload : {}) } as Record<string, unknown>;
  const capture = payload['capture'];
  if (edit.reach === 'pattern' && capture !== 'memory') {
    const what = typeof capture === 'string' ? `a ${capture}` : 'a proposal that is not a captured memory';
    return { status: 400, body: { error: `${what} stays with its project — only a captured memory can cross projects` } };
  }
  const facets = { ...row.facets };
  if (edit.reach === 'pattern') {
    delete facets['project'];
    delete facets['repo'];
  } else if (edit.reach === 'project' && facets['project'] === undefined) {
    const runId = row.provenance?.['run_id'];
    const project = runId === undefined ? undefined : projectOf(runId);
    // crew#2096: a learning from a run filed into no project (a repository's capture) is kept on its repo.
    if (project !== undefined) facets['project'] = project;
    else if (facets['repo'] === undefined) {
      return { status: 400, body: { error: `proposal ${id} names no project or repo to keep it in, and no project files the run that proposed it` } };
    }
  }
  const sameFacets =
    Object.keys(facets).length === Object.keys(row.facets).length &&
    Object.entries(facets).every(([k, v]) => row.facets[k] === v);
  // A reach the row was not filed with is a change of its own, in either direction (`operator`
  // changes no facet here: estate drops project/repo when it lands an operator memory).
  const filedReach = typeof payload['reach'] === 'string' ? payload['reach'] : 'project';
  const sameReach = edit.reach === undefined || edit.reach === filedReach;
  if ((edit.content === undefined || edit.content === payload['content']) && sameFacets && sameReach) {
    // Nothing the store keeps would change: approve the original as filed.
    return { status: 200, body: (await estateTool('proposal.approve', { id })) as Record<string, unknown> };
  }
  if (edit.content !== undefined) payload['content'] = edit.content;
  if (edit.reach !== undefined) payload['reach'] = edit.reach;
  payload['edited_from'] = id;
  const submitted = (await estateTool('proposal.submit', { kind_type: 'memory', payload, facets })) as { id?: unknown };
  if (typeof submitted.id !== 'string' || submitted.id === '') {
    throw new Error('proposal.submit returned no id for the edited copy');
  }
  const copy = submitted.id;
  let approved: Record<string, unknown>;
  try {
    approved = (await estateTool('proposal.approve', { id: copy })) as Record<string, unknown>;
  } catch (err) {
    // Withdraw the copy so a retry of this accept leaves no stray duplicate pending in review.
    if (await estateTool('proposal.reject', { id: copy }).then(() => true, () => false)) decided?.(copy, 'withdrawn-copy');
    throw err;
  }
  const edited: Record<string, unknown> = { from: id, to: copy };
  try {
    await estateTool('proposal.reject', { id });
    decided?.(id, 'replaced-by-edit', copy);
  } catch {
    edited['originalPending'] = true;
  }
  return { status: 200, body: { ...approved, edited } };
}
