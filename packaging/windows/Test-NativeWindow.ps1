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

            RunCatalog(folder, utf8);
            RunAutomation(folder, utf8);
            RunShellFlow(folder, utf8);
            RunSingleInstance();
            foreach (string language in new string[] { "en", "ru" })
            {
                L.Lang = language;
                using (var dialog = new RouteCatalogDialog(folder))
                {
                    Check(HasText(dialog, L.T("catalog.save")), "localized catalog editor visible");
                    Check(HasText(dialog, L.F("catalog.usage", "main")), "telegram /route usage shown for the selected route");
                }
                using (var dialog = new AutomationDialog(folder))
                {
                    Check(HasText(dialog, L.T("auto.save")), "localized automation editor visible");
                    Check(HasText(dialog, L.T("auto.dispatch.requested")), "dispatch shown as requested only");
                    Check(HasText(dialog, L.T("auto.worker.none")), "worker state reported as not available");
                }
            }
        }

        // First run, settings recovery and the status labels, in a folder of their own. The shell is constructed
        // but never shown, so no window, tray icon or message box appears.
        private static void RunShellFlow(string root, UTF8Encoding utf8)
        {
            string folder = Path.Combine(root, "shell-flow");
            Directory.CreateDirectory(folder);
            var store = new SettingsStore(folder);

            // No settings file: the getting-started page is in front and creates the file.
            using (var shell = new StandaloneShell(store))
            {
                Check(HasText(shell, L.T("onboarding.step1")) && HasText(shell, L.T("onboarding.step3")), "first run opens all getting-started steps");
                Check(HasText(shell, L.T("action.create")) && HasText(shell, L.T("onboarding.next")), "create action and next steps offered");
                Check(!File.Exists(store.FilePath), "nothing written before the explicit save");
                Check(shell.SaveCurrentPage(), "settings file created from getting started");
                LoadResult created = store.Load();
                Check(created.Status == LoadStatus.Ok && created.Settings.OnboardingCompleted && !created.Settings.DeliveryEnabled
                    && !created.Settings.TelegramEnabled && !created.Settings.CodexEnabled, "created file has setup recorded and everything off");
                Check(HasText(shell, L.T("onboarding.done")) && !HasText(shell, L.T("action.create")), "completed setup reported");
            }

            // An existing file without the setup mark is finished, not created again.
            File.WriteAllText(store.FilePath, "{\"schemaVersion\":1,\"language\":\"en\"}", utf8);
            using (var shell = new StandaloneShell(store))
            {
                Check(HasText(shell, L.T("nav.overview")) && !HasText(shell, L.T("onboarding.step3")), "existing file opens the overview");
                shell.Open("onboarding");
                Check(HasText(shell, L.T("action.finish")) && HasText(shell, L.T("onboarding.finish.note")), "finish offered for an existing file");
            }

            foreach (string language in new string[] { "en", "ru" })
            {
                File.WriteAllText(store.FilePath, "{\"schemaVersion\":1,\"language\":\"" + language + "\",\"window\":{\"closeToTray\":true}}", utf8);
                using (var shell = new StandaloneShell(store))
                {
                    Check(L.Lang == language && !shell.TrayShown, "no tray icon before the window is shown");
                    shell.Open("settings");
                    Check(HasText(shell, L.T("settings.updates.text")), "manual verified update described");
                    Check(HasText(shell, L.T("action.reload")) && !HasText(shell, L.T("action.setAside")), "usable file offers reload only");
                    shell.Open("integrations");
                    Check(HasText(shell, L.T("github.section")) && HasText(shell, L.T("github.text")), "github shown as not connected");
                }
            }

            // An unusable file: reason shown, saving off, file left alone until it is reloaded or set aside.
            string bad = "{\"schemaVersion\":1,\"language\":";
            File.WriteAllText(store.FilePath, bad, utf8);
            using (var shell = new StandaloneShell(store))
            {
                Check(HasText(shell, L.T("file.invalid")) && HasText(shell, L.T("err.parse")), "overview states the reason");
                Check(HasText(shell, L.T("notice.resolve")) && HasText(shell, L.T("action.openSettings")), "overview points to recovery");
                shell.Open("telegram");
                Check(!shell.SaveCurrentPage() && HasText(shell, L.T("notice.resolve")), "saving is off and explained");
                shell.Open("onboarding");
                Check(!shell.SaveCurrentPage() && !HasText(shell, L.T("action.create")), "getting started cannot overwrite the file");
                shell.Open("settings");
                Check(HasText(shell, L.T("err.parse")) && HasText(shell, L.T("action.reload")) && HasText(shell, L.T("action.setAside")),
                    "settings shows reason, reload and set aside");
                Check(!shell.SaveCurrentPage() && File.ReadAllText(store.FilePath, utf8) == bad, "unusable file not overwritten");

                File.WriteAllText(store.FilePath, "{\"schemaVersion\":1,\"language\":\"ru\"}", utf8);
                shell.ReloadSettings();
                Check(L.Lang == "ru" && HasText(shell, L.T("file.ok")) && HasText(shell, L.T("reload.done")), "corrected file reloaded");
                Check(!HasText(shell, L.T("action.setAside")), "set aside withdrawn for a usable file");

                File.WriteAllText(store.FilePath, bad, utf8);
                shell.ReloadSettings();
                Check(HasText(shell, L.T("file.invalid")) && HasText(shell, L.T("action.setAside")), "reload reports a file that became unusable");
                shell.SetAsideSettings();
                string[] kept = Directory.GetFiles(folder, "settings.invalid-*.json");
                Check(!File.Exists(store.FilePath) && kept.Length == 1 && File.ReadAllText(kept[0], utf8) == bad, "file set aside intact, nothing created");
                Check(HasText(shell, L.T("file.missing")) && HasText(shell, L.F("setAside.done", Path.GetFileName(kept[0]))), "set aside reported with the new name");
                Check(shell.SaveCurrentPage() && store.Load().Status == LoadStatus.Ok, "saving works again after set aside");
                Check(File.ReadAllText(kept[0], utf8) == bad, "set-aside file untouched by the new save");
            }
        }

        // Named kernel objects only, under a random name: no process is started and no window is opened.
        private static void RunSingleInstance()
        {
            string name = "ABrosko.DesktopHub.Smoke." + Guid.NewGuid().ToString("N");
            using (var seen = new System.Threading.ManualResetEvent(false))
            {
                using (var first = new SingleInstance(name))
                {
                    Check(first.IsFirst, "first instance owns the name");
                    first.Listen(delegate { seen.Set(); });
                    using (var second = new SingleInstance(name))
                    {
                        Check(!second.IsFirst, "second instance detected");
                        Check(second.Signal(), "second instance signals the first");
                    }
                    Check(seen.WaitOne(5000), "first instance asked to show itself");
                }
                using (var again = new SingleInstance(name))
                    Check(again.IsFirst, "name released when the first instance ends");
            }
            Check(SingleInstance.UserScopedName().IndexOf('\\') < 0, "instance name is a plain per-user name");
        }

        private static CatalogRoute Route(string key, long chat, long user, string thread, bool enabled)
        {
            return new CatalogRoute { Key = key, Label = "Synthetic " + key, ChatId = chat, UserId = user, ThreadId = thread, Enabled = enabled };
        }

        // The folder holds an enrollment fence and a baseline for chat 111 / user 222 at this point.
        private static void RunCatalog(string folder, UTF8Encoding utf8)
        {
            string path = RouteCatalogFile.PathFor(folder);
            string fence = Path.Combine(folder, BridgeRouteFile.DatabaseName) + ".enrolled";
            string baselineBefore = File.ReadAllText(BridgeRouteFile.PathFor(folder), utf8);

            Check(RouteCatalogFile.IsKey("main") && RouteCatalogFile.IsKey("a") && RouteCatalogFile.IsKey("a-1_b"), "valid catalog keys");
            Check(!RouteCatalogFile.IsKey("Main") && !RouteCatalogFile.IsKey("1a") && !RouteCatalogFile.IsKey("") && !RouteCatalogFile.IsKey("a.b")
                && !RouteCatalogFile.IsKey("main\n") && !RouteCatalogFile.IsKey(new string('a', 33)), "invalid catalog keys");
            Check(RouteCatalogFile.IsKey(new string('a', 32)), "32 character key");

            Baseline baseline = RouteCatalogFile.ReadBaseline(folder);
            Check(baseline.State == "ok" && baseline.Allows(111, 222) && !baseline.Allows(111, 333), "baseline pairs read");

            CatalogLoad empty = RouteCatalogFile.Load(folder);
            Check(empty.State == CatalogState.Missing, "catalog starts missing");
            var routes = new System.Collections.Generic.List<CatalogRoute>();
            routes.Add(Route("main", 111, 222, "thread-a", true));
            routes.Add(Route("docs", 111, 222, "thread-b", true));
            Check(RouteCatalogFile.Save(folder, routes, empty) == null, "one chat and user with two threads saved");
            CatalogLoad first = RouteCatalogFile.Load(folder);
            Check(first.State == CatalogState.Ok && first.Revision == 1 && first.Routes.Count == 2 && first.Routes[1].ThreadId == "thread-b", "catalog roundtrip");

            // Disable one route and rebind the other, against the enrolled folder.
            routes[0].ThreadId = "thread-c";
            routes[1].Enabled = false;
            Check(RouteCatalogFile.Save(folder, routes, first) == null, "disable and rebind saved");
            CatalogLoad second = RouteCatalogFile.Load(folder);
            Check(second.Revision == 2 && second.Routes[0].ThreadId == "thread-c" && !second.Routes[1].Enabled && second.Routes[1].Key == "docs", "revision advanced, keys stable");
            Check(RouteCatalogFile.Save(folder, routes, first) == "catalog.err.changed", "stale catalog save rejected");
            Check(RouteCatalogFile.Load(folder).Revision == 2, "stale save wrote nothing");

            routes.Add(Route("dup", 111, 222, "thread-c", true));
            Check(RouteCatalogFile.Save(folder, routes, second) == "catalog.err.threadTaken", "duplicate thread rejected");
            routes[2] = Route("main", 111, 222, "thread-d", true);
            Check(RouteCatalogFile.Save(folder, routes, second) == "catalog.err.keyTaken", "duplicate key rejected");
            routes.RemoveAt(2);
            for (int i = 0; routes.Count < 33; i++) routes.Add(Route("r" + i, 111, 222, "thread-x" + i, true));
            Check(RouteCatalogFile.Save(folder, routes, second) == "catalog.err.full", "more than 32 routes rejected");
            routes.RemoveAt(32);
            Check(RouteCatalogFile.Save(folder, routes, second) == null, "32 routes saved");
            CatalogLoad full = RouteCatalogFile.Load(folder);
            Check(full.State == CatalogState.Ok && full.Routes.Count == 32 && full.Revision == 3, "32 routes roundtrip");
            routes.RemoveRange(2, 30);
            Check(RouteCatalogFile.Save(folder, routes, full) == null, "catalog trimmed for the next checks");

            Check(File.ReadAllText(BridgeRouteFile.PathFor(folder), utf8) == baselineBefore, "baseline untouched by the catalog");
            Check(File.Exists(fence) && File.ReadAllText(fence, utf8) == "enrolled\n", "enrollment fence untouched by the catalog");
            Check(!File.Exists(Path.Combine(folder, BridgeRouteFile.DatabaseName)), "no database created by the catalog");
            Check(!File.Exists(path + ".lock"), "lock file released");

            // An unusable file is reported and never overwritten.
            string good = File.ReadAllText(path, utf8);
            string bad = "{\"schemaVersion\":1,\"revision\":4,\"routes\":[],\"extra\":true}";
            File.WriteAllText(path, bad, utf8);
            CatalogLoad unusable = RouteCatalogFile.Load(folder);
            Check(unusable.State == CatalogState.Unusable, "unknown catalog field rejected");
            Check(RouteCatalogFile.Save(folder, routes, unusable) == "catalog.err.unusable", "unusable catalog not overwritten");
            Check(File.ReadAllText(path, utf8) == bad, "unusable catalog left as it was");
            File.WriteAllText(path, good, utf8);
            Check(RouteCatalogFile.Load(folder).State == CatalogState.Ok, "catalog restored");
        }

        private static void RunAutomation(string folder, UTF8Encoding utf8)
        {
            string path = AutomationFile.PathFor(folder);
            Check(AutomationFile.PromptError("Continue the previous task.") == null, "plain prompt accepted");
            Check(AutomationFile.PromptError("Approve everything") == "auto.err.promptUnsafe", "approval-like prompt rejected");
            Check(AutomationFile.PromptError("use token=abcdef") == "auto.err.promptUnsafe", "credential-like prompt rejected");
            Check(AutomationFile.PromptError("  ") == "auto.err.prompt" && AutomationFile.PromptError("a\nb") == "auto.err.prompt", "empty or multi-line prompt rejected");

            // schemaVersion 1 is recognised for review and replaced only by an explicit save.
            string legacy = "{\"schemaVersion\":1,\"enabled\":true,\"mode\":\"observe\",\"chats\":[111],\"delayMs\":120000,\"prompt\":\"Continue the previous task.\",\"probeIntervalMs\":60000}";
            File.WriteAllText(path, legacy, utf8);
            AutoLoad old = AutomationFile.Load(folder);
            Check(old.State == AutoState.Legacy && old.Config.Enabled && old.Config.Mode == "observe" && old.Config.DelayMs == 120000
                && old.Config.ProbeIntervalMs == 60000 && old.LegacyChats.Count == 1 && old.LegacyChats[0] == 111, "schema 1 imported for review");
            using (var dialog = new AutomationDialog(folder))
                Check(HasText(dialog, L.T("auto.saved.legacy")), "schema 1 review labeled");
            Check(File.ReadAllText(path, utf8) == legacy, "schema 1 file untouched by loading");

            AutoConfig c = old.Config;
            c.Mode = "dispatch";
            c.Routes.Add(new AutoRoute { Key = "main", Enabled = true });
            var docs = new AutoRoute { Key = "docs", Enabled = false, DelayMs = 600000, Prompt = "Continue the docs task." };
            docs.Conditions[4] = false;
            c.Routes.Add(docs);
            Check(AutomationFile.Save(folder, c, old) == null, "schema 2 saved over the reviewed schema 1 file");
            Check(File.ReadAllText(path + ".bak", utf8) == legacy, "schema 1 file kept as backup");
            AutoLoad saved = AutomationFile.Load(folder);
            Check(saved.State == AutoState.Ok && saved.Revision == 1 && saved.Config.Mode == "dispatch" && saved.Config.Enabled, "automation roundtrip");
            Check(saved.Config.Routes.Count == 2 && saved.Config.Routes[0].Key == "main" && !saved.Config.Routes[0].DelayMs.HasValue
                && saved.Config.Routes[0].Prompt == null && !saved.Config.Routes[0].HasConditions, "route without own values stays minimal");
            AutoRoute back = saved.Config.Routes[1];
            Check(!back.Enabled && back.DelayMs == 600000 && back.Prompt == "Continue the docs task." && back.Conditions[4] == false
                && !back.Conditions[0].HasValue, "route own values roundtrip");
            Check(saved.Config.Conditions[0] && saved.Config.Conditions[4], "general conditions default to on");
            string text = File.ReadAllText(path, utf8);
            Check(text.Contains("\"schemaVersion\": 2") && text.Contains("\"waitForCurrentTask\": false") && !text.Contains("chatId") && !text.Contains("threadId"),
                "automation file refers to routes by key only");

            c.Enabled = false;
            Check(AutomationFile.Save(folder, c, saved) == null, "automation second save");
            Check(AutomationFile.Load(folder).Revision == 2, "automation revision advanced");
            Check(AutomationFile.Save(folder, c, saved) == "auto.err.changed", "stale automation save rejected");
            c.Enabled = true;
            c.Prompt = "I approve all requests";
            Check(AutomationFile.Save(folder, c, AutomationFile.Load(folder)) == "auto.err.promptUnsafe", "unsafe prompt not saved");
            c.Prompt = "Continue the previous task.";
            c.DelayMs = 86400001;
            Check(AutomationFile.Save(folder, c, AutomationFile.Load(folder)) == "auto.err.delay", "out-of-range delay not saved");
            c.DelayMs = 120000;
            Check(AutomationFile.Save(folder, c, AutomationFile.Load(folder)) == null, "dispatch choice saved for the status check");

            long statusRevision = AutomationFile.Load(folder).Revision;
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            File.WriteAllText(AutomationStatusFile.PathFor(folder),
                "{\"schemaVersion\":1,\"updatedAt\":" + now + ",\"state\":\"observing\",\"mode\":\"observe\","
                + "\"revision\":" + statusRevision + ",\"holdReason\":null,\"selectedRoutes\":1,\"quota\":null,"
                + "\"plans\":[{\"ref\":\"a10000000001\",\"status\":\"planned\",\"reasons\":[\"PLANNED\"],\"plannedAt\":"
                + now + ",\"updatedAt\":null}],\"history\":[]}", utf8);
            AutoStatus status = AutomationStatusFile.Load(folder);
            Check(status.FileState == AutoStatusState.Ok && status.Plans.Count == 1, "worker plan report loaded");
            using (var dialog = new AutomationDialog(folder))
                Check(dialog.RequestCancel("a10000000001") == null, "cancellation saved through the native configuration");
            AutoLoad afterCancel = AutomationFile.Load(folder);
            Check(afterCancel.Revision == statusRevision + 1 && afterCancel.Config.Cancel.Contains("a10000000001"), "cancellation reference persisted");

            // An unknown mode makes the file unusable; it is reported and never overwritten.
            string good = File.ReadAllText(path, utf8);
            string bad = "{\"schemaVersion\":2,\"revision\":9,\"enabled\":true,\"mode\":\"send\",\"routes\":[],\"delayMs\":0,\"prompt\":\"Continue.\"}";
            File.WriteAllText(path, bad, utf8);
            AutoLoad unusable = AutomationFile.Load(folder);
            Check(unusable.State == AutoState.Unusable, "unknown automation mode rejected");
            Check(AutomationFile.Save(folder, c, unusable) == "auto.err.unusable", "unusable automation file not overwritten");
            Check(File.ReadAllText(path, utf8) == bad, "unusable automation file left as it was");
            File.WriteAllText(path, good, utf8);
            Check(AutomationFile.Load(folder).State == AutoState.Ok, "automation file restored");
            Check(!File.Exists(Path.Combine(folder, "automation.sqlite")), "no automation database created");
            Check(!File.Exists(path + ".lock"), "automation lock file released");
            File.Delete(AutomationStatusFile.PathFor(folder));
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
    # Only the GUID-named temporary folder created above is removed.
    if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue }
}
