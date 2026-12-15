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
# Exit codes additionally: 5 packaged runtime missing (older package) or state dir missing, 6 node failed to start.
#
# Process hardening (Node is never started with the inherited environment):
#   * Node gets an explicit environment: the SYSTEM allowlist below (same names as packages/runtime/child-env.cjs),
#     minus credential-looking values. Nothing else is inherited.
#   * The only credential is the exact Telegram token variable named by routes.telegram.tokenRef in the saved local
#     settings.json, validated (name pattern, not a system name, value has the bot-token shape). It is given to the
#     packaged worker only; the legacy "entry" connector never receives it.
#   * Node stdin is closed. Only defined worker status lines are relayed;
#     stderr is drained and discarded. Arbitrary raw child output never reaches this process's output.
# Documented fail-closed change: the legacy "entry" connector used to inherit the whole parent environment; it now sees
# only the system allowlist and no credential, so an entry connector that relied on other inherited variables must be
# adapted (for example read its own files under the state dir).

function Get-EnvAllowlist {
    # Lowercase names; keep in sync with SYSTEM_ENV_ALLOWLIST in packages/runtime/child-env.cjs (a test compares them).
    return @(
        'path', 'pathext', 'systemroot', 'windir', 'systemdrive', 'comspec',
        'temp', 'tmp', 'tmpdir', 'localappdata', 'appdata', 'userprofile', 'homedrive', 'homepath', 'home',
        'programdata', 'programfiles', 'programfiles(x86)', 'programw6432',
        'commonprogramfiles', 'commonprogramfiles(x86)', 'commonprogramw6432',
        'processor_architecture', 'number_of_processors', 'lang', 'lc_all', 'lc_ctype', 'term'
    )
}

function Get-CredentialPatterns {
    return @(
        '\d{5,}:[A-Za-z0-9_-]{20,}',
        'gh[pousr]_[A-Za-z0-9]{20,}',
        'github_pat_[A-Za-z0-9_]{20,}',
        'sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}',
        '\bAKIA[0-9A-Z]{16}\b',
        '\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}',
        '-----BEGIN [A-Z ]*PRIVATE KEY',
        'https?://[^/\s:@]+:[^/\s@]+@',
        '(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}'
    )
}

function Test-CredentialValue([string]$Value, [string[]]$Secrets) {
    foreach ($s in $Secrets) { if ($s -and $Value.Contains($s)) { return $true } }
    foreach ($p in (Get-CredentialPatterns)) { if ($Value -cmatch $p) { return $true } }
    return $false
}

# Validated token variable name from the saved local settings text, or $null. Never throws, never returns a value.
function Get-WorkerTokenRef([string]$SettingsText) {
    if ([string]::IsNullOrEmpty($SettingsText) -or $SettingsText.Length -gt 65536) { return $null }
    try { $s = $SettingsText | ConvertFrom-Json } catch { return $null }
    if ($null -eq $s -or $s.schemaVersion -ne 1) { return $null }
    $ref = $null
    if ($null -ne $s.routes -and $null -ne $s.routes.telegram) { $ref = $s.routes.telegram.tokenRef }
    if ($ref -isnot [string] -or $ref -cnotmatch '^[A-Za-z_][A-Za-z0-9_.-]{0,47}$') { return $null }
    $lower = $ref.ToLowerInvariant()
    if ($lower -eq 'codex_home' -or ((Get-EnvAllowlist) -contains $lower)) { return $null }
    return $ref
}

# Explicit environment for a child: allowlisted names from $Source only, plus (optionally) the single validated token.
# Returns an ordered dictionary; $Source is never modified.
function New-WorkerEnvironment([System.Collections.IDictionary]$Source, [string]$TokenRef) {
    $allow = Get-EnvAllowlist
    $token = $null
    if ($TokenRef) {
        foreach ($k in $Source.Keys) {
            if ([string]::Equals([string]$k, $TokenRef, [StringComparison]::OrdinalIgnoreCase)) {
                $v = $Source[$k]
                if ($v -is [string] -and $v -cmatch '^\d{5,}:[A-Za-z0-9_-]{20,}$') { $token = $v }
            }
        }
    }
    $secrets = @(); if ($token) { $secrets = @($token) }
    $result = [ordered]@{}
    foreach ($k in $Source.Keys) {
        $name = [string]$k
        $value = $Source[$k]
        if ($value -isnot [string] -or $value.Contains([string][char]0)) { continue }
        if ($allow -notcontains $name.ToLowerInvariant()) { continue }
        if (Test-CredentialValue $value $secrets) { continue }
        $result[$name] = $value
    }
    if ($token) { $result[$TokenRef] = $token }
    return $result
}

function ConvertTo-ProcessArgument([string]$Value) {
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append([char]'"')
    $slashes = 0
    foreach ($c in $Value.ToCharArray()) {
        if ($c -eq [char]'\') { $slashes++; continue }
        if ($c -eq [char]'"') { [void]$sb.Append([char]'\', $slashes * 2 + 1); [void]$sb.Append([char]'"'); $slashes = 0; continue }
        if ($slashes) { [void]$sb.Append([char]'\', $slashes); $slashes = 0 }
        [void]$sb.Append($c)
    }
    if ($slashes) { [void]$sb.Append([char]'\', $slashes * 2) }
    [void]$sb.Append([char]'"')
    return $sb.ToString()
}

# Keep these codes in sync with WORKER_ERROR_CODES in packages/runtime/run.cjs.
function Get-RelayLine([string]$Line) {
    if (@('config_ok', 'enrolled', 'once_ok', 'running', 'stopped', 'automation_observing', 'automation_dispatch_armed', 'automation_off', 'automation_invalid', 'automation_unavailable', 'automation_error') -ccontains $Line) { return $Line }
    if ($Line -cnotmatch '^(?:error|paused|retry) ([a-z0-9_]+)$') { return $null }
    $code = $Matches[1]
    $codes = @(
        'already_enrolled_or_state_lost', 'api_error', 'bad_bot', 'bad_codex', 'bad_file', 'bad_json',
        'bad_offset', 'bad_response', 'bad_result', 'bad_route', 'bad_send', 'bad_token', 'closed', 'catalog_invalid', 'catalog_missing', 'catalog_unauthorized', 'catalog_ambiguous',
        'catalog_rollback', 'catalog_conflict', 'catalog_required',
        'codex_disabled', 'config_changed', 'delivery_disabled', 'enrollment_required',
        'execution_mode_invalid', 'fence_missing', 'file_invalid', 'file_missing', 'file_too_large',
        'file_unreadable', 'http_4xx', 'http_error', 'internal_error', 'json_invalid',
        'lock_unavailable', 'network', 'no_fetch', 'offset_invalid', 'route_invalid',
        'route_key_invalid', 'route_mismatch', 'route_schema', 'settings_invalid', 'settings_schema',
        'state_lost', 'telegram_disabled', 'token_missing', 'token_ref_invalid', 'too_large', 'usage',
        'workspace_invalid'
    )
    if ($codes -ccontains $code) { return $Line }
    return $null
}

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
$tokenRef = $null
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
    # The packaged worker is the only consumer of the Telegram credential.
    $settingsPath = Join-Path $stateDir 'settings.json'
    if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
        try { $tokenRef = Get-WorkerTokenRef ([IO.File]::ReadAllText($settingsPath)) } catch { $tokenRef = $null }
    }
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

$workerEnv = New-WorkerEnvironment ([Environment]::GetEnvironmentVariables()) $tokenRef
try {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $node.Source
    $psi.Arguments = (($nodeArgs | ForEach-Object { ConvertTo-ProcessArgument ([string]$_) }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.EnvironmentVariables.Clear()   # child block only; this process's own environment is untouched
    foreach ($name in $workerEnv.Keys) { $psi.EnvironmentVariables[$name] = $workerEnv[$name] }
    $proc = [Diagnostics.Process]::Start($psi)
    $proc.StandardInput.Close()
    $proc.BeginErrorReadLine()          # no handler registered: stderr is drained and discarded
    while ($null -ne ($line = $proc.StandardOutput.ReadLine())) {
        $out = Get-RelayLine $line
        if ($null -ne $out) { [Console]::Out.WriteLine($out) }
    }
    $proc.WaitForExit()
    exit $proc.ExitCode
} catch { exit 6 }
