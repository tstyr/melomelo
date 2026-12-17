#!/bin/bash
set -euo pipefail
umask 077

if [[ $# != 4 ]]; then
  printf '%s\n' 'Usage: bash deploy/melo-rehearse-upgrade.sh NODE PREVIOUS_RELEASE CANDIDATE_RELEASE VERIFIED_BACKUP' >&2
  exit 1
fi
node=$(realpath -e -- "$1")
previous=$(realpath -e -- "$2")
candidate=$(realpath -e -- "$3")
backup=$(realpath -e -- "$4")
[[ -f "$backup" && -x "$node" ]]
for release in "$previous" "$candidate"; do
  [[ -f "$release/dist/src/admin.js" && -f "$release/dist/src/storage.js" ]]
done
"$node" "$previous/dist/src/admin.js" integrity "$backup"

scratch=$(mktemp -d)
migrated=$scratch/candidate.sqlite
restored=$scratch/rollback.sqlite
cleanup() {
  rm -f -- "$migrated" "$migrated-shm" "$migrated-wal" "$restored" "$restored-shm" "$restored-wal"
  rmdir -- "$scratch"
}
trap cleanup EXIT
install -m 0600 "$backup" "$migrated"
install -m 0600 "$backup" "$restored"
"$node" --input-type=module - "$previous" "$candidate" "$migrated" "$restored" <<'CHECK'
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [previous, candidate, migrated, restored] = process.argv.slice(2);
const load = async release => (await import(pathToFileURL(join(release, 'dist/src/storage.js')).href)).Store;
const Previous = await load(previous);
const Candidate = await load(candidate);
const retained = [
  'people', 'projects', 'memberships', 'work', 'handoffs', 'audit', 'requests', 'sync',
  'snapshots', 'outbox', 'observed_events', 'settings', 'memory_entries', 'memory_revisions', 'memory_fts',
];
function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    return {
      schema: db.prepare('PRAGMA user_version').get().user_version,
      counts: retained.map(table => db.prepare('SELECT count(*) AS count FROM ' + table).get().count),
    };
  } finally { db.close(); }
}
const before = inspect(restored);
assert.equal(before.schema, 2);
const candidateDb = new Candidate(migrated);
try {
  assert.equal(candidateDb.db.prepare('SELECT count(*) AS count FROM invitations').get().count, 0);
} finally { candidateDb.db.close(); }
const after = inspect(migrated);
assert.equal(after.schema, 3);
assert.deepEqual(after.counts, before.counts, 'Migration changed existing row counts');
const rollback = new Previous(restored);
rollback.db.close();
assert.deepEqual(inspect(restored), before, 'Reopening the rollback copy changed its data');
console.log(JSON.stringify({ before: before.schema, migrated: after.schema, rollback: inspect(restored).schema,
  retainedTables: retained.length, integrity: 'ok', foreignKeys: 'ok' }));
CHECK
