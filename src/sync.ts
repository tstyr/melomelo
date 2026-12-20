import type { NotificationKind, Project } from './config.js';
import { GitHub, GitHubError, collect, githubError } from './github.js';
import type { Issue, Pull, Release, Run } from './github.js';
import type { Notice } from './model.js';
import type { MeloService } from './service.js';

type Event = { kind: NotificationKind; key: string; notice: Notice; group?: string };
const ciFailure = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'stale']);
const formatPR = (pr: Pull) => 'PR #' + pr.number + ' · ' + pr.title;

function issueEvent(current: Issue, previous: Issue | undefined, boundary: string, notifyUpdates: boolean): Event[] {
  const events: Event[] = [];
  const push = (action: string, date: string) => events.push({
    kind: 'issue', key: 'issue:' + current.number + ':' + action + ':' + date,
    notice: { title: 'Issue ' + action, text: '#' + current.number + ' · ' + current.title, url: current.url },
  });
  if (!previous && current.created_at >= boundary) push('作成', current.created_at);
  if (current.state === 'closed' && previous?.state !== 'closed' && current.closed_at && current.closed_at >= boundary) {
    push('クローズ', current.closed_at);
  }
  if (current.state === 'open' && (previous?.state === 'closed' || !previous && current.created_at < boundary)) {
    push('再オープン', current.updated_at);
  }
  if (notifyUpdates && previous && current.state === 'open' && previous.state === current.state &&
      current.updated_at >= boundary && current.updated_at > previous.updated_at &&
      (current.title !== previous.title ||
       [...current.assignees].sort().join(',') !== [...previous.assignees].sort().join(','))) {
    push('更新', current.updated_at);
  }
  return events;
}

function pullEvents(current: Pull, previous: Pull | undefined, boundary: string, notifyUpdates: boolean): Event[] {
  const events: Event[] = [];
  const group = 'pr:' + current.number;
  const push = (kind: 'pr' | 'review', action: string, suffix: string, text = formatPR(current), url = current.url) => {
    events.push({ kind, key: group + ':' + suffix, group, notice: { title: action, text, url } });
  };
  if (!previous && current.created_at >= boundary) push('pr', 'PR 作成', 'created:' + current.created_at);
  if (current.state === 'closed' && previous?.state !== 'closed' && current.updated_at >= boundary) {
    push('pr', current.merged ? 'PR マージ' : 'PR クローズ', 'closed:' + current.updated_at);
  }
  if (current.state === 'open' && previous?.state === 'closed') {
    push('pr', 'PR 再オープン', 'reopened:' + current.updated_at);
  }
  if (current.state === 'open' && previous?.draft && !current.draft) {
    push('pr', 'PR レビュー可能', 'ready:' + current.updated_at);
  }
  if (notifyUpdates && previous && current.state === 'open' && previous.state === current.state &&
      current.draft === previous.draft && current.updated_at >= boundary && current.updated_at > previous.updated_at &&
      (current.title !== previous.title || current.head !== previous.head)) {
    push('pr', 'PR 更新', 'updated:' + current.updated_at);
  }
  if (current.state === 'open' && !current.draft) {
    const added = current.reviewers.filter(person => (previous?.draft || !previous?.reviewers.includes(person)));
    if (added.length) push('review', 'PR レビュー依頼', 'requested:' + current.updated_at + ':' + added.join(','),
      formatPR(current) + '\n依頼先 ' + added.join(', '));
  }
  for (const review of current.reviews ?? []) {
    const prior = previous?.reviews?.find(item => item.id === review.id);
    if (!prior && review.submitted_at < boundary || prior?.state === review.state) continue;
    push('review', 'PR レビュー結果', 'review:' + review.id + ':' + review.state,
      formatPR(current) + '\n' + review.actor + ' · ' + review.state, review.url);
  }
  return events;
}

function ciEvent(current: Run, previous: Run | undefined, oldRuns: Run[], boundary: string,
  notifySuccessfulRuns: boolean): Event | undefined {
  if (current.status !== 'completed' || !current.conclusion) return;
  if (previous?.status === 'completed' && previous.attempt === current.attempt && previous.conclusion === current.conclusion) return;
  if (!previous && current.updated_at < boundary) return;
  const failure = ciFailure.has(current.conclusion);
  const match = oldRuns.find(run => run.workflow_id === current.workflow_id && run.ref === current.ref
    && run.status === 'completed' && run.updated_at <= current.updated_at
    && (run.id !== current.id || run.attempt !== current.attempt));
  const recovery = current.conclusion === 'success' && !!match?.conclusion && ciFailure.has(match.conclusion);
  const success = current.conclusion === 'success';
  if (!failure && !recovery && !(success && notifySuccessfulRuns)) return;
  return {
    kind: 'ci', key: 'ci:' + current.id + ':' + current.attempt + ':' + current.conclusion,
    notice: {
      title: failure ? 'CI 失敗' : recovery ? 'CI 復旧' : 'CI 成功',
      text: [current.name, current.ref, current.conclusion].filter(Boolean).join(' · '),
      color: failure ? 'failure' : 'success', url: current.url,
    },
  };
}

export class GitHubSync {
  constructor(readonly melo: MeloService, readonly github: GitHub,
    readonly report: (event: string, details: Record<string, string | number>) => void) {}

  private readonly running = new Map<string, Promise<void>>();

  /** Brings the next sync forward after a webhook. An active backoff and a ten second interval stay in force. */
  request(id: string) {
    const { store } = this.melo;
    const state = store.getSync(id);
    if (state.error) return;
    const now = this.melo.now();
    const earliest = state.synced_at ? new Date(Date.parse(state.synced_at) + 10_000).toISOString() : now;
    const due = earliest > now ? earliest : now;
    if (!state.next_at || state.next_at > due) store.saveSync(id, { ...state, next_at: due });
  }

  /** Deliveries received just before a restart are still waiting for a sync. */
  resume() {
    for (const row of this.melo.store.db.prepare('SELECT DISTINCT project_id FROM webhook_deliveries WHERE handled_at IS NULL').all()) {
      this.request(String(row.project_id));
    }
  }

  async tick(shouldStop: () => boolean) {
    for (const project of this.melo.config.projects) {
      if (shouldStop()) break;
      if (project.enabled) await this.sync(project);
    }
  }

  sync(project: Project) {
    const active = this.running.get(project.id);
    if (active) return active;
    const started = this.run(project).finally(() => this.running.delete(project.id));
    this.running.set(project.id, started);
    return started;
  }

  private async run(project: Project) {
    const store = this.melo.store;
    const now = this.melo.now();
    const state = store.getSync(project.id);
    if (state.next_at && state.next_at > now) return;
    // A small overlap absorbs API timestamp rounding and several minutes of indexing delay.
    const boundary = state.cursor && new Date(Math.max(Date.parse(state.baseline_at ?? state.cursor),
      Date.parse(state.cursor) - 300_000)).toISOString();
    try {
      const issueRows = await collect(page => this.github.issues(project,
        boundary ? { state: 'all', since: boundary, page } : { state: 'open', page }));
      const pulls = await collect(page => this.github.pulls(project, { state: boundary ? 'all' : 'open', page }),
        boundary ? pr => pr.updated_at < boundary : undefined);
      const pullMap = new Map(pulls.map(pr => [pr.number, pr]));
      for (const pr of store.snapshots<Pull>(project.id, 'pr', 'open')) {
        if (!pullMap.has(pr.number)) pullMap.set(pr.number, pr);
      }
      for (const [id, item] of pullMap) {
        const pr = item.state === 'closed' ? await this.github.pull(project, id) : item;
        pullMap.set(id, { ...pr, reviews: await this.github.reviews(project, id) });
      }
      const runs = await this.github.runs(project);
      const oldRuns = store.snapshots<Run>(project.id, 'ci');
      const runIds = new Set(runs.map(run => run.id));
      for (const old of oldRuns) {
        if (old.status === 'completed' || runIds.has(old.id)) continue;
        try { runs.push(await this.github.run(project, old.id)); }
        catch (error) { if (!(error instanceof GitHubError && error.status === 404)) throw error; }
      }
      const releases = await this.github.releases(project);
      const synced = this.melo.now();
      store.transaction(() => {
        const events: Event[] = [];
        for (const current of issueRows) {
          if (!current) continue;
          const key = String(current.number);
          const previous = store.snapshot<Issue>(project.id, 'issue', key);
          if (boundary) events.push(...issueEvent(current, previous, boundary, project.notifyUpdates));
          store.putSnapshot(project.id, 'issue', key, current.state, current.updated_at, current);
        }
        for (const current of pullMap.values()) {
          const key = String(current.number);
          const previous = store.snapshot<Pull>(project.id, 'pr', key);
          if (boundary) events.push(...pullEvents(current, previous, boundary, project.notifyUpdates));
          store.putSnapshot(project.id, 'pr', key, current.state, current.updated_at, current);
        }
        for (const current of [...runs].sort((a, b) => a.updated_at.localeCompare(b.updated_at))) {
          const key = String(current.id);
          const previous = store.snapshot<Run>(project.id, 'ci', key);
          const event = boundary && ciEvent(current, previous, oldRuns, boundary, project.notifySuccessfulRuns);
          if (event) events.push(event);
          store.putSnapshot(project.id, 'ci', key, current.status ?? 'unknown', current.updated_at, current);
        }
        for (const current of releases) {
          const key = String(current.id);
          if (boundary && current.published_at >= boundary && !store.snapshot<Release>(project.id, 'release', key)) {
            events.push({
              kind: 'release', key: 'release:' + key,
              notice: { title: 'リリース公開', text: current.name, url: current.url },
            });
          }
          store.putSnapshot(project.id, 'release', key, 'published', current.published_at, current);
        }
        for (const event of events) {
          if (this.melo.config.discordDeliveryEnabled && project.discordDeliveryEnabled &&
              project.notifications.includes(event.kind)) {
            store.enqueue(project.id, event.kind, event.key,
              { ...event.notice, title: project.name + ' · ' + event.notice.title }, synced, event.group);
          }
        }
        store.db.prepare('UPDATE webhook_deliveries SET handled_at=? WHERE project_id=? AND handled_at IS NULL AND created_at<=?')
          .run(synced, project.id, now);
        const waiting = store.db.prepare('SELECT 1 FROM webhook_deliveries WHERE project_id=? AND handled_at IS NULL LIMIT 1').get(project.id);
        const next = Date.parse(synced) + (waiting ? 10_000 : this.melo.config.pollSeconds * 1000);
        store.saveSync(project.id, { cursor: now, baseline_at: state.baseline_at ?? now, synced_at: synced, error: null, failures: 0,
          next_at: new Date(Math.max(next, this.github.quietUntil())).toISOString() });
      });
    } catch (error) {
      const failure = error instanceof GitHubError ? error : new GitHubError('同期データの処理または保存に失敗しました');
      const failures = state.failures + 1;
      const delay = Math.max(failure.retryMs, Math.min(3_600_000, this.melo.config.pollSeconds * 1000 * 2 ** Math.min(failures - 1, 8)));
      store.saveSync(project.id, { ...state, error: failure.kind, failures,
        next_at: new Date(Date.parse(this.melo.now()) + delay).toISOString() });
      this.report('github_sync_failed', { project: project.id, reason: failure.kind, retry_ms: delay });
    }
  }
}
