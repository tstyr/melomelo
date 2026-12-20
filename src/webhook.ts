import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { repoKey } from './config.js';
import type { Config } from './config.js';
import { hash } from './model.js';
import type { Store } from './storage.js';

export const webhookPath = '/github/webhook';
const maxBody = 2 * 1024 * 1024;
const deliveryId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
// Every accepted event only asks for an authenticated GitHub sync, so payload fields never become notifications.
const relevant = new Set(['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment',
  'workflow_run', 'release', 'push']);

export function validSignature(secret: string, body: Buffer, header: string | undefined) {
  const match = /^sha256=([0-9a-f]{64})$/.exec(header ?? '');
  const expected = createHmac('sha256', secret).update(body).digest();
  return !!match && timingSafeEqual(expected, Buffer.from(match[1]!, 'hex'));
}

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  if (Number(request.headers['content-length'] ?? 0) > maxBody) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBody) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export type WebhookOptions = {
  config: Config; store: Store; secret: string; now: () => string;
  trigger: (projectId: string) => void; log: (event: string, data?: Record<string, string | number>) => void;
};

/** Returns the HTTP status for a delivery. The signature is checked before any part of the payload is parsed. */
export function acceptDelivery(options: WebhookOptions, headers: IncomingMessage['headers'], body: Buffer): number {
  const { config, store, now } = options;
  if (!validSignature(options.secret, body, headers['x-hub-signature-256'] as string | undefined)) return 401;
  const delivery = deliveryId.safeParse(headers['x-github-delivery']);
  const event = z.string().max(64).regex(/^[a-z_]+$/).safeParse(headers['x-github-event']);
  if (!delivery.success || !event.success) return 400;
  let repository: string | undefined;
  try {
    const payload = JSON.parse(body.toString('utf8')) as { repository?: { full_name?: unknown } };
    if (typeof payload.repository?.full_name === 'string') repository = payload.repository.full_name.toLowerCase();
  } catch { return 400; }
  if (event.data === 'ping') return 204;
  const project = config.projects.find(item => item.enabled && repoKey(item) === repository);
  if (!project || !relevant.has(event.data)) return 204;
  // GitHub does not sign the delivery ID. The body digest also stops a captured body sent under a new ID.
  const inserted = store.db.prepare(`INSERT OR IGNORE INTO webhook_deliveries(id,body_hash,project_id,event,created_at)
    VALUES (?,?,?,?,?)`).run(delivery.data.toLowerCase(), hash(project.id + '\n' + event.data + '\n' + body.toString('base64')),
    project.id, event.data, now());
  if (!inserted.changes) return 200;
  options.trigger(project.id);
  return 202;
}

export async function listenWebhook(options: WebhookOptions) {
  const address = options.config.webhook!;
  const respond = (response: ServerResponse, status: number) => {
    response.writeHead(status, { 'content-length': 0, connection: 'close' });
    response.end();
  };
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url !== webhookPath) return respond(response, 404);
      if (request.method !== 'POST') return respond(response, 405);
      const body = await readBody(request);
      if (!body) { respond(response, 413); request.destroy(); return; }
      const status = acceptDelivery(options, request.headers, body);
      if (status === 401) options.log('webhook_signature_rejected');
      respond(response, status);
    })().catch(() => {
      options.log('webhook_failed');
      if (!response.headersSent) respond(response, 500);
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5000;
  server.maxConnections = 16;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address.port, address.host, () => { server.off('error', reject); resolve(); });
  });
  server.on('error', () => options.log('webhook_failed'));
  const bound = server.address();
  return {
    port: bound && typeof bound === 'object' ? bound.port : address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
