import { StdioServerTransport } from '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js';
import { mcpFor } from '../../../dist/src/mcp.js';
import { alice, fixture } from '../../../dist/tests/fixtures.js';

const services = fixture();
const server = mcpFor(alice, services.reader, () => {});
await server.connect(new StdioServerTransport());
process.stdin.once('end', async () => {
  await server.close();
  services.store.db.close();
});
