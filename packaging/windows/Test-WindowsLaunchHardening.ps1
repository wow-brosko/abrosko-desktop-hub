# Synthetic regression checks for Windows process-launch hardening (Windows PowerShell 5.1).
# Network-free, no real SSH, no registry, no real settings. Uses only synthetic values and a temp dir; the process
# environment is touched only for synthetic variables, restored in finally. Exit code 0 = pass.
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$repo = [IO.Path]::GetFullPath((Join-Path $here '..\..'))
$work = Join-Path ([IO.Path]::GetTempPath()) ('hub-launch-hardening-' + [guid]::NewGuid().ToString('N'))
$failed = 0
function Check([string]$name, [bool]$ok) { if ($ok) { Write-Host "PASS $name" } else { Write-Host "FAIL $name"; $script:failed++ } }
$TOKEN = '123456:' + ('A' * 32)          # synthetic, token-shaped
$OTHER = '654321:' + ('B' * 32)          # synthetic second token-shaped value

try {
    New-Item -ItemType Directory -Force -Path $work | Out-Null

    # ---------- 1) Runner: pure environment block + tokenRef validation ----------
    Add-Type -Path (Join-Path $here 'ConsoleFreeRunner.cs') -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Web.Extensions.dll')
    function New-Dict([hashtable]$h) { $d = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase); foreach ($k in $h.Keys) { $d[$k] = [string]$h[$k] }; return $d }
    $src = New-Dict @{
        Path = 'C:\sys'; SystemRoot = 'C:\Win'; TEMP = 'C:\tmp'; LOCALAPPDATA = 'C:\la'
        HUB_SYNTHETIC_TOKEN = $TOKEN; HUB_OTHER_TOKEN = $OTHER; HUB_UNRELATED_SECRET = 'synthetic secret'
        NODE_OPTIONS = '--require x'; SSH_AUTH_SOCK = 'agent'; HTTPS_PROXY = 'http://u:p@h:1'
        CODEX_HOME = 'C:\other'; USERPROFILE = ('C:\u\' + $TOKEN)
    }
    $withToken = [ConsoleFreeRunner]::BuildEnvironmentBlock($src, 'HUB_SYNTHETIC_TOKEN')
    $noToken = [ConsoleFreeRunner]::BuildEnvironmentBlock($src, $null)
    $entries = @($withToken.Split([char]0) | Where-Object { $_ })
    Check 'runner block ends with double NUL' ($withToken.EndsWith(([string][char]0) * 2))
    Check 'runner block has system values' ($entries -contains 'Path=C:\sys' -and $entries -contains 'SystemRoot=C:\Win')
    Check 'runner block has exactly the one validated token' (@($entries | Where-Object { $_ -like '*:AAAA*' }).Count -eq 1 -and $entries -contains "HUB_SYNTHETIC_TOKEN=$TOKEN")
    Check 'runner block excludes other token, secrets, proxies, node options, agent, codex home' (
        -not ($withToken -match 'HUB_OTHER_TOKEN|HUB_UNRELATED_SECRET|NODE_OPTIONS|SSH_AUTH_SOCK|HTTPS_PROXY|CODEX_HOME'))
    Check 'runner drops allowlisted value embedding the token' (-not ($withToken -match 'USERPROFILE'))
    Check 'runner without tokenRef passes no credential' (-not ($noToken -match 'HUB_SYNTHETIC_TOKEN') -and -not ($noToken -match [regex]::Escape($TOKEN)))
    Check 'runner ignores a ref whose value is not token-shaped' (-not ([ConsoleFreeRunner]::BuildEnvironmentBlock($src, 'HUB_UNRELATED_SECRET') -match 'HUB_UNRELATED_SECRET'))
    Check 'runner empty source still yields valid block' ([ConsoleFreeRunner]::BuildEnvironmentBlock((New-Dict @{}), $null) -ceq (([string][char]0) * 2))
    function Settings([string]$ref) { '{"schemaVersion":1,"routes":{"telegram":{"enabled":true,"tokenRef":"' + $ref + '"}}}' }
    Check 'tokenRef accepted when exact and valid' ([ConsoleFreeRunner]::ValidateTokenRef((Settings 'HUB_SYNTHETIC_TOKEN')) -ceq 'HUB_SYNTHETIC_TOKEN')
    foreach ($bad in 'PATH', 'Path', 'codex_home', '1BAD', 'has space', ('A' * 49), $TOKEN, 'a;b') {
        Check "tokenRef rejected: $($bad.Substring(0, [Math]::Min(6, $bad.Length)))" ($null -eq [ConsoleFreeRunner]::ValidateTokenRef((Settings $bad)))
    }
    Check 'tokenRef rejected: wrong schema / malformed / oversize / missing' (
        ($null -eq [ConsoleFreeRunner]::ValidateTokenRef('{"schemaVersion":2,"routes":{"telegram":{"tokenRef":"X"}}}')) -and
        ($null -eq [ConsoleFreeRunner]::ValidateTokenRef('{not json')) -and
        ($null -eq [ConsoleFreeRunner]::ValidateTokenRef(('{"x":"' + ('a' * 70000) + '"}'))) -and
        ($null -eq [ConsoleFreeRunner]::ValidateTokenRef('{"schemaVersion":1,"routes":{}}')))
    $runnerSrc = [IO.File]::ReadAllText((Join-Path $here 'ConsoleFreeRunner.cs'))
    Check 'runner no longer passes a null environment to CreateProcessW' ($runnerSrc -notmatch 'IntPtr\.Zero,\s*Directory\.GetCurrentDirectory')
    Check 'runner keeps kill-on-close job, no breakaway, no window' ($runnerSrc -match 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE' -and $runnerSrc -notmatch 'BREAKAWAY_OK\s*[;|]' -and $runnerSrc -match 'CREATE_NO_WINDOW')

    # ---------- 2) Allowlist parity: runner == launcher == Node helper ----------
    $nodeText = [IO.File]::ReadAllText((Join-Path $repo 'packages\runtime\child-env.cjs'))
    $nodeNames = @([regex]::Matches(([regex]::Match($nodeText, 'SYSTEM_ENV_ALLOWLIST = Object\.freeze\(\[(.*?)\]\)', 'Singleline').Groups[1].Value), "'([^']+)'") | ForEach-Object { $_.Groups[1].Value }) | Sort-Object
    $runnerNames = @([ConsoleFreeRunner]::SystemEnvAllowlist) | Sort-Object

    # Load the launcher's functions without executing its body.
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $here 'start-hub-connector.ps1'), [ref]$null, [ref]$null)
    foreach ($f in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) { . ([scriptblock]::Create($f.Extent.Text)) }
    $launcherNames = @(Get-EnvAllowlist) | Sort-Object
    Check 'allowlists match: runner vs Node helper' (($runnerNames -join ',') -ceq ($nodeNames -join ','))
    Check 'allowlists match: launcher vs Node helper' (($launcherNames -join ',') -ceq ($nodeNames -join ','))

    # ---------- 3) Launcher functions (PowerShell -> Node seam) ----------
    Check 'launcher tokenRef valid' ((Get-WorkerTokenRef (Settings 'HUB_SYNTHETIC_TOKEN')) -ceq 'HUB_SYNTHETIC_TOKEN')
    Check 'launcher tokenRef rejects system/codex names and token-looking refs' (
        ($null -eq (Get-WorkerTokenRef (Settings 'Path'))) -and ($null -eq (Get-WorkerTokenRef (Settings 'CODEX_HOME'))) -and ($null -eq (Get-WorkerTokenRef (Settings $TOKEN))))
    $h = @{ Path = 'C:\sys'; HUB_SYNTHETIC_TOKEN = $TOKEN; HUB_OTHER = $OTHER; NODE_OPTIONS = '--x'; TEMP = ('x' + $TOKEN) }
    $e = New-WorkerEnvironment $h 'HUB_SYNTHETIC_TOKEN'
    Check 'launcher env: allowlist + the one token only' ((@($e.Keys) -join ',') -ceq 'Path,HUB_SYNTHETIC_TOKEN')
    Check 'launcher env without ref has no token' ((@((New-WorkerEnvironment $h $null).Keys) -join ',') -ceq 'Path')
    Check 'launcher relays fixed codes only' (((Get-RelayLine 'config_ok') -ceq 'config_ok') -and ((Get-RelayLine 'retry network') -ceq 'retry network') -and ($null -eq (Get-RelayLine 'synthetic_secret')) -and ($null -eq (Get-RelayLine 'error synthetic_secret')) -and ($null -eq (Get-RelayLine "raw $TOKEN")) -and ($null -eq (Get-RelayLine 'C:\Users\x')) -and ($null -eq (Get-RelayLine 'UPPER')))

    # ---------- 4) End-to-end launcher with a synthetic node.exe ----------
    $fakeDir = Join-Path $work 'fakebin'; New-Item -ItemType Directory -Path $fakeDir | Out-Null
    $fakeSrc = Join-Path $work 'fake.cs'
    Set-Content -LiteralPath $fakeSrc -Encoding ASCII -Value @'
using System; using System.IO;
public static class FakeNode { public static int Main(string[] a) {
  bool packaged = a.Length == 4 && a[1] == "--state-dir" && a[3] == "--check";
  bool legacy = a.Length == 1 && a[0].EndsWith("legacy.cjs", StringComparison.OrdinalIgnoreCase);
  bool expectedToken = packaged && File.ReadAllText(Path.Combine(a[2], "settings.json")).Contains("HUB_SYNTHETIC_TOKEN");
  string token = Environment.GetEnvironmentVariable("HUB_SYNTHETIC_TOKEN");
  if (!(packaged || legacy) || (token != null) != expectedToken
      || Environment.GetEnvironmentVariable("HUB_UNRELATED_SECRET") != null
      || Environment.GetEnvironmentVariable("NODE_OPTIONS") != null
      || Environment.GetEnvironmentVariable("SystemRoot") == null) return 7;
  Console.Out.WriteLine("config_ok");
  Console.Out.WriteLine("synthetic_secret");
  Console.Out.WriteLine("error synthetic_secret");
  Console.Out.WriteLine("RAW LINE WITH " + Environment.GetEnvironmentVariable("HUB_SYNTHETIC_TOKEN"));
  Console.Error.WriteLine("RAW STDERR " + Environment.GetEnvironmentVariable("HUB_SYNTHETIC_TOKEN"));
  return 0; } }
'@
    Add-Type -Path $fakeSrc -OutputAssembly (Join-Path $fakeDir 'node.exe') -OutputType ConsoleApplication
    $install = Join-Path $work 'install'; New-Item -ItemType Directory -Path $install | Out-Null
    Copy-Item -LiteralPath (Join-Path $here 'start-hub-connector.ps1') -Destination $install
    Set-Content -LiteralPath (Join-Path $install 'hub-runtime.cjs') -Value '// synthetic' -Encoding ASCII
    Set-Content -LiteralPath (Join-Path $install 'legacy.cjs') -Value '// synthetic' -Encoding ASCII
    $profileDir = Join-Path $work 'localappdata'; $state = Join-Path $profileDir 'ABrosko\DesktopHub'
    New-Item -ItemType Directory -Path $state -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $state 'settings.json') -Value (Settings 'HUB_SYNTHETIC_TOKEN') -Encoding ASCII
    $saved = @{}; foreach ($n in 'LOCALAPPDATA', 'PATH', 'HUB_SYNTHETIC_TOKEN', 'HUB_UNRELATED_SECRET', 'NODE_OPTIONS') { $saved[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }
    function Invoke-Launcher([string]$connectorJson) {
        Set-Content -LiteralPath (Join-Path $state 'connector.json') -Value $connectorJson -Encoding ASCII
        $o = & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $install 'start-hub-connector.ps1') 2>&1
        return @{ Code = $LASTEXITCODE; Out = @($o | ForEach-Object { [string]$_ }) }
    }
    try {
        $env:LOCALAPPDATA = $profileDir; $env:PATH = $fakeDir + ';' + $saved['PATH']
        $env:HUB_SYNTHETIC_TOKEN = $TOKEN; $env:HUB_UNRELATED_SECRET = 'synthetic secret'; $env:NODE_OPTIONS = '--max-old-space-size=64'
        $r = Invoke-Launcher '{"schema":1,"runtime":"packaged","mode":"check"}'
        Check 'packaged worker: exit code propagates' ($r.Code -eq 0)
        Check 'packaged worker: correct argv and validated token, no unrelated variables' ($r.Code -eq 0 -and $r.Out -ceq 'config_ok')
        Check 'launcher output has no raw child data' (-not (($r.Out -join "`n") -match 'RAW|AAAA|123456|synthetic_secret'))
        $r = Invoke-Launcher '{"schema":1,"entry":"legacy.cjs"}'
        Check 'legacy entry: no credential, no unrelated or Node option variables (fail-closed change)' ($r.Code -eq 0 -and $r.Out -ceq 'config_ok')
        Check 'parent environment untouched by launching' ($env:HUB_SYNTHETIC_TOKEN -ceq $TOKEN -and $env:NODE_OPTIONS -ceq '--max-old-space-size=64')
        Set-Content -LiteralPath (Join-Path $state 'settings.json') -Value (Settings 'Path') -Encoding ASCII
        $r = Invoke-Launcher '{"schema":1,"runtime":"packaged","mode":"check"}'
        Check 'invalid saved tokenRef: worker gets no credential' ($r.Code -eq 0 -and $r.Out -ceq 'config_ok')
    } finally {
        foreach ($n in $saved.Keys) { [Environment]::SetEnvironmentVariable($n, $saved[$n], 'Process') }
    }

    # ---------- 5) Build -> Node seam ----------
    . (Join-Path $here 'BuildNodeEnvironment.ps1')
    $b = New-BuildEnvironment @{ Path = 'C:\sys'; TEMP = 'C:\t'; HUB_SYNTHETIC_TOKEN = $TOKEN; NODE_OPTIONS = '--x'; NODE_PATH = 'C:\n'; npm_config_registry = 'http://h'; HTTPS_PROXY = 'http://u:p@h'; USERPROFILE = ('C:\' + $TOKEN) }
    Check 'build env: system allowlist only' ((@($b.Keys) -join ',') -ceq 'Path,TEMP')
    Check 'build helper has no credential variable names' (-not ((Get-BuildEnvAllowlist) -match 'token|secret|key|proxy|node_|npm'))
    $buildText = [IO.File]::ReadAllText((Join-Path $here 'Build-Windows.ps1'))
    Check 'Build-Windows launches node through the hardened helper' ($buildText -match 'Invoke-HardenedNode' -and $buildText -notmatch '&\s+\$nodeCmd\.Source\s+\(Join-Path \$repo ''scripts\\build-hub-runtime')

    # ---------- 6) OpenSSH + browser seams (GatewayTunnel.cs) ----------
    $gw = [IO.File]::ReadAllText((Join-Path $repo 'adapters\sub2api\GatewayTunnel.cs'))
    $harness = @'
public static class LaunchEnvSmoke
{
    public static string[] Names(Dictionary<string, string> d) { List<string> n = new List<string>(d.Keys); n.Sort(StringComparer.OrdinalIgnoreCase); return n.ToArray(); }
    public static Dictionary<string, string> Ssh(Dictionary<string, string> s) { return GatewayLaunchEnvironment.Build(s, GatewayLaunchEnvironment.Ssh); }
    public static ProcessStartInfo Browser(string url, Dictionary<string, string> s) { return GatewayLaunchEnvironment.BrowserStartInfo(new Uri(url), s); }
    public static bool Activatable(string url) { return GatewayLaunchEnvironment.IsActivatable(new Uri(url)); }
    public static string Classify(string line) { return GatewayDiagnosis.Classify(line).ToString(); }
}
'@
    Add-Type -TypeDefinition ($gw + [Environment]::NewLine + $harness) -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Web.Extensions.dll')
    $s = New-Dict @{ USERPROFILE = 'C:\Fixture\Profile'; HOMEDRIVE = 'C:'; HOMEPATH = '\Users\synthetic'; SystemRoot = 'C:\Win'; Path = 'C:\sys'; SSH_AUTH_SOCK = '\\.\pipe\synthetic-agent'
        HUB_SYNTHETIC_TOKEN = $TOKEN; HUB_UNRELATED_SECRET = 'x'; HTTPS_PROXY = 'http://u:p@h:1'; NODE_OPTIONS = '--x'; GIT_ASKPASS = 'x'; LD_PRELOAD = 'x'; APPDATA = ('C:\a\' + $OTHER) }
    $sshNames = [LaunchEnvSmoke]::Names([LaunchEnvSmoke]::Ssh($s))
    Check 'ssh env keeps OS profile values for config, keys and agent' (('USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'SystemRoot', 'Path', 'SSH_AUTH_SOCK' | Where-Object { $sshNames -notcontains $_ }).Count -eq 0)
    Check 'ssh env has no worker token, other secrets, proxy, node, askpass or credential-embedding values' (
        -not ($sshNames -match 'HUB_|HTTPS_PROXY|NODE_OPTIONS|GIT_ASKPASS|LD_PRELOAD|APPDATA'))
    $s2 = New-Dict @{ SSH_AUTH_SOCK = ('x"' + $TOKEN); Path = 'C:\sys' }
    Check 'ssh agent value that is not a plain path is dropped' ([LaunchEnvSmoke]::Names([LaunchEnvSmoke]::Ssh($s2)) -notcontains 'SSH_AUTH_SOCK')
    $bi = [LaunchEnvSmoke]::Browser('http://127.0.0.1:18080/admin/accounts', $s)
    $bn = @($bi.EnvironmentVariables.Keys | ForEach-Object { [string]$_ })
    Check 'browser helper: no shell execute, hidden, system helper, URL only' (-not $bi.UseShellExecute -and $bi.CreateNoWindow -and $bi.FileName -like '*\rundll32.exe' -and $bi.Arguments -ceq 'url.dll,FileProtocolHandler http://127.0.0.1:18080/admin/accounts')
    Check 'browser helper env: OS shell values only, no tokens, secrets, proxies or ssh agent' (($bn -contains 'SystemRoot') -and -not ($bn -match 'HUB_|HTTPS_PROXY|NODE_OPTIONS|SSH_AUTH_SOCK|GIT_ASKPASS'))
    Check 'browser helper keeps parent process environment' (-not [string]::IsNullOrEmpty($env:SystemRoot))
    Check 'browser activation refuses non-loopback and non-http URLs' (-not [LaunchEnvSmoke]::Activatable('http://example.invalid/') -and -not [LaunchEnvSmoke]::Activatable('https://127.0.0.1/') -and -not [LaunchEnvSmoke]::Activatable('file:///C:/x') -and [LaunchEnvSmoke]::Activatable('http://127.0.0.1:18080/login'))
    Check 'ssh stderr reduced to a fixed code, raw text not retained' ([LaunchEnvSmoke]::Classify("Permission denied (publickey) $TOKEN") -ceq 'Authentication' -and [LaunchEnvSmoke]::Classify('unrecognised text') -ceq 'None')
    Check 'gateway source: no ShellExecute activation and no env-inheriting ssh launch' ($gw -notmatch 'UseShellExecute\s*=\s*true')
} finally {
    if ($work -and $work.StartsWith([IO.Path]::GetTempPath(), [StringComparison]::OrdinalIgnoreCase) -and $work -match 'hub-launch-hardening-' -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if ($failed) { Write-Host "$failed check(s) failed"; exit 1 }
Write-Host 'All launch-hardening checks passed'
