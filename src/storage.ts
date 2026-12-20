import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { repoKey } from './config.js';
import type { Config, NotificationKind } from './config.js';
import { hash } from './model.js';
import type { Notice } from './model.js';

export const schemaV1 = `
  CREATE TABLE people (id TEXT PRIMARY KEY, github_login TEXT NOT NULL, admin INTEGER NOT NULL);
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, repo_key TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL, config TEXT NOT NULL
  );
  CREATE TABLE memberships (
    project_id TEXT REFERENCES projects(id), actor_id TEXT REFERENCES people(id),
    PRIMARY KEY (project_id, actor_id)
  ) WITHOUT ROWID;
  CREATE TABLE work (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id),
    actor_id TEXT NOT NULL REFERENCES people(id), title TEXT NOT NULL, agent TEXT NOT NULL,
    issue INTEGER, branch TEXT, scope TEXT NOT NULL, status TEXT NOT NULL
      CHECK(status IN ('active','blocked','review_requested','paused','finished')),
    started_at TEXT NOT NULL, updated_at TEXT NOT NULL, summary TEXT,
    category TEXT, completed TEXT, remaining TEXT, pr_url TEXT
  );
  CREATE INDEX work_project_status ON work(project_id, status, id);
  CREATE TABLE handoffs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER NOT NULL REFERENCES work(id),
    author_id TEXT NOT NULL REFERENCES people(id), data TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX handoffs_work ON handoffs(work_id, id);
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES people(id),
    project_id TEXT NOT NULL REFERENCES projects(id), action TEXT NOT NULL,
    object_id INTEGER NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX audit_retention ON audit(created_at);
  CREATE TABLE requests (
    actor_id TEXT REFERENCES people(id), request_id TEXT, project_id TEXT NOT NULL REFERENCES projects(id),
    fingerprint TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (actor_id, request_id)
  ) WITHOUT ROWID;
  CREATE TABLE sync (
    project_id TEXT PRIMARY KEY REFERENCES projects(id), cursor TEXT, baseline_at TEXT, synced_at TEXT,
    error TEXT, failures INTEGER NOT NULL DEFAULT 0, next_at TEXT
  );
  CREATE TABLE snapshots (
    project_id TEXT REFERENCES projects(id), kind TEXT, item_id TEXT,
    state TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (project_id, kind, item_id)
  ) WITHOUT ROWID;
  CREATE INDEX snapshot_state ON snapshots(project_id, kind, state, updated_at);
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id), route TEXT NOT NULL, group_key TEXT,
    notices TEXT NOT NULL, created_at TEXT NOT NULL, due_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, sent_at TEXT
  );
  CREATE INDEX outbox_due ON outbox(sent_at, due_at);
  CREATE TABLE observed_events (
    project_id TEXT REFERENCES projects(id), event_key TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, event_key)
  ) WITHOUT ROWID;
  CREATE TABLE settings (name TEXT PRIMARY KEY, data TEXT NOT NULL);
  `;
export const migrations = [
  schemaV1,
  `
  CREATE TABLE memory_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id),
    category TEXT NOT NULL CHECK (category IN (
      'specification','design_policy','design_decision','session_summary',
      'known_issue','checkpoint','open_item','github_context'
    )),
    status TEXT NOT NULL CHECK (status IN ('current','archived')),
    latest_revision INTEGER NOT NULL CHECK (latest_revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (id,latest_revision) REFERENCES memory_revisions(memory_id,revision)
      DEFERRABLE INITIALLY DEFERRED
  );
  CREATE INDEX memory_project_updated ON memory_entries(project_id,status,updated_at DESC,id DESC);
  CREATE INDEX memory_project_category ON memory_entries(project_id,status,category,updated_at DESC,id DESC);
  CREATE TABLE memory_revisions (
    memory_id INTEGER NOT NULL REFERENCES memory_entries(id),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    actor_id TEXT NOT NULL REFERENCES people(id),
    recorded_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('current','archived')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    body TEXT NOT NULL,
    rationale TEXT,
    archive_reason TEXT,
    tags TEXT NOT NULL,
    work_id INTEGER REFERENCES work(id),
    handoff_id INTEGER REFERENCES handoffs(id),
    github_refs TEXT NOT NULL,
    PRIMARY KEY (memory_id,revision)
  ) WITHOUT ROWID;
  CREATE VIRTUAL TABLE memory_fts USING fts5(text, tokenize='trigram');
  `,
  `
  CREATE TABLE invitations (
    id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id), discord_id TEXT NOT NULL, github_login TEXT NOT NULL,
    permission TEXT NOT NULL CHECK(permission IN ('reader','contributor')),
    state TEXT NOT NULL CHECK(state IN ('issued','requested','approved','active','revoked')),
    public_key TEXT, created_by TEXT NOT NULL REFERENCES people(id), approved_by TEXT REFERENCES people(id),
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  );
  CREATE INDEX invitations_member ON invitations(project_id,discord_id,state);
  CREATE UNIQUE INDEX invitations_active ON invitations(project_id,discord_id) WHERE state='active';
  `,
  `
  CREATE TABLE webhook_deliveries (
    id TEXT PRIMARY KEY, body_hash TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
    event TEXT NOT NULL, created_at TEXT NOT NULL, handled_at TEXT
  );
  CREATE INDEX webhook_pending ON webhook_deliveries(project_id) WHERE handled_at IS NULL;
  CREATE INDEX webhook_retention ON webhook_deliveries(created_at);
  `,
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), actor_id TEXT NOT NULL REFERENCES people(id),
    client TEXT NOT NULL, client_version TEXT, source TEXT NOT NULL CHECK(source IN ('local_agent','ai_report')),
    sequence INTEGER NOT NULL, heartbeat_seconds INTEGER NOT NULL,
    reported TEXT NOT NULL CHECK(reported IN ('running','blocked','completed','closed')), busy INTEGER NOT NULL, blocked_reason TEXT,
    branch TEXT, head TEXT, base TEXT, work_id INTEGER REFERENCES work(id),
    work_link TEXT CHECK(work_link IN ('explicit','inferred')), issue INTEGER, pull_request INTEGER,
    files TEXT NOT NULL, files_omitted INTEGER NOT NULL, tests TEXT NOT NULL,
    started_at TEXT NOT NULL, activity_at TEXT NOT NULL, seen_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE INDEX sessions_project ON sessions(project_id,seen_at DESC);
  CREATE INDEX sessions_actor ON sessions(actor_id,seen_at);
  CREATE INDEX sessions_work ON sessions(work_id) WHERE work_id IS NOT NULL;
  CREATE TABLE session_events (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    state TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX session_events_session ON session_events(session_id,id);
  `,
  `
  ALTER TABLE memory_revisions ADD COLUMN importance INTEGER NOT NULL DEFAULT 2 CHECK (importance BETWEEN 1 AND 4);
  ALTER TABLE memory_revisions ADD COLUMN source TEXT CHECK (source IN ('human','ai','observed','github'));
  ALTER TABLE memory_revisions ADD COLUMN source_detail TEXT;
  ALTER TABLE memory_revisions ADD COLUMN evidence_commit TEXT;
  ALTER TABLE memory_revisions ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE memory_checks (
    id INTEGER PRIMARY KEY, memory_id INTEGER NOT NULL, revision INTEGER NOT NULL, actor_id TEXT NOT NULL REFERENCES people(id),
    outcome TEXT NOT NULL CHECK (outcome IN ('confirmed','outdated','contradicted')), evidence_commit TEXT, note TEXT, created_at TEXT NOT NULL,
    FOREIGN KEY (memory_id,revision) REFERENCES memory_revisions(memory_id,revision)
  );
  CREATE INDEX memory_checks_entry ON memory_checks(memory_id,revision,id);
  CREATE TABLE memory_links (
    from_id INTEGER NOT NULL REFERENCES memory_entries(id), to_id INTEGER NOT NULL REFERENCES memory_entries(id),
    kind TEXT NOT NULL CHECK (kind IN ('related','contradicts','supersedes')), actor_id TEXT NOT NULL REFERENCES people(id),
    created_at TEXT NOT NULL, PRIMARY KEY (from_id,to_id,kind), CHECK (from_id<>to_id)
  ) WITHOUT ROWID;
  CREATE INDEX memory_links_to ON memory_links(to_id);
  CREATE TABLE memory_vectors (
    memory_id INTEGER PRIMARY KEY REFERENCES memory_entries(id), revision INTEGER NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL
  );
  `,
  `
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), parent_id INTEGER REFERENCES tasks(id),
    title TEXT NOT NULL, description TEXT,
    status TEXT NOT NULL CHECK (status IN ('open','in_progress','blocked','review','done','cancelled')),
    priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 4), creator_id TEXT NOT NULL REFERENCES people(id),
    assignee_id TEXT REFERENCES people(id), issue INTEGER, pull_request INTEGER, branch TEXT,
    version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK (parent_id IS NULL OR parent_id<>id)
  );
  CREATE INDEX tasks_project ON tasks(project_id,status,priority DESC,updated_at DESC);
  CREATE INDEX tasks_parent ON tasks(parent_id) WHERE parent_id IS NOT NULL;
  CREATE TABLE task_dependencies (
    task_id INTEGER NOT NULL REFERENCES tasks(id), depends_on INTEGER NOT NULL REFERENCES tasks(id),
    PRIMARY KEY (task_id,depends_on), CHECK (task_id<>depends_on)
  ) WITHOUT ROWID;
  CREATE TABLE task_events (
    id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), actor_id TEXT NOT NULL REFERENCES people(id),
    kind TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX task_events_task ON task_events(task_id,id);
  CREATE TABLE collaboration_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), task_id INTEGER REFERENCES tasks(id),
    handoff_id INTEGER REFERENCES handoffs(id), from_id TEXT NOT NULL REFERENCES people(id), to_id TEXT NOT NULL REFERENCES people(id),
    kind TEXT NOT NULL CHECK (kind IN ('question','review','handover','action')), body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','accepted','declined','answered','cancelled')), response TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX collaboration_requests_to ON collaboration_requests(project_id,to_id,status,id);
  CREATE INDEX collaboration_requests_from ON collaboration_requests(project_id,from_id,status,id);
  ALTER TABLE work ADD COLUMN task_id INTEGER REFERENCES tasks(id);
  CREATE INDEX work_task ON work(task_id) WHERE task_id IS NOT NULL;
  `,
];
export const schemaVersion = migrations.length;
export type RepositoryRename = { previous: string; current: string };

export type SyncState = {
  cursor: string | null; baseline_at: string | null; synced_at: string | null; error: string | null; failures: number; next_at: string | null;
};
export type Route = 'ai' | NotificationKind;
export type OutboxRow = {
  id: number; event_key: string; project_id: string; route: Route; notices: Notice[];
  created_at: string; due_at: string; attempts: number; sent_at: string | null;
};

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000, enableForeignKeyConstraints: true });
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.transaction(() => {
        const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        if (version > migrations.length) throw new Error('SQLite のスキーマがこの melo より新しいです');
        for (const [i, sql] of migrations.entries()) {
          if (i < version) continue;
          this.db.exec(sql);
          this.db.exec('PRAGMA user_version = ' + (i + 1));
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  projectRepositoryKey(id: string): string | undefined {
    const value = this.db.prepare('SELECT repo_key FROM projects WHERE id=?').get(id);
    return value ? String(value.repo_key) : undefined;
  }

  configure(config: Config, renames: ReadonlyMap<string, RepositoryRename> = new Map()) {
    this.transaction(() => {
      this.db.exec('UPDATE projects SET enabled=0; UPDATE people SET admin=0; DELETE FROM memberships;');
      for (const person of config.people) {
        this.db.prepare(`INSERT INTO people VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET github_login=excluded.github_login, admin=excluded.admin`)
          .run(person.discordId, person.githubLogin, Number(person.admin));
      }
      for (const project of config.projects) {
        const existing = this.projectRepositoryKey(project.id);
        const current = repoKey(project);
        const rename = renames.get(project.id);
        if (existing && existing !== current && (rename?.previous !== existing || rename.current !== current)) {
          throw new Error('保存済みプロジェクトのリポジトリ ID は変更できません');
        }
        this.db.prepare(`INSERT INTO projects VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET repo_key=excluded.repo_key, enabled=excluded.enabled, config=excluded.config`)
          .run(project.id, current, Number(project.enabled), JSON.stringify(project));
        for (const id of project.members) this.db.prepare('INSERT INTO memberships VALUES (?, ?)').run(project.id, id);
      }
    });
  }

  invitationPermission(project: string, actor: string): 'reader' | 'contributor' | undefined {
    const grant = this.db.prepare("SELECT permission FROM invitations WHERE project_id=? AND discord_id=? AND state='active'")
      .get(project, actor);
    return grant?.permission as 'reader' | 'contributor' | undefined;
  }

  getSync(id: string): SyncState {
    return this.db.prepare('SELECT cursor,baseline_at,synced_at,error,failures,next_at FROM sync WHERE project_id=?').get(id) as SyncState | undefined
      ?? { cursor: null, baseline_at: null, synced_at: null, error: null, failures: 0, next_at: null };
  }

  saveSync(id: string, state: SyncState) {
    this.db.prepare(`INSERT INTO sync VALUES (?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET
      cursor=excluded.cursor,baseline_at=excluded.baseline_at,synced_at=excluded.synced_at,error=excluded.error,
      failures=excluded.failures,next_at=excluded.next_at`)
      .run(id, state.cursor, state.baseline_at, state.synced_at, state.error, state.failures, state.next_at);
  }

  putSnapshot<T>(project: string, kind: string, item: string, state: string, updated: string, data: T) {
    this.db.prepare(`INSERT INTO snapshots VALUES (?,?,?,?,?,?) ON CONFLICT(project_id,kind,item_id)
      DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at,data=excluded.data`)
      .run(project, kind, item, state, updated, JSON.stringify(data));
  }

  snapshot<T>(project: string, kind: string, item: string): T | undefined {
    const row = this.db.prepare('SELECT data FROM snapshots WHERE project_id=? AND kind=? AND item_id=?').get(project, kind, item);
    return row && JSON.parse(String(row.data)) as T;
  }

  snapshots<T>(project: string, kind: string, state?: string): T[] {
    const query = 'SELECT data FROM snapshots WHERE project_id=? AND kind=?';
    const sort = ' ORDER BY updated_at DESC, item_id DESC';
    const rows = state
      ? this.db.prepare(query + ' AND state=?' + sort).all(project, kind, state)
      : this.db.prepare(query + sort).all(project, kind);
    return rows.map(row => JSON.parse(String(row.data)) as T);
  }

  enqueue(projectId: string, route: Route, eventKey: string, notice: Notice, now: string, group?: string) {
    const key = hash(projectId + '/' + eventKey);
    const inserted = this.db.prepare('INSERT OR IGNORE INTO observed_events VALUES (?,?,?)').run(projectId, key, now);
    if (!inserted.changes) return;
    if (group) {
      const pending = this.db.prepare(`SELECT id,notices FROM outbox WHERE project_id=? AND group_key=?
        AND sent_at IS NULL AND attempts=0 AND due_at>? ORDER BY id DESC LIMIT 1`).get(projectId, group, now);
      if (pending) {
        const notices = JSON.parse(String(pending.notices)) as Notice[];
        if (group.startsWith('progress:')) notices[0] = notice;
        else notices.push(notice);
        this.db.prepare('UPDATE outbox SET notices=? WHERE id=?').run(JSON.stringify(notices), Number(pending.id));
        return;
      }
    }
    const due = group ? new Date(Date.parse(now) + 45_000).toISOString() : now;
    this.db.prepare(`INSERT INTO outbox(event_key,project_id,route,group_key,notices,created_at,due_at)
      VALUES (?,?,?,?,?,?,?)`).run(key, projectId, route, group ?? null, JSON.stringify([notice]), now, due);
  }

  due(now: string, limit: number, pausedProjects: string[]): OutboxRow[] {
    const exclusions = pausedProjects.length
      ? ' AND project_id NOT IN (' + pausedProjects.map(() => '?').join(', ') + ')'
      : '';
    const rows = this.db.prepare('SELECT * FROM outbox WHERE sent_at IS NULL AND due_at<=?'
      + exclusions + ' ORDER BY due_at,id LIMIT ?').all(now, ...pausedProjects, limit);
    return rows.map(row => ({ ...row, notices: JSON.parse(String(row.notices)) }) as OutboxRow);
  }

  pending(): number {
    return Number(this.db.prepare('SELECT count(*) AS count FROM outbox WHERE sent_at IS NULL').get()?.count);
  }

  getSetting<T>(name: string): T | undefined {
    const row = this.db.prepare('SELECT data FROM settings WHERE name=?').get(name);
    return row && JSON.parse(String(row.data)) as T;
  }

  setSetting(name: string, value: unknown) {
    this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data').run(name, JSON.stringify(value));
  }

  prune(now: string, days: number) {
    const before = new Date(Date.parse(now) - days * 86_400_000).toISOString();
    this.transaction(() => {
      for (const table of ['audit', 'requests', 'outbox', 'observed_events', 'webhook_deliveries']) {
        this.db.prepare('DELETE FROM ' + table + ' WHERE created_at<?').run(before);
      }
      this.db.prepare('DELETE FROM sessions WHERE seen_at<?').run(before);
      this.db.prepare("DELETE FROM snapshots WHERE state NOT IN ('open','in_progress','queued') AND updated_at<?").run(before);
      this.db.prepare("DELETE FROM settings WHERE name GLOB 'invite-attempt:*' AND json_extract(data,'$.until')<=?").run(now);
    });
  }
}
