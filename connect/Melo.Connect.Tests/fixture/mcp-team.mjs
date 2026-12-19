// The real melo MCP server with a small team at work, so a client can show every part of the dashboard.
import { randomUUID } from 'node:crypto';
import { StdioServerTransport } from '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js';
import { mcpFor } from '../../../dist/src/mcp.js';
import { SharedMemory } from '../../../dist/src/memory.js';
import { Sessions } from '../../../dist/src/sessions.js';
import { Tasks } from '../../../dist/src/tasks.js';
import { alice, bob, fixture, handoff } from '../../../dist/tests/fixtures.js';

const services = fixture();
const { melo, reader, clock } = services;
const alpha = { project_id: 'alpha' };
const base = 'b'.repeat(40);
const file = (path, ranges) => ({ path, status: 'modified', additions: 4, deletions: 1, ranges });
const work = melo.start(bob, { ...alpha, title: '再接続の改善', agent: 'Codex', branch: 'feat/retry', issue: 1 }).work;
melo.saveHandoff(bob, { work_id: work.id, structured_handoff: handoff });
const sessions = new Sessions(reader);
const report = extra => ({ ...alpha, session_id: randomUUID(), sequence: 1, source: 'local_agent', started_at: clock.now(), activity_at: clock.now(), state: 'running', base, ...extra });
await sessions.sync(alice, report({ client: 'Claude Code', branch: 'feat/status', busy: true, files: [file('src/media.ts', [[10, 20]]), file('package.json', [[3, 3]])],
  tests: [{ command: 'npm test', outcome: 'passed', at: clock.now(), observed: true }] }));
await sessions.sync(bob, report({ client: 'Codex', branch: 'feat/retry', files: [file('src/media.ts', [[18, 25]])] }));
const tasks = new Tasks(reader);
const first = await tasks.create(alice, { ...alpha, title: '移行の確認', priority: 'high', assignee: 'bob', issue: 1 });
await tasks.create(alice, { ...alpha, title: '公開の準備', depends_on: [first.task_id] });
await tasks.send(bob, { ...alpha, to: 'alice', kind: 'review', body: '再接続の差分を見てください', task_id: first.task_id });
await new SharedMemory(reader).save(alice, { ...alpha, category: 'design_decision', entry: { title: '再接続の間隔', summary: '15秒から15分まで延ばす', body: '失敗ごとに倍にする', rationale: 'サーバーの負荷を抑える' } });
const server = mcpFor(alice, reader, () => {});
await server.connect(new StdioServerTransport());
process.stdin.once('end', async () => {
  await server.close();
  services.store.db.close();
});
