#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Server,
    [Parameter(Mandatory)][string]$SshUser,
    [Parameter(Mandatory)][string]$IdentityFile,
    [int]$Port = 22, [string]$Ssh = 'ssh', [string]$KnownHostsFile, [string]$HostKeyAlias,
    [string]$SshAgentSocket,
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Name = 'melo'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
. "$PSScriptRoot/melo-ssh.ps1"
$connection = Get-MeloSshCommand $Server $Port $SshUser $IdentityFile $Ssh $KnownHostsFile $HostKeyAlias
$cli = (Get-Command codex -ErrorAction Stop | Select-Object -First 1).Source

$existing = & $cli mcp list --json
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the existing Codex MCP configuration.' }
if (@(($existing | ConvertFrom-Json) | Where-Object { $_.name -eq $Name }).Count) {
    Write-Output "Codex already has '$Name'. Use another -Name to register a different connection."
    return
}
$addArguments = @('mcp', 'add', $Name)
if ($SshAgentSocket) { $addArguments += @('--env', "SSH_AUTH_SOCK=$SshAgentSocket") }
$addArguments += @('--', $connection.Command) + $connection.Arguments
& $cli @addArguments
if ($LASTEXITCODE -ne 0) { throw 'Codex MCP registration failed.' }
