<#
.SYNOPSIS
  Visual acceptance capture of the native Desktop Hub window: 7 sections x light/dark = 14 PNG files
  (+4 with -RouteDialog, +2 with -CatalogDialog, +8 with -AutomationDialog).
.DESCRIPTION
  Windows PowerShell 5.1, STA, interactive desktop. Compiles the real apps\windows sources (Add-Type, C# 5),
  creates the real StandaloneShell with a SettingsStore pointed at a temporary fixture folder, shows it briefly,
  walks the real NavList, pumps layout and saves only the form area (caption + client) of each section.

  Nothing is read from or written to the production settings folder. No network, no connector, no installed app
  is started; the only window is the test form. The fixture contains no secrets and no counters: an empty
  schema-1 settings file (language + theme only) and, by default, a connector report that states
  transport "unknown" with no route counts and no source error.

  With -RouteDialog the real BridgeRouteDialog is captured as well, after the 14 section captures: per theme,
  once as loaded and once after its own "Check offline" button was pressed (4 more PNG files per locale). It is
  shown modeless on a separate synthetic fixture folder (made-up route keys, reference name, ids and C:\Demo
  paths that are not expected to exist); nothing is saved from it and its Browse buttons are not used.

  The run fails if a capture is blank, shows the wrong theme, or fewer files than expected were produced.
.PARAMETER OutputDir
  Required. Folder for the PNG files. Must be outside any Git working tree. Created if missing.
.PARAMETER Locale
  UI language of the captured window: en (default) or ru. Part of every file name.
.PARAMETER Method
  Auto (default): real screen pixels, falling back to PrintWindow if the screen copy is unusable.
  Screen / PrintWindow force one method.
.PARAMETER Diagnostics
  NotReported (default): fresh report with nothing reported, so the diagnostics card is visible.
  Absent: no report file, the "no report" notice is shown instead.
.PARAMETER ClientWidth
  Client width of the test window. Default 1000 (the application default).
.PARAMETER ClientHeight
  Client height of the test window. Default 680 (the application default). Raise it to fit long pages.
.PARAMETER RouteDialog
  Also capture the route setup dialog (08-route-dialog, 09-route-dialog-check) in both themes. Off by default.
.PARAMETER CatalogDialog
  Also capture the route catalog dialog (10-route-catalog) in both themes. Off by default. It is shown modeless on
  a synthetic fixture folder: one made-up authorized chat and user with three named routes on distinct threads.
.PARAMETER AutomationDialog
  Also capture the quota automation dialog in both themes: as loaded from a schemaVersion 2 file
  (11-quota-automation) and as the import review of a schemaVersion 1 file (12-quota-automation-import).
  Off by default. Same synthetic folder as -CatalogDialog; nothing is saved from the dialog, and the run fails
  if the schemaVersion 1 file was modified by the review.
.EXAMPLE
  powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File packaging\windows\Capture-Hub.ps1 -OutputDir C:\Temp\hub-shots
.EXAMPLE
  powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File packaging\windows\Capture-Hub.ps1 -OutputDir C:\Temp\hub-shots -Locale ru -CatalogDialog -AutomationDialog
.EXAMPLE
  powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File packaging\windows\Capture-Hub.ps1 -OutputDir C:\Temp\hub-shots -Locale ru -RouteDialog
#>
param(
    [Parameter(Mandatory = $true)][string]$OutputDir,
    [ValidateSet('en', 'ru')][string]$Locale = 'en',
    [ValidateSet('Auto', 'Screen', 'PrintWindow')][string]$Method = 'Auto',
    [ValidateSet('NotReported', 'Absent')][string]$Diagnostics = 'NotReported',
    [ValidateRange(800, 3000)][int]$ClientWidth = 1000,
    [ValidateRange(570, 3000)][int]$ClientHeight = 680,
    [switch]$RouteDialog,
    [switch]$CatalogDialog,
    [switch]$AutomationDialog
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') { throw 'Run with Windows PowerShell 5.1 (powershell.exe): Add-Type must use the legacy C# 5 compiler.' }
if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne [Threading.ApartmentState]::STA) { throw 'Run in an STA thread: powershell.exe -STA -File Capture-Hub.ps1 ...' }
if (-not [Environment]::UserInteractive) { throw 'An interactive desktop session is required to show and capture the window.' }

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$OutputDir = [IO.Path]::GetFullPath($OutputDir)

# The output must not land in this repository or in any other Git working tree.
$repoPrefix = $repo.TrimEnd('\') + '\'
if (($OutputDir.TrimEnd('\') + '\').StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "OutputDir '$OutputDir' is inside the repository. Choose a folder outside Git."
}
$walk = $OutputDir
while ($walk) {
    if (Test-Path -LiteralPath (Join-Path $walk '.git')) { throw "OutputDir '$OutputDir' is inside a Git working tree ($walk). Choose a folder outside Git." }
    $walk = [IO.Path]::GetDirectoryName($walk)
}
[IO.Directory]::CreateDirectory($OutputDir) | Out-Null

$harness = @'
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Drawing.Imaging;
    using System.IO;
    using System.Runtime.InteropServices;
    using System.Text;
    using System.Threading;
    using System.Windows.Forms;

    public static class HubCapture
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

        private static readonly string[] Slugs = { "overview", "getting-started", "telegram", "codex", "integrations", "delivery", "settings" };

        private static T Find<T>(Control root) where T : Control
        {
            foreach (Control child in root.Controls)
            {
                T hit = child as T;
                if (hit != null) return hit;
                hit = Find<T>(child);
                if (hit != null) return hit;
            }
            return null;
        }

        private static void Pump(int milliseconds)
        {
            DateTime until = DateTime.UtcNow.AddMilliseconds(milliseconds);
            do
            {
                Application.DoEvents();
                Thread.Sleep(15);
            }
            while (DateTime.UtcNow < until);
            Application.DoEvents();
        }

        // Caption + client area in screen coordinates. The invisible resize borders of the window rectangle
        // are left out, so nothing of the desktop behind the form is included.
        private static Rectangle FormArea(Form form, out RECT window)
        {
            if (!GetWindowRect(form.Handle, out window)) throw new InvalidOperationException("GetWindowRect failed");
            Rectangle client = form.RectangleToScreen(form.ClientRectangle);
            Rectangle area = Rectangle.FromLTRB(client.Left, window.Top, client.Right, client.Bottom);
            if (area.Width < 200 || area.Height < 200) throw new InvalidOperationException("form area is too small to capture");
            return area;
        }

        private static Bitmap FromScreen(Form form)
        {
            RECT window;
            Rectangle area = FormArea(form, out window);
            if (!Screen.FromHandle(form.Handle).Bounds.Contains(area)) return null;
            Bitmap bmp = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(bmp))
                g.CopyFromScreen(area.Location, Point.Empty, area.Size, CopyPixelOperation.SourceCopy);
            return bmp;
        }

        private static Bitmap FromPrintWindow(Form form)
        {
            RECT window;
            Rectangle area = FormArea(form, out window);
            using (Bitmap full = new Bitmap(window.Right - window.Left, window.Bottom - window.Top, PixelFormat.Format24bppRgb))
            {
                bool ok;
                using (Graphics g = Graphics.FromImage(full))
                {
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        ok = PrintWindow(form.Handle, hdc, 2u); // PW_RENDERFULLCONTENT
                        if (!ok) ok = PrintWindow(form.Handle, hdc, 0u);
                    }
                    finally { g.ReleaseHdc(hdc); }
                }
                if (!ok) return null;
                Rectangle crop = new Rectangle(area.Left - window.Left, 0, area.Width, area.Height);
                crop.Intersect(new Rectangle(0, 0, full.Width, full.Height));
                return full.Clone(crop, PixelFormat.Format24bppRgb);
            }
        }

        private static bool Near(Color a, Color b)
        {
            return Math.Abs(a.R - b.R) <= 10 && Math.Abs(a.G - b.G) <= 10 && Math.Abs(a.B - b.B) <= 10;
        }

        // Returns null when the bitmap plausibly shows the themed form, otherwise the reason it does not.
        // shell: the main window (navigation rail + page); otherwise a dialog painted on the page ground colour.
        private static string Inspect(Bitmap bmp, Form form, bool shell)
        {
            if (bmp == null) return "no bitmap";
            HashSet<int> colours = new HashSet<int>();
            for (int iy = 0; iy < 48; iy++)
                for (int ix = 0; ix < 48; ix++)
                    colours.Add(bmp.GetPixel(ix * (bmp.Width - 1) / 47, iy * (bmp.Height - 1) / 47).ToArgb());
            if (colours.Count < 6) return "image is blank (" + colours.Count + " distinct colours sampled)";

            int clientTop = bmp.Height - form.ClientSize.Height;
            if (clientTop < 0) return "image is smaller than the client area";
            if (!shell)
            {
                // Top-left padding of the dialog, clear of every control.
                Color corner = bmp.GetPixel(Theme.S(6), clientTop + Theme.S(6));
                if (!Near(corner, Theme.P.Ground)) return "dialog background colour does not match the theme (window covered or not painted)";
                return null;
            }
            // Flat areas of the real layout: bottom of the navigation rail and the top-left page padding.
            Color rail = bmp.GetPixel(Theme.S(10), bmp.Height - Theme.S(5));
            Color ground = bmp.GetPixel(Theme.S(Theme.NavW) + Theme.S(8), clientTop + Theme.S(8));
            if (!Near(rail, Theme.P.Surface)) return "navigation rail colour does not match the theme (window covered or not painted)";
            if (!Near(ground, Theme.P.Ground)) return "page background colour does not match the theme (window covered or not painted)";
            return null;
        }

        private static Bitmap Capture(Form form, string method, bool shell, out string used)
        {
            string screenProblem = "skipped";
            if (method != "PrintWindow")
            {
                Bitmap bmp = FromScreen(form);
                screenProblem = bmp == null ? "form is not fully on one screen" : Inspect(bmp, form, shell);
                if (screenProblem == null) { used = "Screen"; return bmp; }
                if (bmp != null) bmp.Dispose();
                if (method == "Screen") throw new InvalidOperationException("Screen capture rejected: " + screenProblem);
            }
            Bitmap printed = FromPrintWindow(form);
            string printProblem = Inspect(printed, form, shell);
            if (printProblem != null)
            {
                if (printed != null) printed.Dispose();
                throw new InvalidOperationException("Capture rejected. Screen: " + screenProblem + ". PrintWindow: " + printProblem);
            }
            used = "PrintWindow";
            return printed;
        }

        private static void Save(Form form, string method, bool shell, string outputDir, string name, bool scrolls, List<string> log)
        {
            string used;
            string target = Path.Combine(outputDir, name);
            using (Bitmap bmp = Capture(form, method, shell, out used))
            {
                bmp.Save(target, ImageFormat.Png);
                log.Add(string.Format("{0}  {1}x{2}  {3}  page scrolls: {4}", name, bmp.Width, bmp.Height, used, scrolls ? "yes" : "no"));
            }
            if (new FileInfo(target).Length == 0) throw new InvalidOperationException(name + " is empty");
        }

        // The real route setup dialog on its own synthetic folder, shown modeless so it can be pumped and captured.
        // Every value below is made up; the paths are not expected to exist, so the offline check reports them missing.
        private static void CaptureRouteDialog(string fixtureRoot, string outputDir, string locale, string theme, string method, List<string> log)
        {
            UTF8Encoding utf8 = new UTF8Encoding(false);
            string folder = Path.Combine(fixtureRoot, "route-" + theme);
            Directory.CreateDirectory(folder);
            SettingsStore store = new SettingsStore(folder);
            File.WriteAllText(store.FilePath,
                "{\"schemaVersion\":1,\"language\":\"" + locale + "\",\"theme\":\"" + theme + "\","
                + "\"routes\":{\"telegram\":{\"enabled\":true,\"routeKey\":\"demo-telegram-route\",\"tokenRef\":\"HUB_DEMO_BOT_REF\"},"
                + "\"codex\":{\"enabled\":true,\"routeKey\":\"demo-codex-route\"}},"
                + "\"delivery\":{\"enabled\":true}}", utf8);
            File.WriteAllText(BridgeRouteFile.PathFor(folder),
                "{\"schemaVersion\":1,\"telegramRouteKey\":\"demo-telegram-route\",\"codexRouteKey\":\"demo-codex-route\","
                + "\"chatId\":1000001,\"userId\":1000002,\"threadId\":\"demo-thread-0001\","
                + "\"codexPath\":\"C:\\\\Demo\\\\codex.exe\",\"workspacePath\":\"C:\\\\Demo\\\\workspace\"}", utf8);

            LoadResult loaded = store.Load();
            if (loaded.Status != LoadStatus.Ok) throw new InvalidOperationException("route dialog fixture settings were not accepted: " + loaded.Status);
            L.Lang = locale;
            Theme.Apply(theme);
            if (Theme.P.Dark != (theme == "dark")) throw new InvalidOperationException("theme '" + theme + "' was not applied to the route dialog");

            using (BridgeRouteDialog dialog = new BridgeRouteDialog(folder, loaded.Settings))
            {
                Rectangle work = Screen.PrimaryScreen.WorkingArea;
                dialog.StartPosition = FormStartPosition.Manual;
                dialog.Location = new Point(work.Left + 24, work.Top + 8);
                dialog.TopMost = true;
                dialog.Show();
                dialog.Activate();
                Pump(400);
                dialog.Refresh();
                Pump(120);
                if (dialog.Text != L.T("route.title")) throw new InvalidOperationException("route dialog is not the window on screen");
                Save(dialog, method, false, outputDir, string.Format("hub-{0}-{1}-08-route-dialog.png", locale, theme), dialog.AutoScroll, log);

                Button check = null;
                TextBox result = null;
                foreach (Control c in dialog.Controls)
                {
                    Button b = c as Button;
                    if (b != null && b.Text == L.T("route.check")) check = b;
                    TextBox t = c as TextBox;
                    if (t != null && t.Multiline) result = t;
                }
                if (check == null || result == null) throw new InvalidOperationException("route dialog check button or result box not found");
                check.PerformClick();
                Pump(250);
                dialog.Refresh();
                Pump(120);
                if (result.Text.Length == 0) throw new InvalidOperationException("route dialog offline check produced no result");
                Save(dialog, method, false, outputDir, string.Format("hub-{0}-{1}-09-route-dialog-check.png", locale, theme), dialog.AutoScroll, log);

                dialog.TopMost = false;
                dialog.Hide();
                Pump(50);
            }
        }

        // Shows a dialog modeless on the test desktop, checks it is the expected window and saves it.
        private static void CaptureDialog(Form dialog, string title, string method, string outputDir, string name, List<string> log, bool alsoBottom = false)
        {
            Rectangle work = Screen.PrimaryScreen.WorkingArea;
            dialog.StartPosition = FormStartPosition.Manual;
            dialog.Location = new Point(work.Left + 24, work.Top + 8);
            dialog.TopMost = true;
            dialog.Show();
            dialog.Activate();
            Pump(400);
            dialog.Refresh();
            Pump(120);
            if (dialog.Text != title) throw new InvalidOperationException(name + ": the dialog is not the window on screen");
            Save(dialog, method, false, outputDir, name, dialog.AutoScroll, log);
            if (alsoBottom)
            {
                dialog.AutoScrollPosition = new Point(0, dialog.VerticalScroll.Maximum);
                dialog.Refresh();
                Pump(120);
                Save(dialog, method, false, outputDir, name.Replace(".png", "-bottom.png"), dialog.AutoScroll, log);
            }
            dialog.TopMost = false;
            dialog.Hide();
            Pump(50);
        }

        // The real route catalog and quota automation dialogs on their own synthetic folder. Every value is made
        // up. Nothing is saved from the dialogs: the fixture files are written here and only read by them.
        private static void CaptureLocalDialogs(string fixtureRoot, string outputDir, string locale, string theme, string method,
            bool catalogDialog, bool automationDialog, List<string> log)
        {
            UTF8Encoding utf8 = new UTF8Encoding(false);
            string folder = Path.Combine(fixtureRoot, "local-" + theme);
            Directory.CreateDirectory(folder);
            // One authorized private chat and user; the catalog gives it several Codex threads.
            File.WriteAllText(BridgeRouteFile.PathFor(folder),
                "{\"schemaVersion\":1,\"telegramRouteKey\":\"demo-telegram-route\",\"codexRouteKey\":\"demo-codex-route\","
                + "\"chatId\":1000001,\"userId\":1000002,\"threadId\":\"demo-thread-0001\","
                + "\"codexPath\":\"C:\\\\Demo\\\\codex.exe\",\"workspacePath\":\"C:\\\\Demo\\\\workspace\"}", utf8);
            File.WriteAllText(RouteCatalogFile.PathFor(folder),
                "{\"schemaVersion\":1,\"revision\":3,\"routes\":["
                + "{\"key\":\"main\",\"label\":\"Demo main\",\"chatId\":1000001,\"userId\":1000002,\"threadId\":\"demo-thread-0001\",\"enabled\":true},"
                + "{\"key\":\"docs\",\"label\":\"Demo docs\",\"chatId\":1000001,\"userId\":1000002,\"threadId\":\"demo-thread-0002\",\"enabled\":true},"
                + "{\"key\":\"archive\",\"label\":\"Demo archive\",\"chatId\":1000001,\"userId\":1000002,\"threadId\":\"demo-thread-0003\",\"enabled\":false}]}", utf8);
            if (RouteCatalogFile.Load(folder).State != CatalogState.Ok) throw new InvalidOperationException("route catalog fixture was not accepted");

            L.Lang = locale;
            Theme.Apply(theme);
            if (Theme.P.Dark != (theme == "dark")) throw new InvalidOperationException("theme '" + theme + "' was not applied to the dialogs");

            if (catalogDialog)
            {
                using (RouteCatalogDialog dialog = new RouteCatalogDialog(folder))
                    CaptureDialog(dialog, L.T("catalog.title"), method, outputDir, string.Format("hub-{0}-{1}-10-route-catalog.png", locale, theme), log);
            }
            if (automationDialog)
            {
                string automation = AutomationFile.PathFor(folder);
                // Saved choice: observation only, two routes, one with its own delay and one condition of its own.
                File.WriteAllText(automation,
                    "{\"schemaVersion\":2,\"revision\":2,\"enabled\":true,\"mode\":\"observe\",\"delayMs\":180000,"
                    + "\"prompt\":\"Continue the previous task from where it stopped.\",\"probeIntervalMs\":60000,"
                    + "\"routes\":[{\"key\":\"main\",\"enabled\":true},"
                    + "{\"key\":\"docs\",\"enabled\":true,\"delayMs\":600000,\"conditions\":{\"waitForCurrentTask\":false}}]}", utf8);
                if (AutomationFile.Load(folder).State != AutoState.Ok) throw new InvalidOperationException("automation fixture was not accepted");
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                File.WriteAllText(AutomationStatusFile.PathFor(folder),
                    "{\"schemaVersion\":1,\"updatedAt\":" + now + ",\"state\":\"observing\",\"mode\":\"observe\","
                    + "\"revision\":2,\"holdReason\":null,\"selectedRoutes\":2,\"quota\":{\"state\":\"ok\",\"generation\":1},"
                    + "\"plans\":[{\"ref\":\"a10000000001\",\"status\":\"planned\",\"reasons\":[\"PLANNED\"],\"plannedAt\":"
                    + (now + 180000) + ",\"updatedAt\":" + now + "}],"
                    + "\"history\":[{\"at\":" + now + ",\"ref\":\"a10000000001\",\"kind\":\"planned\",\"reasons\":[\"PLANNED\"]}]}", utf8);
                using (AutomationDialog dialog = new AutomationDialog(folder))
                {
                    CaptureDialog(dialog, L.T("auto.title"), method, outputDir, string.Format("hub-{0}-{1}-11-quota-automation.png", locale, theme), log, true);
                    using (AutomationHistoryDialog history = new AutomationHistoryDialog(folder, dialog))
                        CaptureDialog(history, L.T("auto.hist.title"), method, outputDir, string.Format("hub-{0}-{1}-13-quota-history.png", locale, theme), log);
                }

                // A schemaVersion 1 file is shown as an import review and is left exactly as it was.
                string legacy = "{\"schemaVersion\":1,\"enabled\":true,\"mode\":\"observe\",\"chats\":[1000001],"
                    + "\"delayMs\":180000,\"prompt\":\"Continue the previous task from where it stopped.\",\"probeIntervalMs\":60000}";
                File.WriteAllText(automation, legacy, utf8);
                if (AutomationFile.Load(folder).State != AutoState.Legacy) throw new InvalidOperationException("schema 1 automation fixture was not recognized");
                // The review counts as unsaved; the dialog is hidden and disposed, never closed, so no prompt appears.
                using (AutomationDialog dialog = new AutomationDialog(folder))
                    CaptureDialog(dialog, L.T("auto.title"), method, outputDir, string.Format("hub-{0}-{1}-12-quota-automation-import.png", locale, theme), log);
                if (File.ReadAllText(automation, utf8) != legacy) throw new InvalidOperationException("the schema 1 automation file was modified by the review");
            }
        }

        public static string[] Run(string fixtureRoot, string outputDir, string locale, string method, string diagnostics, int clientWidth, int clientHeight,
            bool routeDialog, bool catalogDialog, bool automationDialog)
        {
            List<string> log = new List<string>();
            UTF8Encoding utf8 = new UTF8Encoding(false);
            Application.EnableVisualStyles();
            foreach (string theme in new string[] { "light", "dark" })
            {
                string folder = Path.Combine(fixtureRoot, theme);
                Directory.CreateDirectory(folder);
                SettingsStore store = new SettingsStore(folder);
                File.WriteAllText(store.FilePath,
                    "{\"schemaVersion\":1,\"language\":\"" + locale + "\",\"theme\":\"" + theme + "\"}", utf8);
                if (diagnostics == "NotReported")
                {
                    // Fresh report that reports nothing: no route counts, no source error, transport unknown.
                    File.WriteAllText(Path.Combine(folder, ConnectorReport.FileName),
                        "{\"schema\":1,\"time\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + ",\"transport\":\"unknown\"}", utf8);
                }

                using (StandaloneShell shell = new StandaloneShell(store))
                {
                    if (Theme.HighContrast) throw new InvalidOperationException("Windows high contrast is on; light/dark themes cannot be captured.");
                    if (Theme.P.Dark != (theme == "dark")) throw new InvalidOperationException("theme '" + theme + "' was not applied");
                    if (L.Lang != locale) throw new InvalidOperationException("locale '" + locale + "' was not applied");

                    shell.ClientSize = new Size(clientWidth, clientHeight);
                    shell.TopMost = true;
                    shell.Show();
                    shell.Activate();
                    Pump(500);

                    NavList nav = Find<NavList>(shell);
                    if (nav == null || nav.Items.Count != Slugs.Length) throw new InvalidOperationException("navigation list with 7 sections not found");
                    for (int i = 0; i < Slugs.Length; i++)
                    {
                        nav.SelectedIndex = i;
                        Pump(250);
                        shell.Refresh();
                        Pump(120);

                        ScrollPage page = Find<ScrollPage>(shell);
                        string title = Convert.ToString(nav.Items[i]);
                        if (nav.SelectedIndex != i || page == null || page.AccessibleName != title)
                            throw new InvalidOperationException("section '" + Slugs[i] + "' is not the page on screen");

                        string name = string.Format("hub-{0}-{1}-{2:00}-{3}.png", locale, theme, i + 1, Slugs[i]);
                        Save(shell, method, true, outputDir, name, page.VerticalScroll.Visible || page.HorizontalScroll.Visible, log);
                    }
                    shell.TopMost = false;
                    shell.Hide();
                    Pump(50);
                }
                if (routeDialog) CaptureRouteDialog(fixtureRoot, outputDir, locale, theme, method, log);
                if (catalogDialog || automationDialog)
                    CaptureLocalDialogs(fixtureRoot, outputDir, locale, theme, method, catalogDialog, automationDialog, log);
            }
            return log.ToArray();
        }
    }
}
'@

$work = Join-Path ([IO.Path]::GetTempPath()) ('hub-capture-' + [Guid]::NewGuid().ToString('N'))
$sourceDir = Join-Path $work 'src'
$fixtureDir = Join-Path $work 'fixture'
[IO.Directory]::CreateDirectory($sourceDir) | Out-Null
[IO.Directory]::CreateDirectory($fixtureDir) | Out-Null
try {
    $harnessPath = Join-Path $sourceDir 'HubCapture.cs'
    [IO.File]::WriteAllText($harnessPath, $harness, [Text.Encoding]::ASCII)
    $sources = @(Get-ChildItem -LiteralPath (Join-Path $repo 'apps\windows') -Filter '*.cs' -File | Sort-Object Name | ForEach-Object { $_.FullName })
    if ($sources.Count -eq 0) { throw 'No application sources found in apps\windows.' }
    $sources += (Join-Path $repo 'adapters\sub2api\GatewayTunnel.cs')
    $sources += $harnessPath
    Add-Type -Path $sources -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Security.dll', 'System.Windows.Forms.dll', 'System.Drawing.dll', 'System.Web.Extensions.dll')

    $log = [ABrosko.DesktopHub.HubCapture]::Run($fixtureDir, $OutputDir, $Locale, $Method, $Diagnostics, $ClientWidth, $ClientHeight,
        $RouteDialog.IsPresent, $CatalogDialog.IsPresent, $AutomationDialog.IsPresent)
    $log | ForEach-Object { Write-Output $_ }

    $slugs = 'overview', 'getting-started', 'telegram', 'codex', 'integrations', 'delivery', 'settings'
    $expected = foreach ($theme in 'light', 'dark') {
        for ($i = 0; $i -lt $slugs.Count; $i++) { 'hub-{0}-{1}-{2:00}-{3}.png' -f $Locale, $theme, ($i + 1), $slugs[$i] }
        if ($RouteDialog) {
            'hub-{0}-{1}-08-route-dialog.png' -f $Locale, $theme
            'hub-{0}-{1}-09-route-dialog-check.png' -f $Locale, $theme
        }
        if ($CatalogDialog) { 'hub-{0}-{1}-10-route-catalog.png' -f $Locale, $theme }
        if ($AutomationDialog) {
            'hub-{0}-{1}-11-quota-automation.png' -f $Locale, $theme
            'hub-{0}-{1}-11-quota-automation-bottom.png' -f $Locale, $theme
            'hub-{0}-{1}-12-quota-automation-import.png' -f $Locale, $theme
            'hub-{0}-{1}-13-quota-history.png' -f $Locale, $theme
        }
    }
    foreach ($name in $expected) {
        $file = Join-Path $OutputDir $name
        if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-Item -LiteralPath $file).Length -le 0) { throw "Missing or empty capture: $name" }
    }
    Write-Output ('Captured {0} PNG files ({1}, light + dark) into {2}' -f @($expected).Count, $Locale, $OutputDir)
} finally {
    # Only the GUID-named temporary folder created above is removed.
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
