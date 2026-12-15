<#
.SYNOPSIS
  Per-user installer for a Build-Windows.ps1 output. Dry-run by default.
.DESCRIPTION
  Layout (default root %LOCALAPPDATA%\Programs\ABroskoDesktopHub), only these fixed names are ever present:
    <root>\app\            current verified program files
    <root>\app.previous\   previous verified version (kept after an update; target of -Rollback)
    <root>\app.staging\    synthetic scratch directory (always owned by this script)
    <root>\.hub-install    marker, exact content, plain file
    <root>\.hub-lock       exclusive handle held for the whole operation (one operation at a time)
  Roots that are non-empty without the marker, or hold any other name, are refused.
  User data lives separately in %LOCALAPPDATA%\ABrosko\DesktopHub and is never touched.
  No admin rights, no registry, no shortcuts, no autostart, no network, no child processes.
  Deletion is file-scoped: only allowlisted plain files inside app.staging / app.previous, then the empty directory.
  Modes: (default) dry-run plan | -Apply install/update | -Verify check installed app | -Rollback (offline) swap app and app.previous.
.PARAMETER ExpectedManifestSha256
  Optional pin: the manifest hash printed by the build; refuses a package whose manifest differs.
#>
param(
    [string]$SourceDir,
    [string]$InstallRoot,
    [switch]$Apply,
    [switch]$Verify,
    [switch]$Rollback,
    [string]$ExpectedManifestSha256
)
$ErrorActionPreference = 'Stop'
if (([int]$Apply.IsPresent + [int]$Verify.IsPresent + [int]$Rollback.IsPresent) -gt 1) { throw 'Choose only one of -Apply, -Verify, -Rollback.' }
if ($Rollback -and $ExpectedManifestSha256) { throw '-ExpectedManifestSha256 is not used with -Rollback.' }
if ($Rollback -and $SourceDir) { throw '-Rollback is offline and takes no -SourceDir.' }
if (-not $Verify -and -not $Rollback -and -not $SourceDir) { throw '-SourceDir is required.' }

$RequiredFiles = @('ABroskoDesktopHub.exe', 'ConsoleFreeRunner.exe', 'start-hub-connector.ps1')
# hub-runtime.cjs is optional only so older (3-file) packages still verify, install-as-previous and roll back.
$AllowedFiles = @($RequiredFiles) + 'hub-runtime.cjs'
$ManifestName = 'manifest.json'
$MarkerText = 'abrosko-desktop-hub install'
$Reparse = [IO.FileAttributes]::ReparsePoint

function Get-Hex([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return (-join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })) } finally { $sha.Dispose() }
}

function Test-Exists([string]$p) { return $null -ne (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue) }

# Must exist, be of the expected kind, and not be a link/junction.
function Assert-Plain([string]$p, [bool]$isDir) {
    $i = Get-Item -LiteralPath $p -Force -ErrorAction Stop
    if ($i.Attributes -band $Reparse) { throw "Reparse point not allowed: $p" }
    if ($i.PSIsContainer -ne $isDir) { throw "Unexpected entry type: $p" }
}

# Fail closed on anything but a plain local path under the user's profile, without links/junctions in it.
function Resolve-EnrolledRoot([string]$path) {
    if ($path -match '^\\\\' -or $path -match '^[A-Za-z]:[^\\/]') { throw 'UNC, device and drive-relative paths are not allowed.' }
    if (-not [IO.Path]::IsPathRooted($path)) { throw 'InstallRoot must be an absolute path.' }
    $full = [IO.Path]::GetFullPath($path).TrimEnd('\')
    $profileDir = [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\')
    if (-not $full.StartsWith($profileDir + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "InstallRoot must be inside the user profile ($profileDir)." }
    if ($full.Substring($profileDir.Length + 1).Split('\').Length -lt 2) { throw 'InstallRoot must be a dedicated folder at least two levels below the profile.' }
    $cur = $full
    while ($cur.Length -gt $profileDir.Length) {
        $i = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
        if ($i -and ($i.Attributes -band $Reparse)) { throw "Reparse point in path: $cur" }
        $cur = Split-Path -Parent $cur
    }
    return $full
}

# Reads a whole plain file through a handle that denies concurrent writers.
function Read-FileLocked([string]$p) {
    Assert-Plain $p $false
    $fs = New-Object IO.FileStream($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        if ($fs.Length -gt 268435456) { throw "File too large: $p" }
        $len = [int]$fs.Length
        $buf = New-Object byte[] $len
        $o = 0
        while ($o -lt $len) {
            $n = $fs.Read($buf, $o, $len - $o)
            if ($n -le 0) { throw "Short read: $p" }
            $o += $n
        }
        return ,$buf
    } finally { $fs.Dispose() }
}

function Write-NewFile([string]$p, [byte[]]$bytes) {
    $fs = New-Object IO.FileStream($p, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush() } finally { $fs.Dispose() }
}

# Strictly validates a package directory (source, staged, installed or previous) and returns its verified bytes.
function Read-Package([string]$dir, [bool]$allowBuildMarker) {
    Assert-Plain $dir $true
    $allowedNames = @($AllowedFiles) + $ManifestName
    if ($allowBuildMarker) { $allowedNames += '.hub-build' }
    foreach ($e in ([IO.DirectoryInfo]$dir).GetFileSystemInfos()) {
        if ($e.Name -cnotin $allowedNames) { throw "Unexpected entry in package: $($e.Name)" }
        if ($e.Attributes -band $Reparse) { throw "Reparse point in package: $($e.Name)" }
        if ($e.Name -ne '.hub-build' -and ($e.Attributes -band [IO.FileAttributes]::Directory)) { throw "Directory in package: $($e.Name)" }
    }
    $mb = Read-FileLocked (Join-Path $dir $ManifestName)
    $text = (New-Object Text.UTF8Encoding($false)).GetString($mb).TrimStart([char]0xFEFF)
    try { $m = $text | ConvertFrom-Json } catch { throw 'manifest.json is not valid JSON.' }
    if ((@($m.PSObject.Properties.Name) | Sort-Object) -join ',' -cne 'files,gateway,schema,version') { throw 'Unexpected manifest fields.' }
    if ($m.schema -isnot [int] -or $m.schema -ne 1) { throw 'Unsupported manifest schema.' }
    if ($m.version -isnot [string] -or $m.version -notmatch '^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$') { throw 'Bad manifest version.' }
    if ($m.gateway -isnot [bool]) { throw 'Bad manifest gateway flag.' }
    $entries = @($m.files)
    if ($entries.Count -lt $RequiredFiles.Count -or $entries.Count -gt $AllowedFiles.Count) { throw "Manifest must list $($RequiredFiles.Count) or $($AllowedFiles.Count) files." }
    $seen = @{}
    $files = @{}
    foreach ($f in $entries) {
        if ($f -isnot [pscustomobject] -or ((@($f.PSObject.Properties.Name) | Sort-Object) -join ',') -cne 'path,sha256,size') { throw 'Bad manifest file entry.' }
        if ($f.path -isnot [string] -or $f.path -cnotin $AllowedFiles) { throw "Manifest path not on allowlist: $($f.path)" }
        if ($seen.ContainsKey($f.path.ToLowerInvariant())) { throw "Duplicate manifest path: $($f.path)" }
        $seen[$f.path.ToLowerInvariant()] = $true
        if ($f.sha256 -isnot [string] -or $f.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw "Bad hash for $($f.path)" }
        if (($f.size -isnot [int] -and $f.size -isnot [long]) -or $f.size -lt 0) { throw "Bad size for $($f.path)" }
        $b = Read-FileLocked (Join-Path $dir $f.path)
        if ($b.Length -ne $f.size -or (Get-Hex $b) -ne $f.sha256) { throw "Hash mismatch: $($f.path)" }
        $files[$f.path] = $b
    }
    foreach ($n in $RequiredFiles) { if (-not $files.ContainsKey($n)) { throw "Manifest is missing required file: $n" } }
    # Every file present on disk must be listed (and hash-verified above).
    foreach ($e in ([IO.DirectoryInfo]$dir).GetFileSystemInfos()) {
        if ($e.Name -cin $AllowedFiles -and -not $files.ContainsKey($e.Name)) { throw "File present but not in manifest: $($e.Name)" }
    }
    return [pscustomobject]@{ Version = $m.version; Hash = (Get-Hex $mb); ManifestBytes = $mb; Files = $files }
}

# Validates the install root: fixed names only, exact plain marker, no links.
function Assert-RootLayout([string]$root) {
    Assert-Plain $root $true
    $fixed = @('.hub-install', '.hub-lock', 'app', 'app.previous', 'app.staging')
    $entries = @(([IO.DirectoryInfo]$root).GetFileSystemInfos())
    $hasMarker = $false
    foreach ($e in $entries) { if ($e.Name -ceq '.hub-install') { $hasMarker = $true } }
    foreach ($e in $entries) {
        if ($e.Attributes -band $Reparse) { throw "Reparse point in install root: $($e.Name)" }
        if ($hasMarker) {
            if ($e.Name -cnotin $fixed) { throw "Unexpected entry in install root: $($e.Name)" }
            $isDir = [bool]($e.Attributes -band [IO.FileAttributes]::Directory)
            if ($isDir -ne ($e.Name -cin @('app', 'app.previous', 'app.staging'))) { throw "Wrong entry type in install root: $($e.Name)" }
        } elseif ($e.Name -cne '.hub-lock') {
            throw "InstallRoot '$root' is non-empty and not a Hub install; refusing."
        }
    }
    if ($hasMarker) {
        $mk = Read-FileLocked (Join-Path $root '.hub-install')
        if ([Text.Encoding]::ASCII.GetString($mk) -cne $MarkerText) { throw 'Install marker content is not exact; refusing.' }
    }
    return $hasMarker
}

# One operation at a time: exclusive handle on the lock file for the lifetime of the operation.
function Open-Lock([string]$root, [bool]$create) {
    $p = Join-Path $root '.hub-lock'
    if (Test-Exists $p) { Assert-Plain $p $false } elseif (-not $create) { return $null }
    try { return New-Object IO.FileStream($p, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
    catch [IO.IOException] { throw 'Another install operation holds the lock; try again later.' }
}

# File-scoped cleanup of an owned synthetic directory: allowlisted plain files only, then the (empty) directory.
function Remove-OwnedDir([string]$root, [string]$name) {
    if ($name -cnotin @('app.staging', 'app.previous')) { throw "Not an owned scratch target: $name" }
    $p = Join-Path $root $name
    if (-not (Test-Exists $p)) { return }
    Assert-Plain $p $true
    if ((Split-Path -Parent ([IO.Path]::GetFullPath($p))) -cne $root) { throw 'Cleanup target is not a direct child of the install root.' }
    $allowed = @($AllowedFiles) + $ManifestName
    $items = @(([IO.DirectoryInfo]$p).GetFileSystemInfos())
    foreach ($e in $items) {
        if (($e.Attributes -band $Reparse) -or ($e.Attributes -band [IO.FileAttributes]::Directory) -or $e.Name -cnotin $allowed) {
            throw "Refusing to clean ${name}: unexpected entry '$($e.Name)'."
        }
    }
    foreach ($e in $items) { [IO.File]::Delete($e.FullName) }
    [IO.Directory]::Delete($p, $false)
}

if (-not $InstallRoot) { $InstallRoot = Join-Path $env:LOCALAPPDATA 'Programs\ABroskoDesktopHub' }
$root = Resolve-EnrolledRoot $InstallRoot
$appDir = Join-Path $root 'app'
$prevDir = Join-Path $root 'app.previous'
$stageDir = Join-Path $root 'app.staging'
$markerPath = Join-Path $root '.hub-install'
$rootExists = Test-Exists $root
$lock = $null
try {
    if ($Verify) {
        if (-not $rootExists) { throw "Not installed: $root" }
        $lock = Open-Lock $root $false
        if (-not (Assert-RootLayout $root)) { throw "No Hub install at $root" }
        $inst = Read-Package $appDir $false
        if ($ExpectedManifestSha256 -and $inst.Hash -ne $ExpectedManifestSha256.ToLowerInvariant()) { throw 'Verification FAILED: manifest hash differs from expected.' }
        Write-Host "Verification OK: $appDir (version $($inst.Version), manifest $($inst.Hash))"
        return
    }

    if ($Rollback) {
        if (-not $rootExists) { throw "Not installed: $root" }
        $lock = Open-Lock $root $true
        if (-not (Assert-RootLayout $root)) { throw "No Hub install at $root" }
        $prev = Read-Package $prevDir $false     # previous must verify before anything moves
        Remove-OwnedDir $root 'app.staging'
        $curValid = $false
        if (Test-Exists $appDir) {
            try { Read-Package $appDir $false | Out-Null; $curValid = $true } catch { Write-Warning "Current app failed verification and will not be retained: $($_.Exception.Message)" }
        }
        $m1 = $false; $m2 = $false
        try {
            if (Test-Exists $appDir) { [IO.Directory]::Move($appDir, $stageDir); $m1 = $true }
            [IO.Directory]::Move($prevDir, $appDir); $m2 = $true
            if ($curValid) { [IO.Directory]::Move($stageDir, $prevDir); $m1 = $false }
            Read-Package $appDir $false | Out-Null
        } catch {
            if ($m2 -and -not (Test-Exists $prevDir)) { [IO.Directory]::Move($appDir, $prevDir) }
            if ($m1 -and -not (Test-Exists $appDir)) { [IO.Directory]::Move($stageDir, $appDir) }
            throw
        }
        if (Test-Exists $stageDir) { try { Remove-OwnedDir $root 'app.staging' } catch { Write-Warning "Could not clean app.staging: $($_.Exception.Message)" } }
        Write-Host "Rolled back to version $($prev.Version) at $appDir. Run -Rollback again to switch forward."
        return
    }

    # Dry-run / Apply
    $SourceDir = [IO.Path]::GetFullPath($SourceDir)
    $src = Read-Package $SourceDir $true
    if ($ExpectedManifestSha256 -and $src.Hash -ne $ExpectedManifestSha256.ToLowerInvariant()) { throw 'Source manifest hash does not match -ExpectedManifestSha256.' }
    if ($rootExists) { Assert-RootLayout $root | Out-Null }

    if (-not $Apply) {
        Write-Host 'DRY RUN (no changes). Re-run with -Apply to install.'
        Write-Host "  source   : $SourceDir (verified, version $($src.Version), manifest $($src.Hash))"
        Write-Host "  target   : $appDir"
        foreach ($n in $AllowedFiles) { if ($src.Files.ContainsKey($n)) { Write-Host "  copy     : $n" } }
        Write-Host '  autostart: none; shortcuts: none; registry: untouched; user data untouched'
        return
    }

    if (-not $rootExists) {
        [IO.Directory]::CreateDirectory($root) | Out-Null
        $root = Resolve-EnrolledRoot $InstallRoot
    }
    $lock = Open-Lock $root $true
    $hasMarker = Assert-RootLayout $root
    if (-not $hasMarker) { Write-NewFile $markerPath ([Text.Encoding]::ASCII.GetBytes($MarkerText)) }

    Remove-OwnedDir $root 'app.staging'
    $current = $null
    if (Test-Exists $appDir) {
        try { $current = Read-Package $appDir $false }
        catch { throw "Installed app failed verification ($($_.Exception.Message)); nothing changed. Use -Rollback or repair manually." }
        if ($current.Hash -eq $src.Hash) {
            Write-Host "Version $($src.Version) is already installed. Previous version retained."
            return
        }
    }
    [IO.Directory]::CreateDirectory($stageDir) | Out-Null
    $moved = $false
    try {
        foreach ($n in $AllowedFiles) { if ($src.Files.ContainsKey($n)) { Write-NewFile (Join-Path $stageDir $n) $src.Files[$n] } }
        Write-NewFile (Join-Path $stageDir $ManifestName) $src.ManifestBytes
        $chk = Read-Package $stageDir $false
        if ($chk.Hash -ne $src.Hash) { throw 'Staged copy does not match source manifest.' }
        if ($current) {
            Remove-OwnedDir $root 'app.previous'
            [IO.Directory]::Move($appDir, $prevDir); $moved = $true
        }
        [IO.Directory]::Move($stageDir, $appDir)
    } catch {
        if ($moved -and -not (Test-Exists $appDir) -and (Test-Exists $prevDir)) { [IO.Directory]::Move($prevDir, $appDir) }
        try { Remove-OwnedDir $root 'app.staging' } catch { Write-Warning "Could not clean app.staging: $($_.Exception.Message)" }
        throw
    }
    Write-Host "Installed version $($src.Version) to $appDir$(if ($moved) { ' (previous version kept for -Rollback)' }). Run with -Verify to re-check. No autostart configured."
} finally {
    if ($lock) { $lock.Dispose() }
}
