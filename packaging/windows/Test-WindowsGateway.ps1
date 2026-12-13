$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\..\adapters\sub2api\GatewayTunnel.cs'))
$harness = @'
public static class GatewayProfileSmoke
{
    private static void Check(bool condition, string name)
    {
        if (!condition) throw new InvalidOperationException(name);
    }

    public static void Run(string file)
    {
        GatewayConfig missing = GatewayProfileStore.Load(file);
        Check(missing.Fault == "unconfigured", "missing profile");
        Check(!GatewayProfileStore.Save(file, "-invalid", 18080, 8080), "reject invalid alias");
        Check(!GatewayProfileStore.Save(file, "sample-local-profile", 80, 8080), "reject privileged local port");
        Check(!File.Exists(file), "invalid settings must not write");
        Check(GatewayProfileStore.Save(file, "sample-local-profile", 18555, 8080), "save profile");
        GatewayConfig config = GatewayProfileStore.Load(file);
        Check(config.Fault == null, "load saved profile");
        string[] args = config.SshArguments();
        Check(Array.IndexOf(args, "StrictHostKeyChecking=yes") >= 0, "strict host key checking");
        Check(Array.IndexOf(args, "127.0.0.1:18555:127.0.0.1:8080") >= 0, "loopback forwarding");
        Check(config.PanelUri().Host == "127.0.0.1" && config.PanelUri().Port == 18555, "local panel endpoint");
        Check(GatewayProfileStore.Save(file, "another-local-profile", 18556, 8180), "replace profile");
        Check(GatewayProfileStore.Load(file).LocalPort == 18556, "changed port");
        File.WriteAllText(file, "{}");
        Check(GatewayProfileStore.Load(file).Fault == "schema", "reject invalid schema");
    }
}
'@
Add-Type -TypeDefinition ($source + [Environment]::NewLine + $harness) -ReferencedAssemblies @('System.dll','System.Core.dll','System.Web.Extensions.dll')
$folder = Join-Path ([IO.Path]::GetTempPath()) ('hub-gateway-smoke-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($folder) | Out-Null
$file = Join-Path $folder 'gateway-profile.json'
try {
    [GatewayProfileSmoke]::Run($file)
    Write-Output 'Gateway profile smoke passed'
} finally {
    [IO.File]::Delete($file)
    [IO.Directory]::Delete($folder)
}
