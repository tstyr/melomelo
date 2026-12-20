import { z } from 'zod';
import { projectId } from './config.js';
import type { Project } from './config.js';
import type { GitHubReader } from './github.js';
import { hash } from './model.js';
import { Sessions } from './sessions.js';
import type { SessionFile } from './sessions.js';

export const severity = z.enum(['informational', 'warning', 'critical']);
export type Severity = z.infer<typeof severity>;
const level: Record<Severity, number> = { informational: 0, warning: 1, critical: 2 };
export type ConflictKind = 'issue' | 'branch' | 'lines' | 'symbol' | 'same_file' | 'both_added' | 'deleted_and_changed'
  | 'dependencies' | 'migration' | 'shared_config';
export const checkConflictsInput = z.strictObject({
  project_id: projectId, session_id: z.uuid().transform(value => value.toLowerCase()).optional(),
  mine: z.boolean().optional(), min_severity: severity.optional(),
});

type Live = ReturnType<Sessions['live']>[number];
export type Side = {
  session_id: string; actor_id: string; developer: string; client: string; state: string; branch: string | null; base: string | null;
  work_id: number | null; issue: number | null; files: SessionFile[]; files_omitted: number;
};
export type FileConflict = {
  path: string; severity: Severity; kinds: ConflictKind[]; symbols?: string[]; lines?: Array<[number, number]>;
};
export type Conflict = {
  id: string; severity: Severity; kinds: ConflictKind[]; sessions: [Omit<Side, 'files' | 'base' | 'files_omitted'>, Omit<Side, 'files' | 'base' | 'files_omitted'>];
  issue: number | null; branch: string | null; files: FileConflict[]; files_total: number;
  /** False when the two sides started from different commits, so line numbers say nothing about each other. */
  lines_comparable: boolean; complete: boolean;
};

const name = (path: string) => path.slice(path.lastIndexOf('/') + 1).toLowerCase();
const lockFiles = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'cargo.lock', 'go.sum', 'poetry.lock', 'uv.lock',
  'gemfile.lock', 'composer.lock', 'packages.lock.json', 'pubspec.lock', 'gradle.lockfile', 'package.resolved']);
const manifests = new Set(['package.json', 'cargo.toml', 'go.mod', 'pyproject.toml', 'pipfile', 'gemfile', 'composer.json', 'pubspec.yaml', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'libs.versions.toml', 'directory.packages.props', 'package.swift']);
export function fileRole(path: string): 'dependencies' | 'lock' | 'migration' | 'shared_config' | null {
  const file = name(path);
  if (lockFiles.has(file)) return 'lock';
  if (manifests.has(file) || /\.(cs|fs|vb)proj$/.test(file) || /^requirements.*\.txt$/.test(file)) return 'dependencies';
  if (/(^|\/)(migrations?|db\/migrate|alembic\/versions)\//i.test(path) || /(^|\/)schema\.(prisma|sql|rb)$/i.test(path)) return 'migration';
  if (/(^|\/)\.github\/(workflows|actions)\//.test(path) || /^(dockerfile.*|(docker-)?compose.*\.ya?ml|tsconfig.*\.json|\.editorconfig|\.gitattributes|\.gitignore|\.env\.example|global\.json|nuget\.config|makefile)$/.test(file)
    || /^(\.eslintrc.*|eslint\.config\..*|\.prettierrc.*|vite\.config\..*|webpack\.config\..*|jest\.config\..*|babel\.config\..*)$/.test(file)) return 'shared_config';
  return null;
}

/** Git joins neighbouring edits into one conflict, so ranges that touch count as overlapping. */
function overlap(a: Array<[number, number]>, b: Array<[number, number]>): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  for (const [from, to] of a) for (const [start, end] of b) {
    if (from <= end + 1 && start <= to + 1) found.push([Math.max(from, start), Math.max(Math.min(to, end), Math.max(from, start))]);
  }
  return found.slice(0, 20);
}

function compareFile(a: SessionFile, b: SessionFile, comparable: boolean): FileConflict {
  const role = fileRole(a.path);
  const kinds: ConflictKind[] = [];
  const result = (severity: Severity, kind: ConflictKind, extra: Partial<FileConflict> = {}): FileConflict => {
    kinds.push(kind);
    if (role && role !== 'lock') { kinds.push(role); if (severity === 'informational') severity = 'warning'; }
    return { path: a.path, severity, kinds, ...extra };
  };
  // A lock file is generated again after merging, so its lines are not worth a critical warning.
  if (role === 'lock') return { path: a.path, severity: 'warning', kinds: ['dependencies'] };
  const created = (file: SessionFile) => file.status === 'added' || file.status === 'untracked';
  if (created(a) && created(b)) return result('critical', 'both_added');
  if ((a.status === 'deleted') !== (b.status === 'deleted')) return result('critical', 'deleted_and_changed');
  if (a.status === 'deleted') return result('informational', 'same_file');
  const symbols = a.symbols && b.symbols ? a.symbols.filter(symbol => b.symbols!.includes(symbol)) : [];
  const lines = comparable && a.ranges && b.ranges ? overlap(a.ranges, b.ranges) : [];
  if (lines.length) return result('critical', 'lines', { lines, ...symbols.length ? { symbols } : {} });
  if (symbols.length) return result('warning', 'symbol', { symbols });
  // Without comparable lines nobody can tell whether the edits meet, so the caller should look.
  return result(comparable && a.ranges && b.ranges ? 'informational' : 'warning', 'same_file');
}

type Indexed = { byPath: Map<string, SessionFile>; dependencies: string[]; migrations: string[] };
// Comparing every pair would otherwise build the same index again for each of them.
const indexes = new WeakMap<SessionFile[], Indexed>();
function indexed(files: SessionFile[]): Indexed {
  let found = indexes.get(files);
  if (!found) {
    found = { byPath: new Map(), dependencies: [], migrations: [] };
    for (const file of files) {
      found.byPath.set(file.path, file);
      const role = fileRole(file.path);
      if (role === 'dependencies' || role === 'lock') found.dependencies.push(file.path);
      else if (role === 'migration') found.migrations.push(file.path);
    }
    indexes.set(files, found);
  }
  return found;
}

export function compare(a: Side, b: Side): Conflict | null {
  const same = a.actor_id === b.actor_id;
  // Two clients of one developer on one branch almost always share a checkout, and then every change is the same change.
  if (same && a.branch !== null && a.branch === b.branch) return null;
  const kinds = new Set<ConflictKind>();
  let worst: Severity | null = null;
  const raise = (value: Severity) => { if (!worst || level[value] > level[worst]) worst = value; };
  const issue = a.issue !== null && a.issue === b.issue ? a.issue : null;
  const branch = a.branch !== null && a.branch === b.branch ? a.branch : null;
  if (issue !== null) { kinds.add('issue'); raise(same ? 'informational' : 'warning'); }
  if (branch !== null) { kinds.add('branch'); raise('warning'); }

  const comparable = a.base !== null && a.base === b.base;
  const [mine, theirs] = [indexed(a.files), indexed(b.files)];
  const files: FileConflict[] = [];
  for (const file of a.files) {
    const other = theirs.byPath.get(file.path);
    if (!other) continue;
    // On a shared branch, commits that both sides have look identical on both sides.
    if (branch !== null && comparable && JSON.stringify(file) === JSON.stringify(other)) continue;
    const found = compareFile(file, other, comparable);
    files.push(found);
    found.kinds.forEach(kind => kinds.add(kind));
    raise(found.severity);
  }
  for (const [kind, left, right] of [['dependencies', mine.dependencies, theirs.dependencies], ['migration', mine.migrations, theirs.migrations]] as const) {
    // Separate files still meet here: two dependency updates or two new migrations have to be put in order.
    if (kinds.has(kind) || !left.length || !right.length || branch !== null) continue;
    kinds.add(kind);
    raise('warning');
    files.push(...[...new Set([...left, ...right])].slice(0, 6).map(path => ({ path, severity: 'warning' as const, kinds: [kind] })));
  }
  if (!worst) return null;
  files.sort((x, y) => level[y.severity] - level[x.severity] || x.path.localeCompare(y.path));
  const view = ({ files: _files, base: _base, files_omitted: _omitted, ...side }: Side) => side;
  return {
    id: hash([a.session_id, b.session_id].sort().join('/')).slice(0, 16), severity: worst, kinds: [...kinds], sessions: [view(a), view(b)],
    issue, branch, files: files.slice(0, 30), files_total: files.length, lines_comparable: comparable,
    complete: a.files_omitted === 0 && b.files_omitted === 0,
  };
}

export class Conflicts {
  private readonly sessions: Sessions;
  constructor(readonly reader: GitHubReader) { this.sessions = new Sessions(reader); }

  private sides(project: Project): Side[] {
    const melo = this.reader.melo;
    const issues = new Map(melo.store.db.prepare('SELECT id,issue FROM work WHERE project_id=? AND issue IS NOT NULL').all(project.id)
      .map(row => [Number(row.id), Number(row.issue)]));
    return this.sessions.live(project, melo.now()).map((session: Live) => ({
      session_id: session.session_id, actor_id: session.actor_id, developer: session.developer, client: session.client, state: session.state,
      branch: session.branch, base: session.base, work_id: session.work_id,
      issue: session.issue ?? (session.work_id === null ? null : issues.get(session.work_id) ?? null),
      files: session.files ?? [], files_omitted: session.files_omitted ?? 0,
    }));
  }

  /** Compares live sessions pair by pair. It only reports: nothing is locked, changed or reverted. */
  find(project: Project, only: (side: Side) => boolean = () => true, sides = this.sides(project)): Conflict[] {
    const found: Conflict[] = [];
    for (let left = 0; left < sides.length; left++) for (let right = left + 1; right < sides.length; right++) {
      if (!only(sides[left]!) && !only(sides[right]!)) continue;
      const conflict = compare(sides[left]!, sides[right]!);
      if (conflict) found.push(conflict);
    }
    return found.sort((a, b) => level[b.severity] - level[a.severity] || b.files_total - a.files_total || a.id.localeCompare(b.id));
  }

  async check(actor: string, raw: unknown) {
    const input = checkConflictsInput.parse(raw);
    const project = await this.reader.require(actor, input.project_id);
    const sides = this.sides(project);
    const items = this.find(project, side => (!input.session_id || side.session_id === input.session_id) && (!input.mine || side.actor_id === actor), sides)
      .filter(item => level[item.severity] >= level[input.min_severity ?? 'informational']);
    const count = (value: Severity) => items.filter(item => item.severity === value).length;
    return {
      project_id: project.id, checked_at: this.reader.melo.now(), compared_sessions: sides.length,
      counts: { critical: count('critical'), warning: count('warning'), informational: count('informational') },
      items: items.slice(0, 20), more: Math.max(0, items.length - 20),
    };
  }

  /** Announces a critical overlap once per pair and day, and only in projects that asked for it. */
  announce(project: Project, sessionId: string) {
    const melo = this.reader.melo;
    const items = this.find(project, side => side.session_id === sessionId);
    if (project.notifyConflicts && melo.config.discordDeliveryEnabled && project.discordDeliveryEnabled) {
      const now = melo.now();
      for (const item of items.filter(item => item.severity === 'critical').slice(0, 3)) {
        const [a, b] = item.sessions;
        melo.store.enqueue(project.id, 'ai', 'conflict-' + item.id + '-' + now.slice(0, 10), {
          title: project.name + ' · 変更の重なり', color: 'warning',
          text: [`${a.developer} / ${a.client} と ${b.developer} / ${b.client}`, ...item.files.filter(file => file.severity === 'critical').slice(0, 3).map(file => file.path)].join('\n'),
        }, now);
      }
    }
    return { critical: items.filter(item => item.severity === 'critical').length, warning: items.filter(item => item.severity === 'warning').length };
  }
}
