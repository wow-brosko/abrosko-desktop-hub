// ABrosko Desktop Hub - local bridge-route.json editor for the single Telegram <-> Codex route, plus an offline check.
// Mirrors the route/settings rules of packages/runtime/run.cjs (loadConfig). Offline only: no process is started,
// no network is used, and the bot token is never entered, read or stored here (only the saved reference name is shown).
// The enrollment fence and the state database are never opened or modified; their presence only locks the route identity.
// All user-facing text lives in Strings.cs ("route.*"). C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Globalization;
    using System.IO;
    using System.Text;
    using System.Web.Script.Serialization;
    using System.Windows.Forms;

    internal sealed class BridgeRoute
    {
        public string TelegramRouteKey = "";
        public string CodexRouteKey = "";
        public long ChatId;   // 0 = missing or not a positive safe integer
        public long UserId;
        public string ThreadId = "";
        public string CodexPath = "";
        public string WorkspacePath = "";
        public string CodexHome = "";
    }

    internal enum RouteFileState { Missing, Ok, Incomplete, Unusable }

    internal sealed class RouteLoad
    {
        public RouteFileState State;
        public BridgeRoute Route = new BridgeRoute();
        public Dictionary<string, object> Raw; // parsed file, so fields this version does not know survive a save
        public bool HomeBad;                   // "codexHome" is present but is not an absolute path string
        public string Stamp;                   // null when the file did not exist at load time
    }

    // UI-free file logic. Same limits as run.cjs: schemaVersion 1, 64 KB, plain file (no link), safe-integer ids.
    internal static class BridgeRouteFile
    {
        public const string FileName = "bridge-route.json";
        public const string DatabaseName = "telegram-codex.sqlite";
        public const int MaxBytes = 64 * 1024;
        public const long MaxSafeId = 9007199254740991L;
        public const int MaxThread = 256;
        public const int MaxPath = 1024;

        public static string PathFor(string directory)
        {
            return Path.Combine(directory, FileName);
        }

        // Presence only; the files are never opened. An unreadable folder counts as enrolled (fail closed).
        public static bool IsEnrolled(string directory)
        {
            try
            {
                string db = Path.Combine(directory, DatabaseName);
                return File.Exists(db) || File.Exists(db + ".enrolled");
            }
            catch (Exception)
            {
                return true;
            }
        }

        private static string Stamp(string path)
        {
            try
            {
                FileInfo fi = new FileInfo(path);
                if (!fi.Exists) return Directory.Exists(path) ? "?" : null;
                return fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture) + ":" + fi.Length.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                return "?";
            }
        }

        // Absolute in the sense of run.cjs (path.isAbsolute on Windows).
        public static bool IsAbs(string p)
        {
            if (string.IsNullOrEmpty(p) || p.Length > MaxPath || p.IndexOf('\0') >= 0) return false;
            if (p[0] == '\\' || p[0] == '/') return true;
            return p.Length >= 3 && IsDriveLetter(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/');
        }

        // What this form accepts: a drive-letter path without control or invalid characters (a subset of IsAbs).
        public static bool IsLocalAbs(string p)
        {
            if (!IsAbs(p) || !IsDriveLetter(p[0])) return false;
            if (p.IndexOfAny(Path.GetInvalidPathChars()) >= 0) return false;
            for (int i = 0; i < p.Length; i++)
            {
                if (char.IsControl(p[i])) return false;
            }
            return true;
        }

        private static bool IsDriveLetter(char c)
        {
            return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
        }

        public static bool IsThread(string t)
        {
            return t != null && t.Trim().Length > 0 && t.Length <= MaxThread;
        }

        private static bool SamePath(string a, string b)
        {
            try
            {
                return string.Equals(Path.GetFullPath(a).TrimEnd('\\', '/'), Path.GetFullPath(b).TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            string s = d.TryGetValue(key, out v) ? v as string : null;
            return s == null ? "" : s;
        }

        private static long PosId(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return 0;
            decimal n;
            if (v is int) n = (int)v;
            else if (v is long) n = (long)v;
            else if (v is decimal) n = (decimal)v;
            else if (v is double)
            {
                double x = (double)v;
                if (double.IsNaN(x) || x < 1 || x > MaxSafeId) return 0;
                n = (decimal)x;
            }
            else return 0;
            return n > 0 && n <= MaxSafeId && decimal.Truncate(n) == n ? (long)n : 0;
        }

        private static void Parse(string text, RouteLoad r)
        {
            r.State = RouteFileState.Unusable;
            if (text.Length > 0 && text[0] == (char)0xFEFF) text = text.Substring(1);
            Dictionary<string, object> root;
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = MaxBytes * 2;
                js.RecursionLimit = 16;
                root = js.DeserializeObject(text) as Dictionary<string, object>;
            }
            catch (Exception)
            {
                return;
            }
            if (root == null) return;
            object ver;
            if (!root.TryGetValue("schemaVersion", out ver) || !(ver is int) || (int)ver != 1) return;

            BridgeRoute b = r.Route;
            b.TelegramRouteKey = Str(root, "telegramRouteKey");
            b.CodexRouteKey = Str(root, "codexRouteKey");
            b.ChatId = PosId(root, "chatId");
            b.UserId = PosId(root, "userId");
            b.ThreadId = Str(root, "threadId");
            b.CodexPath = Str(root, "codexPath");
            b.WorkspacePath = Str(root, "workspacePath");
            b.CodexHome = Str(root, "codexHome");
            r.HomeBad = root.ContainsKey("codexHome") && !IsAbs(b.CodexHome);
            r.Raw = root;
            bool ok = SettingsStore.IsRouteKey(b.TelegramRouteKey) && SettingsStore.IsRouteKey(b.CodexRouteKey)
                && b.ChatId > 0 && b.UserId > 0 && IsThread(b.ThreadId)
                && IsAbs(b.CodexPath) && IsAbs(b.WorkspacePath) && !r.HomeBad;
            r.State = ok ? RouteFileState.Ok : RouteFileState.Incomplete;
        }

        public static RouteLoad Load(string directory)
        {
            RouteLoad r = new RouteLoad();
            string path = PathFor(directory);
            r.Stamp = Stamp(path);
            if (r.Stamp == null)
            {
                r.State = RouteFileState.Missing;
                return r;
            }
            r.State = RouteFileState.Unusable;
            string text;
            try
            {
                FileInfo fi = new FileInfo(path);
                if (!fi.Exists || (fi.Attributes & FileAttributes.ReparsePoint) != 0 || fi.Length > MaxBytes) return r;
                byte[] bytes = File.ReadAllBytes(path);
                if (bytes.Length > MaxBytes) return r;
                text = new UTF8Encoding(false, true).GetString(bytes);
            }
            catch (Exception)
            {
                return r;
            }
            Parse(text, r);
            return r;
        }

        // Form-level validation against the saved settings. Returns a resource key, or null when acceptable.
        public static string Validate(BridgeRoute b, HubSettings s)
        {
            if (!SettingsStore.IsRouteKey(b.TelegramRouteKey) || !SettingsStore.IsRouteKey(b.CodexRouteKey)) return "route.err.keys";
            if (b.ChatId <= 0 || b.ChatId > MaxSafeId || b.UserId <= 0 || b.UserId > MaxSafeId) return "route.err.id";
            if (!IsThread(b.ThreadId)) return "route.err.thread";
            for (int i = 0; i < b.ThreadId.Length; i++)
            {
                if (char.IsControl(b.ThreadId[i])) return "route.err.thread";
            }
            if (SettingsStore.LooksSecret(b.ThreadId) || SettingsStore.LooksSecret(b.CodexPath)
                || SettingsStore.LooksSecret(b.WorkspacePath) || SettingsStore.LooksSecret(b.CodexHome)) return "err.secret";
            if (!IsLocalAbs(b.CodexPath)) return "route.err.codexPath";
            if (!IsLocalAbs(b.WorkspacePath)) return "route.err.workspace";
            if (b.CodexHome.Length > 0)
            {
                if (!IsLocalAbs(b.CodexHome)) return "route.err.home";
                if (s.CodexHomePath.Length > 0 && !SamePath(s.CodexHomePath, b.CodexHome)) return "route.err.homeConflict";
            }
            return null;
        }

        // Validated by the caller. Writes a new temporary file (CreateNew) and swaps it in; the previous file is kept
        // as bridge-route.json.bak. Returns a resource key, or null on success. Nothing else in the folder is touched.
        public static string Save(string directory, BridgeRoute b, RouteLoad loaded)
        {
            string path = PathFor(directory);
            if (!string.Equals(Stamp(path), loaded.Stamp, StringComparison.Ordinal)) return "route.err.changed";

            string thread = b.ThreadId;
            if (IsEnrolled(directory))
            {
                // The enrolled identity (chat, user, thread) must stay exactly as it is in the existing file.
                BridgeRoute old = loaded.Route;
                if (loaded.Raw == null || old.ChatId <= 0 || old.UserId <= 0 || !IsThread(old.ThreadId)
                    || old.ChatId != b.ChatId || old.UserId != b.UserId
                    || !string.Equals(old.ThreadId.Trim(), b.ThreadId.Trim(), StringComparison.Ordinal)) return "route.err.enrolled";
                thread = old.ThreadId;
            }

            Dictionary<string, object> root = new Dictionary<string, object>();
            root["schemaVersion"] = 1;
            root["telegramRouteKey"] = b.TelegramRouteKey;
            root["codexRouteKey"] = b.CodexRouteKey;
            root["chatId"] = b.ChatId;
            root["userId"] = b.UserId;
            root["threadId"] = thread;
            root["codexPath"] = b.CodexPath;
            root["workspacePath"] = b.WorkspacePath;
            if (b.CodexHome.Length > 0) root["codexHome"] = b.CodexHome; // run.cjs rejects an empty value, so omit it
            if (loaded.Raw != null)
            {
                foreach (KeyValuePair<string, object> kv in loaded.Raw)
                {
                    if (kv.Key != "codexHome" && !root.ContainsKey(kv.Key)) root[kv.Key] = kv.Value;
                }
            }

            string tmp = null;
            try
            {
                string json = new JavaScriptSerializer().Serialize(root) + "\r\n";
                byte[] bytes = new UTF8Encoding(false).GetBytes(json);
                RouteLoad verify = new RouteLoad();
                Parse(json, verify);
                if (bytes.Length > MaxBytes || verify.State != RouteFileState.Ok) return "route.err.write";

                Directory.CreateDirectory(directory);
                bool exists = File.Exists(path);
                if (exists && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return "route.err.write";
                tmp = path + ".tmp-" + Guid.NewGuid().ToString("N");
                using (FileStream fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                if (exists) File.Replace(tmp, path, path + ".bak", true);
                else File.Move(tmp, path); // fails instead of overwriting if something appeared meanwhile
                tmp = null;
            }
            catch (Exception)
            {
                return "route.err.write";
            }
            finally
            {
                if (tmp != null)
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); }
                    catch (Exception) { }
                }
            }
            return null;
        }

        private static void Add(List<string> lines, string prefixKey, string key)
        {
            lines.Add(L.T(prefixKey) + L.T(key));
        }

        // Structural check of the two saved files, in the order run.cjs applies its rules, plus local existence of the
        // paths. Reads files only; the token, Telegram and Codex are not touched. Returns localized lines.
        public static List<string> Check(string directory, out bool pass)
        {
            const string Good = "route.chk.ok", Bad = "route.chk.problem", Note = "route.chk.note";
            List<string> lines = new List<string>();
            bool ok = true;

            LoadResult loaded = new SettingsStore(directory).Load();
            HubSettings s = loaded.Settings;
            bool settingsOk = loaded.Status == LoadStatus.Ok;
            if (!settingsOk)
            {
                ok = false;
                Add(lines, Bad, "route.chk.settings.bad");
            }
            else
            {
                Add(lines, Good, "route.chk.settings.ok");
                bool switches = true;
                if (!s.DeliveryEnabled) { switches = false; Add(lines, Bad, "route.chk.delivery.off"); }
                if (!s.TelegramEnabled) { switches = false; Add(lines, Bad, "route.chk.telegram.off"); }
                if (!s.CodexEnabled) { switches = false; Add(lines, Bad, "route.chk.codex.off"); }
                if (!SettingsStore.IsRouteKey(s.TelegramRouteKey) || !SettingsStore.IsRouteKey(s.CodexRouteKey)) { switches = false; Add(lines, Bad, "route.chk.keys.bad"); }
                if (!SettingsStore.IsReference(s.TelegramTokenRef)) { switches = false; Add(lines, Bad, "route.chk.ref.bad"); }
                if (switches) Add(lines, Good, "route.chk.switches.ok");
                else ok = false;
            }

            RouteLoad route = Load(directory);
            if (route.State == RouteFileState.Missing)
            {
                ok = false;
                Add(lines, Bad, "route.chk.file.missing");
            }
            else if (route.State == RouteFileState.Unusable)
            {
                ok = false;
                Add(lines, Bad, "route.chk.file.bad");
            }
            else
            {
                BridgeRoute b = route.Route;
                bool fileOk = true;
                if (!SettingsStore.IsRouteKey(b.TelegramRouteKey) || !SettingsStore.IsRouteKey(b.CodexRouteKey)
                    || (settingsOk && (b.TelegramRouteKey != s.TelegramRouteKey || b.CodexRouteKey != s.CodexRouteKey)))
                { fileOk = false; Add(lines, Bad, "route.chk.mismatch"); }
                if (b.ChatId <= 0 || b.UserId <= 0) { fileOk = false; Add(lines, Bad, "route.chk.ids"); }
                if (!IsThread(b.ThreadId)) { fileOk = false; Add(lines, Bad, "route.chk.thread"); }
                if (!IsAbs(b.CodexPath) || !IsAbs(b.WorkspacePath) || route.HomeBad) { fileOk = false; Add(lines, Bad, "route.chk.paths"); }
                if (settingsOk && !route.HomeBad && b.CodexHome.Length > 0 && s.CodexHomePath.Length > 0 && !SamePath(s.CodexHomePath, b.CodexHome))
                { fileOk = false; Add(lines, Bad, "route.chk.home"); }
                if (fileOk) Add(lines, Good, "route.chk.file.ok");
                else ok = false;

                if (IsAbs(b.WorkspacePath))
                {
                    if (Exists(b.WorkspacePath, true)) Add(lines, Good, "route.chk.workspace.ok");
                    else { ok = false; Add(lines, Bad, "route.chk.workspace.missing"); }
                }
                if (IsAbs(b.CodexPath))
                {
                    if (Exists(b.CodexPath, false)) Add(lines, Good, "route.chk.exe.ok");
                    else { ok = false; Add(lines, Bad, "route.chk.exe.missing"); }
                }
                if (!route.HomeBad && b.CodexHome.Length > 0 && !Exists(b.CodexHome, true)) Add(lines, Note, "route.chk.home.missing");
            }

            Add(lines, Note, IsEnrolled(directory) ? "route.chk.enrolled" : "route.chk.notEnrolled");
            pass = ok;
            return lines;
        }

        private static bool Exists(string path, bool directory)
        {
            try { return directory ? Directory.Exists(path) : File.Exists(path); }
            catch (Exception) { return false; }
        }
    }

    internal sealed class BridgeRouteDialog : Form
    {
        private readonly string home;
        private readonly HubSettings settings;
        private readonly TextBox chat, user, thread, codexPath, workspace, codexHome, result;
        private readonly Label message;
        private readonly int pad, gap, width;
        private RouteLoad loaded;
        private string clean = "";
        private int tab;

        // home: SettingsStore.DirectoryPath. settings: the settings as last saved (route keys and token reference).
        public BridgeRouteDialog(string home, HubSettings settings)
        {
            this.home = home;
            this.settings = settings;
            Palette p = Theme.P;
            pad = Theme.S(Theme.Pad);
            gap = Theme.S(10);
            width = Theme.S(600);

            Text = L.T("route.title");
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = p.Ground;
            ForeColor = p.Text;
            Font = Theme.Font(Theme.FsBody, false);

            int y = pad;
            y = AddText(L.T("route.intro"), pad, y, width, p.Text).Bottom + gap;

            // Saved values, shown for reference only. They are edited in the Telegram route and Codex route sections.
            int third = (width - 2 * gap) / 3;
            TextBox tgKey = AddField(L.T("route.tgKey"), pad, y, third, 100);
            TextBox cxKey = AddField(L.T("route.cxKey"), pad + third + gap, y, third, 100);
            TextBox tokenRef = AddField(L.T("route.ref"), pad + 2 * (third + gap), y, width - 2 * (third + gap), 48);
            Fixed(tgKey, SavedText(settings.TelegramRouteKey));
            Fixed(cxKey, SavedText(settings.CodexRouteKey));
            Fixed(tokenRef, SavedText(settings.TelegramTokenRef));
            y = tgKey.Bottom + gap;

            int half = (width - gap) / 2;
            chat = AddField(L.T("route.chat"), pad, y, half, 16);
            user = AddField(L.T("route.user"), pad + half + gap, y, width - half - gap, 16);
            y = chat.Bottom + gap;

            thread = AddField(L.T("route.thread"), pad, y, width, BridgeRouteFile.MaxThread);
            y = thread.Bottom + gap;

            codexPath = AddBrowseField(L.T("route.codexPath"), ref y, false);
            workspace = AddBrowseField(L.T("route.workspace"), ref y, true);
            codexHome = AddBrowseField(L.T("route.home"), ref y, true);

            message = AddText("", pad, y, width, p.Muted);
            message.Height = Theme.S(68);
            y = message.Bottom + gap;

            Button save = Ui.MakeButton(L.T("route.save"), true);
            Button check = Ui.MakeButton(L.T("route.check"), false);
            Button close = Ui.MakeButton(L.T("route.close"), false);
            save.Location = new Point(pad, y);
            check.Location = new Point(save.Right + gap, y);
            close.Location = new Point(pad + width - close.Width, y);
            save.Click += delegate { SaveRoute(); };
            check.Click += delegate { CheckRoute(); };
            close.DialogResult = DialogResult.Cancel;
            close.Click += delegate { Close(); };
            CancelButton = close;
            Place(save);
            Place(check);
            Place(close);
            y = save.Bottom + gap;

            result = Ui.MakeTextBox(width, 0);
            result.Multiline = true;
            result.ReadOnly = true;
            result.WordWrap = true;
            result.ScrollBars = ScrollBars.Vertical;
            result.Font = Theme.Font(Theme.FsSmall, false);
            result.BackColor = p.Surface;
            result.AccessibleName = L.T("route.result");
            result.SetBounds(pad, y, width, Theme.S(104));
            Place(result);
            y = result.Bottom + pad;

            // Fits small screens: the dialog scrolls instead of growing past the work area.
            int limit = Screen.PrimaryScreen.WorkingArea.Height - Theme.S(72);
            if (y > limit)
            {
                AutoScroll = true;
                ClientSize = new Size(width + 2 * pad + SystemInformation.VerticalScrollBarWidth, Math.Max(Theme.S(240), limit));
            }
            else ClientSize = new Size(width + 2 * pad, y);

            Reload();
        }

        private static string SavedText(string value)
        {
            return string.IsNullOrEmpty(value) ? L.T("route.notSet") : value;
        }

        private static void Fixed(TextBox box, string value)
        {
            box.Text = value;
            box.ReadOnly = true;
            box.TabStop = false;
            box.BackColor = Theme.P.Raised;
            box.ForeColor = Theme.P.Muted;
        }

        private void Place(Control c)
        {
            c.TabIndex = tab++;
            Controls.Add(c);
        }

        // Wrapping small text sized to its content.
        private Label AddText(string text, int x, int y, int w, Color color)
        {
            Label l = new Label();
            l.AutoSize = false;
            l.UseMnemonic = false;
            l.Text = text;
            l.Font = Theme.Font(Theme.FsSmall, false);
            l.ForeColor = color;
            l.BackColor = Theme.P.Ground;
            Size m = TextRenderer.MeasureText(text, l.Font, new Size(Math.Max(1, w - Theme.S(10)), 100000),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            l.SetBounds(x, y, w, m.Height + Theme.S(4));
            Place(l);
            return l;
        }

        // Label above the input; the caller advances y from the returned box.
        private TextBox AddField(string label, int x, int y, int w, int maxLength)
        {
            Label l = new Label();
            l.AutoSize = false;
            l.AutoEllipsis = true;
            l.UseMnemonic = false;
            l.Text = label;
            l.Font = Theme.Font(Theme.FsSmall, true);
            l.ForeColor = Theme.P.Muted;
            l.BackColor = Theme.P.Ground;
            l.SetBounds(x, y, w, Theme.S(20));
            Place(l);
            TextBox box = Ui.MakeTextBox(w, maxLength);
            box.Location = new Point(x, l.Bottom + Theme.S(2));
            box.AccessibleName = label;
            Place(box);
            return box;
        }

        private TextBox AddBrowseField(string label, ref int y, bool folder)
        {
            Button browse = Ui.MakeButton(L.T("action.browse"), false);
            TextBox box = AddField(label, pad, y, width - browse.Width - gap, BridgeRouteFile.MaxPath);
            browse.Height = box.Height;
            browse.Location = new Point(box.Right + gap, box.Top);
            browse.AccessibleName = L.T("action.browse") + " " + label;
            browse.Click += delegate { if (folder) BrowseFolder(box, label); else BrowseFile(box, label); };
            Place(browse);
            y = box.Bottom + gap;
            return box;
        }

        // Local pickers only: the chosen path is put into the field as text; nothing is opened or scanned.
        private void BrowseFile(TextBox box, string title)
        {
            using (OpenFileDialog d = new OpenFileDialog())
            {
                d.Title = title;
                d.Filter = L.T("route.filter.programs") + "|*.exe|" + L.T("route.filter.all") + "|*.*";
                d.CheckFileExists = true;
                if (d.ShowDialog(this) == DialogResult.OK) box.Text = d.FileName;
            }
        }

        private void BrowseFolder(TextBox box, string title)
        {
            using (FolderBrowserDialog d = new FolderBrowserDialog())
            {
                d.Description = title;
                d.ShowNewFolderButton = false;
                string current = box.Text.Trim();
                try { if (BridgeRouteFile.IsLocalAbs(current) && Directory.Exists(current)) d.SelectedPath = current; }
                catch (Exception) { }
                if (d.ShowDialog(this) == DialogResult.OK) box.Text = d.SelectedPath;
            }
        }

        private void Say(string text, bool problem)
        {
            message.ForeColor = problem ? Theme.P.Negative : Theme.P.Muted;
            message.Text = text;
        }

        private string Snapshot()
        {
            return string.Join("\n", chat.Text, user.Text, thread.Text, codexPath.Text, workspace.Text, codexHome.Text);
        }

        private static string IdText(long id)
        {
            return id > 0 ? id.ToString(CultureInfo.InvariantCulture) : "";
        }

        private static long ParseId(string text)
        {
            string t = text.Trim();
            if (t.Length == 0 || t.Length > 16) return 0;
            for (int i = 0; i < t.Length; i++)
            {
                if (t[i] < '0' || t[i] > '9') return 0;
            }
            long n = long.Parse(t, CultureInfo.InvariantCulture);
            return n > 0 && n <= BridgeRouteFile.MaxSafeId ? n : 0;
        }

        private static void Lock(TextBox box, bool locked)
        {
            box.ReadOnly = locked;
            box.BackColor = locked ? Theme.P.Raised : Theme.P.Surface;
        }

        // Reads the file into the form and describes what was found. An enrolled route keeps its identity fields locked.
        private void Reload()
        {
            loaded = BridgeRouteFile.Load(home);
            BridgeRoute b = loaded.Route;
            chat.Text = IdText(b.ChatId);
            user.Text = IdText(b.UserId);
            thread.Text = b.ThreadId;
            codexPath.Text = b.CodexPath;
            workspace.Text = b.WorkspacePath;
            codexHome.Text = b.CodexHome;
            clean = Snapshot();

            bool enrolled = BridgeRouteFile.IsEnrolled(home);
            bool locked = enrolled && b.ChatId > 0 && b.UserId > 0 && BridgeRouteFile.IsThread(b.ThreadId);
            Lock(chat, locked);
            Lock(user, locked);
            Lock(thread, locked);

            string note = L.T("route.state." + loaded.State.ToString().ToLowerInvariant());
            bool hasKeys = loaded.State == RouteFileState.Ok || loaded.State == RouteFileState.Incomplete;
            if (hasKeys && (b.TelegramRouteKey != settings.TelegramRouteKey || b.CodexRouteKey != settings.CodexRouteKey))
                note += " " + L.T("route.state.keysDiffer");
            if (enrolled) note += " " + L.T("route.state.enrolled");
            Say(note, loaded.State == RouteFileState.Unusable);
        }

        private void SaveRoute()
        {
            BridgeRoute b = new BridgeRoute();
            b.TelegramRouteKey = settings.TelegramRouteKey;
            b.CodexRouteKey = settings.CodexRouteKey;
            b.ChatId = ParseId(chat.Text);
            b.UserId = ParseId(user.Text);
            b.ThreadId = thread.Text.Trim();
            b.CodexPath = codexPath.Text.Trim();
            b.WorkspacePath = workspace.Text.Trim();
            b.CodexHome = codexHome.Text.Trim();

            string error = BridgeRouteFile.Validate(b, settings);
            if (error == null) error = BridgeRouteFile.Save(home, b, loaded);
            if (error != null)
            {
                Say(L.T(error), true);
                return;
            }
            Reload();
            result.Text = "";
            Say(L.T("route.saved"), false);
        }

        private void CheckRoute()
        {
            bool pass;
            List<string> lines = BridgeRouteFile.Check(home, out pass);
            lines.Insert(0, L.T(pass ? "route.chk.pass" : "route.chk.fail"));
            if (Snapshot() != clean) lines.Insert(1, L.T("route.chk.note") + L.T("route.chk.unsaved"));
            result.Text = string.Join("\r\n", lines.ToArray());
            result.SelectionStart = 0;
            result.SelectionLength = 0;
        }
    }
}
