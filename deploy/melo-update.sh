#!/bin/bash
set -euo pipefail
umask 077

if [[ $EUID != 0 || $# != 2 ]]; then
  printf '%s\n' 'Usage: sudo bash deploy/melo-update.sh /path/to/node /opt/melo/releases/RELEASE' >&2
  exit 1
fi
node=$(realpath -e -- "$1")
candidate=$(realpath -e -- "$2")
previous=$(readlink -f /opt/melo/current)
[[ -x "$node" && -L /opt/melo/current && "$previous" == /opt/melo/releases/* ]]
[[ $(dirname "$candidate") == /opt/melo/releases && -f "$candidate/dist/src/preflight.js" ]]
if [[ -n $(find "$candidate" ! -type l \( ! -user root -o -perm /022 \) -print -quit) ]]; then
  printf '%s\n' 'Release files must be root-owned and protected from group/other writes.' >&2
  exit 1
fi

exec 9>/run/lock/melo-update.lock
flock -n 9 || { printf '%s\n' 'A melo update is already running.' >&2; exit 1; }
systemd-run --wait --pipe --collect --quiet --unit=melo-update-preflight \
  -p User=melo -p Group=melo-bridge \
  -p LoadCredential=projects.json:/etc/melo/projects.json \
  -p LoadCredential=discord.token:/etc/melo/discord.token \
  -p LoadCredential=github.token:/etc/melo/github.token \
  "$node" "$candidate/dist/src/preflight.js"

if [[ "$previous" == "$candidate" ]]; then
  printf '%s\n' 'The validated candidate is already selected.'
  exit 0
fi
mode=$(runuser -u melo -- "$node" "$candidate/dist/src/admin.js" upgrade-mode /var/lib/melo/melo.sqlite)
if [[ "$mode" != compatible ]]; then
  printf '%s\n' 'This update changes the SQLite schema. Use the documented maintenance upgrade and retain the previous snapshot.' >&2
  exit 1
fi
systemctl start melo-backup.service
staging=$(mktemp -d /opt/melo/.switch.XXXXXXXX)
replacing=false

activate() {
  ln -s -- "$1" "$staging/current" &&
    mv -fT -- "$staging/current" /opt/melo/current &&
    systemctl restart melo.service
}

cleanup() {
  rm -f -- "$staging/current"
  if "$replacing" && [[ $(readlink -f /opt/melo/current) != "$previous" ]]; then
    printf '%s\n' 'Release startup did not complete. Restoring the previous release link.' >&2
    if ! activate "$previous"; then
      printf '%s\n' 'Previous release did not restart. Inspect melo.service and the backup.' >&2
    fi
  fi
  rmdir -- "$staging"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

ready() {
  local process
  systemctl is-active --quiet melo.service && [[ -S /run/melo/mcp.sock ]] || return 1
  process=$(systemctl show melo.service -p MainPID --value)
  [[ "$process" != 0 ]] || return 1
  journalctl --namespace='*' -b -u melo.service "_PID=$process" -o cat --no-pager |
    grep -F '"event":"discord_commands_ready"' > /dev/null
}

replacing=true
if activate "$candidate"; then
  for attempt in {1..45}; do
    if ready; then
      replacing=false
      printf 'melo activated: %s\n' "$candidate"
      exit 0
    fi
    sleep 1
  done
fi
exit 1
