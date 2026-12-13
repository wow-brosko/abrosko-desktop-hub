$ErrorActionPreference = 'Stop'
# Opens no windows or network connections. All application state is synthetic.
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$folder = Join-Path ([IO.Path]::GetTempPath()) ('hub-window-smoke-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($folder) | Out-Null
$harnessPath = Join-Path $folder 'WindowSmoke.cs'
$harness = @'
namespace ABrosko.DesktopHub
{
    using System;
    using System.IO;
    using System.Text;
    using System.Windows.Forms;

    public static class WindowSmoke
    {
        private static bool HasText(Control control, string text)
        {
            if (control.Text == text) return true;
            foreach (Control child in control.Controls)
                if (HasText(child, text)) return true;
            return false;
        }

        private static void Check(bool success, string name)
        {
            if (!success) throw new InvalidOperationException(name);
        }

        public static void Run(string folder)
        {
            var store = new SettingsStore(folder);
            var report = Path.Combine(folder, ConnectorReport.FileName);
            var utf8 = new UTF8Encoding(false);
            foreach (string language in new string[] { "en", "ru" })
            {
                File.WriteAllText(store.FilePath, "{\"schemaVersion\":1,\"language\":\"" + language + "\"}", utf8);
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                File.WriteAllText(report, "{\"schema\":1,\"time\":" + now + ",\"transport\":\"online\","
                    + "\"routes\":{\"configured\":4,\"sourceFilesPresent\":2},\"lastSourceError\":"
                    + "{\"time\":" + now + ",\"status\":422,\"reason\":\"server_rejected\"}}", utf8);
                using (var shell = new StandaloneShell(store))
                {
                    Check(L.Lang == language, "settings localization");
                    Check(HasText(shell, L.T("nav.overview")), "overview rendered");
                    Check(HasText(shell, L.T("diag.source")), "localized source count label");
                    Check(HasText(shell, "2"), "source count visible");
                    Check(HasText(shell, "HTTP 422"), "typed source failure visible");
                    Check(!HasText(shell, "server_rejected"), "raw reason hidden");
                }
                using (var dialog = new BridgeRouteDialog(folder, store.Load().Settings))
                    Check(HasText(dialog, L.T("route.thread")), "localized route editor field visible");
            }

            long old = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 120000;
            File.WriteAllText(report, "{\"schema\":1,\"time\":" + old + ",\"transport\":\"online\"}", utf8);
            using (var shell = new StandaloneShell(store))
            {
                Check(!HasText(shell, L.T("diag.state.online")), "stale report cannot display online");
                Check(HasText(shell, L.T("diag.state.stale")), "stale report labeled");
            }
            File.Delete(report);
            using (var shell = new StandaloneShell(store))
                Check(HasText(shell, L.T("diag.none")), "absent report described");

            File.WriteAllText(store.FilePath, "{\"schemaVersion\":1,\"delivery\":{\"enabled\":true},\"routes\":{"
                + "\"telegram\":{\"enabled\":true,\"routeKey\":\"tg-test\",\"tokenRef\":\"HUB_FIXTURE_TOKEN\"},"
                + "\"codex\":{\"enabled\":true,\"routeKey\":\"cx-test\"}}}", utf8);
            var route = new BridgeRoute { TelegramRouteKey = "tg-test", CodexRouteKey = "cx-test",
                ChatId = 111, UserId = 222, ThreadId = "synthetic-thread", CodexPath = Path.Combine(folder, "WindowSmoke.cs"), WorkspacePath = folder };
            Check(BridgeRouteFile.Validate(route, store.Load().Settings) == null, "valid route form data");
            Check(BridgeRouteFile.Save(folder, route, BridgeRouteFile.Load(folder)) == null, "route saved for runtime");
            var saved = BridgeRouteFile.Load(folder);
            Check(saved.State == RouteFileState.Ok && saved.Route.ThreadId == route.ThreadId, "route roundtrip");
            bool routeOk;
            BridgeRouteFile.Check(folder, out routeOk);
            Check(routeOk, "offline route check");
            File.WriteAllText(Path.Combine(folder, BridgeRouteFile.DatabaseName) + ".enrolled", "enrolled\n", utf8);
            route.ThreadId = "replacement-thread";
            Check(BridgeRouteFile.Save(folder, route, saved) == "route.err.enrolled", "enrolled route cannot be redirected");
            Check(BridgeRouteFile.Load(folder).Route.ThreadId == "synthetic-thread", "existing route remains bound");
        }
    }
}
'@
try {
    [IO.File]::WriteAllText($harnessPath, $harness, [Text.Encoding]::ASCII)
    $sources = @(Get-ChildItem -LiteralPath (Join-Path $repo 'apps\windows') -Filter '*.cs' -File | ForEach-Object FullName)
    $sources += (Join-Path $repo 'adapters\sub2api\GatewayTunnel.cs')
    $sources += $harnessPath
    Add-Type -Path $sources -ReferencedAssemblies @('System.dll','System.Core.dll','System.Security.dll','System.Windows.Forms.dll','System.Drawing.dll','System.Web.Extensions.dll')
    [ABrosko.DesktopHub.WindowSmoke]::Run($folder)
    Write-Output 'Native window smoke passed in English and Russian'
} finally {
    foreach ($name in 'WindowSmoke.cs','settings.json','hub-connector-status.json','bridge-route.json','telegram-codex.sqlite.enrolled') {
        [IO.File]::Delete((Join-Path $folder $name))
    }
    [IO.Directory]::Delete($folder)
}
