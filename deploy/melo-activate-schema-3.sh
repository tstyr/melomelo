#!/bin/bash
set -euo pipefail
umask 077

if [[ $EUID != 0 || $# != 3 ]]; then
  printf '%s\n' 'Usage: sudo bash deploy/melo-activate-schema-3.sh NODE CANDIDATE_RELEASE CANDIDATE_CONFIG' >&2
  exit 1
fi
node=$(realpath -e -- "$1")
candidate=$(realpath -e -- "$2")
input=$(realpath -e -- "$3")
previous=$(readlink -f /opt/melo/current)
config=/etc/melo/projects.json
database=/var/lib/melo/melo.sqlite
[[ $(dirname "$candidate") == /opt/melo/releases && "$previous" == /opt/melo/releases/* &&
   -L /opt/melo/current && "$candidate" != "$previous" && -x "$node" && -f "$database" ]]
[[ $(stat -c '%U:%a' "$input") == root:600 ]]
if [[ -n $(find "$candidate" ! -type l \( ! -user root -o -perm /022 \) -print -quit) ]]; then
  printf '%s\n' 'Release files must be root-owned and protected from group/other writes.' >&2
  exit 1
fi

exec 7>/run/lock/melo-update.lock 8>/run/lock/melo-users.lock 9>/run/lock/melo-token-update.lock
flock -n 7 && flock -n 8 && flock -n 9
systemctl is-active --quiet melo.service
"$node" "$candidate/dist/src/admin.js" check "$input"
systemd-run --wait --pipe --collect --quiet --unit=melo-schema3-preflight \
  -p User=melo -p Group=melo-bridge \
  -p "LoadCredential=projects.json:$input" \
  -p LoadCredential=discord.token:/etc/melo/discord.token \
  -p LoadCredential=github.token:/etc/melo/github.token \
  "$node" "$candidate/dist/src/preflight.js"

keeper=$(mktemp -d /var/backups/melo/.schema3-rollback.XXXXXXXX)
staging=$(mktemp -d /opt/melo/.schema3-switch.XXXXXXXX)
pending_config=$(mktemp /etc/melo/.projects-schema3.XXXXXXXX)
old_config=$keeper/projects.json
old_db=$keeper/melo.sqlite
install -m 0600 "$config" "$old_config"
install -m 0600 "$input" "$pending_config"
state=idle

set_link() {
  rm -f -- "$staging/current" &&
    ln -s -- "$1" "$staging/current" &&
    mv -fT -- "$staging/current" /opt/melo/current
}

keep_database_owner() {
  for suffix in -wal -shm; do
    if [[ -e "$database$suffix" ]]; then chown melo:melo-bridge "$database$suffix" || return 1; fi
  done
}

rollback() {
  systemctl stop melo.service || return 1
  for suffix in '' -wal -shm; do
    if [[ -e "$database$suffix" ]]; then
      mv -- "$database$suffix" "$keeper/failed.sqlite$suffix" || return 1
    fi
  done
  install -o melo -g melo-bridge -m 0600 "$old_db" "$database" || return 1
  runuser -u melo -- "$node" --input-type=module - "$database" <<'METADATA' || return 1
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec("DELETE FROM settings WHERE name GLOB 'guild-commands:*'");
db.close();
METADATA
  install -m 0600 "$old_config" "$pending_config" &&
    mv -fT -- "$pending_config" "$config" &&
    set_link "$previous" &&
    systemctl start melo.service
}

cleanup() {
  case "$state" in
    switching)
      if ! rollback; then printf 'Rollback requires attention. Protected files: %s\n' "$keeper" >&2; fi
      ;;
    stopped) keep_database_owner && systemctl start melo.service || true ;;
  esac
  rm -f -- "$pending_config" "$staging/current"
  rmdir -- "$staging"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

state=stopped
systemctl stop melo.service
MELO_DB="$database" "$node" "$previous/dist/src/admin.js" backup "$old_db"
"$node" "$previous/dist/src/admin.js" integrity "$old_db"
bash "$candidate/deploy/melo-rehearse-upgrade.sh" "$node" "$previous" "$candidate" "$old_db"
keep_database_owner

state=switching
mv -fT -- "$pending_config" "$config"
set_link "$candidate"
systemctl start melo.service
for attempt in {1..45}; do
  pid=$(systemctl show melo.service -p MainPID --value)
  if [[ "$pid" != 0 && -S /run/melo/mcp.sock ]] && systemctl is-active --quiet melo.service &&
      journalctl --namespace='*' -b -u melo.service "_PID=$pid" -o cat --no-pager |
      grep -F '"event":"discord_commands_ready"' > /dev/null; then
    runuser -u melo -- "$node" "$candidate/dist/src/admin.js" integrity "$database"
    state=active
    printf 'Active release: %s\nProtected rollback files: %s\n' "$candidate" "$keeper"
    exit 0
  fi
  sleep 1
done
printf '%s\n' 'Candidate did not become ready. Restoring the previous release and SQLite snapshot.' >&2
exit 1
