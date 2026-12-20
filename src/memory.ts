import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { projectId, repositoryUrl } from './config.js';
import type { Project } from './config.js';
import type { GitHubReader } from './github.js';
import { UserError, numericId, requestId, safeText } from './model.js';

export const memoryLabels = {
  specification: '確定仕様', design_policy: '設計方針', design_decision: '設計判断',
  session_summary: 'セッション要約', known_issue: '既知の不具合',
  checkpoint: 'チェックポイント', open_item: '未完了事項', github_context: 'GitHub 関連情報',
} as const;
type Category = keyof typeof memoryLabels;
// The API uses stable category keys. Labels are for display only.
export const memoryCategoryKey = z.enum(Object.keys(memoryLabels) as [Category, ...Category[]]);
const statusSchema = z.enum(['current', 'archived']);
type Status = z.infer<typeof statusSchema>;
const maxItems = z.number().int().min(1).max(15);
const searchPage = z.number().int().min(1).max(100);
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const tag = safeText(32).transform(normalize).pipe(z.string().min(1).max(32).regex(/^[\p{L}\p{M}\p{N}_-]+$/u));
const tokens = (value: string) => [...new Set(normalize(value).match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [])];
const querySchema = safeText(128).refine(value => {
  const terms = tokens(value);
  return terms.length >= 1 && terms.length <= 8 && terms.every(term => [...term].length <= 64);
}, '検索語は 1〜8 個を指定してください');

const githubRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('issue'), number: numericId }),
  z.strictObject({ kind: z.literal('pull_request'), number: numericId }),
  z.strictObject({ kind: z.literal('workflow_run'), number: numericId }),
  z.strictObject({ kind: z.literal('commit'), sha: z.string().regex(/^[a-f0-9]{40}$/i) }),
]);
type GitHubRef = z.infer<typeof githubRef>;

const entryFields = z.strictObject({
  title: safeText(160),
  summary: safeText(280),
  body: safeText(3000),
  rationale: safeText(800).optional(),
  tags: z.array(tag).max(8).optional(),
  work_id: numericId.optional(),
  handoff_id: numericId.optional(),
  github_refs: z.array(githubRef).max(8).optional(),
});
const projectInput = z.strictObject({ project_id: projectId });
const recordInput = projectInput.extend({ memory_id: numericId });
const changeInput = recordInput.extend({ expected_revision: numericId, request_id: requestId.optional() });
export const saveMemoryInput = projectInput.extend({
  category: memoryCategoryKey, entry: entryFields, request_id: requestId.optional(),
});
export const reviseMemoryInput = changeInput.extend({ entry: entryFields });
export const archiveMemoryInput = changeInput.extend({ reason: safeText(800) });
export const getMemoryInput = recordInput.extend({ revision: numericId.optional() });
export const memoryHistoryInput = recordInput.extend({ before_revision: numericId.optional(), limit: maxItems.optional() });
export const searchMemoryInput = projectInput.extend({
  query: querySchema.optional(), category: memoryCategoryKey.optional(), tag: tag.optional(),
  status: statusSchema.optional(), limit: maxItems.optional(), page: searchPage.optional(),
});
export const sharedContextInput = projectInput.extend({
  categories: z.array(memoryCategoryKey).min(1).max(8).optional(),
});

type EntryFields = z.infer<typeof entryFields>;
type Head = {
  id: number; project_id: string; category: Category; status: Status;
  latest_revision: number; created_at: string; updated_at: string;
};
type Revision = {
  memory_id: number; revision: number; actor_id: string; recorded_at: string; status: Status;
  title: string; summary: string; body: string; rationale: string | null; archive_reason: string | null; tags: string;
  work_id: number | null; handoff_id: number | null; github_refs: string;
};
type Hit = Pick<Revision, 'title' | 'summary' | 'tags' | 'work_id' | 'handoff_id'> & Head;
const unavailable = () => new UserError('共有メモリを参照または更新できません', 'not_available');

function refUrl(project: Project, ref: GitHubRef) {
  const base = repositoryUrl(project);
  if (ref.kind === 'commit') return base + '/commit/' + ref.sha;
  if (ref.kind === 'issue') return base + '/issues/' + ref.number;
  if (ref.kind === 'pull_request') return base + '/pull/' + ref.number;
  return base + '/actions/runs/' + ref.number;
}

function preview(row: Hit) {
  return {
    memory_id: row.id, project_id: row.project_id, category: row.category, status: row.status,
    latest_revision: row.latest_revision, created_at: row.created_at, updated_at: row.updated_at,
    title: row.title, summary: row.summary, tags: JSON.parse(row.tags) as string[],
    work_id: row.work_id, handoff_id: row.handoff_id,
  };
}

export class SharedMemory {
  constructor(readonly reader: GitHubReader) {}
  private get melo() { return this.reader.melo; }
  private get db() { return this.melo.store.db; }

  private head(project: Project, id: number): Head {
    const row = this.db.prepare('SELECT * FROM memory_entries WHERE project_id=? AND id=?').get(project.id, id);
    if (!row) throw unavailable();
    return row as Head;
  }

  private revision(head: Head, number: number): Revision {
    const row = this.db.prepare('SELECT * FROM memory_revisions WHERE memory_id=? AND revision=?').get(head.id, number);
    if (!row) throw unavailable();
    return row as Revision;
  }

  private checkLinks(project: Project, fields: EntryFields) {
    const work = fields.work_id === undefined ? undefined
      : this.db.prepare('SELECT id FROM work WHERE project_id=? AND id=?').get(project.id, fields.work_id);
    const handoff = fields.handoff_id === undefined ? undefined
      : this.db.prepare(`SELECT work.id AS work_id FROM handoffs JOIN work ON work.id=handoffs.work_id
        WHERE work.project_id=? AND handoffs.id=?`).get(project.id, fields.handoff_id);
    if (fields.work_id !== undefined && !work || fields.handoff_id !== undefined && !handoff
      || work && handoff && work.id !== handoff.work_id) {
      throw new UserError('同じプロジェクト・作業の ID を指定してください');
    }
    return fields.work_id ?? handoff?.work_id ?? null;
  }

  private insertRevision(actor: string, project: Project, id: number, revision: number, status: Status, time: string,
    fields: EntryFields, archiveReason?: string) {
    if (status === 'current' && this.head(project, id).category === 'design_decision' && !fields.rationale) {
      throw new UserError('設計判断には判断理由を指定してください');
    }
    const workId = this.checkLinks(project, fields);
    const tags = [...new Set(fields.tags ?? [])];
    const refs = fields.github_refs ?? [];
    this.db.prepare(`INSERT INTO memory_revisions
      (memory_id,revision,actor_id,recorded_at,status,title,summary,body,rationale,archive_reason,tags,work_id,handoff_id,github_refs)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, revision, actor, time, status, fields.title, fields.summary,
      fields.body, fields.rationale ?? null, archiveReason ?? null, JSON.stringify(tags), workId,
      fields.handoff_id ?? null, JSON.stringify(refs));
    this.db.prepare('UPDATE memory_entries SET latest_revision=?,status=?,updated_at=? WHERE id=? AND project_id=?')
      .run(revision, status, time, id, project.id);
    this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(id);
    const searchable = [fields.title, fields.summary, fields.body, fields.rationale, archiveReason, ...tags,
      ...refs.map(ref => ref.kind === 'commit' ? ref.sha : ref.kind + ' #' + ref.number)].filter(Boolean).join('\n');
    this.db.prepare('INSERT INTO memory_fts(rowid,text) VALUES (?,?)').run(id, normalize(searchable));
    return { memory_id: id, project_id: project.id, revision, status, updated_at: time };
  }

  async save(actor: string, raw: unknown) {
    const input = saveMemoryInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'memory-save', input, time => {
      const id = Number(this.db.prepare(`INSERT INTO memory_entries(project_id,category,status,latest_revision,created_at,updated_at)
        VALUES (?,?,'current',1,?,?)`).run(project.id, input.category, time, time).lastInsertRowid);
      const result = this.insertRevision(actor, project, id, 1, 'current', time, input.entry);
      return { result, objectId: id };
    });
  }

  async revise(actor: string, raw: unknown) {
    const input = reviseMemoryInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'memory-revise', input, time => {
      const head = this.currentHead(project, input.memory_id, input.expected_revision);
      const result = this.insertRevision(actor, project, head.id, head.latest_revision + 1, 'current', time, input.entry);
      return { result, objectId: head.id };
    });
  }

  async archive(actor: string, raw: unknown) {
    const input = archiveMemoryInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    return this.melo.change(actor, project, 'memory-archive', input, time => {
      const head = this.currentHead(project, input.memory_id, input.expected_revision);
      const prior = this.revision(head, head.latest_revision);
      const fields = {
        title: prior.title, summary: prior.summary, body: prior.body, rationale: prior.rationale ?? undefined,
        tags: JSON.parse(prior.tags) as string[], work_id: prior.work_id ?? undefined, handoff_id: prior.handoff_id ?? undefined,
        github_refs: JSON.parse(prior.github_refs) as GitHubRef[],
      };
      const result = this.insertRevision(actor, project, head.id, head.latest_revision + 1, 'archived', time, fields, input.reason);
      return { result, objectId: head.id };
    });
  }

  private currentHead(project: Project, id: number, expected: number) {
    const head = this.head(project, id);
    if (head.latest_revision !== expected) throw new UserError('版が更新されています。最新版を確認して再実行してください', 'conflict');
    if (head.status !== 'current') throw new UserError('保管済みの記録を参照してください。新たに有効な記録は別の ID で保存できます');
    return head;
  }

  async get(actor: string, raw: unknown) {
    const input = getMemoryInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const head = this.head(project, input.memory_id);
    const revision = this.revision(head, input.revision ?? head.latest_revision);
    const refs = JSON.parse(revision.github_refs) as GitHubRef[];
    return {
      ...revision, category: head.category, project_id: project.id, created_at: head.created_at, latest_revision: head.latest_revision,
      latest_status: head.status, is_latest: revision.revision === head.latest_revision,
      tags: JSON.parse(revision.tags) as string[], github_refs: refs.map(ref => ({ ...ref, url: refUrl(project, ref) })),
    };
  }

  async history(actor: string, raw: unknown) {
    const input = memoryHistoryInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const head = this.head(project, input.memory_id);
    const take = input.limit ?? 10;
    const result = this.db.prepare(`SELECT revision,actor_id,recorded_at,status,title,summary
      FROM memory_revisions WHERE memory_id=? AND revision<=? ORDER BY revision DESC LIMIT ?`)
      .all(head.id, input.before_revision === undefined ? head.latest_revision : input.before_revision - 1, take + 1);
    const items = result.slice(0, take);
    return {
      memory_id: head.id, latest_revision: head.latest_revision, latest_status: head.status, items,
      next_before_revision: result.length > take ? Number(items.at(-1)?.revision) : null,
    };
  }

  private find(project: Project, input: z.infer<typeof searchMemoryInput>, take: number, skip: number) {
    const conditions = ['e.project_id=?', 'e.status=?'];
    const params: SQLInputValue[] = [project.id, input.status ?? 'current'];
    if (input.category) { conditions.push('e.category=?'); params.push(input.category); }
    if (input.tag) {
      conditions.push('EXISTS (SELECT 1 FROM json_each(r.tags) AS item WHERE item.value=?)');
      params.push(input.tag);
    }
    const terms = input.query ? tokens(input.query) : [];
    const trigrams = terms.filter(term => [...term].length >= 3);
    if (trigrams.length) {
      conditions.push('memory_fts MATCH ?');
      params.push(trigrams.map(term => '"' + term + '"').join(' AND '));
    }
    for (const term of terms.filter(term => [...term].length < 3)) {
      conditions.push('instr(memory_fts.text,?)>0');
      params.push(term);
    }
    const select = `SELECT e.*,r.title,r.summary,r.tags,r.work_id,r.handoff_id
      FROM memory_entries AS e JOIN memory_revisions AS r ON r.memory_id=e.id AND r.revision=e.latest_revision`;
    return (this.db.prepare(select + (terms.length ? ' JOIN memory_fts ON memory_fts.rowid=e.id' : '')
      + ' WHERE ' + conditions.join(' AND ') + ' ORDER BY e.updated_at DESC,e.id DESC LIMIT ? OFFSET ?')
      .all(...params, take, skip) as Hit[]).map(preview);
  }

  async search(actor: string, raw: unknown) {
    const input = searchMemoryInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const limit = input.limit ?? 8;
    const page = input.page ?? 1;
    const rows = this.find(project, input, limit + 1, (page - 1) * limit);
    return {
      project_id: project.id, status: input.status ?? 'current', items: rows.slice(0, limit),
      next_page: rows.length > limit && page < 100 ? page + 1 : null,
    };
  }

  async context(actor: string, raw: unknown) {
    const input = sharedContextInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const categories = [...new Set(input.categories ?? Object.keys(memoryLabels) as Category[])];
    const memory = categories.flatMap(category => this.find(project, { project_id: project.id, category }, 1, 0));
    const work = this.melo.active(project.id, 5).map(row => ({
      id: row.id, title: row.title, status: row.status, issue: row.issue, branch: row.branch, updated_at: row.updated_at,
    }));
    const recentHandoffs = this.melo.listHandoffs(actor, project.id, 3)
      .map(item => ({ ...item, summary: item.summary.slice(0, 280) }));
    return {
      project_id: project.id, repository: repositoryUrl(project), memory,
      active_work: work, active_work_total: this.melo.activeCount(project.id).total, recent_handoffs: recentHandoffs,
    };
  }
}
