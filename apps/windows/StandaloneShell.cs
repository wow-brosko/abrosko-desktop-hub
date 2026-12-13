namespace ABrosko.DesktopHub
{
    using System;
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
        private readonly SettingsStore store = new SettingsStore();
        private readonly TabControl tabs = new TabControl();
        private HubSettings settings;
        private LoadStatus loadStatus;
        private Sub2ApiDialog gateway;
        private readonly NotifyIcon tray = new NotifyIcon();
        private bool exiting;

        public StandaloneShell()
        {
            var result = store.Load();
            settings = result.Settings;
            loadStatus = result.Status;
            L.Lang = settings.Language;
            Theme.Apply(settings.Theme);
            Text = L.T("app.title");
            Font = Theme.GetFont(Theme.FsSmall, false);
            MinimumSize = new Size(800, 570);
            ClientSize = new Size(1000, 680);
            StartPosition = FormStartPosition.CenterScreen;
            tabs.Dock = DockStyle.Fill;
            tabs.AccessibleName = L.T("nav.label");
            Controls.Add(tabs);
            tray.Icon = SystemIcons.Application;
            tray.Text = Text;
            tray.Visible = false;
            var menu = new ContextMenuStrip();
            menu.Items.Add(L.T("tray.open"), null, delegate { Reveal(); });
            menu.Items.Add(L.T("tray.exit"), null, delegate { exiting = true; Close(); });
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { Reveal(); };
            DrawPages();
        }

        private string TextFor(string en, string ru) { return L.Lang == "ru" ? ru : en; }
        private void Reveal() { Show(); WindowState = FormWindowState.Normal; Activate(); }

        private void DrawPages()
        {
            int selected = Math.Max(0, tabs.SelectedIndex);
            while (tabs.TabPages.Count > 0) tabs.TabPages[0].Dispose();
            Page("overview", delegate(PageBuilder p) {
                p.Body(L.T("overview.lead"));
                p.BeginCard();
                p.KeyValue(L.T("overview.file.state"), L.T("file." + loadStatus.ToString().ToLowerInvariant()));
                p.KeyValue(L.T("col.runtime"), L.T("state.runtimeUnknown"));
                p.EndCard();
            });
            Page("onboarding", delegate(PageBuilder p) {
                p.Lead(L.T("onboarding.lead"));
                p.Section(L.T("onboarding.step2"));
                p.Body(L.T("onboarding.stored"));
                SaveAction(p, delegate(HubSettings s) { s.OnboardingCompleted = true; });
            });
            Page("telegram", delegate(PageBuilder p) {
                p.Lead(L.T("telegram.lead"));
                var on = p.Check(L.T("field.enableCfg"), settings.TelegramEnabled);
                var route = Ui.MakeTextBox(420, 100); route.Text = settings.TelegramRouteKey;
                p.Field(L.T("field.routeKey"), L.T("field.routeKey.hint"), route);
                var token = Ui.MakeTextBox(420, 48); token.Text = settings.TelegramTokenRef;
                p.Field(L.T("field.tokenRef"), L.T("field.tokenRef.hint"), token);
                SaveAction(p, delegate(HubSettings s) { s.TelegramEnabled = on.Checked; s.TelegramRouteKey = route.Text.Trim(); s.TelegramTokenRef = token.Text.Trim(); });
            });
            Page("codex", delegate(PageBuilder p) {
                p.Lead(L.T("codex.lead"));
                var on = p.Check(L.T("field.enableCfg"), settings.CodexEnabled);
                var route = Ui.MakeTextBox(420, 100); route.Text = settings.CodexRouteKey;
                p.Field(L.T("field.routeKey"), L.T("field.routeKey.hint"), route);
                var path = Ui.MakeTextBox(420, 255); path.Text = settings.CodexHomePath;
                p.Field(L.T("field.homePath"), L.T("field.homePath.hint"), path);
                SaveAction(p, delegate(HubSettings s) { s.CodexEnabled = on.Checked; s.CodexRouteKey = route.Text.Trim(); s.CodexHomePath = path.Text.Trim(); });
            });
            Page("integrations", delegate(PageBuilder p) {
                p.Section("Sub2API");
                p.Body(TextFor("Choose an SSH profile. The tunnel only starts when you connect explicitly.", "Выберите SSH-профиль. Туннель запускается только по вашей команде."));
                var tunnel = Ui.MakeButton(TextFor("SSH profile and tunnel", "SSH-профиль и туннель"), true);
                tunnel.Click += delegate {
                    if (gateway == null || gateway.IsDisposed) gateway = new Sub2ApiDialog(store.DirectoryPath, L.Lang == "ru");
                    if (!gateway.Visible) gateway.Show(this);
                    gateway.Activate();
                };
                p.Row(Theme.S(12), tunnel);
                p.Section("GitHub");
                p.Body(TextFor("The repository check is available in the adapter. Connection settings are pending in this window.", "Проверка репозитория есть в адаптере. Настройки подключения в этом окне ещё не подключены."));
            });
            Page("delivery", delegate(PageBuilder p) {
                p.Lead(L.T("delivery.lead"));
                p.Notice(L.T("delivery.unknown"), "neutral");
                var on = p.Check(L.T("field.enableCfg"), settings.DeliveryEnabled);
                var notify = p.Check(L.T("delivery.notify"), settings.DeliveryNotifyOnErrors);
                SaveAction(p, delegate(HubSettings s) { s.DeliveryEnabled = on.Checked; s.DeliveryNotifyOnErrors = notify.Checked; });
            });
            Page("settings", delegate(PageBuilder p) {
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
            });
            tabs.SelectedIndex = Math.Min(tabs.TabPages.Count - 1, selected);
        }

        private void Page(string key, Action<PageBuilder> render)
        {
            var tab = new TabPage(L.T("nav." + key));
            var builder = new PageBuilder();
            builder.Title(tab.Text);
            render(builder);
            tab.Controls.Add(builder.Page);
            tabs.TabPages.Add(tab);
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
            p.Row(Theme.S(8), button);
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
            if (disposing) { tray.Dispose(); if (gateway != null) gateway.Dispose(); }
            base.Dispose(disposing);
        }
    }
}
