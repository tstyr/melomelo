import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listenMcp } from '../src/mcp.js';
import { alphaToken, fixture } from './fixtures.js';

const bridge = fileURLToPath(new URL('../src/bridge.js', import.meta.url));
const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1' } } }) + '\n';

async function lab(run: (start: (token: string, path?: string) => ReturnType<typeof open>, close: () => Promise<void>) => Promise<void>) {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'melo-bridge-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\melo-' + randomUUID() : join(dir, 'melo.sock');
  const server = await listenMcp(socket, f.reader, () => {});
  const started: Array<ReturnType<typeof open>> = [];
  let closed: Promise<void> | undefined;
  const close = () => closed ??= server.close();
  try {
    await run((token, path = socket) => {
      const file = join(dir, randomUUID() + '.credential');
      writeFileSync(file, token + '\n', { mode: 0o600 });
      const child = open(path, file);
      started.push(child);
      return child;
    }, close);
  } finally {
    for (const { child } of started) child.kill();
    await close();
    f.store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(socket: string, file: string) {
  const child = spawn(process.execPath, [bridge, socket, file], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', text => { errors += text; });
  const exit = new Promise<number | null | 'hung'>(resolve => {
    const timer = setTimeout(() => resolve('hung'), 6000);
    child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  const reply = new Promise<string>(resolve => child.stdout.setEncoding('utf8').once('data', resolve));
  return { child, exit, reply, errors: () => errors };
}

test('失効した資格情報ではクライアントが先に送信してもブリッジが必ず終了する', { timeout: 30_000 }, async () => {
  await lab(async start => {
    // The hang depended on write timing, so one attempt could pass by chance.
    const attempts = Array.from({ length: 8 }, () => start('c'.repeat(64)));
    for (const { child } of attempts) child.stdin.write(initialize);
    assert.deepEqual(await Promise.all(attempts.map(item => item.exit)), attempts.map(() => 1));
    for (const item of attempts) {
      assert.match(item.errors(), /接続を終了しました/);
      assert.doesNotMatch(item.errors(), /c{64}/);
    }
  });
});

test('ブリッジは正常終了、サーバー停止、接続失敗を終了コードで区別する', { timeout: 30_000 }, async () => {
  await lab(async (start, close) => {
    const finished = start(alphaToken);
    const interrupted = start(alphaToken);
    const unreachable = start(alphaToken, process.platform === 'win32' ? '\\\\.\\pipe\\melo-missing-' + randomUUID() : '/nonexistent/melo.sock');
    for (const item of [finished, interrupted]) {
      item.child.stdin.write(initialize);
      assert.match(await item.reply, /"name":"melo"/);
    }
    finished.child.stdin.end();
    assert.equal(await finished.exit, 0);
    assert.equal(finished.errors(), '');
    await close();
    assert.equal(await interrupted.exit, 1);
    assert.equal(await unreachable.exit, 1);
    assert.match(unreachable.errors(), /接続できません/);
  });
});
