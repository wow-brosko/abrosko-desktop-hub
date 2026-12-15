# Dot-sourced helpers: run node.exe with an explicit, credential-free environment (build and test use).
# Never modifies this process's environment; the allowlist applies to the child's block only.

function Get-BuildEnvAllowlist {
    return @('path', 'pathext', 'systemroot', 'windir', 'systemdrive', 'comspec', 'temp', 'tmp',
        'localappdata', 'appdata', 'userprofile', 'homedrive', 'homepath', 'programdata',
        'programfiles', 'programfiles(x86)', 'programw6432', 'processor_architecture', 'number_of_processors', 'lang')
}

# Pure: allowlisted, non-credential-looking entries of $Source (an IDictionary). Returns an ordered dictionary.
function New-BuildEnvironment([System.Collections.IDictionary]$Source) {
    $allow = Get-BuildEnvAllowlist
    $patterns = @('\d{5,}:[A-Za-z0-9_-]{20,}', 'gh[pousr]_[A-Za-z0-9]{20,}', 'github_pat_[A-Za-z0-9_]{20,}',
        'sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}', '\bAKIA[0-9A-Z]{16}\b', '-----BEGIN [A-Z ]*PRIVATE KEY',
        'https?://[^/\s:@]+:[^/\s@]+@', '(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}')
    $result = [ordered]@{}
    foreach ($k in $Source.Keys) {
        $v = $Source[$k]
        if ($v -isnot [string] -or $v.Contains([string][char]0)) { continue }
        if ($allow -notcontains ([string]$k).ToLowerInvariant()) { continue }
        $bad = $false
        foreach ($p in $patterns) { if ($v -cmatch $p) { $bad = $true; break } }
        if (-not $bad) { $result[[string]$k] = $v }
    }
    return $result
}

function ConvertTo-BuildArgument([string]$Value) {
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    return '"' + ($Value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

# Returns @{ ExitCode; Diagnostic }. Diagnostic is only a fixed "hub-runtime: ..." message from the bundler, else empty.
function Invoke-HardenedNode([string]$NodePath, [string[]]$Arguments, [System.Collections.IDictionary]$Source) {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $NodePath
    $psi.Arguments = (($Arguments | ForEach-Object { ConvertTo-BuildArgument ([string]$_) }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.EnvironmentVariables.Clear()
    $built = New-BuildEnvironment $Source
    foreach ($name in $built.Keys) { $psi.EnvironmentVariables[$name] = $built[$name] }
    $p = [Diagnostics.Process]::Start($psi)
    $p.StandardInput.Close()
    $errTask = $p.StandardError.ReadToEndAsync()
    $stdout = $p.StandardOutput.ReadToEnd()
    $p.WaitForExit()
    $diag = ''
    foreach ($line in (($errTask.Result) -split '\r?\n')) {
        if ($line -cmatch '^hub-runtime: [A-Za-z0-9 ._:/-]{1,120}$' -and $line -notmatch '[A-Za-z]:\\') { $diag = $line; break }
    }
    return @{ ExitCode = $p.ExitCode; Diagnostic = $diag }
}
