import { Octokit } from '@octokit/rest';
import { z } from 'zod';
import { repositoryName, repositoryUrl, repoKey } from './config.js';
import type { Config, Project } from './config.js';
import { ConditionalFetch, nextPage } from './github-cache.js';
import { UserError, branch, externalBody, externalText, issueFilters, numericId, prFilters } from './model.js';
import type { ExternalBody, IssueFilters, PrFilters } from './model.js';
import type { MeloService } from './service.js';
import type { RepositoryRename, Store } from './storage.js';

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

export const pullSections = z.array(z.enum(['reviews', 'comments', 'review_comments', 'files', 'commits'])).min(1).max(5);
type PullSection = z.infer<typeof pullSections>[number];
export const commitRef = z.string().regex(/^[a-fA-F0-9]{7,40}$/);
type Page<T> = { items: T[]; page: number; next_page: number | null };
type Comment = { id: number; author: string; created_at: string; updated_at: string; body: ExternalBody; url: string };
type ChangedFile = { path: string; previous_path: string | null; status: string; additions: number; deletions: number;
  patch?: ExternalBody };
export type IssueDetail = Issue & { author: string; labels: string[]; body: ExternalBody; comment_count: number; comments?: Page<Comment> };
const detailPage = 20;

type RawFile = { filename: string; previous_filename?: string; status?: string; additions?: number; deletions?: number; patch?: string };
function changedFile(row: RawFile, patches: boolean): ChangedFile {
  return { path: externalText(row.filename), previous_path: row.previous_filename ? externalText(row.previous_filename) : null,
    status: row.status ?? 'changed', additions: row.additions ?? 0, deletions: row.deletions ?? 0,
    ...(patches && row.patch !== undefined ? { patch: externalBody(row.patch, 3000) } : {}) };
}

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
type Rows<T> = { rows: T[]; next: number | null };
/** Reads pages in order. A Link header decides the end when the source reports one, otherwise a short page does. */
export async function collect<T>(getPage: (page: number) => Promise<T[] | Rows<T>>, done?: (row: T) => boolean): Promise<T[]> {
  const result: T[] = [];
  for (let page = 1; page <= 50; page++) {
    const received = await getPage(page);
    const rows = Array.isArray(received) ? received : received.rows;
    const last = Array.isArray(received) ? rows.length < pageSize : received.next === null;
    const cutoff = done ? rows.findIndex(done) : -1;
    result.push(...(cutoff < 0 ? rows : rows.slice(0, cutoff)));
    if (cutoff >= 0 || last) return result;
  }
  throw new GitHubError('GitHub API の同期ページ上限に到達しました', 300_000);
}

export class GitHub {
  private readonly api: Octokit;
  private readonly cache: ConditionalFetch;
  private until = 0;

  constructor(private readonly auth: string, private readonly fetcher: typeof fetch = fetch,
    private readonly shutdown?: AbortSignal, private readonly time = Date.now) {
    this.cache = new ConditionalFetch(fetcher, time);
    this.api = new Octokit({
      auth, userAgent: 'melomelo/0.1.0-alpha.5',
      log: { debug() {}, info() {}, warn() {}, error() {} },
      request: {
        headers: { 'x-github-api-version': '2022-11-28' },
        fetch: (url: Parameters<typeof fetch>[0], options?: RequestInit) => this.cache.fetch(url, {
          ...options, redirect: 'error',
          signal: AbortSignal.any([AbortSignal.timeout(12_000), ...[options?.signal, shutdown]
            .filter((signal): signal is AbortSignal => !!signal)]),
        }),
      },
    });
  }

  /** Observed API quota and cache use. No request is sent to answer this. */
  usage() {
    return { rate_limit: this.cache.rate, ...this.cache.usage,
      retry_after: this.until > this.time() ? new Date(this.until).toISOString() : null };
  }

  /** Background polling waits for the reset once less than five percent of the quota is left for people. */
  quietUntil() {
    const rate = this.cache.rate;
    if (!rate || rate.remaining > rate.limit * 0.05) return 0;
    const reset = Date.parse(rate.reset_at);
    return reset > this.time() && reset - this.time() <= 3_600_000 ? reset + 1000 : 0;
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

  async confirmsRepositoryRename(previous: string, project: Project): Promise<boolean> {
    const [oldOwner, oldRepo, extra] = previous.split('/');
    const current = repoKey(project);
    if (extra !== undefined || oldOwner !== project.owner.toLowerCase() || !repositoryName.safeParse(oldRepo).success) return false;
    const { data } = await this.read(() => this.api.rest.repos.get(coordinates(project)));
    if (!Number.isSafeInteger(data.id) || data.id < 1 || data.full_name?.toLowerCase() !== current) return false;
    const api = 'https://api.github.com';
    const response = await this.fetcher(api + '/repos/' + previous, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + this.auth, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      redirect: 'manual',
      signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(this.shutdown ? [this.shutdown] : [])]),
    });
    await response.body?.cancel();
    return response.status === 301 && response.headers.get('location') === api + '/repositories/' + data.id;
  }

  async issues(p: Project, options: IssueFilters & { since?: string } = {}) {
    return (await this.issuePage(p, options)).rows;
  }

  async issuePage(p: Project, options: IssueFilters & { since?: string } = {}): Promise<Rows<Issue | null>> {
    const response = await this.read(() => this.api.rest.issues.listForRepo({
      ...coordinates(p), state: options.state ?? 'open', assignee: options.assignee, since: options.since,
      sort: 'updated', direction: 'desc', page: options.page ?? 1, per_page: options.limit ?? pageSize,
    }));
    // The Issues API shares its list with PRs, so a page can hold fewer issues than requested and still have a successor.
    return { rows: response.data.map(row => row.pull_request ? null : issue(p, row)), next: nextPage(response.headers.link) };
  }

  async issueDetail(p: Project, number: number, commentsPage?: number): Promise<IssueDetail> {
    const response = await this.read(() => this.api.rest.issues.get({ ...coordinates(p), issue_number: number }));
    const row = response.data;
    if (row.pull_request) throw new GitHubError('指定された番号は Pull Request です', 0, 404);
    return { ...issue(p, row), author: row.user?.login ?? 'unknown',
      labels: row.labels.map(label => externalText(typeof label === 'string' ? label : label.name ?? '')),
      body: externalBody(row.body, 8000), comment_count: row.comments,
      ...(commentsPage ? { comments: await this.comments(p, number, commentsPage) } : {}) };
  }

  private async comments(p: Project, number: number, page: number): Promise<Page<Comment>> {
    const response = await this.read(() => this.api.rest.issues.listComments({
      ...coordinates(p), issue_number: number, page, per_page: detailPage }));
    return { page, next_page: nextPage(response.headers.link), items: response.data.map(row => ({
      id: row.id, author: row.user?.login ?? 'unknown', created_at: instant(row.created_at), updated_at: instant(row.updated_at),
      body: externalBody(row.body, 2000), url: repositoryUrl(p) + '/issues/' + number + '#issuecomment-' + row.id })) };
  }

  async issue(p: Project, number: number) {
    const response = await this.read(() => this.api.rest.issues.get({ ...coordinates(p), issue_number: number }));
    if (response.data.pull_request) throw new GitHubError('指定された番号は Pull Request です', 0, 404);
    return issue(p, response.data);
  }

  async pulls(p: Project, options: PrFilters = {}) {
    return (await this.pullPage(p, options)).rows;
  }

  async pullPage(p: Project, options: PrFilters = {}): Promise<Rows<Pull>> {
    const response = await this.read(() => this.api.rest.pulls.list({
      ...coordinates(p), state: options.state ?? 'open', sort: 'updated', direction: 'desc',
      page: options.page ?? 1, per_page: options.limit ?? pageSize,
    }));
    return { rows: response.data.map(row => pull(p, row)), next: nextPage(response.headers.link) };
  }

  async pullDetail(p: Project, number: number, sections: PullSection[], page: number, patches: boolean) {
    const target = { ...coordinates(p), pull_number: number };
    const paging = { page, per_page: detailPage };
    const response = await this.read(() => this.api.rest.pulls.get(target));
    const row = response.data;
    const url = repositoryUrl(p) + '/pull/' + number;
    const load = {
      reviews: async () => {
        const found = await this.read(() => this.api.rest.pulls.listReviews({ ...target, ...paging }));
        return { page, next_page: nextPage(found.headers.link), items: found.data.filter(item => item.state !== 'PENDING').map(item => ({
          id: item.id, author: item.user?.login ?? 'unknown', state: item.state, commit: item.commit_id,
          submitted_at: item.submitted_at ? instant(item.submitted_at) : null, body: externalBody(item.body, 2000),
          url: url + '#pullrequestreview-' + item.id })) };
      },
      comments: () => this.comments(p, number, page),
      review_comments: async () => {
        const found = await this.read(() => this.api.rest.pulls.listReviewComments({ ...target, ...paging }));
        return { page, next_page: nextPage(found.headers.link), items: found.data.map(item => ({
          id: item.id, author: item.user?.login ?? 'unknown', path: externalText(item.path), line: item.line ?? item.original_line ?? null,
          outdated: item.line === null || item.line === undefined, created_at: instant(item.created_at),
          body: externalBody(item.body, 2000), url: url + '#discussion_r' + item.id })) };
      },
      files: async () => {
        const found = await this.read(() => this.api.rest.pulls.listFiles({ ...target, ...paging }));
        return { page, next_page: nextPage(found.headers.link), items: found.data.map(item => changedFile(item, patches)) };
      },
      commits: async () => {
        const found = await this.read(() => this.api.rest.pulls.listCommits({ ...target, ...paging }));
        return { page, next_page: nextPage(found.headers.link), items: found.data.map(item => ({
          sha: item.sha, author: item.author?.login ?? null, message: externalBody(item.commit.message, 500) })) };
      },
    } satisfies Record<PullSection, () => Promise<Page<unknown>>>;
    const chosen = [...new Set(sections)];
    const parts = await Promise.all(chosen.map(async name => [name, await load[name]()] as const));
    return { ...pull(p, row), base: externalText(row.base.ref), head_ref: externalText(row.head.ref), mergeable_state: row.mergeable_state,
      additions: row.additions, deletions: row.deletions, changed_files: row.changed_files, commit_count: row.commits,
      labels: row.labels.map(label => externalText(label.name)), body: externalBody(row.body, 8000), ...Object.fromEntries(parts) };
  }

  async commit(p: Project, ref: string, page: number, patches: boolean) {
    const response = await this.read(() => this.api.rest.repos.getCommit({ ...coordinates(p), ref, page, per_page: detailPage }));
    const row = response.data;
    // Commit e-mail addresses are personal data and stay out of the response.
    return { sha: row.sha, url: repositoryUrl(p) + '/commit/' + row.sha, author: row.author?.login ?? null,
      committer: row.committer?.login ?? null, committed_at: row.commit.committer?.date ? instant(row.commit.committer.date) : null,
      message: externalBody(row.commit.message, 4000), parents: row.parents.map(parent => parent.sha),
      signature_verified: row.commit.verification?.verified ?? false, additions: row.stats?.additions ?? null,
      deletions: row.stats?.deletions ?? null,
      files: { page, next_page: nextPage(response.headers.link), items: (row.files ?? []).map(file => changedFile(file, patches)) } };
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
      return { rows: response.data, next: nextPage(response.headers.link) };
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

/** Verify the old and new routes before allowing configure() to preserve the project ID. */
export async function verifyRepositoryRenames(config: Config, store: Store, github: GitHub) {
  const confirmed = new Map<string, RepositoryRename>();
  for (const project of config.projects) {
    const previous = store.projectRepositoryKey(project.id);
    const current = repoKey(project);
    if (!previous || previous === current) continue;
    if (!await github.confirmsRepositoryRename(previous, project)) throw new Error('GitHub で同じリポジトリの名前変更を確認できません');
    confirmed.set(project.id, { previous, current });
  }
  return confirmed;
}

export class GitHubReader {
  private readonly grants = new Map<string, { expires: number; allowed: boolean }>();
  private readonly checks = new Map<string, Promise<boolean>>();
  private readonly details = new Map<string, { fetched_at: string; data: unknown }>();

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
    if (!await this.allowed(actor, project)) throw new UserError('GitHub の閲覧権限を確認できません', 'not_available', true);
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
      return { source: 'github' as const, stale: false, fetched_at: this.melo.now(), data };
    } catch (error) {
      const sync = this.melo.store.getSync(project.id);
      return {
        source: sync.synced_at ? 'cache' as const : 'unavailable' as const, stale: true, fetched_at: sync.synced_at,
        error: githubError(error).kind, data: fallback(),
      };
    }
  }

  /** Detail text is kept in memory only. During an outage the last copy is returned with its own retrieval time. */
  private async detail<T>(key: string, read: () => Promise<T>) {
    try {
      const data = await read();
      const fetched_at = this.melo.now();
      this.details.delete(key);
      this.details.set(key, { fetched_at, data });
      if (this.details.size > 60) this.details.delete(this.details.keys().next().value!);
      return { source: 'github' as const, stale: false, fetched_at, data };
    } catch (error) {
      const failure = githubError(error);
      if (failure.status === 404 || failure.status === 422) {
        this.details.delete(key);
        throw new UserError('指定された GitHub の項目を参照できません', 'not_available');
      }
      const kept = this.details.get(key);
      return { source: kept ? 'cache' as const : 'unavailable' as const, stale: true, fetched_at: kept?.fetched_at ?? null,
        error: failure.kind, data: (kept?.data ?? null) as T | null };
    }
  }

  issueDetail(project: Project, number: number, commentsPage?: number) {
    return this.detail([project.id, 'issue', number, commentsPage ?? 0].join('/'),
      () => this.github.issueDetail(project, number, commentsPage));
  }

  pullDetail(project: Project, number: number, sections: PullSection[] = ['reviews', 'files'], page = 1, patches = false) {
    return this.detail([project.id, 'pr', number, [...new Set(sections)].sort().join('+'), page, patches].join('/'),
      () => this.github.pullDetail(project, number, sections, page, patches));
  }

  commit(project: Project, ref: string, page = 1, patches = false) {
    return this.detail([project.id, 'commit', ref.toLowerCase(), page, patches].join('/'),
      () => this.github.commit(project, ref, page, patches));
  }

  issues(actor: string, project: Project, raw: unknown = {}) {
    const filter = issueFilters.parse(raw);
    const assignee = filter.mine ? this.melo.actor(actor).githubLogin : filter.assignee;
    const count = filter.limit ?? 15;
    const page = filter.page ?? 1;
    const state = filter.state ?? 'open';
    let next_page: number | null = null;
    return this.latest(project, async () => {
      const found = await this.github.issuePage(project, { assignee, limit: count, page, state });
      next_page = found.next;
      return found.rows.filter((item): item is Issue => item !== null);
    }, () => this.melo.store.snapshots<Issue>(project.id, 'issue', state === 'all' ? undefined : state)
        .filter(row => !assignee || row.assignees.some(login => login.toLowerCase() === assignee.toLowerCase()))
        .slice((page - 1) * count, page * count)).then(result => ({ ...result, next_page }));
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
    let next_page: number | null = null;
    return this.latest(project, async () => {
      const found = await this.github.pullPage(project, { page, limit: count, state });
      next_page = found.next;
      return found.rows.filter(pr => !filter.review_waiting || pr.review_waiting);
    }, () => this.melo.store.snapshots<Pull>(project.id, 'pr', state === 'all' ? undefined : state)
      .filter(pr => !filter.review_waiting || pr.review_waiting).slice((page - 1) * count, page * count))
      .then(result => ({ ...result, next_page }));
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
