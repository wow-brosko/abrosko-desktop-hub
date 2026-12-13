// ABrosko Desktop Hub - Sub2API gateway dialog: per-user SSH profile plus explicit connect / open / disconnect.
// Uses the UI-free controller from adapters/sub2api/GatewayTunnel.cs (global namespace). Nothing is read in the
// constructor and nothing is started before the user presses "Connect and open" with a saved, valid profile.
// C# 5 / .NET Framework 4.x; pure ASCII source (Russian text is \u-escaped, the plain text is in the comment beside it).
namespace ABrosko.DesktopHub
{
    using System;
    using System.Drawing;
    using System.IO;
    using System.Windows.Forms;

    internal sealed class Sub2ApiDialog : Form
    {
        private readonly string home;
        private readonly string profilePath;
        private readonly bool ru;
        private readonly TextBox alias;
        private readonly NumericUpDown localPort;
        private readonly NumericUpDown remotePort;
        private readonly Label status;
        private readonly Label message;
        private readonly Button connect;
        private readonly Button openPanel;
        private readonly Button disconnect;
        private readonly Timer timer;
        private GatewayController controller; // created on the first explicit Connect; owned and disposed by this dialog

        // home: SettingsStore.DirectoryPath. russian: settings.Language == "ru".
        public Sub2ApiDialog(string home, bool russian)
        {
            this.home = home;
            profilePath = GatewayProfileStore.PathFor(home);
            ru = russian;
            Palette p = Theme.P;
            int pad = Theme.S(Theme.Pad), gap = Theme.S(Theme.Gap);

            Text = L("Sub2API gateway", "Шлюз Sub2API"); // Shlyuz Sub2API
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = p.Ground;
            ForeColor = p.Text;
            Font = Theme.GetFont(Theme.FsBody, false);

            // Sokhranit / Podklyuchit i otkryt / Otkryt panel / Otklyuchit
            Button save = Ui.MakeButton(L("Save", "Сохранить"), false);
            connect = Ui.MakeButton(L("Connect and open",
                "Подключить и открыть"), true);
            openPanel = Ui.MakeButton(L("Open panel", "Открыть панель"), false);
            disconnect = Ui.MakeButton(L("Disconnect", "Отключить"), false);
            int width = Math.Max(Theme.S(420), connect.Width + openPanel.Width + disconnect.Width + 2 * gap);

            int y = pad;
            // SSH-profil (Host iz ssh config)
            y = AddLabel(L("SSH host alias (Host in your ssh config)",
                "SSH-профиль (Host из ssh config)"), pad, y, width);
            alias = Ui.MakeTextBox(width, 63);
            alias.Location = new Point(pad, y);
            Controls.Add(alias);
            y = alias.Bottom + gap;

            // Port defaults come from GatewayConfig, ranges from GatewayProfileStore; nothing is hardcoded here.
            GatewayConfig defaults = new GatewayConfig();
            int half = (width - gap) / 2;
            // Lokalnyy port / Udalennyy port
            AddLabel(L("Local port", "Локальный порт"), pad, y, half);
            y = AddLabel(L("Remote port", "Удаленный порт"), pad + half + gap, y, half);
            localPort = Ui.MakeNumber(GatewayProfileStore.LocalPortMin, GatewayProfileStore.LocalPortMax, defaults.LocalPort);
            remotePort = Ui.MakeNumber(GatewayProfileStore.RemotePortMin, GatewayProfileStore.RemotePortMax, defaults.RemotePort);
            localPort.Location = new Point(pad, y);
            remotePort.Location = new Point(pad + half + gap, y);
            Controls.Add(localPort);
            Controls.Add(remotePort);
            y = localPort.Bottom + gap;

            save.Location = new Point(pad, y);
            save.Click += delegate { SaveProfile(); };
            Controls.Add(save);
            y = save.Bottom + gap;

            message = MakeLabel("", pad, y, width, Theme.S(40), Theme.FsSmall, false);
            message.ForeColor = p.Muted;
            y = message.Bottom + gap;

            status = MakeLabel("", pad, y, width, Theme.S(24), Theme.FsBody, true);
            y = status.Bottom + gap;

            connect.Location = new Point(pad, y);
            openPanel.Location = new Point(connect.Right + gap, y);
            disconnect.Location = new Point(openPanel.Right + gap, y);
            connect.Click += delegate { ConnectGateway(); };
            openPanel.Click += delegate { if (controller != null) controller.OpenPanel(); };
            disconnect.Click += delegate { if (controller != null) controller.Disconnect(); RefreshStatus(); };
            Controls.Add(connect);
            Controls.Add(openPanel);
            Controls.Add(disconnect);

            ClientSize = new Size(width + 2 * pad, connect.Bottom + pad);

            timer = new Timer();
            timer.Interval = 500;
            timer.Tick += delegate { RefreshStatus(); };
            RefreshStatus();
        }

        // The profile file is read only when the dialog is actually shown.
        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            GatewayConfig config = GatewayProfileStore.Load(profilePath);
            alias.Text = config.Profile == null ? "" : config.Profile;
            localPort.Value = config.LocalPort;
            remotePort.Value = config.RemotePort;
            if (config.Fault != null && config.Fault != "unconfigured")
                // Fayl profilya neveren; sokhranenie zamenit ego.
                Say(L("The current profile file is invalid; saving replaces it.",
                    "Файл профиля неверен; " +
                    "сохранение заменит его."), true);
            timer.Start();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Stop();
                timer.Dispose();
                if (controller != null) { controller.Dispose(); controller = null; } // ends only the tunnel this dialog started
            }
            base.Dispose(disposing);
        }

        private string L(string en, string russian)
        {
            return ru ? russian : en;
        }

        private int AddLabel(string text, int x, int y, int width)
        {
            Label l = MakeLabel(text, x, y, width, Theme.S(20), Theme.FsSmall, false);
            l.ForeColor = Theme.P.Muted;
            return l.Bottom + Theme.S(4);
        }

        private Label MakeLabel(string text, int x, int y, int width, int height, float px, bool strong)
        {
            Label l = new Label();
            l.AutoSize = false;
            l.UseMnemonic = false;
            l.Text = text;
            l.Font = Theme.GetFont(px, strong);
            l.ForeColor = Theme.P.Text;
            l.BackColor = Theme.P.Ground;
            l.SetBounds(x, y, width, height);
            Controls.Add(l);
            return l;
        }

        private void Say(string text, bool problem)
        {
            message.ForeColor = problem ? Theme.P.Negative : Theme.P.Muted;
            message.Text = text;
        }

        private bool SaveProfile()
        {
            string name = alias.Text.Trim();
            if (!GatewayProfileStore.IsValidAlias(name))
            {
                // Nevernoe imya SSH-profilya
                Say(L("Enter a valid SSH host alias",
                    "Неверное имя SSH-профиля") + " (A-Z, 0-9, . _ -).", true);
                alias.Focus();
                return false;
            }
            bool saved;
            try
            {
                Directory.CreateDirectory(home);
                saved = GatewayProfileStore.Save(profilePath, name, (int)localPort.Value, (int)remotePort.Value); // validated, atomic
            }
            catch (Exception) { saved = false; }
            if (!saved)
            {
                // Ne udalos sokhranit profil.
                Say(L("Could not save the profile. Nothing was changed.",
                    "Не удалось сохранить профиль."), true);
                return false;
            }
            alias.Text = name;
            // Profil sokhranen.
            Say(L("Profile saved. It applies on the next connection.",
                "Профиль сохранен."), false);
            return true;
        }

        // Only the saved file is ever used by the controller, so the fields must match a valid saved profile.
        private void ConnectGateway()
        {
            GatewayConfig config = GatewayProfileStore.Load(profilePath);
            if (config.Fault != null || config.Profile != alias.Text.Trim() ||
                config.LocalPort != (int)localPort.Value || config.RemotePort != (int)remotePort.Value)
            {
                // Snachala sokhranite profil.
                Say(L("Save a valid profile first.",
                    "Сначала сохраните профиль."), true);
                return;
            }
            if (controller == null)
            {
                GatewayJournal journal;
                controller = GatewayWiring.Create(home, new WindowsGatewaySystem(), out journal);
            }
            Say("", false);
            controller.ConnectAndOpen();
            RefreshStatus();
        }

        private void RefreshStatus()
        {
            GatewayState state = controller == null ? GatewayState.Disconnected : controller.State;
            GatewayFailure failure = controller == null ? GatewayFailure.None : controller.Failure;
            status.Text = StatusText(state, failure);
            status.ForeColor = state == GatewayState.Connected ? Theme.P.Positive
                : state == GatewayState.Failed ? Theme.P.Negative : Theme.P.Muted;
            openPanel.Enabled = state == GatewayState.Connected;
            disconnect.Enabled = state != GatewayState.Disconnected;
        }

        // Fixed text per state/failure code; raw ssh output, host names and paths never reach the UI.
        private string StatusText(GatewayState state, GatewayFailure failure)
        {
            switch (state)
            {
                case GatewayState.Connecting:
                    return failure == GatewayFailure.None
                        ? L("Connecting...", "Подключение...") // Podklyuchenie
                        : L("Restoring the connection...", // Vosstanovlenie svyazi
                            "Восстановление связи...");
                case GatewayState.Connected:
                    return L("Connected", "Подключено"); // Podklyucheno
                case GatewayState.Failed:
                    return L("Error: ", "Ошибка: ") + Reason(failure); // Oshibka
                default:
                    return L("Disconnected", "Отключено"); // Otklyucheno
            }
        }

        private string Reason(GatewayFailure failure)
        {
            const string LocalPortRu = "локальный порт"; // lokalnyy port
            const string NotRu = "не "; // ne
            switch (failure)
            {
                case GatewayFailure.SshMissing: // OpenSSH ne nayden
                    return L("OpenSSH client not found", "OpenSSH " + NotRu + "найден");
                case GatewayFailure.PortBusy: // lokalnyy port zanyat
                    return L("local port is already in use", LocalPortRu + " занят");
                case GatewayFailure.HostKey: // klyuch servera ne podtverzhden
                    return L("server host key is not trusted", "ключ сервера " + NotRu +
                        "подтвержден");
                case GatewayFailure.Authentication: // SSH-klyuch ne prinyat
                    return L("SSH key was not accepted", "SSH-ключ " + NotRu + "принят");
                case GatewayFailure.Network: // server nedostupen
                    return L("server is unreachable", "сервер недоступен");
                case GatewayFailure.ForwardFailed: // ne udalos otkryt lokalnyy port
                    return L("could not open the local port", NotRu + "удалось открыть " + LocalPortRu);
                case GatewayFailure.ForeignListener: // lokalnyy port zanyat drugoy programmoy
                    return L("local port belongs to another program", LocalPortRu + " занят " +
                        "другой программой");
                case GatewayFailure.Config: // profil ne nastroen
                    return L("profile is missing or invalid", "профиль " + NotRu + "настроен");
                case GatewayFailure.NotReady: // Sub2API ne otvechaet
                    return L("Sub2API is not responding", "Sub2API " + NotRu + "отвечает");
                case GatewayFailure.ForeignRedirect: // otvet vedet na chuzhoy adres
                    return L("response redirects to a foreign address", "ответ ведет на " +
                        "чужой адрес");
                case GatewayFailure.Lost: // svyaz poteryana
                    return L("connection lost", "связь потеряна");
                default: // vnutrennyaya oshibka
                    return L("internal error", "внутренняя ошибка");
            }
        }
    }
}
