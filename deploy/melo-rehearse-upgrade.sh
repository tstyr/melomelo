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
[[ -f "$previous/dist/src/admin.js" && -f "$previous/dist/src/storage.js" && -f "$candidate/dist/src/rehearse.js" ]]
"$node" "$previous/dist/src/admin.js" integrity "$backup"
# Works on private copies: every existing row must survive, and the previous release must still open its own copy.
"$node" "$candidate/dist/src/rehearse.js" "$previous" "$backup"
