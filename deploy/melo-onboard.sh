#!/bin/bash
set -euo pipefail
umask 077

if [[ $EUID != 0 || $# != 2 || ! "$2" =~ ^[a-fA-F0-9-]{36}$ ]]; then
  printf '%s\n' 'Usage: sudo bash deploy/melo-onboard.sh NODE REQUEST_ID' >&2
  exit 1
fi
node=$(realpath -e -- "$1")
request=$2
directory=$(dirname "$(realpath "$0")")
admin=/opt/melo/current/dist/src/admin.js
exec 9>/run/lock/melo-onboarding.lock
flock -n 9 || { printf '%s\n' 'A participant is already being provisioned.' >&2; exit 1; }

operator() {
  systemd-run --wait --pipe --collect --quiet \
    -p User=melo -p Group=melo-bridge \
    -p Environment=MELO_DB=/var/lib/melo/melo.sqlite \
    -p LoadCredential=projects.json:/etc/melo/projects.json "$node" "$admin" "$1" "$request"
}

plan=$(operator invite-plan)
key=$(mktemp /run/melo-invite-key.XXXXXXXX)
trap 'rm -f -- "$key"' EXIT
fields=$(printf '%s' "$plan" | "$node" --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const plan = JSON.parse(readFileSync(0, "utf8"));
  writeFileSync(process.argv[1], plan.publicKey + "\n", { mode: 0o600 });
  console.log([plan.account, plan.github, plan.discord, plan.project].join("\n"));
' "$key")
mapfile -t user <<<"$fields"
[[ ${#user[@]} == 4 ]]
bash "$directory/melo-add-mcp-user.sh" "$node" "${user[@]}" "$key" invitation
operator invite-activate
printf 'SSH profile account: %s\n' "${user[0]}"
