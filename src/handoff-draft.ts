import { z } from 'zod';
import { projectId } from './config.js';
import type { Project } from './config.js';
import { Conflicts } from './conflicts.js';
import type { GitHubReader } from './github.js';
import { UserError, numericId } from './model.js';
import type { Work } from './model.js';
import { Sessions } from './sessions.js';

export const draftHandoffInput = z.strictObject({ project_id: projectId, work_id: numericId.optional() });

type Origin = 'observed' | 'reported' | 'missing';
type TestRun = { command: string; outcome: string; summary?: string; at: string; observed: boolean };

/** Keeps whole entries, so a cut never leaves half a file name. */
function fit(lines: string[], max: number, rest: (count: number) => string) {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > max - 40) return [...kept, rest(lines.length - kept.length)].join('\n');
    kept.push(line);
    length += line.length + 1;
  }
  return kept.join('\n');
}

/**
 * Prepares a handoff from what melo already knows. Nothing is saved: the author reviews the draft and calls
 * save_handoff. Every field says whether a program observed it or somebody reported it.
 */
export class HandoffDrafts {
  private readonly sessions: Sessions;
  private readonly conflicts: Conflicts;
  constructor(readonly reader: GitHubReader) { this.sessions = new Sessions(reader); this.conflicts = new Conflicts(reader); }
  private get melo() { return this.reader.melo; }
  private get db() { return this.melo.store.db; }

  /** The caller's unfinished work whose session ended or changed after the last handoff. */
  candidates(project: Project, actor: string) {
    return this.db.prepare(`SELECT w.id,w.title,w.status,w.branch,w.issue,max(s.activity_at) AS last_activity_at,
        max(CASE WHEN s.reported='closed' THEN 1 ELSE 0 END) AS closed,(SELECT max(created_at) FROM handoffs WHERE work_id=w.id) AS last_handoff_at
      FROM work AS w JOIN sessions AS s ON s.work_id=w.id WHERE w.project_id=? AND w.actor_id=? AND w.status<>'finished'
      GROUP BY w.id HAVING last_handoff_at IS NULL OR last_activity_at>last_handoff_at ORDER BY closed DESC,last_activity_at DESC LIMIT 10`)
      .all(project.id, actor).map(row => ({ work_id: Number(row.id), title: row.title, status: row.status, branch: row.branch, issue: row.issue,
        last_activity_at: row.last_activity_at, last_handoff_at: row.last_handoff_at, session_closed: !!row.closed }));
  }

  async draft(actor: string, raw: unknown) {
    const input = draftHandoffInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    if (!input.work_id) return { project_id: project.id, candidates: this.candidates(project, actor) };
    const work: Work = this.melo.getWork(actor, input.work_id);
    if (work.project_id !== project.id) throw new UserError('作業を参照または更新できません', 'not_available');

    const ids = this.db.prepare('SELECT id FROM sessions WHERE work_id=? ORDER BY activity_at DESC LIMIT 5').all(work.id).map(row => String(row.id));
    const sessions = await Promise.all(ids.map(id => this.sessions.get(actor, { project_id: project.id, session_id: id })));
    const latest = sessions[0];
    // Only the local agent sees an exit status. A session that an AI describes itself stays a report.
    const tests = sessions.flatMap(session => (session.tests as TestRun[])
      .map(run => ({ ...run, observed: run.observed && session.source === 'local_agent' }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 6);
    const files = latest && 'files' in latest ? latest.files ?? [] : [];
    const overlaps = latest ? this.conflicts.find(project, side => ids.includes(side.session_id)).filter(item => item.severity !== 'informational') : [];
    const decisions = this.db.prepare(`SELECT e.id,r.title,r.summary FROM memory_entries AS e JOIN memory_revisions AS r ON r.memory_id=e.id AND r.revision=e.latest_revision
      WHERE e.project_id=? AND e.status='current' AND e.category='design_decision' AND r.work_id=? ORDER BY e.updated_at DESC LIMIT 5`).all(project.id, work.id);
    // A request concerns its sender and receiver, also when somebody else drafts the handoff.
    const requests = this.db.prepare(`SELECT id,kind,body FROM collaboration_requests WHERE project_id=? AND status='pending'
      AND task_id=(SELECT task_id FROM work WHERE id=?) AND ? IN (from_id,to_id) LIMIT 5`).all(project.id, work.id, actor);

    const origin: Record<string, Origin> = {};
    const pick = (name: string, kind: Origin, value: string) => { origin[name] = value ? kind : 'missing'; return value || '未記入'; };
    const known = [
      ...work.status === 'blocked' && work.summary ? ['停止要因: ' + work.summary] : [],
      ...overlaps.slice(0, 3).map(item => {
        const other = item.sessions.find(side => !ids.includes(side.session_id)) ?? item.sessions[1];
        return `変更の重なり（${item.severity}）: ${other.developer} / ${other.branch ?? 'ブランチ不明'} · ${item.files.slice(0, 3).map(file => file.path).join('、') || item.kinds.join('、')}`;
      }),
    ];
    const draft = {
      summary: pick('summary', 'reported', [work.title, work.summary].filter(Boolean).join('\n').slice(0, 1000)),
      changed: pick('changed', 'observed', fit(files.map(file => file.path + (file.additions === undefined ? '' : ` (+${file.additions} -${file.deletions ?? 0})`)
        + (file.symbols?.length ? ' ' + file.symbols.slice(0, 4).join(', ') : '')), 1200, count => `ほか ${count + (latest && 'files_omitted' in latest ? latest.files_omitted ?? 0 : 0)} 件`)),
      completed: pick('completed', 'reported', work.completed ?? ''),
      remaining: pick('remaining', 'reported', work.remaining ?? ''),
      tests_reported: pick('tests_reported', tests.some(run => run.observed) ? 'observed' : 'reported', fit(tests.map(run =>
        `${run.command}: ${run.outcome}（${run.observed ? '終了状態を確認' : '自己申告または不明'}、${run.at}）`), 1200, count => `ほか ${count} 件`)),
      known_issues: pick('known_issues', overlaps.length ? 'observed' : 'reported', known.join('\n').slice(0, 1200)),
      next: pick('next', 'reported', (work.remaining ?? '').split('\n')[0]?.slice(0, 1200) ?? ''),
      ...latest?.branch ?? work.branch ? { branch: latest?.branch ?? work.branch! } : {}, ...latest?.head ? { commit: latest.head } : {},
      ...work.issue ? { issue: work.issue } : {}, ...work.pr_url ? { pr_url: work.pr_url } : {},
    };
    return {
      project_id: project.id, work_id: work.id, owner: this.melo.actorLabel(work.actor_id), generated_at: this.melo.now(), saved: false,
      structured_handoff: draft, origin, missing: Object.keys(origin).filter(name => origin[name] === 'missing'),
      observed: { sessions: sessions.map(session => ({ session_id: session.session_id, client: session.client, state: session.state, head: session.head,
        changed_files: session.changed_files, last_activity_at: session.last_activity_at })), tests: tests.filter(run => run.observed), conflicts: overlaps.length },
      reported: { status: work.status, updated_at: work.updated_at, tests: tests.filter(run => !run.observed) },
      decisions: decisions.map(row => ({ memory_id: Number(row.id), title: row.title, summary: row.summary })),
      open_requests: requests.map(row => ({ collaboration_request_id: Number(row.id), kind: row.kind, body: String(row.body).slice(0, 200) })),
    };
  }
}
