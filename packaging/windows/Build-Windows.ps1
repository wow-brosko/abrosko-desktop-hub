<#
.SYNOPSIS
  Builds the Desktop Hub Windows package with Windows PowerShell 5.1 (Add-Type, C# 5). No downloads, no install.
.DESCRIPTION
  Output (in -OutputDir): ABroskoDesktopHub.exe (WinForms GUI), ConsoleFreeRunner.exe, start-hub-connector.ps1,
  bundled hub-runtime.cjs, and manifest.json (SHA-256 of every file). GatewayTunnel.cs is compiled into the GUI only when the app sources
  reference its integration entry points (GatewayWiring / GatewayController); otherwise it is left out.
  The runner is compiled separately by the existing Build-ConsoleFreeRunner.ps1.
.PARAMETER AppSourceDir
  Directory with the GUI *.cs files. Default: <repo>\apps\windows. The build fails if it has no .cs files.
.PARAMETER Version
  Package version recorded in the manifest. Default: "version" from the root package.json.
#>
param(
    [string]$OutputDir,
    [string]$AppSourceDir,
    [string]$Version
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') { throw 'Run with Windows PowerShell 5.1 (powershell.exe): Add-Type must use the legacy C# 5 compiler.' }

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if (-not $OutputDir)    { $OutputDir = Join-Path $repo 'dist\windows' }
if (-not $AppSourceDir) { $AppSourceDir = Join-Path $repo 'apps\windows' }
$OutputDir = [IO.Path]::GetFullPath($OutputDir)
$AppSourceDir = [IO.Path]::GetFullPath($AppSourceDir)
if (-not $Version) {
    $pkgPath = Join-Path $repo 'package.json'
    if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) { throw 'No -Version given and root package.json not found.' }
    $Version = [string]((([IO.File]::ReadAllText($pkgPath)) | ConvertFrom-Json).version)
}
if ($Version -notmatch '^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$') { throw 'Version must look like 1.2.3.' }

$appSources = @()
if (Test-Path -LiteralPath $AppSourceDir -PathType Container) {
    $appSources = @(Get-ChildItem -LiteralPath $AppSourceDir -Filter '*.cs' -File | Sort-Object Name | ForEach-Object { $_.FullName })
}
if ($appSources.Count -eq 0) { throw "No GUI sources: '$AppSourceDir' has no *.cs files. Add apps/windows sources first (product parity follow-up)." }

$gatewaySource = Join-Path $repo 'adapters\sub2api\GatewayTunnel.cs'
$appText = ($appSources | ForEach-Object { [IO.File]::ReadAllText($_) }) -join "`n"
$integrated = (Test-Path -LiteralPath $gatewaySource) -and ($appText -match '\bGateway(Wiring|Controller)\b')

# Refuse to write into a non-empty directory that is not a previous build output.
$marker = Join-Path $OutputDir '.hub-build'
if ((Test-Path -LiteralPath $OutputDir) -and -not (Test-Path -LiteralPath $marker)) {
    if (@(Get-ChildItem -LiteralPath $OutputDir -Force).Count -gt 0) { throw "OutputDir '$OutputDir' is not empty and not a build output." }
}
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
Set-Content -LiteralPath $marker -Value 'abrosko-desktop-hub build output' -Encoding ASCII
foreach ($old in 'ABroskoDesktopHub.exe','ConsoleFreeRunner.exe','start-hub-connector.ps1','hub-runtime.cjs','manifest.json') {
    Remove-Item -LiteralPath (Join-Path $OutputDir $old) -Force -ErrorAction SilentlyContinue
}

# 1) GUI hub
$guiSources = @($appSources)
$refs = @('System.dll', 'System.Core.dll', 'System.Security.dll', 'System.Windows.Forms.dll', 'System.Drawing.dll', 'System.Web.Extensions.dll')
if ($integrated) { $guiSources += $gatewaySource }
$guiExe = Join-Path $OutputDir 'ABroskoDesktopHub.exe'
Add-Type -Path $guiSources -ReferencedAssemblies $refs -OutputAssembly $guiExe -OutputType WindowsApplication
Write-Host ('GUI built: {0} (GatewayTunnel {1})' -f $guiExe, $(if ($integrated) { 'included' } else { 'not integrated, skipped' }))

# 2) Runner, separately, with its own build script (same session is fine: distinct assembly and types)
& (Join-Path $PSScriptRoot 'Build-ConsoleFreeRunner.ps1') -OutputPath (Join-Path $OutputDir 'ConsoleFreeRunner.exe')

# 3) Generic connector launcher
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'start-hub-connector.ps1') -Destination $OutputDir -Force

# 3b) Deterministic bundled runtime (explicit module allowlist; fails if any module is missing). No downloads.
$nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) { throw 'node.exe is required at build time to bundle hub-runtime.cjs.' }
# Node gets an explicit build environment (no credentials, no NODE_OPTIONS/NODE_PATH/proxy/npm variables); the
# parent's own environment is not modified. Output is limited to the script's own fixed "hub-runtime:" messages.
. (Join-Path $PSScriptRoot 'BuildNodeEnvironment.ps1')
$buildOut = Join-Path $OutputDir 'hub-runtime.cjs'
$nodeResult = Invoke-HardenedNode -NodePath $nodeCmd.Source -Arguments @((Join-Path $repo 'scripts\build-hub-runtime.mjs'), '--out', $buildOut) -Source ([Environment]::GetEnvironmentVariables())
if ($nodeResult.ExitCode -ne 0) { throw ('hub-runtime.cjs bundling failed. ' + $nodeResult.Diagnostic) }

# 4) Hash manifest
$files = foreach ($name in 'ABroskoDesktopHub.exe','ConsoleFreeRunner.exe','start-hub-connector.ps1','hub-runtime.cjs') {
    $p = Join-Path $OutputDir $name
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "Build did not produce $name." }
    [pscustomobject]@{ path = $name; sha256 = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant(); size = (Get-Item -LiteralPath $p).Length }
}
$manifest = [pscustomobject]@{ schema = 1; version = $Version; gateway = [bool]$integrated; files = @($files) }
[IO.File]::WriteAllText((Join-Path $OutputDir 'manifest.json'), ($manifest | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
Write-Host ('Manifest SHA-256: ' + (Get-FileHash -LiteralPath (Join-Path $OutputDir 'manifest.json') -Algorithm SHA256).Hash.ToLowerInvariant())
Write-Host "Build complete: $OutputDir"
