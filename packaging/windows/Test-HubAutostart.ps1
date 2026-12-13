# Synthetic test of the pure autostart decision logic in Set-HubAutostart.ps1 (Windows PowerShell 5.1 or pwsh).
# Dot-sources the script (defines functions only) and uses in-memory fixtures: no tasks are read or created,
# no files are read or written, no processes started. Exit code 0 = pass.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Set-HubAutostart.ps1')
$failed = 0
function Check([string]$name, [bool]$ok) { if ($ok) { Write-Host "PASS $name" } else { Write-Host "FAIL $name"; $script:failed++ } }

$sid = 'S-1-5-21-1-2-3-1001'
$app = 'C:\Synthetic\Hub\app'
$exp = New-ExpectedTaskSpec $app $sid
function Clone-Task($t) { return $t.PSObject.Copy() }
function Facts($task, [bool]$installOk = $true, $version = '0.1.0-prealpha.1', $conn = $true, $fence = $true) {
    [pscustomobject]@{
        InstallOk = $installOk; InstallError = 'synthetic'; Version = $version
        Connector = [pscustomobject]@{ Ok = $conn; Error = 'synthetic connector' }
        Fence = [pscustomobject]@{ Ok = $fence; Error = 'synthetic fence' }
        Task = $task; Expected = $exp
    }
}
$own = Clone-Task $exp

# --- expected spec
Check 'runner is fixed packaged exe under app' ($exp.Execute -ceq 'C:\Synthetic\Hub\app\ConsoleFreeRunner.exe' -and $exp.Arguments -ceq '')
Check 'spec: least privilege, logon, ignorenew, bounded restart, hidden' ($exp.RunLevel -ceq 'Limited' -and $exp.LogonType -ceq 'Interactive' -and $exp.TriggerType -ceq 'Logon' -and $exp.MultipleInstances -ceq 'IgnoreNew' -and $exp.RestartCount -eq 3 -and $exp.Hidden -eq $true)

# --- mismatch / ownership
Check 'identical descriptor matches' ((Get-TaskMismatch $own $exp).Count -eq 0)
$c = Clone-Task $own; $c.Execute = 'c:\synthetic\hub\APP\consolefreerunner.EXE'
Check 'path compare is case-insensitive' ((Get-TaskMismatch $c $exp).Count -eq 0)
foreach ($case in @(
    @('Execute', 'C:\Other\ConsoleFreeRunner.exe'), @('Arguments', '-x'), @('WorkingDirectory', 'C:\Other'), @('ActionCount', 2),
    @('TriggerCount', 2), @('TriggerType', 'Other'), @('TriggerUserSid', 'S-1-5-21-9-9-9-500'), @('TriggerDelay', 'PT5M'),
    @('PrincipalSid', 'S-1-5-18'), @('PrincipalSid', $null), @('LogonType', 'Password'), @('RunLevel', 'Highest'),
    @('MultipleInstances', 'Parallel'), @('RestartCount', 99), @('RestartInterval', 'PT5S'), @('ExecutionTimeLimit', 'PT72H'),
    @('Hidden', $false), @('Description', 'someone else'), @('Name', 'Other'), @('Path', '\Other\'))) {
    $c = Clone-Task $own; $c.($case[0]) = $case[1]
    Check "foreign when $($case[0]) differs" ((Get-TaskMismatch $c $exp) -contains $case[0])
}
$c = Clone-Task $own; $c.PSObject.Properties.Remove('RunLevel')
Check 'missing field counts as foreign' ((Get-TaskMismatch $c $exp) -contains 'RunLevel')
Check 'null task is absent' ((Get-TaskMismatch $null $exp) -contains 'absent')

# --- preview version
Check 'prerelease is preview' (Test-PreviewVersion '0.1.0-prealpha.1')
Check 'release is not preview' (-not (Test-PreviewVersion '1.0.0'))
Check 'junk / null is not preview' ((-not (Test-PreviewVersion '1.0.0-')) -and (-not (Test-PreviewVersion $null)) -and (-not (Test-PreviewVersion 5)))

# --- connector mode
Check 'connector packaged run ok' ((Test-ConnectorRunMode '{"schema":1,"runtime":"packaged","mode":"run"}').Ok)
foreach ($bad in @('{"schema":1,"runtime":"packaged","mode":"once"}', '{"schema":1,"runtime":"packaged","mode":"check"}', '{"schema":1,"runtime":"packaged"}',
        '{"schema":1,"runtime":"packaged","mode":"RUN"}', '{"schema":1,"entry":"x.cjs"}', '{"schema":1,"runtime":"packaged","mode":"run","entry":"x.cjs"}',
        '{"schema":2,"runtime":"packaged","mode":"run"}', 'not json', '', $null, ('{"schema":1,"runtime":"packaged","mode":"run","pad":"' + ('a' * 1100) + '"}'))) {
    Check "connector rejects: $(if ($bad) { $bad.Substring(0, [Math]::Min(40, $bad.Length)) } else { '<null/empty>' })" (-not (Test-ConnectorRunMode $bad).Ok)
}

# --- route fence
$settings = '{"schemaVersion":1,"delivery":{"enabled":true},"routes":{"telegram":{"enabled":true,"routeKey":"tg-1"},"codex":{"enabled":true,"routeKey":"cx-1"}}}'
$route = '{"schemaVersion":1,"telegramRouteKey":"tg-1","codexRouteKey":"cx-1","threadId":"t-1"}'
Check 'fence ok' ((Test-RouteFence $settings $route).Ok)
$multiRoute = '{"schemaVersion":2,"telegramRouteKey":"tg-1","codexRouteKey":"cx-1","routes":[{"chatId":110,"userId":110,"threadId":"t-1"},{"chatId":220,"userId":220,"threadId":"t-2"}]}'
Check 'fence accepts two distinct routes in schema 2' ((Test-RouteFence $settings $multiRoute).Ok)
Check 'fence refuses duplicate chat in schema 2' (-not (Test-RouteFence $settings ($multiRoute -replace '"chatId":220','"chatId":110')).Ok)
Check 'fence: missing route' (-not (Test-RouteFence $settings $null).Ok)
Check 'fence: missing settings' (-not (Test-RouteFence $null $route).Ok)
Check 'fence: delivery off' (-not (Test-RouteFence ($settings -replace '"delivery":\{"enabled":true\}', '"delivery":{"enabled":false}') $route).Ok)
Check 'fence: delivery truthy string' (-not (Test-RouteFence ($settings -replace '"delivery":\{"enabled":true\}', '"delivery":{"enabled":"true"}') $route).Ok)
Check 'fence: telegram off' (-not (Test-RouteFence ($settings -replace '"telegram":\{"enabled":true', '"telegram":{"enabled":false') $route).Ok)
Check 'fence: codex off' (-not (Test-RouteFence ($settings -replace '"codex":\{"enabled":true', '"codex":{"enabled":false') $route).Ok)
Check 'fence: key mismatch' (-not (Test-RouteFence $settings ($route -replace 'tg-1', 'tg-2')).Ok)
Check 'fence: bad key chars' (-not (Test-RouteFence ($settings -replace 'tg-1', 'tg 1') ($route -replace 'tg-1', 'tg 1')).Ok)
Check 'fence: no thread' (-not (Test-RouteFence $settings ($route -replace '"threadId":"t-1"', '"threadId":""')).Ok)
Check 'fence: bad json' (-not (Test-RouteFence '{' $route).Ok)

# --- plans
$p = Get-AutostartPlan 'Enable' (Facts $null)
Check 'enable, absent, all gates ok -> Register' ($p.Action -eq 'Register' -and $p.TaskState -eq 'absent' -and $p.Blockers.Count -eq 0)
$p = Get-AutostartPlan 'Enable' (Facts $own)
Check 'enable, own already present -> None' ($p.Action -eq 'None' -and $p.TaskState -eq 'own')
$c = Clone-Task $own; $c.RunLevel = 'Highest'
$p = Get-AutostartPlan 'Enable' (Facts $c)
Check 'enable, foreign -> Refuse (no overwrite)' ($p.Action -eq 'Refuse' -and $p.TaskState -eq 'foreign')
Check 'enable refused when install unverified' ((Get-AutostartPlan 'Enable' (Facts $null $false)).Action -eq 'Refuse')
Check 'enable refused when not preview' ((Get-AutostartPlan 'Enable' (Facts $null $true '1.0.0')).Action -eq 'Refuse')
Check 'enable refused when connector not run mode' ((Get-AutostartPlan 'Enable' (Facts $null $true '0.1.0-a' $false)).Action -eq 'Refuse')
Check 'enable refused when fence fails' ((Get-AutostartPlan 'Enable' (Facts $null $true '0.1.0-a' $true $false)).Action -eq 'Refuse')
$p = Get-AutostartPlan 'Enable' (Facts $null $false '1.0.0' $false $false)
Check 'all failed gates are reported' ($p.Blockers.Count -ge 3)
$p = Get-AutostartPlan 'Disable' (Facts $own)
Check 'disable own -> Unregister' ($p.Action -eq 'Unregister')
Check 'disable own works even if gates fail' ((Get-AutostartPlan 'Disable' (Facts $own $false $null $false $false)).Action -eq 'Unregister')
Check 'disable absent -> None' ((Get-AutostartPlan 'Disable' (Facts $null)).Action -eq 'None')
foreach ($f in 'Execute', 'Arguments', 'PrincipalSid', 'Description', 'TriggerUserSid') {
    $c = Clone-Task $own; $c.$f = 'S-1-5-18'
    Check "disable foreign ($f) -> Refuse, never Unregister" ((Get-AutostartPlan 'Disable' (Facts $c)).Action -eq 'Refuse')
}

if ($failed -gt 0) { Write-Host "$failed check(s) FAILED"; exit 1 }
Write-Host 'All checks passed.'
exit 0
