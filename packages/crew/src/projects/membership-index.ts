/**
 * The run→project index the daemon tags `/ws` frames with (DES-PROJECT-001 §5.2: "the daemon
 * tags frames with `project_id` from the membership table" — no new socket, no engine change).
 *
 * A latency layer, NOT truth: the membership table in core.db is authoritative; this map exists
 * because the tag is applied on the synchronous event fan-out path where an engine read per frame
 * is unaffordable. Hydrate once at startup, then follow accepted project launches (including
 * App turns that bypass POST /runs) and explicit membership changes after they commit.
 */

import type { CoreAdapter, LaunchNotice } from '../core/adapter.js';

export class MembershipIndex {
  private readonly runToProject = new Map<string, string>();

  /**
   * Load every live `crew.run`/`crew.chat` membership from the engine. Best-effort: a pre-0.6.0
   * addon (no project surface) leaves the index empty — frames simply go untagged, which is the
   * pre-projects behavior, not an error.
   */
  async hydrate(adapter: CoreAdapter, log?: (msg: string) => void): Promise<void> {
    if (!adapter.projectsSupported()) return;
    try {
      const projects = await adapter.projectList();
      for (const project of projects) {
        for (const member of await adapter.projectMembers(project.id)) {
          if (member.member_kind === 'crew.run' || member.member_kind === 'crew.chat') {
            this.runToProject.set(member.member_ref, project.id);
          }
        }
      }
    } catch (err) {
      log?.(
        `[projects] membership-index hydrate failed (frames go untagged until the next write): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Core commits the membership and the run together. A resume must never undo a later detach. */
  onLaunch(notice: LaunchNotice): void {
    if (notice.kind === 'run' && notice.status === 'accepted' && notice.projectId !== undefined) {
      this.set(notice.id, notice.projectId);
    }
  }

  set(runOrChatId: string, projectId: string): void {
    this.runToProject.set(runOrChatId, projectId);
  }

  delete(runOrChatId: string): void {
    this.runToProject.delete(runOrChatId);
  }

  projectOf(runOrChatId: string): string | undefined {
    return this.runToProject.get(runOrChatId);
  }

  /** WT-W4: every run or chat id the index maps to `projectId` (the discovery view's member set). */
  runsOf(projectId: string): string[] {
    const out: string[] = [];
    for (const [id, project] of this.runToProject) if (project === projectId) out.push(id);
    return out;
  }
}
