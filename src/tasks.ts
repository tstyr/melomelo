import { z } from 'zod';
import { githubLogin, projectId } from './config.js';
import type { Project } from './config.js';
import type { GitHubReader } from './github.js';
import { UserError, branch, numericId, page, requestId, safeText } from './model.js';
import type { MeloService } from './service.js';

const taskStatus = z.enum(['open', 'in_progress', 'blocked', 'review', 'done', 'cancelled']);
type TaskStatus = z.infer<typeof taskStatus>;
const priority = z.enum(['low', 'normal', 'high', 'urgent']);
const links = z.array(numericId).max(20);
const fields = z.strictObject({
  title: safeText(160), description: safeText(3000), priority, assignee: githubLogin.nullable(), parent_id: numericId.nullable(),
  issue: numericId.nullable(), pull_request: numericId.nullable(), branch: branch.nullable(), depends_on: links,
});
export const createTaskInput = fields.partial().required({ title: true })
  .extend({ project_id: projectId, request_id: requestId.optional() });
export const updateTaskInput = fields.partial().extend({
  project_id: projectId, task_id: numericId, expected_version: numericId, status: taskStatus.optional(),
  note: safeText(800).optional(), request_id: requestId.optional(),
});
export const listTasksInput = z.strictObject({
  project_id: projectId, status: taskStatus.optional(), include_closed: z.boolean().optional(), mine: z.boolean().optional(),
  assignee: githubLogin.optional(), parent_id: numericId.optional(), page: page.optional(),
});
export const getTaskInput = z.strictObject({ project_id: projectId, task_id: numericId });
const requestKind = z.enum(['question', 'review', 'handover', 'action']);
export const sendRequestInput = z.strictObject({
  project_id: projectId, to: githubLogin, kind: requestKind, body: safeText(2000),
  task_id: numericId.optional(), handoff_id: numericId.optional(), request_id: requestId.optional(),
});
export const respondRequestInput = z.strictObject({
  project_id: projectId, collaboration_request_id: numericId, action: z.enum(['accept', 'decline', 'answer', 'cancel']),
  response: safeText(2000).optional(), request_id: requestId.optional(),
}).refine(input => input.action !== 'answer' || !!input.response, { path: ['response'], message: '回答を入力してください' });
export const listRequestsInput = z.strictObject({
  project_id: projectId, box: z.enum(['received', 'sent']).optional(), include_closed: z.boolean().optional(), page: page.optional(),
});

type TaskRow = {
  id: number; project_id: string; parent_id: number | null; title: string; description: string | null; status: TaskStatus; priority: number;
  creator_id: string; assignee_id: string | null; issue: number | null; pull_request: number | null; branch: string | null;
  version: number; created_at: string; updated_at: string;
};
type RequestRow = {
  id: number; project_id: string; task_id: number | null; handoff_id: number | null; from_id: string; to_id: string; kind: z.infer<typeof requestKind>;
  body: string; status: 'pending' | 'accepted' | 'declined' | 'answered' | 'cancelled'; response: string | null; created_at: string; updated_at: string;
};
const closed = (status: TaskStatus) => status === 'done' || status === 'cancelled';
const unavailable = () => new UserError('タスクを参照または更新できません', 'not_available');

/** Starting work on a task claims it when nobody else has it. Runs inside the caller's transaction. */
export function beginTask(melo: MeloService, actor: string, project: Project, id: number, time: string) {
  const row = melo.store.db.prepare('SELECT * FROM tasks WHERE project_id=? AND id=?').get(project.id, id) as TaskRow | undefined;
  if (!row) throw unavailable();
  if (closed(row.status)) throw new UserError('終了したタスクです。再開する場合は update_task で状態を戻してください', 'conflict');
  if (row.assignee_id !== null && row.assignee_id !== actor) throw new UserError('ほかの担当者のタスクです。引き渡しを依頼してください', 'conflict');
  if (row.status === 'in_progress' && row.assignee_id === actor) return;
  melo.store.db.prepare("UPDATE tasks SET status='in_progress',assignee_id=?,version=version+1,updated_at=? WHERE id=?").run(actor, time, id);
  melo.store.db.prepare('INSERT INTO task_events(task_id,actor_id,kind,data,created_at) VALUES (?,?,?,?,?)').run(id, actor, 'updated', JSON.stringify({
    ...row.status === 'in_progress' ? {} : { status: [row.status, 'in_progress'] }, ...row.assignee_id ? {} : { assignee: [null, melo.actorLabel(actor)] } }), time);
}

/**
 * Tasks and requests between developers. A request is a stored message: the receiver's own AI reads it when its user
 * runs it. melo never starts a client or runs a command on anyone's device.
 */
export class Tasks {
  constructor(readonly reader: GitHubReader) {}
  private get melo() { return this.reader.melo; }
  private get db() { return this.melo.store.db; }

  private row(project: Project, id: number): TaskRow {
    const row = this.db.prepare('SELECT * FROM tasks WHERE project_id=? AND id=?').get(project.id, id);
    if (!row) throw unavailable();
    return row as TaskRow;
  }

  private member(project: Project, login: string) {
    const person = this.melo.config.people.find(item => item.githubLogin.toLowerCase() === login.toLowerCase());
    if (!person || !this.melo.isMember(project, person.discordId)) throw new UserError('プロジェクトのメンバーの GitHub アカウントを指定してください');
    return person.discordId;
  }

  private view(row: TaskRow) {
    const waiting = this.db.prepare(`SELECT t.id FROM task_dependencies AS d JOIN tasks AS t ON t.id=d.depends_on
      WHERE d.task_id=? AND t.status NOT IN ('done','cancelled') ORDER BY t.id`).all(row.id).map(item => Number(item.id));
    return {
      task_id: row.id, project_id: row.project_id, title: row.title, status: row.status, priority: priority.options[row.priority - 1]!,
      creator: this.melo.actorLabel(row.creator_id), assignee: row.assignee_id ? this.melo.actorLabel(row.assignee_id) : null,
      parent_id: row.parent_id, issue: row.issue, pull_request: row.pull_request, branch: row.branch, waiting_for: waiting,
      ready: !closed(row.status) && waiting.length === 0, version: row.version, created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  private record(task: number, actor: string, kind: string, data: Record<string, unknown>, time: string) {
    this.db.prepare('INSERT INTO task_events(task_id,actor_id,kind,data,created_at) VALUES (?,?,?,?,?)').run(task, actor, kind, JSON.stringify(data), time);
  }

  private setDependencies(project: Project, task: number, ids: number[]) {
    this.db.prepare('DELETE FROM task_dependencies WHERE task_id=?').run(task);
    for (const id of new Set(ids)) {
      this.row(project, id);
      const loop = this.db.prepare(`WITH RECURSIVE below(id) AS (SELECT ? UNION SELECT d.depends_on FROM task_dependencies AS d JOIN below ON d.task_id=below.id)
        SELECT 1 FROM below WHERE id=?`).get(id, task);
      if (loop) throw new UserError('タスクの依存関係が循環します', 'conflict');
      this.db.prepare('INSERT INTO task_dependencies VALUES (?,?)').run(task, id);
    }
  }

  private checkParent(project: Project, task: number | null, parent: number) {
    this.row(project, parent);
    const above = this.db.prepare(`WITH RECURSIVE above(id) AS (SELECT ? UNION SELECT t.parent_id FROM tasks AS t JOIN above ON t.id=above.id WHERE t.parent_id IS NOT NULL)
      SELECT id FROM above`).all(parent).map(row => Number(row.id));
    if (task !== null && above.includes(task)) throw new UserError('親タスクの指定が循環します', 'conflict');
    if (above.length > 4) throw new UserError('サブタスクは5階層までです');
  }

  async create(actor: string, raw: unknown) {
    const input = createTaskInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'task-create', input, time => {
      if (input.parent_id) this.checkParent(project, null, input.parent_id);
      const assignee = input.assignee ? this.member(project, input.assignee) : null;
      const id = Number(this.db.prepare(`INSERT INTO tasks(project_id,parent_id,title,description,status,priority,creator_id,assignee_id,issue,pull_request,branch,version,created_at,updated_at)
        VALUES (?,?,?,?,'open',?,?,?,?,?,?,1,?,?)`).run(project.id, input.parent_id ?? null, input.title, input.description ?? null,
        priority.options.indexOf(input.priority ?? 'normal') + 1, actor, assignee, input.issue ?? null, input.pull_request ?? null, input.branch ?? null, time, time).lastInsertRowid);
      if (input.depends_on) this.setDependencies(project, id, input.depends_on);
      this.record(id, actor, 'created', assignee ? { assignee: this.melo.actorLabel(assignee) } : {}, time);
      return { result: this.view(this.row(project, id)), objectId: id };
    });
  }

  /** The people who may change a task: its creator, its assignee and administrators. Anyone may claim an unassigned one. */
  private mayChange(actor: string, row: TaskRow) {
    return row.creator_id === actor || row.assignee_id === actor || this.melo.actor(actor).admin;
  }

  async update(actor: string, raw: unknown) {
    const input = updateTaskInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'task-update', input, time => {
      const row = this.row(project, input.task_id);
      if (row.version !== input.expected_version) throw new UserError('タスクが更新されています。最新の状態を確認して再実行してください', 'conflict');
      const assignee = input.assignee === undefined ? row.assignee_id : input.assignee === null ? null : this.member(project, input.assignee);
      const claim = row.assignee_id === null && assignee === actor;
      if (!this.mayChange(actor, row) && !claim) throw new UserError('タスクの作成者、担当者、管理者だけが変更できます', 'not_available');
      if (input.status === 'blocked' && !input.note) throw new UserError('停止要因を note に指定してください');
      if (input.status === 'done' && this.db.prepare("SELECT 1 FROM tasks WHERE parent_id=? AND status NOT IN ('done','cancelled')").get(row.id)) {
        throw new UserError('終わっていないサブタスクがあります', 'conflict');
      }
      if (input.parent_id) this.checkParent(project, row.id, input.parent_id);
      if (input.depends_on) this.setDependencies(project, row.id, input.depends_on);
      const next = {
        title: input.title ?? row.title, description: input.description ?? row.description, status: input.status ?? row.status,
        priority: input.priority ? priority.options.indexOf(input.priority) + 1 : row.priority, assignee_id: assignee,
        parent_id: input.parent_id === undefined ? row.parent_id : input.parent_id, issue: input.issue === undefined ? row.issue : input.issue,
        pull_request: input.pull_request === undefined ? row.pull_request : input.pull_request, branch: input.branch === undefined ? row.branch : input.branch,
      };
      this.db.prepare(`UPDATE tasks SET title=:title,description=:description,status=:status,priority=:priority,assignee_id=:assignee_id,parent_id=:parent_id,
        issue=:issue,pull_request=:pull_request,branch=:branch,version=version+1,updated_at=:time WHERE id=:id`).run({ ...next, time, id: row.id });
      const changes: Record<string, unknown> = {};
      for (const key of ['title', 'status', 'parent_id', 'issue', 'pull_request', 'branch'] as const) if (next[key] !== row[key]) changes[key] = [row[key], next[key]];
      if (assignee !== row.assignee_id) changes.assignee = [row.assignee_id, assignee].map(id => id ? this.melo.actorLabel(id) : null);
      this.record(row.id, actor, 'updated', { ...changes, ...input.depends_on ? { depends_on: input.depends_on } : {}, ...input.note ? { note: input.note } : {} }, time);
      return { result: this.view(this.row(project, row.id)), objectId: row.id };
    });
  }

  async list(actor: string, raw: unknown) {
    const input = listTasksInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const where = ['project_id=?'];
    const params: Array<string | number> = [project.id];
    if (input.status) { where.push('status=?'); params.push(input.status); }
    else if (!input.include_closed) where.push("status NOT IN ('done','cancelled')");
    if (input.mine) { where.push('assignee_id=?'); params.push(actor); }
    if (input.assignee) { where.push('assignee_id=?'); params.push(this.member(project, input.assignee)); }
    if (input.parent_id) { where.push('parent_id=?'); params.push(input.parent_id); }
    const current = input.page ?? 1;
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY priority DESC,updated_at DESC,id DESC LIMIT 21 OFFSET ?`)
      .all(...params, (current - 1) * 20) as TaskRow[];
    return { items: rows.slice(0, 20).map(row => this.view(row)), next_page: rows.length > 20 ? current + 1 : null };
  }

  async get(actor: string, raw: unknown) {
    const input = getTaskInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const row = this.row(project, input.task_id);
    return {
      ...this.view(row), description: row.description,
      depends_on: this.db.prepare('SELECT depends_on FROM task_dependencies WHERE task_id=? ORDER BY depends_on').all(row.id).map(item => Number(item.depends_on)),
      subtasks: (this.db.prepare('SELECT * FROM tasks WHERE parent_id=? ORDER BY id LIMIT 50').all(row.id) as TaskRow[])
        .map(item => ({ task_id: item.id, title: item.title, status: item.status })),
      work: this.db.prepare('SELECT id,actor_id,status,branch,updated_at FROM work WHERE task_id=? ORDER BY id DESC LIMIT 10').all(row.id)
        .map(item => ({ work_id: Number(item.id), developer: this.melo.actorLabel(String(item.actor_id)), status: item.status, branch: item.branch, updated_at: item.updated_at })),
      history: this.db.prepare('SELECT actor_id,kind,data,created_at FROM task_events WHERE task_id=? ORDER BY id DESC LIMIT 30').all(row.id)
        .map(item => ({ developer: this.melo.actorLabel(String(item.actor_id)), kind: item.kind, ...JSON.parse(String(item.data)) as object, created_at: item.created_at })),
    };
  }

  private requestView(row: RequestRow) {
    return {
      collaboration_request_id: row.id, project_id: row.project_id, kind: row.kind, status: row.status, from: this.melo.actorLabel(row.from_id),
      to: this.melo.actorLabel(row.to_id), task_id: row.task_id, handoff_id: row.handoff_id, body: row.body, response: row.response,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  async send(actor: string, raw: unknown) {
    const input = sendRequestInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'request-send', input, time => {
      const to = this.member(project, input.to);
      if (to === actor) throw new UserError('ほかのメンバーを指定してください');
      if (input.kind === 'handover') {
        if (!input.task_id) throw new UserError('引き渡すタスクを指定してください');
        const task = this.row(project, input.task_id);
        if (!this.mayChange(actor, task) || closed(task.status)) throw new UserError('自分が担当または作成した、終了していないタスクを指定してください', 'not_available');
      } else if (input.task_id) this.row(project, input.task_id);
      if (input.handoff_id && !this.db.prepare('SELECT 1 FROM handoffs JOIN work ON work.id=handoffs.work_id WHERE work.project_id=? AND handoffs.id=?')
        .get(project.id, input.handoff_id)) throw new UserError('同じプロジェクトの引き継ぎを指定してください');
      const waiting = Number(this.db.prepare("SELECT count(*) AS n FROM collaboration_requests WHERE from_id=? AND to_id=? AND status='pending'").get(actor, to)?.n);
      if (waiting >= 50) throw new UserError('未対応の依頼が上限に達しています。既存の依頼を取り消すか、返答を待ってください', 'conflict');
      const id = Number(this.db.prepare(`INSERT INTO collaboration_requests(project_id,task_id,handoff_id,from_id,to_id,kind,body,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'pending',?,?)`).run(project.id, input.task_id ?? null, input.handoff_id ?? null, actor, to, input.kind, input.body, time, time).lastInsertRowid);
      if (input.task_id) this.record(input.task_id, actor, 'request', { request: id, kind: input.kind, to: this.melo.actorLabel(to) }, time);
      return { result: this.requestView(this.db.prepare('SELECT * FROM collaboration_requests WHERE id=?').get(id) as RequestRow), objectId: id };
    });
  }

  async respond(actor: string, raw: unknown) {
    const input = respondRequestInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'request-respond', input, time => {
      const row = this.db.prepare('SELECT * FROM collaboration_requests WHERE id=? AND project_id=?').get(input.collaboration_request_id, project.id) as RequestRow | undefined;
      const owner = input.action === 'cancel' ? row?.from_id : row?.to_id;
      if (!row || owner !== actor) throw new UserError('依頼を参照または更新できません', 'not_available');
      if (row.status !== 'pending' && !(row.status === 'accepted' && input.action === 'answer')) throw new UserError('この依頼には対応済みです', 'conflict');
      if (input.action === 'accept' && row.kind === 'handover' && row.task_id !== null) {
        const task = this.row(project, row.task_id);
        // The sender may have lost the task since. Accepting an outdated request must not take it from someone else.
        // A creator may always change the task, so an assignee who came later has to be checked on their own.
        const moved = task.assignee_id !== row.from_id && this.db.prepare(`SELECT 1 FROM task_events WHERE task_id=:task AND json_type(data,'$.assignee') IS NOT NULL
          AND id>(SELECT max(id) FROM task_events WHERE task_id=:task AND kind='request' AND json_extract(data,'$.request')=:request)`).get({ task: task.id, request: row.id });
        if (closed(task.status) || moved || !this.mayChange(row.from_id, task)) throw new UserError('タスクの担当または状態が変わっています。依頼をやり直してください', 'conflict');
        this.db.prepare('UPDATE tasks SET assignee_id=?,version=version+1,updated_at=? WHERE id=?').run(actor, time, task.id);
        this.record(task.id, actor, 'handover', { request: row.id, assignee: [task.assignee_id, actor].map(id => id ? this.melo.actorLabel(id) : null) }, time);
      }
      const status = ({ accept: 'accepted', decline: 'declined', answer: 'answered', cancel: 'cancelled' } as const)[input.action];
      this.db.prepare('UPDATE collaboration_requests SET status=?,response=COALESCE(?,response),updated_at=? WHERE id=?').run(status, input.response ?? null, time, row.id);
      return { result: this.requestView(this.db.prepare('SELECT * FROM collaboration_requests WHERE id=?').get(row.id) as RequestRow), objectId: row.id };
    });
  }

  async requests(actor: string, raw: unknown) {
    const input = listRequestsInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const current = input.page ?? 1;
    const rows = this.db.prepare(`SELECT * FROM collaboration_requests WHERE project_id=? AND ${input.box === 'sent' ? 'from_id' : 'to_id'}=?
      ${input.include_closed ? '' : "AND status IN ('pending','accepted')"} ORDER BY id DESC LIMIT 21 OFFSET ?`).all(project.id, actor, (current - 1) * 20) as RequestRow[];
    return { items: rows.slice(0, 20).map(row => this.requestView(row)), next_page: rows.length > 20 ? current + 1 : null };
  }

  pending(project: Project, actor: string) {
    return Number(this.db.prepare("SELECT count(*) AS n FROM collaboration_requests WHERE project_id=? AND to_id=? AND status='pending'").get(project.id, actor)?.n);
  }
}
