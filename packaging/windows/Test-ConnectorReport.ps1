$ErrorActionPreference = 'Stop'
# Synthetic, offline tests for apps/windows/ConnectorReport.cs. PowerShell 5.1 compatible.
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\..\apps\windows\ConnectorReport.cs'))
$types = Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.dll','System.Core.dll','System.Web.Extensions.dll') -PassThru
$type = $types | Where-Object { $_.FullName -eq 'ABrosko.DesktopHub.ConnectorReport' }
if (-not $type) { throw 'ConnectorReport type not found' }
$flags = [Reflection.BindingFlags]'Public,NonPublic,Static,Instance'
$read = $type.GetMethod('Read', $flags)
$fileName = $type.GetField('FileName', $flags).GetRawConstantValue()

$script:failures = 0
function Check([bool]$condition, [string]$name) {
    if (-not $condition) { $script:failures++; Write-Output ('FAIL: ' + $name) }
}
function Field($report, [string]$name) { $type.GetField($name, $flags).GetValue($report) }
function Run([string]$dir, [long]$now) { $read.Invoke($null, @($dir, $now)) }

$now = 1800000000000L
$folder = Join-Path ([IO.Path]::GetTempPath()) ('hub-connector-report-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($folder) | Out-Null
$file = Join-Path $folder $fileName
function Put([string]$text) { [IO.File]::WriteAllText($file, $text, (New-Object Text.UTF8Encoding($false))) }

try {
    # absent file / bad directories
    $r = Run $folder $now
    Check ((Field $r 'File') -eq 'absent' -and (Field $r 'State') -eq 'unknown' -and (Field $r 'Configured') -eq -1) 'absent file is unknown'
    $r = Run $null $now
    Check ((Field $r 'File') -eq 'absent' -and (Field $r 'State') -eq 'unknown') 'null directory is unknown'
    $r = Run (Join-Path $folder 'missing-subdir') $now
    Check ((Field $r 'State') -eq 'unknown') 'missing directory is unknown'

    # fresh online with routes and a source error
    $t = $now - 1000
    Put ('{"schema":1,"time":' + $t + ',"transport":"online","routes":{"configured":3,"sourceFilesPresent":2},"lastSourceError":{"time":' + ($t - 500) + ',"status":503,"reason":"server_rejected"}}')
    $r = Run $folder $now
    Check ((Field $r 'State') -eq 'online' -and (Field $r 'Transport') -eq 'online' -and (Field $r 'File') -eq 'ok') 'fresh online'
    Check ((Field $r 'Configured') -eq 3 -and (Field $r 'Present') -eq 2) 'route counts'
    Check ((Field $r 'SourceStatus') -eq 503 -and (Field $r 'SourceAtMs') -eq ($t - 500) -and (Field $r 'TimeMs') -eq $t) 'source status and times'

    # fresh offline, null routes and error
    Put ('{"schema":1,"time":' + $t + ',"transport":"offline","routes":null,"lastSourceError":null}')
    $r = Run $folder $now
    Check ((Field $r 'State') -eq 'offline' -and (Field $r 'Configured') -eq -1 -and (Field $r 'SourceStatus') -eq 0) 'fresh offline, no routes'

    # fresh but transport unknown
    Put ('{"schema":1,"time":' + $t + ',"transport":"unknown","routes":null,"lastSourceError":null}')
    $r = Run $folder $now
    Check ((Field $r 'State') -eq 'unknown' -and (Field $r 'File') -eq 'ok' -and (Field $r 'TimeMs') -eq $t) 'fresh unknown transport'

    # freshness boundary: exactly 30000 is fresh, 30001 is stale
    Put ('{"schema":1,"time":' + ($now - 30000) + ',"transport":"online","routes":{"configured":1,"sourceFilesPresent":1},"lastSourceError":null}')
    Check ((Field (Run $folder $now) 'State') -eq 'online') 'age 30000 ms is fresh'
    $r = Run $folder ($now + 1)
    Check ((Field $r 'State') -eq 'stale' -and (Field $r 'Transport') -eq 'unknown' -and (Field $r 'Configured') -eq -1 -and (Field $r 'SourceStatus') -eq 0 -and (Field $r 'File') -eq 'ok') 'age 30001 ms is stale and drops details'

    # slight future skew tolerated, large future rejected
    Put ('{"schema":1,"time":' + ($now + 4000) + ',"transport":"online","routes":null,"lastSourceError":null}')
    Check ((Field (Run $folder $now) 'State') -eq 'online') 'small future skew tolerated'
    Put ('{"schema":1,"time":' + ($now + 60000) + ',"transport":"online","routes":null,"lastSourceError":null}')
    $r = Run $folder $now
    Check ((Field $r 'State') -eq 'unknown' -and (Field $r 'File') -eq 'invalid') 'far-future time rejected'

    # invalid documents must all yield unknown / invalid
    $bad = [ordered]@{
        'old time'          = '{"schema":1,"time":1000,"transport":"online","routes":null,"lastSourceError":null}'
        'zero time'         = '{"schema":1,"time":0,"transport":"online","routes":null,"lastSourceError":null}'
        'float time'        = ('{"schema":1,"time":' + $t + '.5,"transport":"online","routes":null,"lastSourceError":null}')
        'string time'       = ('{"schema":1,"time":"' + $t + '","transport":"online","routes":null,"lastSourceError":null}')
        'schema 2'          = ('{"schema":2,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":null}')
        'missing schema'    = ('{"time":' + $t + ',"transport":"online"}')
        'unknown transport' = ('{"schema":1,"time":' + $t + ',"transport":"degraded","routes":null,"lastSourceError":null}')
        'numeric transport' = ('{"schema":1,"time":' + $t + ',"transport":1,"routes":null,"lastSourceError":null}')
        'extra key'         = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":null,"delivered":true}')
        'present>configured'= ('{"schema":1,"time":' + $t + ',"transport":"online","routes":{"configured":1,"sourceFilesPresent":2},"lastSourceError":null}')
        'negative count'    = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":{"configured":-1,"sourceFilesPresent":0},"lastSourceError":null}')
        'huge count'        = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":{"configured":5000,"sourceFilesPresent":1},"lastSourceError":null}')
        'extra route key'   = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":{"configured":1,"sourceFilesPresent":1,"path":"x"},"lastSourceError":null}')
        'status 200'        = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":{"time":' + $t + ',"status":200,"reason":"x"}}')
        'error in future'   = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":{"time":' + ($t + 1) + ',"status":500,"reason":"x"}}')
        'error old time'    = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":{"time":5,"status":500,"reason":"x"}}')
        'error no reason'   = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":{"time":' + $t + ',"status":500}}')
        'error long reason' = ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":{"time":' + $t + ',"status":500,"reason":"' + ('a' * 65) + '"}}')
        'not an object'     = '[1,2,3]'
        'garbage'           = 'not json {'
        'empty'             = ''
    }
    foreach ($name in $bad.Keys) {
        Put $bad[$name]
        $r = Run $folder $now
        Check ((Field $r 'State') -eq 'unknown' -and (Field $r 'File') -eq 'invalid' -and (Field $r 'Configured') -eq -1 -and (Field $r 'TimeMs') -eq 0) ('reject: ' + $name)
    }

    # arbitrary strings never surface in any public field
    Put ('{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":{"time":' + $t + ',"status":500,"reason":"SECRET-MARKER"}}')
    $r = Run $folder $now
    $dump = ($type.GetFields($flags) | Where-Object { -not $_.IsLiteral } | ForEach-Object { [string]$_.GetValue($r) }) -join '|'
    Check ($dump -notmatch 'SECRET-MARKER') 'reason is never exposed'
    Check ((Field $r 'SourceStatus') -eq 500) 'status still reported'

    # size cap: 8192 bytes accepted, 8193 rejected
    $head = '{"schema":1,"time":' + $t + ',"transport":"online","routes":null,"lastSourceError":null}'
    Put ($head + (' ' * (8192 - $head.Length)))
    Check ((Field (Run $folder $now) 'State') -eq 'online') '8192 bytes accepted'
    Put ($head + (' ' * (8193 - $head.Length)))
    $r = Run $folder $now
    Check ((Field $r 'State') -eq 'unknown' -and (Field $r 'File') -eq 'invalid') '8193 bytes rejected'

    # invalid UTF-8 and bad clock
    [IO.File]::WriteAllBytes($file, [byte[]](0x7B, 0xFF, 0xFE, 0x7D))
    Check ((Field (Run $folder $now) 'File') -eq 'invalid') 'invalid UTF-8 rejected'
    Put $head
    Check ((Field (Run $folder 1000L) 'File') -eq 'invalid') 'implausible now rejected'

    # directory in place of the file
    [IO.File]::Delete($file)
    [IO.Directory]::CreateDirectory($file) | Out-Null
    Check ((Field (Run $folder $now) 'State') -eq 'unknown') 'directory named like the file is unknown'
    [IO.Directory]::Delete($file)

    # read-only: reading must not modify the file
    Put $head
    $before = [IO.File]::GetLastWriteTimeUtc($file).Ticks
    Run $folder $now | Out-Null
    Check ($before -eq [IO.File]::GetLastWriteTimeUtc($file).Ticks -and (Get-ChildItem $folder).Count -eq 1) 'read does not modify or add files'
} finally {
    Get-ChildItem -LiteralPath $folder -Force | ForEach-Object { if ($_.PSIsContainer) { [IO.Directory]::Delete($_.FullName) } else { [IO.File]::Delete($_.FullName) } }
    [IO.Directory]::Delete($folder)
}

if ($script:failures -gt 0) { throw ('Connector report smoke failed: ' + $script:failures) }
Write-Output 'Connector report smoke passed'
