import { z } from 'zod';
import { projectId } from './config.js';
import type { GitHubReader } from './github.js';
import { page } from './model.js';

export const listActivityInput = z.strictObject({ project_id: projectId, page: page.optional() });

// Requests between two members stay between them, so they are not part of the shared history.
const shared = ['start', 'progress', 'block', 'review', 'pause', 'finish', 'handoff', 'memory-save', 'memory-revise', 'memory-archive',
  'memory-verify', 'memory-link', 'task-create', 'task-update'];

/** Recent changes in one project: who did what to which item, from the audit trail and the session history. */
export class Activity {
  constructor(readonly reader: GitHubReader) {}

  async list(actor: string, raw: unknown) {
    const input = listActivityInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const { melo } = this.reader;
    const current = input.page ?? 1;
    const rows = melo.store.db.prepare(`SELECT * FROM (
        SELECT id AS row,0 AS kind,actor_id,action,object_id,NULL AS session_id,created_at FROM audit
          WHERE project_id=? AND action IN (${shared.map(() => '?').join(',')})
        UNION ALL
        SELECT e.id,1,s.actor_id,'session-'||e.state,NULL,s.id,e.created_at FROM session_events AS e JOIN sessions AS s ON s.id=e.session_id WHERE s.project_id=?
      ) ORDER BY created_at DESC,kind DESC,row DESC LIMIT 31 OFFSET ?`).all(project.id, ...shared, project.id, (current - 1) * 30);
    const title = {
      work: melo.store.db.prepare('SELECT title FROM work WHERE id=? AND project_id=?'),
      handoff: melo.store.db.prepare('SELECT title FROM handoffs JOIN work ON work.id=work_id WHERE handoffs.id=? AND project_id=?'),
      memory: melo.store.db.prepare(`SELECT title FROM memory_entries AS e JOIN memory_revisions AS r ON r.memory_id=e.id AND r.revision=e.latest_revision
        WHERE e.id=? AND e.project_id=?`),
      task: melo.store.db.prepare('SELECT title FROM tasks WHERE id=? AND project_id=?'),
      session: melo.store.db.prepare("SELECT client||COALESCE(' · '||branch,'') AS title FROM sessions WHERE id=? AND project_id=?"),
    };
    return {
      items: rows.slice(0, 30).map(row => {
        const action = String(row.action);
        const type = row.session_id ? 'session' : action === 'handoff' ? 'handoff' : action.startsWith('memory-') ? 'memory' : action.startsWith('task-') ? 'task' : 'work';
        const id = row.session_id ? String(row.session_id) : Number(row.object_id);
        return { at: String(row.created_at), developer: melo.actorLabel(String(row.actor_id)), action, object: type, id,
          title: String(title[type].get(id, project.id)?.title ?? '') };
      }),
      next_page: rows.length > 30 ? current + 1 : null,
    };
  }
}
