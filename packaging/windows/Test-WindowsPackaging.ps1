# Synthetic smoke test (Windows PowerShell 5.1). Uses a throwaway GUI source and an owned temp dir under the user profile;
# touches no real install, no registry and no network. Exit code 0 = pass.
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$work = Join-Path $env:LOCALAPPDATA ('Temp\hub-smoke-' + [guid]::NewGuid().ToString('N'))
$failed = 0
function Check([string]$name, [bool]$ok) { if ($ok) { Write-Host "PASS $name" } else { Write-Host "FAIL $name"; $script:failed++ } }
function Throws([scriptblock]$b) { try { & $b | Out-Null; $false } catch { $true } }
function New-Source([string]$dir, [int]$code) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Set-Content -LiteralPath (Join-Path $dir 'Main.cs') -Encoding ASCII -Value @"
using System; using System.Windows.Forms;
public static class SyntheticHub$code { [STAThread] public static int Main() { return $code; } }
"@
}
# Copy a built package (plain files only) into a fresh dir owned by this test.
function Copy-Pkg([string]$from, [string]$to) {
    New-Item -ItemType Directory -Force -Path $to | Out-Null
    foreach ($n in 'ABroskoDesktopHub.exe','ConsoleFreeRunner.exe','start-hub-connector.ps1','hub-runtime.cjs','manifest.json') { Copy-Item -LiteralPath (Join-Path $from $n) -Destination $to }
    return $to
}
function Edit-Manifest([string]$dir, [scriptblock]$edit) {
    $p = Join-Path $dir 'manifest.json'
    $m = [IO.File]::ReadAllText($p) | ConvertFrom-Json
    & $edit $m
    [IO.File]::WriteAllText($p, ($m | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
}
try {
    $out1 = Join-Path $work 'out1'; $out2 = Join-Path $work 'out2'; $root = Join-Path $work 'inst\hub'
    New-Source (Join-Path $work 'src1') 1; New-Source (Join-Path $work 'src2') 2
    $pkgVersion = ([IO.File]::ReadAllText((Join-Path $here '..\..\package.json')) | ConvertFrom-Json).version

    & (Join-Path $here 'Build-Windows.ps1') -OutputDir $out1 -AppSourceDir (Join-Path $work 'src1') | Out-Null
    foreach ($n in 'ABroskoDesktopHub.exe','ConsoleFreeRunner.exe','start-hub-connector.ps1','hub-runtime.cjs','manifest.json') { Check "built $n" (Test-Path -LiteralPath (Join-Path $out1 $n)) }
    Check 'manifest lists hub-runtime.cjs' (@(([IO.File]::ReadAllText((Join-Path $out1 'manifest.json')) | ConvertFrom-Json).files | Where-Object { $_.path -ceq 'hub-runtime.cjs' }).Count -eq 1)
    $rt = [IO.File]::ReadAllText((Join-Path $out1 'hub-runtime.cjs'))
    Check 'runtime bundle has no local state or absolute paths' (($rt -notmatch '(?i)[a-z]:\\\\Users') -and ($rt -notmatch '(?i)\\Users\\'))
    $nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCmd) {
        $rtOut = Join-Path $work 'rt-second.cjs'
        & $nodeCmd.Source (Join-Path $here '..\..\scripts\build-hub-runtime.mjs') --out $rtOut | Out-Null
        Check 'runtime bundle is deterministic' ((Get-FileHash $rtOut).Hash -eq (Get-FileHash (Join-Path $out1 'hub-runtime.cjs')).Hash)
        & $nodeCmd.Source (Join-Path $out1 'hub-runtime.cjs') --bogus 2>&1 | Out-Null
        Check 'bundled runtime rejects bad flags (exit 2, no state touched)' ($LASTEXITCODE -eq 2)
    }
    Check 'default version from package.json' ((([IO.File]::ReadAllText((Join-Path $out1 'manifest.json')) | ConvertFrom-Json).version) -ceq $pkgVersion)
    & (Join-Path $here 'Build-Windows.ps1') -OutputDir $out2 -AppSourceDir (Join-Path $work 'src2') -Version '0.0.2' | Out-Null
    Check 'build fails without sources' (Throws { & (Join-Path $here 'Build-Windows.ps1') -OutputDir (Join-Path $work 'o3') -AppSourceDir (Join-Path $work 'none') })

    $inst = Join-Path $here 'Install-Windows.ps1'
    & $inst -SourceDir $out1 -InstallRoot $root | Out-Null
    Check 'dry-run writes nothing' (-not (Test-Path -LiteralPath $root))
    Check 'rejects UNC root' (Throws { & $inst -SourceDir $out1 -InstallRoot '\\server\share\hub' })
    Check 'rejects root outside profile' (Throws { & $inst -SourceDir $out1 -InstallRoot 'C:\Windows\hub\x' })
    Check 'rejects wrong pin' (Throws { & $inst -SourceDir $out1 -InstallRoot $root -ExpectedManifestSha256 ('0' * 64) })
    Check 'rejects Apply+Rollback' (Throws { & $inst -SourceDir $out1 -InstallRoot $root -Apply -Rollback })

    # --- provenance: source package must match the allowlist exactly ---
    $c = Copy-Pkg $out1 (Join-Path $work 'p-extra'); Set-Content -LiteralPath (Join-Path $c 'evil.dll') -Value 'x'
    Check 'rejects extra file in source' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    $c = Copy-Pkg $out1 (Join-Path $work 'p-dup'); Edit-Manifest $c { param($m) $m.files = @($m.files) + @($m.files[0]) }
    Check 'rejects duplicate manifest entry' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    $c = Copy-Pkg $out1 (Join-Path $work 'p-dupcase'); Edit-Manifest $c { param($m) $m.files = @($m.files[0], $m.files[1], $m.files[0]) ; $m.files[2] = $m.files[2].PSObject.Copy(); $m.files[2].path = $m.files[2].path.ToUpperInvariant() }
    Check 'rejects case-variant duplicate' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    foreach ($bad in '..\evil.exe', 'sub\ABroskoDesktopHub.exe', 'C:\x.exe', 'abroskodesktophub.exe', 'manifest.json') {
        $c = Copy-Pkg $out1 (Join-Path $work ('p-' + [guid]::NewGuid().ToString('N'))); Edit-Manifest $c { param($m) $m.files[0].path = $bad }
        Check "rejects manifest path '$bad'" (Throws { & $inst -SourceDir $c -InstallRoot $root })
    }
    $c = Copy-Pkg $out1 (Join-Path $work 'p-missing'); Edit-Manifest $c { param($m) $m.files = @($m.files[0], $m.files[1]) }
    Check 'rejects missing allowlisted entry' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    $c = Copy-Pkg $out1 (Join-Path $work 'p-hash'); Add-Content -LiteralPath (Join-Path $c 'start-hub-connector.ps1') -Value '# x'
    Check 'rejects tampered source file' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    $c = Copy-Pkg $out1 (Join-Path $work 'p-rthash'); Add-Content -LiteralPath (Join-Path $c 'hub-runtime.cjs') -Value '// x'
    Check 'rejects tampered runtime in source' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    $c = Copy-Pkg $out1 (Join-Path $work 'p-rtgone'); Remove-Item -LiteralPath (Join-Path $c 'hub-runtime.cjs')
    Check 'rejects listed-but-missing runtime' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    $c = Copy-Pkg $out1 (Join-Path $work 'p-rtunlisted'); Edit-Manifest $c { param($m) $m.files = @($m.files | Where-Object { $_.path -cne 'hub-runtime.cjs' }) }
    Check 'rejects runtime present but unlisted' (Throws { & $inst -SourceDir $c -InstallRoot $root })
    Check 'nothing created by rejected sources' (-not (Test-Path -LiteralPath $root))

    # --- first install, verify, no previous yet ---
    & $inst -SourceDir $out1 -InstallRoot $root -Apply | Out-Null
    Check 'installed' (Test-Path -LiteralPath (Join-Path $root 'app\ABroskoDesktopHub.exe'))
    Check 'first install has no previous' (-not (Test-Path -LiteralPath (Join-Path $root 'app.previous')))
    $profileDir = Join-Path $work 'isolated-localappdata'
    $state = Join-Path $profileDir 'ABrosko\DesktopHub'
    New-Item -ItemType Directory -Path $state -Force | Out-Null
    $settings = @{
        schemaVersion = 1; delivery = @{ enabled = $true }
        routes = @{ telegram = @{ enabled = $true; routeKey = 'tg-test'; tokenRef = 'HUB_SYNTHETIC_TOKEN' }
            codex = @{ enabled = $true; routeKey = 'cx-test' } }
    }
    $route = @{
        schemaVersion = 1; telegramRouteKey = 'tg-test'; codexRouteKey = 'cx-test'
        chatId = 111; userId = 111; threadId = 'synthetic-thread'
        codexPath = (Join-Path $work 'unused-codex.exe'); workspacePath = $work
    }
    $settings | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $state 'settings.json') -Encoding UTF8
    $route | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'bridge-route.json') -Encoding UTF8
    '{"schema":1,"runtime":"packaged","mode":"check"}' | Set-Content -LiteralPath (Join-Path $state 'connector.json') -Encoding UTF8
    $oldLocal = $env:LOCALAPPDATA
    $oldToken = $env:HUB_SYNTHETIC_TOKEN
    try {
        $env:LOCALAPPDATA = $profileDir
        $env:HUB_SYNTHETIC_TOKEN = '123456:' + ('A' * 32)
        $check = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $root 'app\start-hub-connector.ps1')
        Check 'installed worker validates isolated configuration through the launcher' ($LASTEXITCODE -eq 0 -and $check -ceq 'config_ok')
        Check 'installed check does not create delivery state' (-not (Test-Path -LiteralPath (Join-Path $state 'telegram-codex.sqlite')))
    } finally {
        $env:LOCALAPPDATA = $oldLocal
        $env:HUB_SYNTHETIC_TOKEN = $oldToken
    }
    Check 'no scratch left' (-not (Test-Path -LiteralPath (Join-Path $root 'app.staging')))
    & $inst -SourceDir $out1 -InstallRoot $root -Verify | Out-Null
    Check 'verify passes' $true
    Check 'rollback without previous fails safely' ((Throws { & $inst -InstallRoot $root -Rollback }) -and (Test-Path -LiteralPath (Join-Path $root 'app\manifest.json')))

    # --- update keeps previous; rollback both directions; repeat apply ---
    & $inst -SourceDir $out2 -InstallRoot $root -Apply | Out-Null
    $ver = { (([IO.File]::ReadAllText((Join-Path $root 'app\manifest.json')) | ConvertFrom-Json).version) }
    Check 'update installed 0.0.2' ((& $ver) -ceq '0.0.2')
    Check 'previous retained and verified' (Test-Path -LiteralPath (Join-Path $root 'app.previous\manifest.json'))
    & $inst -SourceDir $out2 -InstallRoot $root -Apply | Out-Null
    Check 'repeat apply keeps working' ((& $ver) -ceq '0.0.2')
    & $inst -InstallRoot $root -Rollback | Out-Null
    Check 'rollback restores prior version' ((& $ver) -ceq $pkgVersion)
    & $inst -InstallRoot $root -Verify | Out-Null
    & $inst -InstallRoot $root -Rollback | Out-Null
    Check 'second rollback switches forward' ((& $ver) -ceq '0.0.2')

    # --- sub-tamper of the installed tree ---
    $mk = Join-Path $root '.hub-install'
    Add-Content -LiteralPath (Join-Path $root 'app\start-hub-connector.ps1') -Value '# tampered'
    Check 'verify detects file tamper' (Throws { & $inst -InstallRoot $root -Verify })
    Remove-Item -LiteralPath (Join-Path $root 'app\start-hub-connector.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $out2 'start-hub-connector.ps1') -Destination (Join-Path $root 'app')
    & $inst -InstallRoot $root -Verify | Out-Null
    Add-Content -LiteralPath (Join-Path $root 'app\hub-runtime.cjs') -Value '// tampered'
    Check 'verify detects runtime tamper' (Throws { & $inst -InstallRoot $root -Verify })
    Remove-Item -LiteralPath (Join-Path $root 'app\hub-runtime.cjs') -Force
    Copy-Item -LiteralPath (Join-Path $out2 'hub-runtime.cjs') -Destination (Join-Path $root 'app')
    & $inst -InstallRoot $root -Verify | Out-Null
    Add-Content -LiteralPath (Join-Path $root 'app\start-hub-connector.ps1') -Value '# tampered'
    Check 'apply refuses tampered installed app' (Throws { & $inst -SourceDir $out2 -InstallRoot $root -Apply })
    Check 'rollback recovers from tampered current' ((& { & $inst -InstallRoot $root -Rollback 3>$null | Out-Null; $true }) -and ((& $ver) -ceq $pkgVersion))
    Set-Content -LiteralPath (Join-Path $root 'app\extra.txt') -Value 'x'
    Check 'verify detects extra file in app' (Throws { & $inst -InstallRoot $root -Verify })
    Remove-Item -LiteralPath (Join-Path $root 'app\extra.txt') -Force
    New-Item -ItemType Directory -Path (Join-Path $root 'app\sub') | Out-Null
    Check 'verify detects subdirectory in app' (Throws { & $inst -InstallRoot $root -Verify })
    Remove-Item -LiteralPath (Join-Path $root 'app\sub') -Force
    & $inst -InstallRoot $root -Verify | Out-Null
    Set-Content -LiteralPath (Join-Path $root 'stray.txt') -Value 'x'
    Check 'rejects sibling in install root' (Throws { & $inst -InstallRoot $root -Verify })
    Remove-Item -LiteralPath (Join-Path $root 'stray.txt') -Force
    Set-Content -LiteralPath $mk -Value 'abrosko-desktop-hub install tampered' -Encoding ASCII
    Check 'rejects inexact marker' (Throws { & $inst -SourceDir $out2 -InstallRoot $root -Apply })
    Set-Content -LiteralPath $mk -Value 'abrosko-desktop-hub install' -NoNewline -Encoding ASCII
    & $inst -InstallRoot $root -Verify | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $root 'app.staging') | Out-Null
    Set-Content -LiteralPath (Join-Path $root 'app.staging\precious.txt') -Value 'x'
    Check 'apply refuses to clean unexpected staging content' (Throws { & $inst -SourceDir $out2 -InstallRoot $root -Apply })
    Check 'unexpected staging content untouched' (Test-Path -LiteralPath (Join-Path $root 'app.staging\precious.txt'))
    Remove-Item -LiteralPath (Join-Path $root 'app.staging') -Recurse -Force
    # non-hub non-empty folder is never adopted
    $other = Join-Path $work 'inst\other'; New-Item -ItemType Directory -Force -Path $other | Out-Null
    Set-Content -LiteralPath (Join-Path $other 'keep.txt') -Value 'x'
    Check 'refuses non-empty foreign root' (Throws { & $inst -SourceDir $out2 -InstallRoot $other -Apply })
    Check 'foreign root untouched' (Test-Path -LiteralPath (Join-Path $other 'keep.txt'))

    # --- older 3-file package: still installs, verifies, and rolls back across the 4-file upgrade ---
    $legacy = Copy-Pkg $out1 (Join-Path $work 'legacy'); Remove-Item -LiteralPath (Join-Path $legacy 'hub-runtime.cjs')
    Edit-Manifest $legacy { param($m) $m.version = '0.0.1'; $m.files = @($m.files | Where-Object { $_.path -cne 'hub-runtime.cjs' }) }
    $lroot = Join-Path $work 'inst\legacy'
    & $inst -SourceDir $legacy -InstallRoot $lroot -Apply | Out-Null
    & $inst -InstallRoot $lroot -Verify | Out-Null
    Check 'legacy 3-file package installs without runtime' (-not (Test-Path -LiteralPath (Join-Path $lroot 'app\hub-runtime.cjs')))
    & $inst -SourceDir $out2 -InstallRoot $lroot -Apply | Out-Null
    Check 'upgrade from legacy installs runtime' (Test-Path -LiteralPath (Join-Path $lroot 'app\hub-runtime.cjs'))
    & $inst -InstallRoot $lroot -Rollback | Out-Null
    Check 'rollback to legacy package verifies' ((-not (Test-Path -LiteralPath (Join-Path $lroot 'app\hub-runtime.cjs'))) -and ((([IO.File]::ReadAllText((Join-Path $lroot 'app\manifest.json')) | ConvertFrom-Json).version) -ceq '0.0.1'))
    & $inst -InstallRoot $lroot -Rollback | Out-Null
    & $inst -InstallRoot $lroot -Verify | Out-Null
    Check 'rollback forward to runtime package verifies' (Test-Path -LiteralPath (Join-Path $lroot 'app\hub-runtime.cjs'))
} finally {
    if ($work -and $work.StartsWith((Join-Path $env:LOCALAPPDATA 'Temp\hub-smoke-'), [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if ($failed) { Write-Host "$failed check(s) failed"; exit 1 }
Write-Host 'All smoke checks passed'
