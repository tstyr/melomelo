#requires -Version 5.1
<#
Builds the portable melo Connect ZIP: both programs with the .NET runtime, the license texts, a build record and SHA-256 sums.
The result is not signed. The same commit and .NET SDK give the same files, so anyone can compare a published checksum.
#>
[CmdletBinding()]
param([string]$Output, [switch]$AllowDirty)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
# Windows PowerShell 5.1 leaves $PSScriptRoot empty in parameter defaults when it runs with -File.
if (-not $Output) { $Output = Join-Path $root 'publish/release' }
$project = Join-Path $root 'connect/Melo.Connect/Melo.Connect.csproj'
$version = ([xml](Get-Content -Raw $project)).SelectSingleNode('//Version').InnerText
if ($version -notmatch '^[0-9A-Za-z.-]+$') { throw 'The project version is missing or malformed.' }

function Read-Git([string[]]$Arguments) {
    $text = & git -C $root @Arguments
    if ($LASTEXITCODE -ne 0) { throw "git $($Arguments[0]) failed." }
    return $text
}
$dirty = [bool](Read-Git @('status', '--porcelain', '--', 'connect', 'scripts'))
if ($dirty -and -not $AllowDirty) { throw 'Commit the changes first, or pass -AllowDirty for a local test build.' }
$commit = Read-Git @('rev-parse', 'HEAD')
# ZIP entries carry the time of the commit instead of the time of the build.
$time = [DateTimeOffset]::FromUnixTimeSeconds([long](Read-Git @('show', '-s', '--format=%ct', 'HEAD')))
if ($time.Year -lt 1980) { throw 'The commit time cannot be stored in a ZIP file.' }

$sdk = (& dotnet --version)
if ($LASTEXITCODE -ne 0) { throw 'The .NET 10 SDK was not found.' }
$null = New-Item -ItemType Directory -Force $Output
$Output = (Resolve-Path $Output).Path
$stage = Join-Path $Output ('stage-' + [Guid]::NewGuid().ToString('N'))
$name = "melo-connect-$version-win-x64"
try {
    foreach ($item in 'Melo.Connect', 'Melo.Agent') {
        & dotnet publish (Join-Path $root "connect/$item/$item.csproj") -c Release -r win-x64 --self-contained true -nologo -v q `
            -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -p:ContinuousIntegrationBuild=true `
            -p:Deterministic=true "-p:PathMap=$root=/_/" "-p:SourceRevisionId=$commit" -o $stage | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Publishing $item failed." }
    }
    $runtime = (& dotnet msbuild $project -nologo -getProperty:BundledNETCoreAppPackageVersion).Trim()
    $packages = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path $env:USERPROFILE '.nuget/packages' }
    $core = Join-Path $packages "microsoft.netcore.app.runtime.win-x64/$runtime"
    Copy-Item (Join-Path $core 'LICENSE.TXT') (Join-Path $stage 'dotnet-LICENSE.txt')
    Copy-Item (Join-Path $core 'THIRD-PARTY-NOTICES.TXT') (Join-Path $stage 'dotnet-THIRD-PARTY-NOTICES.txt')
    Copy-Item (Join-Path $root 'connect/README.ja.md') $stage
    Copy-Item (Join-Path $root 'connect/README.md') $stage
    $programs = 'melo-connect.exe', 'melo-agent.exe' | ForEach-Object {
        [ordered]@{ file = $_; sha256 = (Get-FileHash (Join-Path $stage $_) -Algorithm SHA256).Hash.ToLowerInvariant()
            signature = (Get-AuthenticodeSignature (Join-Path $stage $_)).Status.ToString() }
    }
    $record = [ordered]@{ version = $version; commit = $commit; uncommitted_changes = $dirty; dotnet_sdk = $sdk; dotnet_runtime = $runtime; files = @($programs) }
    [IO.File]::WriteAllText((Join-Path $stage 'BUILD.json'), ($record | ConvertTo-Json -Depth 4).Replace("`r`n", "`n") + "`n")

    Add-Type -AssemblyName System.IO.Compression
    $archive = Join-Path $Output "$name.zip"
    $file = [IO.File]::Create($archive)
    try {
        $zip = New-Object IO.Compression.ZipArchive($file, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($source in Get-ChildItem -File $stage | Where-Object Extension -ne '.pdb' | Sort-Object Name) {
                $entry = $zip.CreateEntry("$name/$($source.Name)", [IO.Compression.CompressionLevel]::Optimal)
                $entry.LastWriteTime = $time
                $from = $source.OpenRead()
                $to = $entry.Open()
                try { $from.CopyTo($to) } finally { $to.Dispose(); $from.Dispose() }
            }
        } finally { $zip.Dispose() }
    } finally { $file.Dispose() }
    $sum = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$archive.sha256", "$sum  $name.zip`n")
    Write-Output "$archive"
    Write-Output "SHA-256 $sum"
    foreach ($program in $programs) { Write-Output "$($program.file) $($program.sha256) signature: $($program.signature)" }
}
finally { if (Test-Path $stage) { Remove-Item -Recurse -Force -Confirm:$false $stage } }
