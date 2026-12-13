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
    foreach ($n in 'ABroskoDesktopHub.exe','ConsoleFreeRunner.exe','start-hub-connector.ps1','manifest.json') { Copy-Item -LiteralPath (Join-Path $from $n) -Destination $to }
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
    foreach ($n in 'ABroskoDesktopHub.exe','ConsoleFreeRunner.exe','start-hub-connector.ps1','manifest.json') { Check "built $n" (Test-Path -LiteralPath (Join-Path $out1 $n)) }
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
    Check 'nothing created by rejected sources' (-not (Test-Path -LiteralPath $root))

    # --- first install, verify, no previous yet ---
    & $inst -SourceDir $out1 -InstallRoot $root -Apply | Out-Null
    Check 'installed' (Test-Path -LiteralPath (Join-Path $root 'app\ABroskoDesktopHub.exe'))
    Check 'first install has no previous' (-not (Test-Path -LiteralPath (Join-Path $root 'app.previous')))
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
} finally {
    if ($work -and $work.StartsWith((Join-Path $env:LOCALAPPDATA 'Temp\hub-smoke-'), [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if ($failed) { Write-Host "$failed check(s) failed"; exit 1 }
Write-Host 'All smoke checks passed'
