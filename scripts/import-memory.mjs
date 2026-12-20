import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { saveMemoryInput } from '../dist/src/memory.js';

const [file, mode, host, ...extra] = process.argv.slice(2);
if (!file || (mode !== undefined && (mode !== '--apply' || !/^[a-z0-9][a-z0-9.-]*$/i.test(host ?? ''))) || extra.length) {
  console.error('Usage: node scripts/import-memory.mjs FILE [--apply SSH_ALIAS]');
  process.exit(1);
}

try {
  const entries = JSON.parse(readFileSync(file, 'utf8')).map(value => saveMemoryInput.parse(value));
  const ids = new Set(entries.map(entry => entry.request_id));
  if (!entries.length || ids.has(undefined) || ids.size !== entries.length) {
    throw new Error('Each memory entry needs a distinct, stable request_id.');
  }

  console.log('Validated ' + entries.length + ' memory entries.');
  if (mode === '--apply') {
    const client = new Client({ name: 'melo-memory-import', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: 'ssh', args: ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', host],
      stderr: 'pipe',
    });
    transport.stderr?.resume();
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 20000 });
      if (result.isError) throw new Error('Melo rejected ' + name + '. Check the project authorization and input data.');
      return result.structuredContent?.data;
    };
    try {
      await client.connect(transport, { timeout: 15000 });
      if (client.getServerVersion()?.name !== 'melo') throw new Error('Melo server was not identified.');
      const projects = await call('list_projects', {});
      if (entries.some(entry => !projects?.some(project => project.id === entry.project_id))) {
        throw new Error('One or more projects are unavailable to this account.');
      }
      for (const input of entries) {
        const existing = await call('search_memory', {
          project_id: input.project_id, category: input.category, status: 'current', limit: 15, tag: input.entry.tags?.[0],
        });
        if (existing?.items?.some(item => item.title === input.entry.title)) {
          console.log('Already present: ' + input.request_id);
          continue;
        }
        const saved = await call('save_memory', input);
        console.log('Saved memory ' + saved?.memory_id);
      }
    } finally {
      await client.close();
    }
  }
} catch (error) {
  console.error(error instanceof Error && !(error instanceof SyntaxError)
    && typeof error.code !== 'string' && error.name === 'Error' ? error.message : 'Memory import failed.');
  process.exitCode = 1;
}
