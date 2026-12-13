# Generic connector launcher, started by ConsoleFreeRunner (colocated). No server, host, account or path is built in.
# Configuration comes only from the per-user file %LOCALAPPDATA%\ABrosko\DesktopHub\connector.json:
#   {"schema":1,"entry":"relative\\path\\to\\connector.cjs"}
# "entry" is resolved inside the install directory (this script's folder); anything escaping it is refused.
# Exit codes: 2 not configured / invalid config, 3 entry missing or outside install dir, 4 node not found.
$ErrorActionPreference = 'Stop'
$installDir = [IO.Path]::GetFullPath($PSScriptRoot)
$configPath = Join-Path $env:LOCALAPPDATA 'ABrosko\DesktopHub\connector.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { exit 2 }
try {
    $raw = [IO.File]::ReadAllText($configPath)
    if ($raw.Length -gt 1024) { exit 2 }
    $config = $raw | ConvertFrom-Json
} catch { exit 2 }
if ($config.schema -ne 1 -or $config.entry -isnot [string] -or [string]::IsNullOrWhiteSpace($config.entry)) { exit 2 }
if ([IO.Path]::IsPathRooted($config.entry)) { exit 3 }
$entry = [IO.Path]::GetFullPath((Join-Path $installDir $config.entry))
$prefix = $installDir.TrimEnd('\') + '\'
if (-not $entry.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { exit 3 }
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { exit 3 }
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { exit 4 }
& $node.Source $entry
exit $LASTEXITCODE
