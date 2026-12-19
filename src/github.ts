import { Octokit } from '@octokit/rest';
import { z } from 'zod';
import { repositoryUrl } from './config.js';
import type { Project } from './config.js';
import { UserError, branch, externalText, issueFilters, numericId, prFilters } from './model.js';
import type { IssueFilters, PrFilters } from './model.js';
import type { MeloService } from './service.js';

export type Issue = {
  number: number; title: string; state: string; assignees: string[]; url: string;
  created_at: string; updated_at: string; closed_at: string | null;
};
type Review = { id: number; actor: string; state: string; submitted_at: string; url: string };
export type Pull = {
  number: number; title: string; state: string; draft: boolean; author: string; head: string;
  reviewers: string[]; review_waiting: boolean; url: string; created_at: string; updated_at: string;
  merged?: boolean; reviews?: Review[];
};
export type Run = {
  id: number; workflow_id: number; name: string; status: string | null; conclusion: string | null;
  ref: string | null; sha: string; attempt: number; url: string; updated_at: string; created_at: string;
};
export type Release = { id: number; name: string; published_at: string; url: string };

type RawIssue = {
  number: number; title: string; state: string; assignees?: Array<{ login: string }> | null;
  created_at: string; updated_at: string; closed_at: string | null;
};
type RawPull = {
  number: number; title: string; state: string; draft?: boolean; user: { login: string } | null;
  head: { sha: string }; requested_reviewers?: Array<{ login: string }> | null;
  requested_teams?: Array<{ slug: string }> | null; created_at: string; updated_at: string; merged?: boolean;
};
type RawRun = {
  id: number; workflow_id: number; name?: string | null; status: string | null; conclusion: string | null;
  head_branch: string | null; head_sha: string; run_attempt?: number; updated_at: string; created_at: string;
};
const coordinates = (p: Project) => ({ owner: p.owner, repo: p.repo });
export const instant = (date: string) => new Date(date).toISOString();

function issue(p: Project, row: RawIssue): Issue {
  return {
    number: row.number, title: externalText(row.title), state: row.state,
    assignees: (row.assignees ?? []).map(user => user.login), url: repositoryUrl(p) + '/issues/' + row.number,
    created_at: instant(row.created_at), updated_at: instant(row.updated_at), closed_at: row.closed_at && instant(row.closed_at),
  };
}

function pull(p: Project, row: RawPull): Pull {
  const reviewers = [...(row.requested_reviewers ?? []).map(user => user.login),
    ...(row.requested_teams ?? []).map(team => 'team/' + team.slug)].sort();
  const draft = row.draft ?? false;
  return {
    number: row.number, title: externalText(row.title), state: row.state, draft, author: row.user?.login ?? 'unknown',
    head: row.head.sha, reviewers, review_waiting: row.state === 'open' && !draft && reviewers.length > 0,
    url: repositoryUrl(p) + '/pull/' + row.number, created_at: instant(row.created_at), updated_at: instant(row.updated_at),
    merged: row.merged,
  };
}

function run(p: Project, row: RawRun): Run {
  return {
    id: row.id, workflow_id: row.workflow_id, name: externalText(row.name ?? 'Workflow'), status: row.status,
    conclusion: row.conclusion, ref: row.head_branch && externalText(row.head_branch), sha: row.head_sha,
    attempt: row.run_attempt ?? 1, url: repositoryUrl(p) + '/actions/runs/' + row.id,
    updated_at: instant(row.updated_at), created_at: instant(row.created_at),
  };
}

export const buildRef = z.union([z.string().regex(/^[a-fA-F0-9]{40}$/), branch]);

export class GitHubError extends Error {
  constructor(readonly kind: string, readonly retryMs = 0, readonly status?: number) {
    super(kind);
  }
}

export function githubError(error: unknown, time = Date.now()): GitHubError {
  if (error instanceof GitHubError) return error;
  const data = error as { status?: number; response?: { headers?: Record<string, string> }; message?: string } | null;
  const status = data?.status;
  const headers = data?.response?.headers ?? {};
  const retry = headers['retry-after'];
  const wait = retry ? (Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Date.parse(retry) - time) : 0;
  if (status === 429 || status === 403 && (headers['x-ratelimit-remaining'] === '0' || retry || /rate limit/i.test(data?.message ?? ''))) {
    const reset = headers['x-ratelimit-remaining'] === '0' ? Number(headers['x-ratelimit-reset'] ?? 0) * 1000 - time + 1000 : 0;
    return new GitHubError('GitHub API のレート制限', Math.max(60_000, wait || 0, reset || 0), status);
  }
  if (status === 401) return new GitHubError('GitHub 認証を確認してください', 900_000, status);
  if (status === 403 || status === 404) return new GitHubError('GitHub リポジトリまたは読み取り権限を確認してください', 300_000, status);
  if (status === 409 || status === 422) return new GitHubError('GitHub リポジトリの初期化または照会条件を確認してください', 300_000, status);
  return new GitHubError('GitHub API に接続できません', Math.max(0, wait || 0), status);
}

const pageSize = 100;
export async function collect<T>(getPage: (page: number) => Promise<T[]>, done?: (row: T) => boolean): Promise<T[]> {
  const result: T[] = [];
  for (let page = 1; page <= 50; page++) {
    const rows = await getPage(page);
    const cutoff = done ? rows.findIndex(done) : -1;
    result.push(...(cutoff < 0 ? rows : rows.slice(0, cutoff)));
    if (cutoff >= 0 || rows.length < pageSize) return result;
  }
  throw new GitHubError('GitHub API の同期ページ上限に到達しました', 300_000);
}

export class GitHub {
  private readonly api: Octokit;
  private until = 0;

  constructor(auth: string, fetcher: typeof fetch = fetch, shutdown?: AbortSignal, private readonly time = Date.now) {
    this.api = new Octokit({
      auth, userAgent: 'melomelo/0.1.0-alpha.4',
      log: { debug() {}, info() {}, warn() {}, error() {} },
      request: {
        headers: { 'x-github-api-version': '2022-11-28' },
        fetch: (url: Parameters<typeof fetch>[0], options?: RequestInit) => fetcher(url, {
          ...options, redirect: 'error',
          signal: AbortSignal.any([AbortSignal.timeout(12_000), ...[options?.signal, shutdown]
            .filter((signal): signal is AbortSignal => !!signal)]),
        }),
      },
    });
  }

  private async read<T>(call: () => Promise<T>): Promise<T> {
    if (this.time() < this.until) throw new GitHubError('GitHub API の再試行待ち', this.until - this.time());
    try { return await call(); }
    catch (error) {
      const failure = githubError(error, this.time());
      if (failure.status === 401 || failure.kind.includes('レート制限')) this.until = this.time() + failure.retryMs;
      else if (!failure.status || failure.status >= 500) this.until = this.time() + Math.max(15_000, failure.retryMs);
      throw failure;
    }
  }

  async collaborator(p: Project, login: string): Promise<boolean> {
    try {
      await this.read(() => this.api.rest.repos.checkCollaborator({ ...coordinates(p), username: login }));
      return true;
    } catch (error) {
      if (githubError(error).status === 404) return false;
      throw error;
    }
  }

  async issues(p: Project, options: IssueFilters & { since?: string } = {}) {
    const response = await this.read(() => this.api.rest.issues.listForRepo({
      ...coordinates(p), state: options.state ?? 'open', assignee: options.assignee, since: options.since,
      sort: 'updated', direction: 'desc', page: options.page ?? 1, per_page: options.limit ?? pageSize,
    }));
    // Preserve API page length for polling even though the Issues API shares its list with PRs.
    return response.data.map(row => row.pull_request ? null : issue(p, row));
  }

  async issue(p: Project, number: number) {
    const response = await this.read(() => this.api.rest.issues.get({ ...coordinates(p), issue_number: number }));
    if (response.data.pull_request) throw new GitHubError('指定された番号は Pull Request です', 0, 404);
    return issue(p, response.data);
  }

  async pulls(p: Project, options: PrFilters = {}) {
    const response = await this.read(() => this.api.rest.pulls.list({
      ...coordinates(p), state: options.state ?? 'open', sort: 'updated', direction: 'desc',
      page: options.page ?? 1, per_page: options.limit ?? pageSize,
    }));
    return response.data.map(row => pull(p, row));
  }

  async pull(p: Project, number: number) {
    const response = await this.read(() => this.api.rest.pulls.get({ ...coordinates(p), pull_number: number }));
    return pull(p, response.data);
  }

  async reviews(p: Project, number: number) {
    const rows = await collect(async page => {
      const response = await this.read(() => this.api.rest.pulls.listReviews({
        ...coordinates(p), pull_number: number, page, per_page: pageSize,
      }));
      return response.data;
    });
    return rows.flatMap(row => row.submitted_at && row.state !== 'PENDING' ? [{
      id: row.id, state: row.state, actor: row.user?.login ?? 'unknown',
      submitted_at: instant(row.submitted_at), url: repositoryUrl(p) + '/pull/' + number + '#pullrequestreview-' + row.id,
    }] : []);
  }

  async runs(p: Project, ref?: string) {
    const response = await this.read(() => this.api.rest.actions.listWorkflowRunsForRepo({
      ...coordinates(p), per_page: pageSize,
      ...(!ref ? {} : /^[a-fA-F0-9]{40}$/.test(ref) ? { head_sha: ref } : { branch: ref }),
    }));
    return response.data.workflow_runs.map(row => run(p, row));
  }

  async run(p: Project, id: number) {
    const response = await this.read(() => this.api.rest.actions.getWorkflowRun({ ...coordinates(p), run_id: id }));
    return run(p, response.data);
  }

  async releases(p: Project) {
    const response = await this.read(() => this.api.rest.repos.listReleases({ ...coordinates(p), per_page: pageSize }));
    return response.data.flatMap(row => row.draft || !row.published_at ? [] : [{
      id: row.id, name: externalText(row.name ?? row.tag_name), published_at: instant(row.published_at),
      url: repositoryUrl(p) + '/releases/tag/' + encodeURIComponent(row.tag_name),
    }]);
  }
}

export class GitHubReader {
  private readonly grants = new Map<string, { expires: number; allowed: boolean }>();
  private readonly checks = new Map<string, Promise<boolean>>();

  constructor(readonly melo: MeloService, readonly github: GitHub) {}

  async allowed(actor: string, project: Project): Promise<boolean> {
    if (!this.melo.isMember(project, actor)) return false;
    const key = project.id + '/' + actor;
    const cached = this.grants.get(key);
    if (cached && cached.expires > Date.now()) return cached.allowed;
    const pending = this.checks.get(key);
    if (pending) return await pending && this.melo.isMember(project, actor);
    const check = this.github.collaborator(project, this.melo.actor(actor).githubLogin).then(allowed => {
      this.grants.set(key, { allowed, expires: Date.now() + (allowed ? 180_000 : 30_000) });
      return allowed;
    }).catch(() => false).finally(() => this.checks.delete(key));
    this.checks.set(key, check);
    return await check && this.melo.isMember(project, actor);
  }

  async require(actor: string, id: string) {
    const project = this.melo.project(actor, id);
    if (!await this.allowed(actor, project)) throw new UserError('GitHub の閲覧権限を確認できません');
    return project;
  }

  async projects(actor: string) {
    const projects = this.melo.projects(actor);
    const allowed = await Promise.all(projects.map(project => this.allowed(actor, project)));
    return projects.filter((_project, index) => allowed[index]);
  }

  private async latest<T>(project: Project, read: () => Promise<T>, fallback: () => T) {
    try {
      const data = await read();
      return { source: 'github' as const, fetched_at: this.melo.now(), data };
    } catch (error) {
      const sync = this.melo.store.getSync(project.id);
      return {
        source: sync.synced_at ? 'cache' as const : 'unavailable' as const, fetched_at: sync.synced_at,
        error: githubError(error).kind, data: fallback(),
      };
    }
  }

  issues(actor: string, project: Project, raw: unknown = {}) {
    const filter = issueFilters.parse(raw);
    const assignee = filter.mine ? this.melo.actor(actor).githubLogin : filter.assignee;
    const count = filter.limit ?? 15;
    const page = filter.page ?? 1;
    const state = filter.state ?? 'open';
    return this.latest(project, async () => (await this.github.issues(project,
      { assignee, limit: count, page, state })).filter((item): item is Issue => item !== null), () =>
      this.melo.store.snapshots<Issue>(project.id, 'issue', state === 'all' ? undefined : state)
        .filter(row => !assignee || row.assignees.some(login => login.toLowerCase() === assignee.toLowerCase()))
        .slice((page - 1) * count, page * count));
  }

  issue(project: Project, number: number) {
    numericId.parse(number);
    return this.latest<Issue | null>(project, () => this.github.issue(project, number), () =>
      this.melo.store.snapshot<Issue>(project.id, 'issue', String(number)) ?? null);
  }

  pulls(project: Project, raw: unknown = {}) {
    const filter = prFilters.parse(raw);
    const state = filter.state ?? 'open';
    const page = filter.page ?? 1;
    const count = filter.limit ?? 15;
    return this.latest(project, async () => {
      const prs = await this.github.pulls(project, { page, limit: count, state });
      return prs.filter(pr => !filter.review_waiting || pr.review_waiting);
    }, () => this.melo.store.snapshots<Pull>(project.id, 'pr', state === 'all' ? undefined : state)
      .filter(pr => !filter.review_waiting || pr.review_waiting).slice((page - 1) * count, page * count));
  }

  builds(project: Project, ref?: string) {
    if (ref !== undefined) buildRef.parse(ref);
    return this.latest(project, async () => (await this.github.runs(project, ref)).slice(0, 10), () =>
      this.melo.store.snapshots<Run>(project.id, 'ci')
        .filter(row => !ref || row.sha === ref || row.ref === ref).slice(0, 10));
  }

  status(project: Project) {
    const { store } = this.melo;
    const sync = store.getSync(project.id);
    const count = store.db.prepare("SELECT count(*) AS total FROM snapshots WHERE project_id=? AND kind=? AND state='open'");
    const ci = store.db.prepare("SELECT data FROM snapshots WHERE project_id=? AND kind='ci' ORDER BY updated_at DESC LIMIT 1").get(project.id);
    return {
      id: project.id, name: project.name, url: repositoryUrl(project),
      open_issues: sync.synced_at ? Number(count.get(project.id, 'issue')?.total) : null,
      open_prs: sync.synced_at ? Number(count.get(project.id, 'pr')?.total) : null,
      ...this.melo.activeCount(project.id),
      ci: ci ? JSON.parse(String(ci.data)) as Run : null,
      fetched_at: sync.synced_at, error: sync.error,
      stale: !sync.synced_at || !!sync.error || Date.parse(this.melo.now()) - Date.parse(sync.synced_at) > this.melo.config.pollSeconds * 3000,
    };
  }
}
