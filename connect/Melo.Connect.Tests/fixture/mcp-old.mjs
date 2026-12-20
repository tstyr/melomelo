// The answers of a melo server from before 0.1.0-alpha.5: no connection status, no structured errors.
import { createInterface } from 'node:readline';

const data = {
  get_project_status: { id: 'alpha', name: 'Alpha', fetched_at: null, error: null, stale: true },
  list_active_work: [{ id: 1, project_id: 'alpha', actor_id: '1', title: 'work', status: 'active', branch: null, issue: null, updated_at: '2026-12-17T03:00:00.000Z' }],
  list_issues: { source: 'github', stale: false, fetched_at: '2026-12-17T03:00:00.000Z', data: [{ number: 1, title: 'issue', state: 'open', assignees: [], url: 'https://github.com/team/alpha/issues/1', updated_at: '2026-12-17T03:00:00.000Z' }] },
  list_pull_requests: { source: 'github', stale: false, fetched_at: '2026-12-17T03:00:00.000Z', data: [] },
  get_build_status: { unexpected: true },
  list_handoffs: [{ id: 1, work_id: 1, author_id: '1', created_at: '2026-12-17T03:00:00.000Z', summary: 'handoff' }],
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const found = method === 'tools/call' ? data[params.name] : undefined;
  const result = method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'melo', version: '0.1.0-alpha.4' } }
    : found ? { content: [], structuredContent: { summary: '', data: found } } : { isError: true, content: [{ type: 'text', text: 'Tool not found' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
