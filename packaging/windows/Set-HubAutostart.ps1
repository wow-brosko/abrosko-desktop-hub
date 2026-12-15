<#
.SYNOPSIS
  Opt-in per-user autostart of the Hub worker (Scheduled Task, current user only). Read-only plan by default.
.DESCRIPTION
  Separate from Install-Windows.ps1, which never configures autostart.
  Default: prints a read-only plan for -Enable and -Disable; nothing is created, changed or started.
  -Enable   registers ONE task "\ABrosko Desktop Hub Worker <user SID>" for the current user only:
            AtLogOn trigger for that user, Interactive logon, RunLevel Limited (no elevation, no stored password),
            MultipleInstances IgnoreNew, bounded restart (3 x, 1 min), hidden, no execution time limit.
            Action: <InstallRoot>\app\ConsoleFreeRunner.exe (GUI subsystem, no console), working dir <InstallRoot>\app.
            Enable is refused unless ALL of these hold:
              - Install-Windows.ps1 -Verify passes (exact .hub-install marker, manifest hashes) and the manifest version
                is a prerelease (preview) version;
              - %LOCALAPPDATA%\ABrosko\DesktopHub\connector.json is exactly {runtime:"packaged", mode:"run"};
              - the existing route enrollment fence holds (settings.json delivery/telegram/codex enabled, route keys equal
                the keys in bridge-route.json), and the bridge database and enrollment file must both exist.
                The worker verifies route identity against the enrollment when starting.
  -Disable  removes the task only if it is exactly the task this script would create (same path, name, description,
            action, user SID, trigger, principal, settings). Anything else is "foreign": refuse, change nothing.
            Disable does not require the install/fence gates, so a broken setup can still be switched off.
  The task is never started by this script. No admin rights, no registry edits, no network.
  Pure decision logic (Get-AutostartPlan etc.) is separate from the system-touching code and is tested by
  Test-HubAutostart.ps1 with synthetic fixtures only. Dot-sourcing this file defines functions and does nothing else.
#>
param(
    [switch]$Enable,
    [switch]$Disable,
    [string]$InstallRoot
)
$ErrorActionPreference = 'Stop'

$script:TaskName = 'ABrosko Desktop Hub Worker'
$script:TaskPath = '\'
$script:TaskDescription = 'abrosko-desktop-hub per-user autostart v1'
$script:RunnerName = 'ConsoleFreeRunner.exe'

# ---------------------------------------------------------------- pure logic (no I/O)

# Expected task shape for a user SID and app directory. Pure.
function New-ExpectedTaskSpec([string]$appDir, [string]$userSid) {
    return [pscustomobject]@{
        Name = "$script:TaskName $userSid"; Path = $script:TaskPath; Description = $script:TaskDescription
        ActionCount = 1; Execute = (Join-Path $appDir $script:RunnerName); Arguments = ''; WorkingDirectory = $appDir
        TriggerCount = 1; TriggerType = 'Logon'; TriggerUserSid = $userSid; TriggerDelay = ''
        PrincipalSid = $userSid; LogonType = 'Interactive'; RunLevel = 'Limited'
        MultipleInstances = 'IgnoreNew'; RestartCount = 3; RestartInterval = 'PT1M'; ExecutionTimeLimit = 'PT0S'; Hidden = $true
    }
}

# Returns the list of differing field names between an observed descriptor and the expected spec. Empty = exactly ours.
function Get-TaskMismatch($actual, $expected) {
    $diff = New-Object System.Collections.Generic.List[string]
    if ($null -eq $actual) { $diff.Add('absent'); return ,$diff.ToArray() }
    $ci = @('Name', 'Path', 'Execute', 'WorkingDirectory', 'TriggerUserSid', 'PrincipalSid')
    foreach ($p in $expected.PSObject.Properties.Name) {
        $a = $actual.PSObject.Properties[$p]
        if ($null -eq $a) { $diff.Add($p); continue }
        $av = $a.Value; $ev = $expected.$p
        if ($ev -is [string]) {
            if ($null -eq $av) { $av = '' }
            if ($av -isnot [string]) { $diff.Add($p); continue }
            if ($ci -contains $p) { if ($av -ine $ev) { $diff.Add($p) } } elseif ($av -cne $ev) { $diff.Add($p) }
        } elseif ($ev -is [bool]) {
            if ($av -isnot [bool] -or $av -ne $ev) { $diff.Add($p) }
        } else {
            if ($av -isnot [int] -or $av -ne $ev) { $diff.Add($p) }
        }
    }
    return ,$diff.ToArray()
}

# Manifest version must be a prerelease ("preview") version, e.g. 0.1.0-prealpha.1.
function Test-PreviewVersion($version) {
    return ($version -is [string]) -and ($version -cmatch '^\d+\.\d+\.\d+-[0-9A-Za-z][0-9A-Za-z.]*$')
}

# Mirrors the launcher's strict reading of connector.json; only the packaged long-running "run" mode passes.
function Test-ConnectorRunMode([string]$text) {
    if ($null -eq $text -or $text.Length -gt 1024) { return [pscustomobject]@{ Ok = $false; Error = 'connector.json missing or too large' } }
    try { $c = $text.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return [pscustomobject]@{ Ok = $false; Error = 'connector.json is not valid JSON' } }
    if ($null -eq $c) { return [pscustomobject]@{ Ok = $false; Error = 'connector.json is empty' } }
    $props = @($c.PSObject.Properties.Name)
    if ($props -contains 'entry') { return [pscustomobject]@{ Ok = $false; Error = 'connector.json must not set "entry"' } }
    if ($c.schema -isnot [int] -or $c.schema -ne 1) { return [pscustomobject]@{ Ok = $false; Error = 'connector.json schema must be 1' } }
    if ($c.runtime -isnot [string] -or $c.runtime -cne 'packaged') { return [pscustomobject]@{ Ok = $false; Error = 'connector.json runtime must be "packaged"' } }
    if ($c.mode -isnot [string] -or $c.mode -cne 'run') { return [pscustomobject]@{ Ok = $false; Error = 'connector.json mode must be "run"' } }
    return [pscustomobject]@{ Ok = $true; Error = $null }
}

# Mirrors the loadConfig fence of packages/runtime/run.cjs (no token or secret is read here).
function Test-RouteFence([string]$settingsText, [string]$routeText) {
    function Bad([string]$m) { return [pscustomobject]@{ Ok = $false; Error = $m } }
    $key = '^[A-Za-z0-9._:-]{1,100}$'
    if ([string]::IsNullOrEmpty($settingsText)) { return Bad 'settings.json missing' }
    if ([string]::IsNullOrEmpty($routeText)) { return Bad 'bridge-route.json missing (not enrolled)' }
    try { $s = $settingsText.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return Bad 'settings.json is not valid JSON' }
    try { $r = $routeText.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return Bad 'bridge-route.json is not valid JSON' }
    if ($null -eq $s -or $null -eq $r) { return Bad 'settings or route is empty' }
    if ($s.schemaVersion -isnot [int] -or $s.schemaVersion -ne 1) { return Bad 'settings schemaVersion must be 1' }
    $tg = if ($s.routes) { $s.routes.telegram } else { $null }
    $cx = if ($s.routes) { $s.routes.codex } else { $null }
    if (-not $s.delivery -or $s.delivery.enabled -isnot [bool] -or $s.delivery.enabled -ne $true) { return Bad 'delivery is not enabled' }
    if (-not $tg -or $tg.enabled -isnot [bool] -or $tg.enabled -ne $true) { return Bad 'telegram route is not enabled' }
    if (-not $cx -or $cx.enabled -isnot [bool] -or $cx.enabled -ne $true) { return Bad 'codex route is not enabled' }
    if ($tg.routeKey -isnot [string] -or $tg.routeKey -cnotmatch $key -or $cx.routeKey -isnot [string] -or $cx.routeKey -cnotmatch $key) { return Bad 'route keys invalid' }
    if ($r.schemaVersion -isnot [int] -or @(1, 2) -notcontains $r.schemaVersion) { return Bad 'route schemaVersion must be 1 or 2' }
    if ($r.telegramRouteKey -cne $tg.routeKey -or $r.codexRouteKey -cne $cx.routeKey) { return Bad 'route keys do not match enrollment' }
    if ($r.schemaVersion -eq 1) {
        if ($r.threadId -isnot [string] -or [string]::IsNullOrWhiteSpace($r.threadId)) { return Bad 'enrollment has no thread' }
    } else {
        $items = $r.routes
        $mixed = @($r.PSObject.Properties.Name | Where-Object { $_ -in 'threadId', 'chatId', 'userId' }).Count -gt 0
        if ($mixed -or $items -isnot [array] -or $items.Count -lt 1 -or $items.Count -gt 8) { return Bad 'invalid route list' }
        $chats = New-Object 'System.Collections.Generic.HashSet[long]'
        $threads = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
        foreach ($route in $items) {
            if (($route.chatId -isnot [int] -and $route.chatId -isnot [long]) -or $route.chatId -le 0 -or $route.chatId -gt 9007199254740991) { return Bad 'invalid chat ID' }
            if (($route.userId -isnot [int] -and $route.userId -isnot [long]) -or $route.userId -le 0 -or $route.userId -gt 9007199254740991) { return Bad 'invalid user ID' }
            if ($route.threadId -isnot [string] -or [string]::IsNullOrWhiteSpace($route.threadId) -or $route.threadId.Length -gt 256) { return Bad 'invalid thread ID' }
            if (-not $chats.Add([long]$route.chatId) -or -not $threads.Add($route.threadId)) { return Bad 'duplicate route' }
        }
    }
    return [pscustomobject]@{ Ok = $true; Error = $null }
}

# The whole decision. Facts: InstallOk/InstallError, Version, Connector (Ok/Error), Fence (Ok/Error), Task (descriptor or $null),
# Expected (spec). Action is one of None | Register | Unregister | Refuse. Never performs anything.
function Get-AutostartPlan([ValidateSet('Enable', 'Disable')][string]$Operation, $Facts) {
    $mismatch = Get-TaskMismatch $Facts.Task $Facts.Expected
    $state = if ($null -eq $Facts.Task) { 'absent' } elseif ($mismatch.Count -eq 0) { 'own' } else { 'foreign' }
    $blockers = New-Object System.Collections.Generic.List[string]
    if ($state -eq 'foreign') { $blockers.Add("a task with this name/path exists but is not exactly ours (differs: $($mismatch -join ', '))") }
    if ($Operation -eq 'Enable') {
        if (-not $Facts.InstallOk) { $blockers.Add("install not verified: $($Facts.InstallError)") }
        elseif (-not (Test-PreviewVersion $Facts.Version)) { $blockers.Add('installed package is not a preview (prerelease) version') }
        if (-not $Facts.Connector.Ok) { $blockers.Add("local mode: $($Facts.Connector.Error)") }
        if (-not $Facts.Fence.Ok) { $blockers.Add("enrollment fence: $($Facts.Fence.Error)") }
    }
    $action = 'None'
    if ($blockers.Count -gt 0) { $action = 'Refuse' }
    elseif ($Operation -eq 'Enable' -and $state -eq 'absent') { $action = 'Register' }
    elseif ($Operation -eq 'Disable' -and $state -eq 'own') { $action = 'Unregister' }
    return [pscustomobject]@{ Operation = $Operation; TaskState = $state; Action = $action; Blockers = $blockers.ToArray() }
}

if ($MyInvocation.InvocationName -eq '.') { return }

# ---------------------------------------------------------------- system-touching code

function Read-SmallPlainText([string]$p) {
    $i = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    if (-not $i -or $i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $i.Length -gt 65536) { return $null }
    return [IO.File]::ReadAllText($p)
}

function ConvertTo-Sid($account) {
    if ([string]::IsNullOrEmpty($account)) { return $null }
    if ($account -match '^S-1-') { return $account }
    try { return (New-Object Security.Principal.NTAccount($account)).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }
}

# Read-only snapshot of the task at our fixed path/name (or $null). Unreadable fields become $null, hence "foreign".
function Get-TaskDescriptor([string]$name) {
    $t = Get-ScheduledTask -TaskName $name -TaskPath $script:TaskPath -ErrorAction SilentlyContinue
    if (-not $t) { return $null }
    $a = @($t.Actions); $g = @($t.Triggers); $s = $t.Settings
    $a0 = if ($a.Count -ge 1) { $a[0] } else { $null }
    $g0 = if ($g.Count -ge 1) { $g[0] } else { $null }
    return [pscustomobject]@{
        Name = [string]$t.TaskName; Path = [string]$t.TaskPath; Description = [string]$t.Description
        ActionCount = $a.Count
        Execute = $(if ($a0) { [string]$a0.Execute } else { $null }); Arguments = $(if ($a0) { [string]$a0.Arguments } else { $null })
        WorkingDirectory = $(if ($a0) { [string]$a0.WorkingDirectory } else { $null })
        TriggerCount = $g.Count
        TriggerType = $(if ($g0 -and $g0.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger') { 'Logon' } else { 'Other' })
        TriggerUserSid = $(if ($g0) { ConvertTo-Sid ([string]$g0.UserId) } else { $null })
        TriggerDelay = $(if ($g0) { [string]$g0.Delay } else { $null })
        PrincipalSid = ConvertTo-Sid ([string]$t.Principal.UserId)
        LogonType = [string]$t.Principal.LogonType; RunLevel = [string]$t.Principal.RunLevel
        MultipleInstances = [string]$s.MultipleInstances
        RestartCount = $(if ($s.RestartCount -is [ValueType]) { [int]$s.RestartCount } else { -1 })
        RestartInterval = [string]$s.RestartInterval; ExecutionTimeLimit = [string]$s.ExecutionTimeLimit
        Hidden = [bool]$s.Hidden
    }
}

function Write-Plan($plan) {
    Write-Host ("  {0,-8} task: {1,-8} action: {2}" -f $plan.Operation, $plan.TaskState, $plan.Action)
    foreach ($b in $plan.Blockers) { Write-Host "           blocked: $b" }
}

if ($Enable -and $Disable) { throw 'Choose only one of -Enable, -Disable.' }
if (-not $InstallRoot) { $InstallRoot = Join-Path $env:LOCALAPPDATA 'Programs\ABroskoDesktopHub' }
$installer = Join-Path $PSScriptRoot 'Install-Windows.ps1'
$stateDir = Join-Path $env:LOCALAPPDATA 'ABrosko\DesktopHub'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User.Value
$appDir = Join-Path ([IO.Path]::GetFullPath($InstallRoot)) 'app'
$expected = New-ExpectedTaskSpec $appDir $userSid

# Gate facts (read-only). Install-Windows.ps1 -Verify checks marker, layout, links and manifest hashes.
$installOk = $false; $installError = $null; $version = $null
try {
    & $installer -Verify -InstallRoot $InstallRoot | Out-Null
    $m = [IO.File]::ReadAllText((Join-Path $appDir 'manifest.json')).TrimStart([char]0xFEFF) | ConvertFrom-Json
    $version = [string]$m.version; $installOk = $true
} catch { $installError = $_.Exception.Message }
$fence = Test-RouteFence (Read-SmallPlainText (Join-Path $stateDir 'settings.json')) (Read-SmallPlainText (Join-Path $stateDir 'bridge-route.json'))
if ($fence.Ok) {
    $db = Get-Item -LiteralPath (Join-Path $stateDir 'telegram-codex.sqlite') -Force -ErrorAction SilentlyContinue
    $mark = Read-SmallPlainText (Join-Path $stateDir 'telegram-codex.sqlite.enrolled')
    if (-not $db -or $db.PSIsContainer -or ($db.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $db.Length -eq 0 -or $mark -cne "enrolled`n") {
        $fence = [pscustomobject]@{ Ok = $false; Error = 'enrolled state or enrollment marker missing or invalid' }
    }
}
$facts = [pscustomobject]@{
    InstallOk = $installOk; InstallError = $installError; Version = $version
    Connector = Test-ConnectorRunMode (Read-SmallPlainText (Join-Path $stateDir 'connector.json'))
    Fence = $fence
    Task = (Get-TaskDescriptor $expected.Name); Expected = $expected
}

if (-not $Enable -and -not $Disable) {
    Write-Host 'PLAN (read-only; nothing changed or started). Re-run with -Enable or -Disable to act.'
    Write-Host "  task     : $($expected.Path)$($expected.Name) (current user $($identity.Name) only)"
    Write-Host "  runner   : $($expected.Execute)"
    Write-Plan (Get-AutostartPlan 'Enable' $facts)
    Write-Plan (Get-AutostartPlan 'Disable' $facts)
    return
}

$op = if ($Enable) { 'Enable' } else { 'Disable' }
$plan = Get-AutostartPlan $op $facts
Write-Plan $plan
switch ($plan.Action) {
    'Refuse' { throw "Refused: $($plan.Blockers -join '; ')" }
    'None' { Write-Host 'Nothing to do.'; return }
    'Register' {
        $act = New-ScheduledTaskAction -Execute $expected.Execute -WorkingDirectory $appDir
        $trg = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
        $pri = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
        $set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
        # No -Force: registration fails if anything appeared at this name meanwhile. The task is not started.
        Register-ScheduledTask -TaskName $expected.Name -TaskPath $script:TaskPath -Action $act -Trigger $trg -Principal $pri -Settings $set `
            -Description $script:TaskDescription | Out-Null
        Write-Host 'Autostart enabled for the current user (takes effect at next logon; task not started).'
    }
    'Unregister' {
        # Re-read immediately before removal; still must be exactly ours.
        $again = Get-AutostartPlan 'Disable' ([pscustomobject]@{ InstallOk = $false; Task = (Get-TaskDescriptor $expected.Name); Expected = $expected })
        if ($again.Action -ne 'Unregister') { throw 'Task changed since the plan; nothing removed.' }
        Unregister-ScheduledTask -TaskName $expected.Name -TaskPath $script:TaskPath -Confirm:$false
        Write-Host 'Autostart disabled (own task removed). Any running worker is not stopped.'
    }
}
