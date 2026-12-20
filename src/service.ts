import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { projectId, repoKey, repositoryUrl } from './config.js';
import type { Config, Person, Project } from './config.js';
import { UserError, agent, branch, handoffSchema, hash, numericId, prUrl, requestId, safeText, scope, stateLabel, summary, utc } from './model.js';
import type { Handoff, HandoffFields, Notice, Work, WorkState } from './model.js';
import type { MemoryIndex } from './embedding.js';
import { Store } from './storage.js';
import { beginTask } from './tasks.js';

export const startInput = z.strictObject({
  project_id: projectId, title: safeText(160), agent,
  issue: numericId.optional(), branch: branch.optional(), scope: scope.optional(),
  category: safeText(40).optional(), task_id: numericId.optional(), request_id: requestId.optional(),
});
export const reportInput = z.strictObject({ work_id: numericId, summary, request_id: requestId.optional() });
export const progressInput = reportInput.extend({ completed: summary.optional(), remaining: summary.optional() });
export const reviewInput = reportInput.extend({ pr_url: prUrl.optional() });
export const saveHandoffInput = z.strictObject({
  work_id: numericId, structured_handoff: handoffSchema, request_id: requestId.optional(),
});

const transitions: Record<WorkState, WorkState[]> = {
  active: ['active', 'blocked', 'review_requested', 'paused', 'finished'],
  blocked: ['active', 'blocked', 'review_requested', 'paused', 'finished'],
  review_requested: ['active', 'blocked', 'review_requested', 'paused', 'finished'],
  paused: ['active', 'blocked', 'paused', 'finished'],
  finished: [],
};

function decodeWork(row: Record<string, unknown>): Work {
  return { ...row, scope: JSON.parse(String(row.scope)) } as Work;
}

function normalizedScope(paths: string[]) {
  return [...new Set(paths.map(path => path.replace(/\/$/, '')))];
}

function overlap(left: string, right: string) {
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
    }
    return item;
  });
}

export class MeloService {
  /** Set only when a local embedding server is configured. */
  memoryIndex?: MemoryIndex;
  constructor(readonly config: Config, readonly store: Store, readonly now = utc) {}

  actor(id: string): Person {
    const actor = this.config.people.find(person => person.discordId === id);
    if (!actor) throw new UserError('melo の利用が許可されていません', 'not_available');
    return actor;
  }

  actorLabel(id: string) {
    return this.config.people.find(person => person.discordId === id)?.githubLogin ?? '登録解除済み';
  }

  discordActor(guildId: string | null, channelId: string, id: string): Person {
    if (guildId !== this.config.guildId || !this.config.commandChannelIds.includes(channelId)) {
      throw new UserError('melo 用の操作チャンネルで実行してください');
    }
    return this.actor(id);
  }

  projects(actorId: string): Project[] {
    this.actor(actorId);
    return this.config.projects.filter(project => this.isMember(project, actorId));
  }

  isMember(project: Project, actor: string) {
    return project.enabled && project.members.includes(actor) &&
      (!project.invitationMembers.includes(actor) || !!this.store.invitationPermission(project.id, actor));
  }

  canWrite(project: Project, actor: string) {
    return !project.invitationMembers.includes(actor) || this.store.invitationPermission(project.id, actor) === 'contributor';
  }

  project(actorId: string, id: string): Project {
    const project = this.projects(actorId).find(candidate => candidate.id === id);
    if (!project) throw new UserError('プロジェクトを参照できません', 'not_available');
    return project;
  }

  active(projectId: string, max = 50): Work[] {
    return this.store.db.prepare(`SELECT * FROM work WHERE project_id=? AND status<>'finished'
      ORDER BY updated_at DESC,id DESC LIMIT ?`).all(projectId, max).map(decodeWork);
  }

  activeCount(projectId: string) {
    const row = this.store.db.prepare(`SELECT count(*) AS total,
      count(CASE WHEN status='blocked' THEN 1 END) AS blocked FROM work WHERE project_id=? AND status<>'finished'`).get(projectId);
    return { total: Number(row?.total), blocked: Number(row?.blocked) };
  }

  listWork(actorId: string, projectId?: string, page = 1, allowed?: string[]) {
    const ids = (projectId ? [this.project(actorId, projectId)] : this.projects(actorId))
      .map(project => project.id).filter(id => !allowed || allowed.includes(id));
    if (!ids.length) return [];
    const rows = this.store.db.prepare(`SELECT * FROM work WHERE project_id IN (` + ids.map(() => '?').join(',') + `)
      AND status<>'finished' ORDER BY updated_at DESC,id DESC LIMIT 20 OFFSET ?`).all(...ids, (page - 1) * 20);
    return rows.map(decodeWork).map(work => this.elapsed(work));
  }

  private elapsed(work: Work) {
    return { ...work, developer: this.actorLabel(work.actor_id), minutes_since_report: Math.max(0, Math.floor((Date.parse(this.now()) - Date.parse(work.updated_at)) / 60_000)) };
  }

  getWork(actorId: string, id: number) {
    return this.elapsed(this.authorizedWork(actorId, id));
  }

  private authorizedWork(actorId: string, id: number, ownerOnly = false): Work {
    const row = this.store.db.prepare('SELECT * FROM work WHERE id=?').get(id);
    if (row && (!ownerOnly || row.actor_id === actorId)) {
      this.project(actorId, String(row.project_id));
      return decodeWork(row);
    }
    throw new UserError('作業を参照または更新できません', 'not_available');
  }

  change<T>(actorId: string, project: Project, action: string, input: { request_id?: string },
    apply: (time: string) => { result: T; objectId: number }) {
    this.project(actorId, project.id);
    return this.store.transaction(() => {
      if (!this.canWrite(project, actorId)) {
        throw new UserError('このプロジェクトの招待権限は読み取り専用です', 'not_available');
      }
      const key = input.request_id;
      const fingerprint = key && hash(canonical({ action, input }));
      if (key && fingerprint) {
        const previous = this.store.db.prepare('SELECT fingerprint,result,project_id FROM requests WHERE actor_id=? AND request_id=?').get(actorId, key);
        if (previous) {
          if (previous.fingerprint !== fingerprint || previous.project_id !== project.id) {
            throw new UserError('同じ request_id には同じ操作と入力を使用してください', 'conflict');
          }
          return JSON.parse(String(previous.result)) as T;
        }
      }
      const time = this.now();
      const { result, objectId } = apply(time);
      this.store.db.prepare('INSERT INTO audit(actor_id,project_id,action,object_id,created_at) VALUES (?,?,?,?,?)')
        .run(actorId, project.id, action, objectId, time);
      if (key && fingerprint) {
        this.store.db.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?)')
          .run(actorId, key, project.id, fingerprint, JSON.stringify(result), time);
      }
      return result;
    });
  }

  private checkPR(project: Project, url?: string) {
    if (url && url.split('/').slice(3, 5).join('/').toLowerCase() !== repoKey(project)) {
      throw new UserError('対象プロジェクトの Pull Request URL を指定してください');
    }
  }

  start(actorId: string, raw: unknown) {
    const input = startInput.parse(raw);
    const project = this.project(actorId, input.project_id);
    return this.change(actorId, project, 'start', input, time => {
      const paths = normalizedScope(input.scope ?? []);
      const candidates = this.store.db.prepare(`SELECT * FROM work WHERE project_id=? AND status<>'finished' ORDER BY id`)
        .iterate(project.id);
      const warnings = [];
      for (const row of candidates) {
        const existing = decodeWork(row);
        const reasons = [];
        if (input.issue && input.issue === existing.issue) reasons.push('Issue');
        if (input.branch && input.branch === existing.branch) reasons.push('ブランチ');
        if (paths.some(path => existing.scope.some(other => overlap(path, other)))) reasons.push('申告された作業範囲');
        if (reasons.length) warnings.push({ work_id: existing.id, reasons });
      }
      const inserted = this.store.db.prepare(`INSERT INTO work
        (project_id,actor_id,title,agent,issue,branch,scope,status,started_at,updated_at,category,task_id)
        VALUES (?,?,?,?,?,?,?,'active',?,?,?,(SELECT id FROM tasks WHERE id=? AND project_id=?)) RETURNING *`).get(project.id, actorId, input.title, input.agent,
        input.issue ?? null, input.branch ?? null, JSON.stringify(paths), time, time, input.category ?? null, input.task_id ?? null, project.id);
      const work = decodeWork(inserted!);
      if (input.task_id) beginTask(this, actorId, project, input.task_id, time);
      this.workNotice(project, work, '作業開始', time, 'work-start-' + work.id, input.title);
      return { result: { work, warnings, overlap_limit: '共有された Issue・ブランチ・作業範囲のみ照合します' }, objectId: work.id };
    });
  }

  report(actorId: string, action: 'progress' | 'block' | 'review' | 'pause' | 'finish', raw: unknown) {
    const input = action === 'progress' ? progressInput.parse(raw)
      : action === 'review' ? reviewInput.parse(raw) : reportInput.parse(raw);
    const initial = this.authorizedWork(actorId, input.work_id, true);
    const project = this.project(actorId, initial.project_id);
    const details = input as z.infer<typeof progressInput> & z.infer<typeof reviewInput>;
    this.checkPR(project, details.pr_url);
    const target = ({
      progress: 'active', block: 'blocked', review: 'review_requested', pause: 'paused', finish: 'finished',
    } as const)[action];
    return this.change(actorId, project, action, input, time => {
      const current = this.authorizedWork(actorId, input.work_id, true);
      if (!transitions[current.status].includes(target)) throw new UserError('現在の状態からその操作は実行できません', 'conflict');
      const row = this.store.db.prepare(`UPDATE work SET status=?, updated_at=?, summary=?,
        completed=COALESCE(?,completed), remaining=COALESCE(?,remaining), pr_url=COALESCE(?,pr_url)
        WHERE id=? RETURNING *`).get(target, time, input.summary, details.completed ?? null, details.remaining ?? null,
        details.pr_url ?? null, current.id);
      const work = decodeWork(row!);
      if (action !== 'progress' && project.discordDeliveryEnabled) {
        this.store.db.prepare('UPDATE outbox SET due_at=? WHERE project_id=? AND group_key=? AND sent_at IS NULL AND attempts=0 AND due_at>?')
          .run(time, project.id, 'progress:' + work.id, time);
      }
      this.workNotice(project, work, action === 'progress' ? '進捗報告' : stateLabel[target], time,
        'work-' + work.id + '-' + action + '-' + randomUUID(), input.summary,
        action === 'progress' ? 'progress:' + work.id : undefined);
      return { result: work, objectId: work.id };
    });
  }

  private workNotice(project: Project, work: Work, action: string, time: string, key: string, text: string, group?: string) {
    if (!this.config.discordDeliveryEnabled || !project.discordDeliveryEnabled) return;
    const person = this.actor(work.actor_id);
    const notice: Notice = {
      title: project.name + ' · ' + action + ' · 作業 #' + work.id,
      text: [text.slice(0, 320), person.githubLogin + ' / ' + work.agent, work.branch, stateLabel[work.status]].filter(Boolean).join('\n'),
      url: work.pr_url ?? (work.issue ? repositoryUrl(project) + '/issues/' + work.issue : undefined),
      color: work.status === 'blocked' ? 'warning' : work.status === 'finished' ? 'success' : 'progress',
    };
    this.store.enqueue(project.id, 'ai', key, notice, time, group);
  }

  saveHandoff(actorId: string, raw: unknown) {
    const input = saveHandoffInput.parse(raw);
    const work = this.authorizedWork(actorId, input.work_id, true);
    const project = this.project(actorId, work.project_id);
    this.checkPR(project, input.structured_handoff.pr_url);
    return this.change(actorId, project, 'handoff', input, time => {
      const data: HandoffFields = { ...input.structured_handoff,
        branch: input.structured_handoff.branch ?? work.branch ?? undefined,
        issue: input.structured_handoff.issue ?? work.issue ?? undefined,
        pr_url: input.structured_handoff.pr_url ?? work.pr_url ?? undefined };
      const change = this.store.db.prepare('INSERT INTO handoffs(work_id,author_id,data,created_at) VALUES (?,?,?,?)')
        .run(work.id, actorId, JSON.stringify(data), time);
      const id = Number(change.lastInsertRowid);
      if (this.config.discordDeliveryEnabled && project.discordDeliveryEnabled) {
        this.store.enqueue(project.id, 'ai', 'handoff-' + id, {
          title: project.name + ' · 引き継ぎ #' + id,
          text: data.summary.slice(0, 280) + '\n/handoff show · 作業 #' + work.id,
          url: data.pr_url,
        }, time);
      }
      return { result: this.getHandoff(actorId, id), objectId: id };
    });
  }

  getHandoff(actorId: string, id: number): Handoff {
    const row = this.store.db.prepare(`SELECT handoffs.*,work.project_id FROM handoffs
      JOIN work ON work.id=handoffs.work_id WHERE handoffs.id=?`).get(id);
    if (!row) throw new UserError('引き継ぎを参照できません', 'not_available');
    this.project(actorId, String(row.project_id));
    const { data, ...metadata } = row;
    return { ...metadata, ...JSON.parse(String(data)) } as Handoff;
  }

  listHandoffs(actorId: string, projectId: string, limit = 10, page = 1) {
    this.project(actorId, projectId);
    return this.store.db.prepare(`SELECT handoffs.id,work_id,author_id,created_at,data FROM handoffs
      JOIN work ON work.id=handoffs.work_id WHERE project_id=? ORDER BY handoffs.id DESC LIMIT ? OFFSET ?`)
      .all(projectId, limit, (page - 1) * limit).map(row => ({
        id: Number(row.id), work_id: Number(row.work_id), author_id: String(row.author_id), author: this.actorLabel(String(row.author_id)), created_at: String(row.created_at),
        summary: (JSON.parse(String(row.data)) as HandoffFields).summary,
      }));
  }
}
