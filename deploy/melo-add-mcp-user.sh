#!/bin/bash
set -euo pipefail
umask 077

if [[ $EUID != 0 || $# -lt 6 || $# -gt 7 ]]; then
  printf '%s\n' 'Usage: sudo bash deploy/melo-add-mcp-user.sh NODE MCP_USER GITHUB_LOGIN DISCORD_ID PROJECT_ID SSH_PUBLIC_KEY' >&2
  exit 1
fi
node=$(realpath -e -- "$1")
account=$2 github=$3 discord=$4 project=$5 public_key=$6
mode=${7:-manual}
[[ "$mode" == manual || "$mode" == invitation ]]
[[ -x "$node" && "$node" =~ ^/[a-zA-Z0-9/_.-]+$ ]]
[[ "$account" =~ ^melo-[a-z0-9][a-z0-9_-]{0,22}$ && "$github" =~ ^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$ ]]
[[ "$discord" =~ ^[1-9][0-9]{16,19}$ && "$project" =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]]
[[ -f "$public_key" && $(wc -c <"$public_key") -lt 4096 ]]
ssh-keygen -l -f "$public_key" > /dev/null
read -r algorithm key _ < <(tr -d '\r' <"$public_key")
[[ "$algorithm" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$ && "$key" =~ ^[a-zA-Z0-9+/=]+$ ]]

app=/opt/melo/current/dist/src
config=/etc/melo/projects.json
group=melo-bridge
directory=/var/lib/melo-mcp/"$account"
credential=$directory/melo.credential
authorized=$directory/.ssh/authorized_keys
[[ -f "$config" && ! -L "$config" && -r "$app/bridge.js" ]]
exec 9>/run/lock/melo-users.lock
flock -n 9 || { printf '%s\n' 'A melo user change is already running.' >&2; exit 1; }

policy=$(/usr/sbin/sshd -T -C "user=$account,host=$(hostname),addr=127.0.0.1")
grep -Fx 'passwordauthentication no' <<<"$policy" > /dev/null
grep -Fx 'kbdinteractiveauthentication no' <<<"$policy" > /dev/null
grep -Fx 'pubkeyauthentication yes' <<<"$policy" > /dev/null
grep -Eq '^authorizedkeysfile (.* )?\.ssh/authorized_keys( |$)' <<<"$policy"

"$node" --input-type=module - "$config" "$discord" "$github" "$project" <<'VERIFY'
import { readFileSync } from 'node:fs';
const [path, discord, github, project] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path, 'utf8'));
if (!config.projects.some(value => value.id === project && value.enabled !== false)) throw new Error('Project is unavailable.');
for (const person of config.people) {
  if ((person.discordId === discord) !== (person.githubLogin.toLowerCase() === github.toLowerCase())) {
    throw new Error('Existing Discord and GitHub identities conflict.');
  }
}
const authorization = 'Bot ' + readFileSync('/etc/melo/discord.token', 'utf8').trim();
const response = await fetch('https://discord.com/api/v10/guilds/' + config.guildId + '/members/' + discord, {
  headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw new Error('Discord guild membership could not be verified.');
const member = await response.json();
if (member.user?.id !== discord || member.user.bot) throw new Error('The Discord member is not the requested human user.');
VERIFY

if getent passwd "$account" > /dev/null; then
  [[ $(getent passwd "$account" | cut -d: -f6) == "$directory" && $(id -gn "$account") == "$group" ]]
else
  useradd --system --gid "$group" --home-dir "$directory" --no-create-home --shell /bin/sh --comment 'melo MCP only' "$account"
fi
[[ $(passwd -S "$account" | awk '{print $2}') == L ]]
[[ ! -L "$directory" && ! -L "$directory/.ssh" && ! -L "$authorized" && ! -L "$credential" ]]
install -d -m 0755 -o root -g root /var/lib/melo-mcp "$directory" "$directory/.ssh"
key_candidate=$(mktemp "$directory/.ssh/.authorized_keys.XXXXXXXX")
config_candidate=$(mktemp /etc/melo/.projects-mcp.XXXXXXXX)
trap 'rm -f -- "$key_candidate" "$config_candidate"' EXIT
printf 'restrict,command="%s %s/bridge.js /run/melo/mcp.sock %s" %s %s\n' \
  "$node" "$app" "$credential" "$algorithm" "$key" > "$key_candidate"
if [[ "$mode" == manual && -f "$authorized" ]] && ! cmp -s "$authorized" "$key_candidate"; then
  printf '%s\n' 'An SSH key is already configured. Use the key rotation procedure.' >&2
  exit 1
fi
if [[ ! -f "$credential" ]]; then "$node" "$app/admin.js" credential "$credential" > /dev/null; fi
chown "$account":"$group" "$credential"
chmod 0600 "$credential"

"$node" --input-type=module - "$config" "$config_candidate" "$credential" "$discord" "$github" "$project" "$mode" <<'MEMBER'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const [file, candidate, credential, discord, github, project, mode] = process.argv.slice(2);
const config = JSON.parse(readFileSync(file, 'utf8'));
const hash = createHash('sha256').update(readFileSync(credential, 'utf8').trim()).digest('hex');
const person = config.people.find(person => person.discordId === discord) ?? { discordId: discord, githubLogin: github };
if (person.mcpTokenHash && person.mcpTokenHash !== hash) throw new Error('The existing MCP credential differs.');
person.mcpTokenHash = hash;
if (!config.people.includes(person)) config.people.push(person);
const target = config.projects.find(value => value.id === project);
if (mode === 'invitation') {
  target.invitationMembers ??= [];
  if (target.members.includes(discord) && !target.invitationMembers.includes(discord)) {
    throw new Error('A direct membership cannot be converted automatically.');
  }
  if (!target.invitationMembers.includes(discord)) target.invitationMembers.push(discord);
}
if (!target.members.includes(discord)) target.members.push(discord);
writeFileSync(candidate, JSON.stringify(config, null, 2) + '\n');
MEMBER
"$node" "$app/admin.js" check "$config_candidate"
if ! cmp -s "$config_candidate" "$config"; then
  backup=$(mktemp /etc/melo/.projects-before-mcp.XXXXXXXX)
  cp -- "$config" "$backup"
  mv -fT -- "$config_candidate" "$config"
  if ! systemctl restart melo.service ||
      ! timeout 25 bash -c 'until [[ -S /run/melo/mcp.sock ]] && systemctl is-active --quiet melo; do sleep 1; done'; then
    cp -- "$backup" "$config"
    systemctl restart melo.service
    exit 1
  fi
fi
chmod 0644 "$key_candidate"
mv -fT -- "$key_candidate" "$authorized"
printf 'Configured %s for %s on %s.\n' "$account" "$github" "$project"
