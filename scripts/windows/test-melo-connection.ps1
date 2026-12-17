#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Server,
    [Parameter(Mandatory)][string]$SshUser,
    [Parameter(Mandatory)][string]$IdentityFile,
    [int]$Port = 22, [string]$Ssh = 'ssh', [string]$KnownHostsFile, [string]$HostKeyAlias,
    [string]$SshAgentSocket,
    [ValidatePattern('^[a-z0-9][a-z0-9-]{0,31}$')][string]$ProjectId
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/melo-ssh.ps1"
$connection = Get-MeloSshCommand $Server $Port $SshUser $IdentityFile $Ssh $KnownHostsFile $HostKeyAlias
$start = [Diagnostics.ProcessStartInfo]::new($connection.Command)
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
if ($SshAgentSocket) { $start.Environment['SSH_AUTH_SOCK'] = $SshAgentSocket }
foreach ($argument in $connection.Arguments) { $start.ArgumentList.Add($argument) }
$sshProcess = [Diagnostics.Process]::Start($start)
$null = $sshProcess.StandardError.ReadToEndAsync()

function Send-MeloFrame([hashtable]$Frame) {
    $Frame.jsonrpc = '2.0'
    $sshProcess.StandardInput.WriteLine(($Frame | ConvertTo-Json -Depth 12 -Compress))
    $sshProcess.StandardInput.Flush()
}

function Read-MeloResponse([int]$Id) {
    $deadline = [DateTime]::UtcNow.AddSeconds(18)
    do {
        $remaining = $deadline - [DateTime]::UtcNow
        if ($remaining.TotalMilliseconds -le 0) { throw 'Timed out waiting for melo.' }
        $line = $sshProcess.StandardOutput.ReadLineAsync().WaitAsync($remaining).GetAwaiter().GetResult()
        if ($null -eq $line) { throw 'SSH closed before MCP replied. Check the route, host key, account and ssh-agent.' }
        $message = $line | ConvertFrom-Json -AsHashtable
    } until ($message.id -eq $Id)
    if ($message.error -or $message.result.isError) { throw 'Melo rejected the MCP request. Check project authorization.' }
    $message.result
}

try {
    Send-MeloFrame @{
        id = 1; method = 'initialize'; params = @{
            protocolVersion = '2025-11-25'; capabilities = @{}; clientInfo = @{ name = 'melo-connection-check'; version = '1.0.0' }
        }
    }
    $hello = Read-MeloResponse 1
    if ($hello.serverInfo.name -ne 'melo') { throw 'The SSH endpoint did not identify itself as melo.' }
    Send-MeloFrame @{ method = 'notifications/initialized' }
    Send-MeloFrame @{ id = 2; method = 'tools/call'; params = @{ name = 'list_projects'; arguments = @{} } }
    $projects = (Read-MeloResponse 2).structuredContent.data
    $ids = @($projects | ForEach-Object { $_.id } | Where-Object { $_ })
    Write-Output ("Connected to melo {0}. Accessible projects: {1}" -f $hello.serverInfo.version, ($ids -join ', '))
    if ($ProjectId) {
        if ($ProjectId -notin $ids) { throw 'The requested project is unavailable for this account.' }
        Send-MeloFrame @{
            id = 3; method = 'tools/call'; params = @{ name = 'get_shared_context'; arguments = @{ project_id = $ProjectId } }
        }
        $null = Read-MeloResponse 3
        Write-Output "Shared Memory is readable for $ProjectId."
    }
} finally {
    $sshProcess.StandardInput.Close()
    if (!$sshProcess.WaitForExit(1500)) { $sshProcess.Kill($true) }
    $sshProcess.Dispose()
}
