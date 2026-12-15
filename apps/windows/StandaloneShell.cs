namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
    using System.Drawing;
    using System.IO;
    using System.Threading;
    using System.Windows.Forms;

    internal static class StandaloneEntryPoint
    {
        [STAThread]
        public static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var instance = new SingleInstance(SingleInstance.UserScopedName()))
            {
                if (!instance.IsFirst)
                {
                    // The running window is asked to come forward; a message is shown only if it cannot be reached.
                    if (!instance.Signal())
                    {
                        L.Lang = HubSettings.CreateDefaults().Language;
                        MessageBox.Show(L.T("app.running"), L.T("app.title"), MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return;
                }
                var shell = new StandaloneShell();
                // Create the UI handle on this thread before registering the wake-up callback.
                var handle = shell.Handle;
                instance.Listen(shell.RevealFromAnotherInstance);
                Application.Run(shell);
            }
        }
    }

    // One interactive window per user and sign-in session. Named kernel objects in the session-local namespace:
    // no files, no network, nothing is started. A later launch signals the first one and exits.
    internal sealed class SingleInstance : IDisposable
    {
        private readonly Mutex mutex;
        private readonly EventWaitHandle wake;
        private RegisteredWaitHandle wait;
        public readonly bool IsFirst = true;

        public SingleInstance(string name)
        {
            try
            {
                bool created;
                mutex = new Mutex(false, "Local\\" + name, out created);
                IsFirst = created;
            }
            catch (UnauthorizedAccessException)
            {
                // The name is taken by a process this one may not open (for example an elevated instance).
                IsFirst = false;
            }
            catch (Exception)
            {
                // An uncertain ownership result cannot authorize a second tray.
                IsFirst = false;
            }
            try
            {
                wake = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\" + name + ".show");
            }
            catch (Exception)
            {
                wake = null;
            }
        }

        public static string UserScopedName()
        {
            string identity;
            using (var windowsUser = System.Security.Principal.WindowsIdentity.GetCurrent())
                identity = windowsUser.User == null ? Environment.UserName : windowsUser.User.Value;
            char[] user = identity.ToCharArray();
            for (int i = 0; i < user.Length; i++) if (!char.IsLetterOrDigit(user[i])) user[i] = '_';
            string tail = new string(user);
            return "ABrosko.DesktopHub.Shell." + (tail.Length > 100 ? tail.Substring(0, 100) : tail);
        }

        // onSignal runs on a thread-pool thread each time another launch asks this one to show itself.
        public void Listen(Action onSignal)
        {
            if (wake == null || wait != null) return;
            wait = ThreadPool.RegisterWaitForSingleObject(wake,
                delegate(object state, bool timedOut) { if (!timedOut) onSignal(); }, null, Timeout.Infinite, false);
        }

        public bool Signal()
        {
            try
            {
                return wake != null && wake.Set();
            }
            catch (Exception)
            {
                return false;
            }
        }

        public void Dispose()
        {
            if (wait != null) { wait.Unregister(null); wait = null; }
            if (wake != null) wake.Close();
            if (mutex != null) mutex.Close();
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
        // Save handlers of the pages where saving is allowed; the buttons call the same delegates.
        private readonly Dictionary<string, Action> saveActions = new Dictionary<string, Action>();
        private HubSettings settings;
        private LoadStatus loadStatus;
        private string loadError;
        private int dropped;
        // Outcome of the last reload or set-aside, shown under the settings file card until the next save.
        private string fileNote;
        private ConnectorReport diag;
        private DateTime reportReadAt;
        private Sub2ApiDialog gateway;
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly ToolStripMenuItem trayOpen = new ToolStripMenuItem();
        private readonly ToolStripMenuItem traySettings = new ToolStripMenuItem();
        private readonly ToolStripMenuItem trayExit = new ToolStripMenuItem();
        private CheckBox deliveryOn, deliveryNotify;
        private ComboBox onboardingLanguage;
        private bool? keepDeliveryOn, keepDeliveryNotify;
        private string buildingKey;
        private bool fillingNav;
        private bool exiting;
        private bool shownOnce;
        private bool ballooned;

        public StandaloneShell() : this(new SettingsStore())
        {
        }

        internal StandaloneShell(SettingsStore store)
        {
            this.store = store;
            ApplyLoad(store.Load());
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
            traySettings.Click += delegate { Reveal(); Open("settings"); };
            trayExit.Click += delegate { exiting = true; Close(); };
            menu.Items.Add(trayOpen);
            menu.Items.Add(traySettings);
            menu.Items.Add(trayExit);
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { Reveal(); };

            diag = ReadDiagnostics();
            // A first run, with no settings file yet, starts on the getting-started page.
            DrawPages(loadStatus == LoadStatus.Missing ? Array.IndexOf(PageKeys, "onboarding") : 0);
        }

        private string TextFor(string en, string ru) { return L.Lang == "ru" ? ru : en; }

        private bool Blocked
        {
            get { return loadStatus == LoadStatus.Invalid || loadStatus == LoadStatus.Unreadable; }
        }

        internal bool TrayShown { get { return tray.Visible; } }

        private void ApplyLoad(LoadResult result)
        {
            settings = result.Settings;
            loadStatus = result.Status;
            loadError = result.ErrorKey;
            dropped = result.Dropped;
            L.Lang = settings.Language;
            Theme.Apply(settings.Theme);
        }

        private void Reveal()
        {
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            SyncTray();
        }

        // Called from a thread-pool thread when the application is launched again.
        internal void RevealFromAnotherInstance()
        {
            try
            {
                if (IsDisposed || !IsHandleCreated) return;
                BeginInvoke((MethodInvoker)delegate {
                    Reveal();
                    // Windows may withhold focus from a window the user did not just act on; this still raises it.
                    bool top = TopMost;
                    TopMost = true;
                    TopMost = top;
                });
            }
            catch (InvalidOperationException)
            {
            }
        }

        // The icon exists while the window is hidden, or while closing is set to keep the hub running.
        // Nothing is shown before the window itself has been shown once.
        private void SyncTray()
        {
            tray.Visible = shownOnce && (settings.CloseToTray || !Visible);
        }

        internal void Open(string key)
        {
            int index = Array.IndexOf(PageKeys, key);
            if (index < 0) return;
            nav.SelectedIndex = index;
            // Also when the section was already selected: the page is taken from the cache.
            ShowPage(index);
        }

        private Button OpenSettingsButton()
        {
            var open = Ui.MakeButton(L.T("action.openSettings"), false);
            open.Click += delegate { Open("settings"); };
            return open;
        }

        private void FocusPage()
        {
            ScrollPage page;
            string key = CurrentKey;
            if (key != null && pages.TryGetValue(key, out page)) page.Focus();
        }

        // ---- navigation and page cache ----

        // Rebuilds everything that depends on language, theme or saved settings. Pages are built on first visit.
        private void DrawPages()
        {
            DrawPages(Math.Max(0, nav.SelectedIndex));
        }

        private void DrawPages(int selected)
        {
            keepDeliveryOn = null;
            keepDeliveryNotify = null;
            DropPage(null);

            Palette p = Theme.P;
            Text = L.T("app.title");
            tray.Text = Text;
            trayOpen.Text = L.T("tray.open");
            traySettings.Text = L.T("tray.settings");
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
            SyncTray();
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
                saveActions.Remove(doomed[i]);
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
            if (loadStatus == LoadStatus.Missing) p.Notice(L.T("notice.missing"), "info");
            else if (Blocked) p.Notice(L.T("notice.resolve"), "warn");
            else if (dropped > 0) p.Notice(L.F("notice.dropped", dropped), "warn");
            FileCard(p);
            if (Blocked) p.Row(Theme.S(Theme.Gap), OpenSettingsButton());
            RenderDiagnostics(p);
        }

        // State of settings.json and, when it cannot be used, the reason reported by the store.
        private void FileCard(PageBuilder p)
        {
            p.BeginCard();
            p.KeyValue(L.T("overview.file.state"), L.T("file." + loadStatus.ToString().ToLowerInvariant()));
            if (Blocked) p.KeyValue(L.T("overview.file.reason"), L.T(loadError ?? "err.read"));
            p.EndCard();
        }

        // All three steps live on this one page: language, what is stored, creating the file.
        private void RenderOnboarding(PageBuilder p)
        {
            p.Lead(L.T("onboarding.lead"));

            p.Section(L.T("onboarding.step1"));
            var languages = Ui.MakeCombo(220, L.T("lang.en"), L.T("lang.ru"));
            languages.SelectedIndex = settings.Language == "ru" ? 1 : 0;
            languages.SelectionChangeCommitted += delegate {
                string language = languages.SelectedIndex == 1 ? "ru" : "en";
                // Deferred: the page that owns this list is rebuilt by the change.
                if (IsHandleCreated) BeginInvoke((MethodInvoker)delegate { PreviewLanguage(language); });
                else PreviewLanguage(language);
            };
            onboardingLanguage = languages;
            p.Field(L.T("settings.language"), L.T("onboarding.lang.note"), languages);

            p.Section(L.T("onboarding.step2"));
            p.Body(L.T("onboarding.stored"));

            p.Section(L.T("onboarding.step3"));
            Action<HubSettings> complete = delegate(HubSettings s) { s.OnboardingCompleted = true; };
            if (Blocked)
            {
                p.Notice(L.T("notice.resolve"), "warn");
                p.Row(Theme.S(8), OpenSettingsButton());
            }
            else if (loadStatus == LoadStatus.Missing)
            {
                p.Small(L.T("onboarding.create.note"));
                SaveAction(p, "action.create", complete);
            }
            else if (!settings.OnboardingCompleted)
            {
                p.Small(L.T("onboarding.finish.note"));
                SaveAction(p, "action.finish", complete);
            }
            else
            {
                p.Notice(L.T("onboarding.done"), "info");
            }
            p.Small(L.T("onboarding.next"));
        }

        // Shows the window in the chosen language without writing anything; the next save stores it.
        private void PreviewLanguage(string language)
        {
            if (IsDisposed || language == settings.Language) return;
            settings = settings.Clone();
            settings.Language = language;
            L.Lang = language;
            DrawPages();
            if (CurrentKey == "onboarding" && onboardingLanguage != null && !onboardingLanguage.IsDisposed) onboardingLanguage.Focus();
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
            p.Section(L.T("github.section"));
            p.Body(L.T("github.text"));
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
            // A file that cannot be used comes first: the reason and the two ways out.
            if (Blocked) RenderSettingsFile(p);
            var languages = Ui.MakeCombo(220, L.T("lang.en"), L.T("lang.ru"));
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
            if (!Blocked) RenderSettingsFile(p);
            p.Section(L.T("settings.updates"));
            p.Small(L.T("settings.updates.text"));
            p.Section(L.T("settings.keys"));
            p.Small(L.T("settings.keys.text"));
        }

        // State, reason and location of settings.json, with reload always and set-aside when the file is unusable.
        private void RenderSettingsFile(PageBuilder p)
        {
            p.Section(L.T("overview.file"));
            if (Blocked) p.Notice(L.T("settings.file.blocked"), "warn");
            else if (dropped > 0) p.Notice(L.F("notice.dropped", dropped), "warn");
            FileCard(p);
            p.Small(store.FilePath);
            var reload = Ui.MakeButton(L.T("action.reload"), false);
            reload.Click += delegate {
                if (MessageBox.Show(this, L.T("reload.confirm"), Text, MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes)
                    ReloadSettings();
            };
            if (Blocked)
            {
                var aside = Ui.MakeButton(L.T("action.setAside"), false);
                aside.Click += delegate {
                    DialogResult answer = MessageBox.Show(this, L.T("setAside.confirm"), Text,
                        MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                    if (answer == DialogResult.Yes) SetAsideSettings();
                };
                p.Row(Theme.S(8), reload, aside);
            }
            else p.Row(Theme.S(8), reload);
            if (fileNote != null) p.Small(fileNote);
        }

        // Reads settings.json again. Unsaved edits in the window are replaced by what is on disk.
        internal void ReloadSettings()
        {
            ApplyLoad(store.Load());
            fileNote = L.T("reload.done");
            DrawPages();
            FocusPage();
        }

        // Renames the unusable file next to itself; it is never deleted. A new file appears only on the next save.
        internal void SetAsideSettings()
        {
            string moved = store.SetAside();
            if (moved == null) fileNote = L.T("setAside.fail");
            else
            {
                ApplyLoad(store.Load());
                fileNote = moved.Length == 0 ? L.T("reload.done") : L.F("setAside.done", Path.GetFileName(moved));
            }
            DrawPages();
            FocusPage();
        }

        private void SaveAction(PageBuilder p, Action<HubSettings> update)
        {
            SaveAction(p, "action.save", update);
        }

        private void SaveAction(PageBuilder p, string labelKey, Action<HubSettings> update)
        {
            var button = Ui.MakeButton(L.T(labelKey), true);
            button.Enabled = !Blocked;
            Action save = delegate {
                HubSettings next = settings.Clone();
                update(next);
                string error = store.Save(next);
                if (error != null) { MessageBox.Show(this, L.T(error), Text); return; }
                settings = next;
                loadStatus = LoadStatus.Ok;
                loadError = null;
                dropped = 0;
                fileNote = null;
                L.Lang = settings.Language;
                Theme.Apply(settings.Theme);
                DrawPages();
            };
            button.Click += delegate { save(); };
            if (buildingKey != null)
            {
                saveButtons[buildingKey] = button;
                if (button.Enabled) saveActions[buildingKey] = save;
            }
            p.Row(Theme.S(8), button);
            // A disabled button says why, and where the way out is.
            if (Blocked && buildingKey != "settings") p.Small(L.T("notice.resolve"));
        }

        // Runs the save of the page on screen, as its button would. False when that page cannot save.
        internal bool SaveCurrentPage()
        {
            Action save;
            string key = CurrentKey;
            if (key == null || !saveActions.TryGetValue(key, out save)) return false;
            save();
            return true;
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

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            shownOnce = true;
            SyncTray();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!exiting && settings.CloseToTray && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                SyncTray();
                // Said once per run, so a hidden hub is not mistaken for a closed one.
                if (!ballooned)
                {
                    ballooned = true;
                    tray.ShowBalloonTip(4000, Text, L.T("tray.balloon"), ToolTipIcon.Info);
                }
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
