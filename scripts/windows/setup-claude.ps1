#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Server,
    [Parameter(Mandatory)][string]$SshUser,
    [Parameter(Mandatory)][string]$IdentityFile,
    [int]$Port = 22, [string]$Ssh = 'ssh', [string]$KnownHostsFile, [string]$HostKeyAlias,
    [string]$SshAgentSocket,
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Name = 'melo',
    [ValidateSet('user','local')][string]$Scope = 'user'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
. "$PSScriptRoot/melo-ssh.ps1"
$connection = Get-MeloSshCommand $Server $Port $SshUser $IdentityFile $Ssh $KnownHostsFile $HostKeyAlias
$cli = (Get-Command claude -ErrorAction Stop | Select-Object -First 1).Source

# add-json fails if the selected scope already contains this server name.
& $cli mcp get $Name *> $null
if ($LASTEXITCODE -eq 0) {
    Write-Output "Claude Code already has '$Name'. Use another -Name to register a different connection."
    return
}
$configuration = @{ type = 'stdio'; command = $connection.Command; args = $connection.Arguments }
if ($SshAgentSocket) { $configuration.env = @{ SSH_AUTH_SOCK = $SshAgentSocket } }
& $cli mcp add-json --scope $Scope $Name ($configuration | ConvertTo-Json -Compress)
if ($LASTEXITCODE -ne 0) { throw 'Claude Code MCP registration failed.' }
