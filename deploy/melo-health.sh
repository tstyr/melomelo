#!/bin/sh
# Restarts melo only when its process runs but no longer records a heartbeat. systemd already restarts a crashed one.
set -eu
node=$1
admin=$2
database=${MELO_DB:-/var/lib/melo/melo.sqlite}
pause=${MELO_HEALTH_PAUSE:-90}

hangs() {
  code=0
  runuser -u melo -- env "MELO_DB=$database" "$node" "$admin" health || code=$?
  [ "$code" -eq 3 ]
}

systemctl is-active --quiet melo.service || exit 0
hangs || exit 0
# A service that has just started may not have written its first heartbeat yet.
sleep "$pause"
systemctl is-active --quiet melo.service || exit 0
hangs || exit 0
printf '%s\n' 'melo does not respond. Restarting melo.service.' >&2
systemctl restart melo.service
