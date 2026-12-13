# Generic connector launcher, started by ConsoleFreeRunner (colocated). No server, host, account or path is built in.
# Configuration comes only from the per-user file %LOCALAPPDATA%\ABrosko\DesktopHub\connector.json:
#   {"schema":1,"entry":"relative\\path\\to\\connector.cjs"}
# "entry" is resolved inside the install directory (this script's folder); anything escaping it is refused.
# Exit codes: 2 not configured / invalid config, 3 entry missing or outside install dir, 4 node not found.
#
# Packaged runtime (hub-runtime.cjs, bundled from packages/runtime/run.cjs) instead of "entry":
#   {"schema":1,"runtime":"packaged","mode":"check"}      mode: "check" (default, validates config only),
#                                                          "once" (one poll tick) or "run" (long-running loop)
# The state dir is always the standard per-user folder %LOCALAPPDATA%\ABrosko\DesktopHub (never configurable here).
# This launcher never passes --enroll (enrollment stays an explicit manual command) and starts the live loop only
# when mode is explicitly "run". The flag set mirrors run.cjs parseArgs: --state-dir, --check, --once (no --enroll).
# Exit codes additionally: 5 packaged runtime missing (older package) or state dir missing.
$ErrorActionPreference = 'Stop'
$installDir = [IO.Path]::GetFullPath($PSScriptRoot)
$stateDir = Join-Path $env:LOCALAPPDATA 'ABrosko\DesktopHub'
$configPath = Join-Path $stateDir 'connector.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { exit 2 }
try {
    $raw = [IO.File]::ReadAllText($configPath)
    if ($raw.Length -gt 1024) { exit 2 }
    $config = $raw | ConvertFrom-Json
} catch { exit 2 }
if ($config.schema -ne 1) { exit 2 }
$props = @($config.PSObject.Properties.Name)
if ($props -contains 'runtime') {
    if ($props -contains 'entry' -or $config.runtime -isnot [string] -or $config.runtime -cne 'packaged') { exit 2 }
    $mode = 'check'
    if ($props -contains 'mode') { if ($config.mode -isnot [string]) { exit 2 }; $mode = $config.mode }
    $modeFlags = @{ check = @('--check'); once = @('--once'); run = @() }
    if (-not $modeFlags.ContainsKey($mode) -or $mode -cne $mode.ToLowerInvariant()) { exit 2 }
    $entry = Join-Path $installDir 'hub-runtime.cjs'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { exit 5 }
    if (-not (Test-Path -LiteralPath $stateDir -PathType Container)) { exit 5 }
    $nodeArgs = @($entry, '--state-dir', $stateDir) + $modeFlags[$mode]
} else {
    if ($config.entry -isnot [string] -or [string]::IsNullOrWhiteSpace($config.entry)) { exit 2 }
    if ([IO.Path]::IsPathRooted($config.entry)) { exit 3 }
    $entry = [IO.Path]::GetFullPath((Join-Path $installDir $config.entry))
    $prefix = $installDir.TrimEnd('\') + '\'
    if (-not $entry.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { exit 3 }
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { exit 3 }
    $nodeArgs = @($entry)
}
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { exit 4 }
& $node.Source @nodeArgs
exit $LASTEXITCODE
