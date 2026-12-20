import { z } from 'zod';
import { projectId } from './config.js';
import type { Project } from './config.js';
import type { GitHubReader } from './github.js';
import { UserError, branch, numericId, page, safeText, secretFree, utc } from './model.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const instant = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
export const repositoryPath = z.string().min(1).max(260).refine(value => secretFree(value)
  && !/^[~/]|^[A-Za-z]:|[\\\u0000-\u001F\u007F]/.test(value)
  && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'), 'リポジトリからの相対パスを指定してください');
const lineRange = z.tuple([z.number().int().min(0).max(10_000_000), z.number().int().min(0).max(10_000_000)])
  .refine(([from, to]) => from <= to, '行範囲の順序を確認してください');
export const sessionFile = z.strictObject({
  path: repositoryPath,
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
  additions: z.number().int().min(0).max(10_000_000).optional(),
  deletions: z.number().int().min(0).max(10_000_000).optional(),
  // Line numbers refer to the file at `base`, so two sessions with the same base can be compared.
  ranges: z.array(lineRange).max(40).optional(),
  symbols: z.array(z.string().trim().min(1).max(160).refine(secretFree)).max(40).optional(),
});
export type SessionFile = z.infer<typeof sessionFile>;
const testResult = z.strictObject({
  command: safeText(200), outcome: z.enum(['passed', 'failed', 'unknown']),
  summary: safeText(300).optional(), at: instant,
  // `observed` means a program saw the exit status. Otherwise the client only described the result.
  observed: z.boolean(),
});
export const sessionClient = z.enum(['Codex', 'Claude Code', 'その他']);
export const syncSessionInput = z.strictObject({
  project_id: projectId, session_id: z.uuid().transform(value => value.toLowerCase()),
  sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  client: sessionClient, client_version: safeText(40).optional(), source: z.enum(['local_agent', 'ai_report']),
  heartbeat_seconds: z.number().int().min(30).max(1800).default(120),
  started_at: instant, activity_at: instant,
  state: z.enum(['running', 'blocked', 'completed', 'closed']), busy: z.boolean().default(false),
  blocked_reason: safeText(500).optional(),
  branch: branch.optional(), head: sha.optional(), base: sha.optional(),
  work_id: numericId.optional(), issue: numericId.optional(), pull_request: numericId.optional(),
  files: z.array(sessionFile).max(200).optional(), files_omitted: z.number().int().min(0).max(1_000_000).optional(),
  tests: z.array(testResult).max(5).optional(),
}).refine(input => input.state !== 'blocked' || !!input.blocked_reason, { path: ['blocked_reason'], message: '停止要因を指定してください' });
export const listSessionsInput = z.strictObject({
  project_id: projectId, include_ended: z.boolean().optional(), page: page.optional(),
});
export const getSessionInput = z.strictObject({ project_id: projectId, session_id: z.uuid().transform(value => value.toLowerCase()) });

export type SessionState = 'active' | 'idle' | 'disconnected' | 'blocked' | 'completed';
type Row = {
  id: string; project_id: string; actor_id: string; client: string; client_version: string | null; source: string;
  sequence: number; heartbeat_seconds: number; reported: 'running' | 'blocked' | 'completed' | 'closed'; busy: number;
  blocked_reason: string | null; branch: string | null; head: string | null; base: string | null; work_id: number | null;
  work_link: 'explicit' | 'inferred' | null; issue: number | null; pull_request: number | null; files: string; files_omitted: number;
  tests: string; started_at: string; activity_at: string; seen_at: string; ended_at: string | null;
  work_status: string | null; work_summary: string | null;
};
const select = `SELECT sessions.*,work.status AS work_status,work.summary AS work_summary
  FROM sessions LEFT JOIN work ON work.id=sessions.work_id`;
const idleAfter = 15 * 60_000;

/**
 * A missing signal never means finished work. `completed` needs an explicit report: the session itself, or a closed
 * session whose linked work was finished with finish_work. A closed client or a late heartbeat is `disconnected`, and
 * a running command keeps a quiet session `active`.
 */
export function sessionState(row: Pick<Row, 'reported' | 'busy' | 'heartbeat_seconds' | 'activity_at' | 'seen_at' | 'work_status'>,
  now: string): SessionState {
  if (row.reported === 'completed') return 'completed';
  if (row.reported === 'closed') return row.work_status === 'finished' ? 'completed' : 'disconnected';
  const silence = Date.parse(now) - Date.parse(row.seen_at);
  if (silence > Math.max(row.heartbeat_seconds * 3000, 300_000)) return 'disconnected';
  if (row.reported === 'blocked' || row.work_status === 'blocked') return 'blocked';
  return !row.busy && Date.parse(now) - Date.parse(row.activity_at) > idleAfter ? 'idle' : 'active';
}

export class Sessions {
  constructor(readonly reader: GitHubReader) {}
  private get melo() { return this.reader.melo; }
  private get db() { return this.melo.store.db; }

  private row(id: string) { return this.db.prepare(select + ' WHERE sessions.id=?').get(id) as Row | undefined; }

  private view(row: Row, detail: boolean) {
    const files = JSON.parse(row.files) as SessionFile[];
    return {
      session_id: row.id, project_id: row.project_id, actor_id: row.actor_id, developer: this.melo.actorLabel(row.actor_id),
      client: row.client, client_version: row.client_version, source: row.source, state: sessionState(row, this.melo.now()),
      busy: !!row.busy, blocked_reason: row.blocked_reason ?? (row.work_status === 'blocked' ? row.work_summary : null), branch: row.branch, head: row.head, base: row.base,
      work_id: row.work_id, work_link: row.work_link, issue: row.issue, pull_request: row.pull_request,
      started_at: row.started_at, last_activity_at: row.activity_at, last_seen_at: row.seen_at, ended_at: row.ended_at,
      sequence: row.sequence, changed_files: files.length + row.files_omitted, tests: JSON.parse(row.tests) as unknown[],
      ...(detail ? { files, files_omitted: row.files_omitted } : {}),
    };
  }

  /** The caller's unfinished work on the same branch, when there is exactly one candidate. */
  private inferWork(project: Project, actor: string, name: string | undefined) {
    if (!name) return null;
    const rows = this.db.prepare(`SELECT id FROM work WHERE project_id=? AND actor_id=? AND branch=? AND status<>'finished' LIMIT 2`)
      .all(project.id, actor, name);
    return rows.length === 1 ? Number(rows[0]!.id) : null;
  }

  /**
   * Each report replaces the session snapshot. Reports carry a sequence number, so a retry or an older queued report
   * is acknowledged without moving the session backwards.
   */
  async sync(actor: string, raw: unknown) {
    const input = syncSessionInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    if (!this.melo.canWrite(project, actor)) throw new UserError('このプロジェクトの招待権限は読み取り専用です', 'not_available');
    return this.melo.store.transaction(() => {
      const now = this.melo.now();
      const existing = this.row(input.session_id);
      // A known ID owned by someone else is indistinguishable from a missing one.
      if (existing && (existing.actor_id !== actor || existing.project_id !== project.id)) {
        throw new UserError('セッションを参照または更新できません', 'not_available');
      }
      if (existing && existing.sequence >= input.sequence) return { accepted: false, ...this.view(existing, false) };
      if (input.work_id !== undefined && !this.db.prepare('SELECT 1 FROM work WHERE id=? AND project_id=? AND actor_id=?')
        .get(input.work_id, project.id, actor)) throw new UserError('自分が担当する同じプロジェクトの作業を指定してください', 'not_available');
      if (!existing) {
        const open = Number(this.db.prepare(`SELECT count(*) AS n FROM sessions WHERE actor_id=? AND reported IN ('running','blocked')
          AND seen_at>?`).get(actor, new Date(Date.parse(now) - 3_600_000).toISOString())?.n);
        if (open >= 30) throw new UserError('同時に記録できるセッション数の上限に達しました', 'conflict');
      }
      // Device clocks can be wrong. Times from the device never lie in the future of the server.
      const past = (value: string) => value > now ? now : value;
      const inferred = input.work_id ?? (input.branch ? this.inferWork(project, actor, input.branch) : existing?.work_id ?? null);
      const ended = input.state === 'completed' || input.state === 'closed';
      this.db.prepare(`INSERT INTO sessions VALUES (
          :id,:project_id,:actor_id,:client,:client_version,:source,:sequence,:heartbeat_seconds,:reported,:busy,:blocked_reason,
          :branch,:head,:base,:work_id,:work_link,:issue,:pull_request,:files,:files_omitted,:tests,:started_at,:activity_at,:seen_at,:ended_at)
        ON CONFLICT(id) DO UPDATE SET client_version=excluded.client_version,source=excluded.source,sequence=excluded.sequence,
          heartbeat_seconds=excluded.heartbeat_seconds,reported=excluded.reported,busy=excluded.busy,blocked_reason=excluded.blocked_reason,
          branch=excluded.branch,head=excluded.head,base=excluded.base,work_id=excluded.work_id,work_link=excluded.work_link,
          issue=excluded.issue,pull_request=excluded.pull_request,files=excluded.files,files_omitted=excluded.files_omitted,
          tests=excluded.tests,activity_at=excluded.activity_at,seen_at=excluded.seen_at,ended_at=excluded.ended_at`).run({
        id: input.session_id, project_id: project.id, actor_id: actor, client: input.client,
        client_version: input.client_version ?? existing?.client_version ?? null, source: input.source, sequence: input.sequence,
        heartbeat_seconds: input.heartbeat_seconds, reported: input.state, busy: Number(input.busy && !ended),
        blocked_reason: input.blocked_reason ?? null, branch: input.branch ?? existing?.branch ?? null,
        head: input.head ?? existing?.head ?? null, base: input.base ?? existing?.base ?? null, work_id: inferred,
        work_link: input.work_id !== undefined ? 'explicit' : inferred === null ? null
          : existing?.work_id === inferred ? existing.work_link : 'inferred',
        issue: input.issue ?? existing?.issue ?? null, pull_request: input.pull_request ?? existing?.pull_request ?? null,
        files: input.files ? JSON.stringify(input.files) : existing?.files ?? '[]',
        files_omitted: input.files ? input.files_omitted ?? 0 : existing?.files_omitted ?? 0,
        tests: input.tests ? JSON.stringify(input.tests) : existing?.tests ?? '[]',
        started_at: past(input.started_at), activity_at: past(input.activity_at), seen_at: now,
        ended_at: ended ? existing?.ended_at ?? now : null,
      });
      if (!existing || existing.reported !== input.state) {
        this.db.prepare('INSERT INTO session_events(session_id,state,created_at) VALUES (?,?,?)').run(input.session_id, input.state, now);
      }
      return { accepted: true, ...this.view(this.row(input.session_id)!, false) };
    });
  }

  async list(actor: string, raw: unknown) {
    const input = listSessionsInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const current = input.page ?? 1;
    const rows = this.db.prepare(`${select} WHERE sessions.project_id=? ${input.include_ended ? '' : 'AND ended_at IS NULL'}
      ORDER BY seen_at DESC,sessions.id LIMIT 21 OFFSET ?`).all(project.id, (current - 1) * 20) as Row[];
    return { items: rows.slice(0, 20).map(row => this.view(row, false)), next_page: rows.length > 20 ? current + 1 : null };
  }

  async get(actor: string, raw: unknown) {
    const input = getSessionInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const row = this.row(input.session_id);
    if (!row || row.project_id !== project.id) throw new UserError('セッションを参照または更新できません', 'not_available');
    return { ...this.view(row, true), history: this.db.prepare(
      'SELECT state,created_at FROM session_events WHERE session_id=? ORDER BY id DESC LIMIT 20').all(row.id) };
  }

  /** Sessions whose changes can still meet someone else's: open, or ended without reporting completion. */
  live(project: Project, now = utc()) {
    const since = new Date(Date.parse(now) - 3 * 86_400_000).toISOString();
    return (this.db.prepare(select + ` WHERE sessions.project_id=? AND reported<>'completed' AND seen_at>?
      AND NOT (reported='closed' AND work.status IS 'finished') ORDER BY seen_at DESC LIMIT 100`)
      .all(project.id, since) as Row[]).map(row => this.view(row, true));
  }
}
