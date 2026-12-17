#requires -Version 7.2

function Get-MeloSshCommand {
    param(
        [string]$Server, [int]$Port, [string]$SshUser, [string]$IdentityFile,
        [string]$Ssh, [string]$KnownHostsFile, [string]$HostKeyAlias
    )
    if ($Server -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.:-]*$' -or
        $SshUser -notmatch '^[a-z_][a-z0-9_-]*$' -or $Port -lt 1 -or $Port -gt 65535) {
        throw 'Check the SSH host, port and account name.'
    }
    $identity = Get-Item -LiteralPath $IdentityFile -ErrorAction Stop
    if ($identity.PSIsContainer -or $identity.Name -like '*.pub') {
        throw 'Specify the path of the private SSH key on this computer.'
    }
    $sshCommand = Get-Command $Ssh -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $arguments = @('-T', '-F', 'none', '-p', "$Port", '-l', $SshUser, '-i', $identity.FullName,
        '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ConnectTimeout=8', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no')
    if ($KnownHostsFile) {
        $knownHosts = Get-Item -LiteralPath $KnownHostsFile -ErrorAction Stop
        if ($knownHosts.PSIsContainer -or $knownHosts.FullName -match '["\r\n]') {
            throw 'Specify a trusted known_hosts file.'
        }
        $portablePath = $knownHosts.FullName.Replace('\', '/')
        $arguments += @('-o', ('UserKnownHostsFile="{0}"' -f $portablePath))
    }
    if ($HostKeyAlias) {
        if ($HostKeyAlias -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.:-]*$') { throw 'Invalid host key alias.' }
        $arguments += @('-o', "HostKeyAlias=$HostKeyAlias")
    }
    $arguments += $Server
    [pscustomobject]@{ Command = $sshCommand.Source; Arguments = $arguments }
}
