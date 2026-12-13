namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Windows.Forms;

    internal static class StandaloneEntryPoint
    {
        [STAThread]
        public static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new StandaloneShell());
        }
    }

    internal sealed class StandaloneShell : Form
    {
        private static readonly string[] PageKeys = { "overview", "onboarding", "telegram", "codex", "integrations", "delivery", "settings" };

        private readonly SettingsStore store;
        private readonly NavList nav = new NavList();
        private readonly Panel navHost = new Panel();
        private readonly Panel navEdge = new Panel();
        private readonly Panel content = new Panel();
        private readonly Dictionary<string, ScrollPage> pages = new Dictionary<string, ScrollPage>();
        private readonly Dictionary<string, Button> saveButtons = new Dictionary<string, Button>();
        private readonly Dictionary<string, Button> reloadButtons = new Dictionary<string, Button>();
        private HubSettings settings;
        private LoadStatus loadStatus;
        private ConnectorReport diag;
        private DateTime reportReadAt;
        private Sub2ApiDialog gateway;
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly ToolStripMenuItem trayOpen = new ToolStripMenuItem();
        private readonly ToolStripMenuItem trayExit = new ToolStripMenuItem();
        private CheckBox deliveryOn, deliveryNotify;
        private bool? keepDeliveryOn, keepDeliveryNotify;
        private string buildingKey;
        private bool fillingNav;
        private bool exiting;

        public StandaloneShell() : this(new SettingsStore())
        {
        }

        internal StandaloneShell(SettingsStore store)
        {
            this.store = store;
            var result = store.Load();
            settings = result.Settings;
            loadStatus = result.Status;
            L.Lang = settings.Language;
            Theme.Apply(settings.Theme);
            Font = Theme.Font(Theme.FsSmall, false);
            MinimumSize = new Size(800, 570);
            ClientSize = new Size(1000, 680);
            StartPosition = FormStartPosition.CenterScreen;

            content.Dock = DockStyle.Fill;
            content.TabIndex = 1;
            navHost.Dock = DockStyle.Left;
            navHost.Width = Theme.S(Theme.NavW);
            navHost.Padding = new Padding(0, Theme.S(Theme.Gap), 0, Theme.S(Theme.Gap));
            navHost.TabIndex = 0;
            nav.Dock = DockStyle.Fill;
            nav.TabIndex = 0;
            nav.SelectedIndexChanged += delegate { if (!fillingNav) ShowPage(nav.SelectedIndex); };
            navEdge.Dock = DockStyle.Right;
            navEdge.Width = 1;
            navHost.Controls.Add(nav);
            navHost.Controls.Add(navEdge);
            Controls.Add(content);
            Controls.Add(navHost);

            tray.Icon = SystemIcons.Application;
            tray.Visible = false;
            var menu = new ContextMenuStrip();
            trayOpen.Click += delegate { Reveal(); };
            trayExit.Click += delegate { exiting = true; Close(); };
            menu.Items.Add(trayOpen);
            menu.Items.Add(trayExit);
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { Reveal(); };

            diag = ReadDiagnostics();
            DrawPages();
        }

        private string TextFor(string en, string ru) { return L.Lang == "ru" ? ru : en; }
        private void Reveal() { Show(); WindowState = FormWindowState.Normal; Activate(); }

        // ---- navigation and page cache ----

        // Rebuilds everything that depends on language, theme or saved settings. Pages are built on first visit.
        private void DrawPages()
        {
            int selected = Math.Max(0, nav.SelectedIndex);
            keepDeliveryOn = null;
            keepDeliveryNotify = null;
            DropPage(null);

            Palette p = Theme.P;
            Text = L.T("app.title");
            tray.Text = Text;
            trayOpen.Text = L.T("tray.open");
            trayExit.Text = L.T("tray.exit");
            BackColor = p.Ground;
            content.BackColor = p.Ground;
            navHost.BackColor = p.Surface;
            navEdge.BackColor = p.Border;
            nav.BackColor = p.Surface;
            nav.ForeColor = p.Text;
            nav.AccessibleName = L.T("nav.label");

            fillingNav = true;
            nav.BeginUpdate();
            nav.Items.Clear();
            for (int i = 0; i < PageKeys.Length; i++) nav.Items.Add(L.T("nav." + PageKeys[i]));
            nav.SelectedIndex = Math.Min(PageKeys.Length - 1, selected);
            nav.EndUpdate();
            fillingNav = false;
            ShowPage(nav.SelectedIndex);
        }

        // key == null drops every cached page.
        private void DropPage(string key)
        {
            var doomed = new List<string>();
            foreach (string k in pages.Keys) if (key == null || k == key) doomed.Add(k);
            for (int i = 0; i < doomed.Count; i++)
            {
                ScrollPage page = pages[doomed[i]];
                pages.Remove(doomed[i]);
                saveButtons.Remove(doomed[i]);
                reloadButtons.Remove(doomed[i]);
                content.Controls.Remove(page);
                page.Dispose();
            }
        }

        private void ShowPage(int index)
        {
            if (index < 0 || index >= PageKeys.Length) return;
            string key = PageKeys[index];
            ScrollPage page;
            if (!pages.TryGetValue(key, out page))
            {
                var builder = new PageBuilder();
                builder.Title(L.T("nav." + key));
                buildingKey = key;
                Render(key, builder);
                buildingKey = null;
                page = builder.Page;
                pages[key] = page;
            }
            content.SuspendLayout();
            content.Controls.Clear();
            content.Controls.Add(page);
            content.ResumeLayout();
        }

        private string CurrentKey
        {
            get { return nav.SelectedIndex >= 0 && nav.SelectedIndex < PageKeys.Length ? PageKeys[nav.SelectedIndex] : null; }
        }

        // Ctrl+1..7 open a section, F6 moves between the section list and the page, Ctrl+S saves the current page.
        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            if ((keyData & Keys.Modifiers) == Keys.Control)
            {
                int n = (int)(keyData & Keys.KeyCode) - (int)Keys.D1;
                if (n >= 0 && n < PageKeys.Length) { nav.SelectedIndex = n; return true; }
                if ((keyData & Keys.KeyCode) == Keys.S)
                {
                    Button save;
                    string key = CurrentKey;
                    if (key != null && saveButtons.TryGetValue(key, out save) && save.Enabled) save.PerformClick();
                    return true;
                }
            }
            if (keyData == Keys.F6)
            {
                ScrollPage page;
                string key = CurrentKey;
                if (nav.Focused && key != null && pages.TryGetValue(key, out page)) page.Focus();
                else nav.Focus();
                return true;
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        // ---- pages ----

        private void Render(string key, PageBuilder p)
        {
            switch (key)
            {
                case "overview": RenderOverview(p); break;
                case "onboarding": RenderOnboarding(p); break;
                case "telegram": RenderTelegram(p); break;
                case "codex": RenderCodex(p); break;
                case "integrations": RenderIntegrations(p); break;
                case "delivery": RenderDelivery(p); break;
                case "settings": RenderSettings(p); break;
            }
        }

        private void RenderOverview(PageBuilder p)
        {
            p.Lead(L.T("diag.overview.lead"));
            p.Section(L.T("overview.file"));
            p.BeginCard();
            p.KeyValue(L.T("overview.file.state"), L.T("file." + loadStatus.ToString().ToLowerInvariant()));
            p.EndCard();
            RenderDiagnostics(p);
        }

        private void RenderOnboarding(PageBuilder p)
        {
            p.Lead(L.T("onboarding.lead"));
            p.Section(L.T("onboarding.step2"));
            p.Body(L.T("onboarding.stored"));
            SaveAction(p, delegate(HubSettings s) { s.OnboardingCompleted = true; });
        }

        private void RenderTelegram(PageBuilder p)
        {
            p.Lead(L.T("telegram.lead"));
            var on = p.Check(L.T("field.enableCfg"), settings.TelegramEnabled);
            var route = Ui.MakeTextBox(420, 100); route.Text = settings.TelegramRouteKey;
            p.Field(L.T("field.routeKey"), L.T("field.routeKey.hint"), route);
            var token = Ui.MakeTextBox(420, 48); token.Text = settings.TelegramTokenRef;
            p.Field(L.T("field.tokenRef"), L.T("field.tokenRef.hint"), token);
            SaveAction(p, delegate(HubSettings s) { s.TelegramEnabled = on.Checked; s.TelegramRouteKey = route.Text.Trim(); s.TelegramTokenRef = token.Text.Trim(); });
            RouteAction(p);
        }

        private void RenderCodex(PageBuilder p)
        {
            p.Lead(L.T("codex.lead"));
            var on = p.Check(L.T("field.enableCfg"), settings.CodexEnabled);
            var route = Ui.MakeTextBox(420, 100); route.Text = settings.CodexRouteKey;
            p.Field(L.T("field.routeKey"), L.T("field.routeKey.hint"), route);
            var path = Ui.MakeTextBox(420, 255); path.Text = settings.CodexHomePath;
            p.Field(L.T("field.homePath"), L.T("field.homePath.hint"), path);
            SaveAction(p, delegate(HubSettings s) { s.CodexEnabled = on.Checked; s.CodexRouteKey = route.Text.Trim(); s.CodexHomePath = path.Text.Trim(); });
            RouteAction(p);
        }

        // Opens the local bridge-route.json editor. It works from the settings as last saved, never from unsaved edits.
        private void RouteAction(PageBuilder p)
        {
            p.Section(L.T("route.section"));
            p.Small(L.T("route.entry"));
            var open = Ui.MakeButton(L.T("route.open"), false);
            open.Click += delegate {
                using (var dialog = new BridgeRouteDialog(store.DirectoryPath, settings)) dialog.ShowDialog(this);
            };
            p.Row(Theme.S(8), open);
            CatalogAction(p);
        }

        // Opens the local route-catalog.json editor: named routes, several threads for one chat and user.
        private void CatalogAction(PageBuilder p)
        {
            p.Section(L.T("catalog.section"));
            p.Small(L.T("catalog.entry"));
            var open = Ui.MakeButton(L.T("catalog.open"), false);
            open.Click += delegate {
                using (var dialog = new RouteCatalogDialog(store.DirectoryPath)) dialog.ShowDialog(this);
            };
            p.Row(Theme.S(8), open);
        }

        private void RenderIntegrations(PageBuilder p)
        {
            p.Section("Sub2API");
            p.Body(TextFor("Choose an SSH profile. The tunnel only starts when you connect explicitly.", "Выберите SSH-профиль. Туннель запускается только по вашей команде."));
            var tunnel = Ui.MakeButton(TextFor("SSH profile and tunnel", "SSH-профиль и туннель"), true);
            tunnel.Click += delegate {
                if (gateway == null || gateway.IsDisposed) gateway = new Sub2ApiDialog(store.DirectoryPath, L.Lang == "ru");
                if (!gateway.Visible) gateway.Show(this);
                gateway.Activate();
            };
            p.Row(Theme.S(12), tunnel);
            // Opens the local automation.json editor. Saved choices only; nothing is started from it.
            p.Section(L.T("auto.section"));
            p.Body(L.T("auto.entry"));
            var automation = Ui.MakeButton(L.T("auto.open"), false);
            automation.Click += delegate {
                using (var dialog = new AutomationDialog(store.DirectoryPath)) dialog.ShowDialog(this);
            };
            var catalog = Ui.MakeButton(L.T("catalog.open"), false);
            catalog.Click += delegate {
                using (var dialog = new RouteCatalogDialog(store.DirectoryPath)) dialog.ShowDialog(this);
            };
            p.Row(Theme.S(12), automation, catalog);
            p.Section("GitHub");
            p.Body(TextFor("The repository check is available in the adapter. Connection settings are pending in this window.", "Проверка репозитория есть в адаптере. Настройки подключения в этом окне ещё не подключены."));
        }

        private void RenderDelivery(PageBuilder p)
        {
            p.Lead(L.T("diag.delivery.lead"));
            RenderDiagnostics(p);
            p.Notice(L.T("diag.sourceVsDelivery"), "info");
            p.Small(L.T("diag.noQueue"));
            p.Section(L.T("delivery.config"));
            // Unsaved choices survive a diagnostics reload of this page.
            deliveryOn = p.Check(L.T("field.enableCfg"), keepDeliveryOn ?? settings.DeliveryEnabled);
            deliveryNotify = p.Check(L.T("delivery.notify"), keepDeliveryNotify ?? settings.DeliveryNotifyOnErrors);
            keepDeliveryOn = null;
            keepDeliveryNotify = null;
            CheckBox on = deliveryOn, notify = deliveryNotify;
            SaveAction(p, delegate(HubSettings s) { s.DeliveryEnabled = on.Checked; s.DeliveryNotifyOnErrors = notify.Checked; });
        }

        private void RenderSettings(PageBuilder p)
        {
            p.Lead(L.T("settings.lead"));
            var languages = Ui.MakeCombo(220, "English", "Русский");
            languages.SelectedIndex = settings.Language == "ru" ? 1 : 0;
            p.Field(L.T("settings.language"), "", languages);
            var themes = Ui.MakeCombo(220, L.T("theme.system"), L.T("theme.light"), L.T("theme.dark"));
            themes.SelectedIndex = settings.Theme == "light" ? 1 : settings.Theme == "dark" ? 2 : 0;
            p.Field(L.T("settings.theme"), "", themes);
            var keep = p.Check(L.T("settings.tray"), settings.CloseToTray);
            SaveAction(p, delegate(HubSettings s) {
                s.Language = languages.SelectedIndex == 1 ? "ru" : "en";
                s.Theme = themes.SelectedIndex == 1 ? "light" : themes.SelectedIndex == 2 ? "dark" : "system";
                s.CloseToTray = keep.Checked;
            });
            p.Section(L.T("settings.keys"));
            p.Small(L.T("settings.keys.text"));
        }

        private void SaveAction(PageBuilder p, Action<HubSettings> update)
        {
            var button = Ui.MakeButton(L.T("action.save"), true);
            button.Enabled = loadStatus == LoadStatus.Ok || loadStatus == LoadStatus.Missing;
            button.Click += delegate {
                HubSettings next = settings.Clone();
                update(next);
                string error = store.Save(next);
                if (error != null) { MessageBox.Show(this, L.T(error), Text); return; }
                settings = next;
                loadStatus = LoadStatus.Ok;
                L.Lang = settings.Language;
                Theme.Apply(settings.Theme);
                DrawPages();
            };
            if (buildingKey != null) saveButtons[buildingKey] = button;
            p.Row(Theme.S(8), button);
        }

        // ---- local diagnostics ----

        private ConnectorReport ReadDiagnostics()
        {
            reportReadAt = DateTime.Now;
            return ConnectorReport.Read(store.DirectoryPath, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        }

        private void ReloadDiagnostics()
        {
            string key = CurrentKey;
            if (deliveryOn != null && !deliveryOn.IsDisposed && pages.ContainsKey("delivery"))
            {
                keepDeliveryOn = deliveryOn.Checked;
                keepDeliveryNotify = deliveryNotify.Checked;
            }
            diag = ReadDiagnostics();
            // Only the two pages that show the report are rebuilt; edits on other pages are left alone.
            DropPage("overview");
            DropPage("delivery");
            ShowPage(nav.SelectedIndex);
            Button again;
            if (key != null && reloadButtons.TryGetValue(key, out again)) again.Focus();
        }

        private void RenderDiagnostics(PageBuilder p)
        {
            ConnectorReport report = diag;
            p.Section(L.T("diag.title"));
            p.Small(L.T("diag.note"));
            if (report.File == "absent") p.Notice(L.T("diag.none"), "info");
            else if (report.File == "invalid") p.Notice(L.T("diag.unavailable"), "warn");
            else
            {
                p.BeginCard();
                string kind = report.State == "online" ? "info"
                    : report.State == "offline" || report.State == "stale" ? "warn" : "neutral";
                p.KeyPill(L.T("diag.state"), L.T("diag.state." + report.State), kind);
                p.KeyValue(L.T("diag.observation"), LocalTime(report.TimeMs));
                if (report.State != "stale")
                {
                    p.KeyValue(L.T("diag.configured"), Count(report.Configured));
                    p.KeyValue(L.T("diag.source"), Count(report.Present));
                    string error = report.SourceStatus > 0 ? L.F("diag.http", report.SourceStatus) : L.T("diag.notReported");
                    p.KeyValue(L.T("diag.sourceError"), error);
                    if (report.SourceStatus > 0) p.KeyValue(L.T("diag.sourceAt"), LocalTime(report.SourceAtMs));
                }
                p.EndCard();
            }
            Label stamp = p.Small(L.F("diag.checked", reportReadAt.ToString("T", L.Culture)));
            var reload = Ui.MakeButton(L.T("diag.reload"), false);
            reload.AccessibleDescription = stamp.Text;
            reload.Click += delegate { ReloadDiagnostics(); };
            if (buildingKey != null) reloadButtons[buildingKey] = reload;
            p.Row(Theme.S(Theme.Pad), reload);
        }

        private static string Count(int value)
        {
            return value < 0 ? L.T("diag.notReported") : value.ToString(L.Culture);
        }

        private static string LocalTime(long milliseconds)
        {
            return milliseconds <= 0 ? L.T("diag.notReported")
                : DateTimeOffset.FromUnixTimeMilliseconds(milliseconds).ToLocalTime().ToString("g", L.Culture);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!exiting && settings.CloseToTray && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true; Hide(); tray.Visible = true;
            }
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                ContextMenuStrip menu = tray.ContextMenuStrip;
                tray.Dispose();
                if (menu != null) menu.Dispose();
                if (gateway != null) gateway.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
