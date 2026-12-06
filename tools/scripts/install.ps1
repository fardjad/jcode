# Install a patched jcode release from fardjad/jcode without changing PATH.
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Version,

    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "jcode\bin")
)

$ErrorActionPreference = "Stop"
$repo = "fardjad/jcode"

function Get-Sha256([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Install-Binary([string]$SourcePath, [string]$DestinationPath) {
    $backupPath = "$DestinationPath.old"
    if (Test-Path -LiteralPath $backupPath) {
        try {
            Remove-Item -LiteralPath $backupPath -Force
        }
        catch {
            # Ignore if an older running process still locks the previous backup.
        }
    }

    $movedBackup = $null
    if (Test-Path -LiteralPath $DestinationPath) {
        if (Test-Path -LiteralPath $backupPath) {
            $backupPath = "$DestinationPath.old.$([guid]::NewGuid().ToString('N'))"
        }
        Move-Item -LiteralPath $DestinationPath -Destination $backupPath -Force
        $movedBackup = $backupPath
    }

    try {
        Copy-Item -LiteralPath $SourcePath -Destination $DestinationPath -Force
    }
    catch {
        if ($movedBackup -and (Test-Path -LiteralPath $movedBackup) -and -not (Test-Path -LiteralPath $DestinationPath)) {
            try {
                Move-Item -LiteralPath $movedBackup -Destination $DestinationPath -Force
            }
            catch {
                # Best-effort rollback only.
            }
        }
        throw
    }

    if ($movedBackup -and (Test-Path -LiteralPath $movedBackup)) {
        try {
            Remove-Item -LiteralPath $movedBackup -Force
        }
        catch {
            # Best effort: a running process may still map the prior image until reload.
        }
    }
}

$architecture = switch ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture) {
    "X64" { "x86_64" }
    "Arm64" { "aarch64" }
    default { throw "Unsupported Windows architecture: $([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture)" }
}

if ([string]::IsNullOrWhiteSpace($Version)) {
    try {
        $tag = (Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" `
            -Headers @{ "User-Agent" = "jcode-installer" }).tag_name
    }
    catch {
        throw "Could not determine the latest jcode release: $($_.Exception.Message)"
    }
}
else {
    $tag = "v$($Version.TrimStart('v'))"
}

$asset = "jcode-windows-$architecture.zip"
$baseUrl = "https://github.com/$repo/releases/download/$tag"
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("jcode-install-" + [guid]::NewGuid())
$archive = Join-Path $tempDir $asset
$checksumFile = Join-Path $tempDir "SHA256SUMS"

try {
    New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
    Write-Host "Installing jcode $tag for Windows $architecture..."
    Invoke-WebRequest -Uri "$baseUrl/$asset" -OutFile $archive
    Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS" -OutFile $checksumFile

    $checksumLine = Get-Content -LiteralPath $checksumFile |
        Where-Object { $_ -match ("\s{2}" + [regex]::Escape($asset) + "$") } |
        Select-Object -First 1
    if ([string]::IsNullOrWhiteSpace($checksumLine)) {
        throw "No checksum found for $asset in $tag."
    }
    $expected = ($checksumLine -split '\s+')[0].ToLowerInvariant()
    if ((Get-Sha256 $archive) -ne $expected) {
        throw "Checksum verification failed for $asset."
    }

    Expand-Archive -LiteralPath $archive -DestinationPath $tempDir -Force
    $source = Join-Path $tempDir "jcode-windows-$architecture.exe"
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "Release archive did not contain the expected jcode binary."
    }

    $jcodeHome = if ([string]::IsNullOrWhiteSpace($env:JCODE_HOME)) {
        Join-Path $HOME ".jcode"
    }
    else {
        $env:JCODE_HOME
    }
    $buildsDir = Join-Path $jcodeHome "builds"
    $version = $tag.TrimStart('v')
    $versionDir = Join-Path (Join-Path $buildsDir "versions") $version
    $stableDir = Join-Path $buildsDir "stable"
    $currentDir = Join-Path $buildsDir "current"
    $sharedServerDir = Join-Path $buildsDir "shared-server"

    foreach ($directory in @($InstallDir, $versionDir, $stableDir, $currentDir, $sharedServerDir)) {
        New-Item -ItemType Directory -Force -Path $directory | Out-Null
    }
    $binaryName = "jcode.exe"
    $versionBinary = Join-Path $versionDir $binaryName
    Install-Binary -SourcePath $source -DestinationPath $versionBinary
    foreach ($channel in @($stableDir, $currentDir, $sharedServerDir)) {
        Install-Binary -SourcePath $versionBinary -DestinationPath (Join-Path $channel $binaryName)
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    foreach ($marker in @("stable-version", "current-version", "shared-server-version")) {
        [System.IO.File]::WriteAllText((Join-Path $buildsDir $marker), $version, $utf8NoBom)
    }
    Install-Binary -SourcePath (Join-Path $currentDir $binaryName) -DestinationPath (Join-Path $InstallDir $binaryName)
    Write-Host "Installed jcode $tag to $(Join-Path $InstallDir 'jcode.exe')"

    # The daemon resolves its reload target through the shared-server channel,
    # not just the launcher. Promote all channels before requesting the handoff
    # so it cannot retain an old server while the launcher uses the new client.
    # Force is required when the old process still maps an in-place replacement.
    try {
        & (Join-Path $InstallDir "jcode.exe") server reload --force | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "Reloaded the running jcode server onto $tag (if one was active)."
        }
    }
    catch {
        # Best effort only. The release client is already installed.
    }
}
finally {
    if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force
    }
}

$escapedInstallDir = $InstallDir.Replace("'", "''")
$pathEntries = $env:Path -split ';' | ForEach-Object { $_.TrimEnd('\') }
if ($pathEntries -notcontains $InstallDir.TrimEnd('\')) {
    Write-Host ""
    Write-Host "To use jcode in a new PowerShell session, run:"
    Write-Host "  `$env:Path = '$escapedInstallDir;' + `$env:Path"
    Write-Host ""
    Write-Host "To add it permanently for your user account, run:"
    Write-Host "  `$p = [Environment]::GetEnvironmentVariable('Path', 'User'); [Environment]::SetEnvironmentVariable('Path', ((@('$escapedInstallDir', `$p) | Where-Object { `$_ }) -join ';'), 'User')"
}
