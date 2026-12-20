import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { schemaVersion } from './storage.js';

export type Heartbeat = {
  at: string; started_at: string; version: string; discord: 'ready' | 'connecting'; memory_mb: number; loops: Record<string, string>;
};
const heartbeatLimit = 180_000;
const lowSpace = 500 * 2 ** 20;

/**
 * Reads the state that the daemon leaves in its database. Only a missing heartbeat means that melo itself hangs;
 * GitHub, Discord or disk problems are reported, but a restart would not help them.
 */
export function health(path: string, now = new Date().toISOString()) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const schema = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    const row = db.prepare("SELECT data FROM settings WHERE name='heartbeat'").get();
    const beat = row ? JSON.parse(String(row.data)) as Heartbeat : null;
    const age = beat && Date.parse(now) - Date.parse(beat.at);
    const responding = age !== null && age < heartbeatLimit;
    const problems: string[] = [];
    if (!responding) problems.push('heartbeat');
    if (schema !== schemaVersion) problems.push('schema');
    if (beat && beat.discord !== 'ready') problems.push('discord');
    const projects = db.prepare(`SELECT p.id,s.synced_at,s.error,s.failures FROM projects AS p LEFT JOIN sync AS s ON s.project_id=p.id WHERE p.enabled=1 ORDER BY p.id`)
      .all().map(item => ({ id: String(item.id), synced_at: item.synced_at as string | null, error: item.error as string | null, failures: Number(item.failures ?? 0) }));
    if (projects.some(project => project.error || !project.synced_at)) problems.push('github');
    const waiting = db.prepare('SELECT count(*) AS pending,min(created_at) AS oldest FROM outbox WHERE sent_at IS NULL').get()!;
    if (waiting.oldest && Date.parse(now) - Date.parse(String(waiting.oldest)) > 3_600_000) problems.push('delivery');
    const disk = statfsSync(dirname(path));
    const free = Number(disk.bavail) * Number(disk.bsize);
    if (free < lowSpace) problems.push('disk');
    return {
      status: responding ? problems.length ? 'degraded' as const : 'healthy' as const : 'not_responding' as const,
      problems, checked_at: now, heartbeat: beat, schema_version: schema, projects,
      undelivered_notices: Number(waiting.pending), oldest_undelivered_at: waiting.oldest as string | null, free_disk_mb: Math.floor(free / 2 ** 20),
    };
  } finally { db.close(); }
}

/** Exit codes for scripts. Only 3 is worth a restart. */
export const exitCodes = { healthy: 0, degraded: 2, not_responding: 3 } as const;
