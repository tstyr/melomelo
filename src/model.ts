import { createHash } from 'node:crypto';
import { z } from 'zod';
import { githubLogin } from './config.js';

export type ErrorCode = 'invalid_input' | 'not_available' | 'conflict' | 'github_unavailable' | 'timeout' | 'internal';
/** A message that is safe to show. Codes are stable for clients, while messages are for people. */
export class UserError extends Error {
  constructor(message: string, readonly code: ErrorCode = 'invalid_input', readonly retryable = false) { super(message); }
}

export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const utc = () => new Date().toISOString();

const secretPattern = new RegExp([
  /-----BEGIN [^-]*PRIVATE KEY-----/,
  /\b(?:github_pat_|gh[pousr]_|sk-(?:ant-|proj-)?|xox[baprs]-|xapp-|glpat-|[sr]k_(?:live|test)_)[A-Za-z0-9_-]{12,}/,
  /\b(?:npm_[A-Za-z0-9]{36}|AIza[\w-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}\b)/,
  // Signed web tokens, incoming webhook addresses and addresses that carry a password. The lengths are bounded, so a long line stays cheap.
  /\beyJ[\w-]{10,500}\.eyJ[\w-]{10,}/,
  /discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{15,20}\/[\w-]{30,}|hooks\.slack\.com\/services\/[\w\/]{20,}/,
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s\/:@]{1,100}:[^\s\/@]{1,200}@/,
  /["'][\w-]{0,40}(?:password|passwd|secret|token|api[_ -]?key|credential)s?["']\s{0,10}[:=]\s{0,10}["'][^"'\s]{8,}["']/,
  /(?:^|[^\w])[\w-]{20,35}\.[\w-]{5,10}\.[\w-]{20,}|(?:^|[\s,;])(?:[A-Z][A-Z0-9_]*\s*=|(?:authorization|password|secret|token|api[_ -]?key)\s*[:=])\s*\S+/,
].map(pattern => pattern.source).join('|'), 'im');
export const secretFree = (value: string) => !secretPattern.test(value);
export const safeText = (max: number) => z.string().trim().min(1).max(max)
  .refine(secretFree, '秘密情報や環境変数の値を除いてください')
  .refine(value => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value), '制御文字は使えません');
const placeholder = '［機密情報の可能性があるため非表示］';
const keyBlock = /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g;
export type ExternalBody = { text: string; truncated: boolean; redacted: boolean };
/** Long text written outside melo. Suspicious lines are hidden one by one so the remaining context stays usable. */
export function externalBody(value: string | null | undefined, max: number): ExternalBody {
  const source = (value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  const text = source.replace(keyBlock, placeholder).split('\n').map(line => secretFree(line) ? line : placeholder).join('\n');
  const characters = [...text];
  return { text: characters.slice(0, max).join(''), truncated: characters.length > max,
    redacted: text !== source };
}
export const externalText = (value: string) => secretFree(value) ? value : '［機密情報の可能性があるため非表示］';
export const repositoryPath = z.string().min(1).max(260).refine(value => secretFree(value)
  && !/^[~/]|^[A-Za-z]:|[\\\u0000-\u001F\u007F]/.test(value)
  && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'), 'リポジトリからの相対パスを指定してください');
export const commitSha = z.string().regex(/^[a-f0-9]{40}$/i).transform(value => value.toLowerCase());
export const numericId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const limit = z.number().int().min(1).max(50);
export const page = z.number().int().min(1).max(1000);
export const requestId = safeText(96).min(8).regex(/^[a-zA-Z0-9._:-]+$/);
export const agent = z.enum(['Codex', 'Claude Code', '手動', 'その他']);
export const branch = safeText(150).refine(value =>
  !/[\s\\~^:?*[\]]|\.\.|@\{/.test(value) && value !== '@' && value !== 'HEAD'
  && value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock'))
  && !value.endsWith('.'), 'Git のブランチ名を確認してください');
export const scope = z.array(safeText(200).refine(value =>
  !/^[~/]|^[A-Za-z]:|[\\\n\r*?]/.test(value)
  && value.replace(/\/$/, '').split('/').every(part => part !== '' && part !== '.' && part !== '..'),
  'リポジトリからの相対パスまたは領域名を指定してください')).max(20);
export const summary = safeText(1000);
export const prUrl = z.string().max(250).regex(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/);
export const handoffSchema = z.strictObject({
  summary,
  branch: branch.optional(),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(),
  issue: numericId.optional(),
  pr_url: prUrl.optional(),
  changed: safeText(1200),
  completed: safeText(1200),
  remaining: safeText(1200),
  tests_reported: safeText(1200),
  known_issues: safeText(1200),
  next: safeText(1200),
});
export type HandoffFields = z.infer<typeof handoffSchema>;
export const issueFilters = z.strictObject({
  state: z.enum(['open', 'closed', 'all']).optional(),
  assignee: githubLogin.optional(),
  mine: z.boolean().optional(),
  limit: limit.optional(),
  page: page.optional(),
}).refine(filter => !(filter.mine && filter.assignee), 'mine と assignee はどちらかを指定してください');
export const prFilters = z.strictObject({
  state: z.enum(['open', 'closed', 'all']).optional(),
  review_waiting: z.boolean().optional(),
  limit: limit.optional(),
  page: page.optional(),
});
export type IssueFilters = z.infer<typeof issueFilters>;
export type PrFilters = z.infer<typeof prFilters>;
export type WorkState = 'active' | 'blocked' | 'review_requested' | 'paused' | 'finished';
export const stateLabel: Record<WorkState, string> = {
  active: '進行中', blocked: 'ブロック中', review_requested: 'レビュー待ち', paused: '一時停止', finished: '終了',
};
export type Work = {
  id: number; project_id: string; actor_id: string; title: string; agent: z.infer<typeof agent>;
  issue: number | null; branch: string | null; scope: string[]; status: WorkState;
  started_at: string; updated_at: string; summary: string | null; category: string | null;
  completed: string | null; remaining: string | null; pr_url: string | null; task_id?: number | null;
};
export type Handoff = { id: number; work_id: number; project_id: string; author_id: string; created_at: string } & HandoffFields;

export type Notice = {
  title: string; text?: string; url?: string; color?: 'success' | 'warning' | 'failure' | 'progress';
};
