#!/bin/sh
set -eu
umask 077

node=$1
admin=$2
directory=$3
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
name=melo-auto-$timestamp.sqlite
staging=$(mktemp -d "$directory/.melo-backup.XXXXXXXX")
snapshot=$staging/$name

cleanup() {
  rm -f -- "$snapshot" "$snapshot-wal" "$snapshot-shm"
  rmdir -- "$staging"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

"$node" "$admin" backup "$snapshot"
"$node" "$admin" integrity "$snapshot"
ln -- "$snapshot" "$directory/$name"
printf 'Verified backup: %s\n' "$name"
find "$directory" -maxdepth 1 -type f \
  -name 'melo-auto-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.sqlite' \
  -mtime +13 -delete
