import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpFor, version } from '../src/mcp.js';
import { alice, fixture } from './fixtures.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');

test('MCP ツールの一覧が実装と一致する', async () => {
  const f = fixture();
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  try {
    await mcpFor(alice, f.reader, () => {}).connect(far);
    await client.connect(near);
    const names = (list: string[] = []) => list.map(name => '`' + name + '`').join('、') || 'なし';
    const expected = (await client.listTools()).tools.map(tool => {
      const required = tool.inputSchema.required ?? [];
      const keys = Object.keys(tool.inputSchema.properties ?? {});
      return `| \`${tool.name}\` | ${tool.annotations?.readOnlyHint ? '読み取り' : '書き込み'} | ${names(keys.filter(key => required.includes(key)))} | ${names(keys.filter(key => !required.includes(key)))} | ${tool.description} |`;
    });
    assert.deepEqual(read('docs/mcp-tools.md').split('\n').filter(line => line.startsWith('| `')).sort(), expected.sort());
  } finally {
    await client.close();
    f.store.db.close();
  }
});

test('版の表記が揃い、文書内のリンク先のファイルが存在する', () => {
  const manifest = JSON.parse(read('package.json')) as { version: string };
  assert.equal(version, manifest.version);
  assert.match(read('connect/Melo.Connect.Core/MeloClient.cs'), new RegExp('ClientVersion = "' + version.replaceAll('.', '\\.') + '"'));
  const files = ['README.md', 'AGENTS.md', 'CHANGELOG.md', 'connect/README.md', 'connect/README.ja.md',
    ...readdirSync(join(root, 'docs'), { recursive: true }).map(name => 'docs/' + String(name).replaceAll('\\', '/')).filter(name => name.endsWith('.md'))];
  const broken = files.flatMap(file => [...read(file).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)]
    .filter(([, target]) => !existsSync(join(root, dirname(file), decodeURI(target!)))).map(([, target]) => file + ' → ' + target));
  assert.deepEqual(broken, []);
});

test('PowerShell の引数の既定値で $PSScriptRoot を使わない', () => {
  // Windows PowerShell 5.1 leaves it empty there when the script runs with -File.
  const folder = 'scripts/windows/';
  const wrong = readdirSync(join(root, folder)).filter(name => name.endsWith('.ps1'))
    .filter(name => /^param\([^]*?\$PSScriptRoot[^]*?^\$ErrorActionPreference/m.test(read(folder + name)));
  assert.deepEqual(wrong, []);
});
