// ABrosko Desktop Hub - local route-catalog.json editor: named routes that bind a private Telegram chat and user
// to a Codex thread. The same chat and user may hold several routes with distinct threads; in Telegram the chat
// lists them with /routes and switches with /route <key>.
// Desired state only: this file is the single thing written here. bridge-route.json keeps authorizing chat and
// user pairs and is only read; the enrollment fence and the state database are never opened or modified.
// Saving is a synchronized compare-and-swap: lock file, unchanged stamp, unchanged revision, then revision + 1.
// All user-facing text lives in Strings.cs ("catalog.*"). C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Globalization;
    using System.IO;
    using System.Text;
    using System.Text.RegularExpressions;
    using System.Threading;
    using System.Web.Script.Serialization;
    using System.Windows.Forms;

    // Small JSON files in the Hub settings folder: bounded strict reading, stable writing, compare-and-swap.
    internal static class LocalJson
    {
        public const int MaxBytes = 64 * 1024;
        public const long MaxSafe = 9007199254740991L;

        // null when the file does not exist; "?" when its state cannot be determined.
        public static string Stamp(string path)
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

        public static Dictionary<string, object> Parse(string text)
        {
            if (text.Length > 0 && text[0] == (char)0xFEFF) text = text.Substring(1);
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = MaxBytes * 2;
                js.RecursionLimit = 16;
                return js.DeserializeObject(text) as Dictionary<string, object>;
            }
            catch (Exception)
            {
                return null;
            }
        }

        // A plain file (no link) of at most 64 KB holding one JSON object; null otherwise.
        public static Dictionary<string, object> Read(string path)
        {
            try
            {
                FileInfo fi = new FileInfo(path);
                if (!fi.Exists || (fi.Attributes & FileAttributes.ReparsePoint) != 0 || fi.Length > MaxBytes) return null;
                byte[] bytes = File.ReadAllBytes(path);
                if (bytes.Length > MaxBytes) return null;
                return Parse(new UTF8Encoding(false, true).GetString(bytes));
            }
            catch (Exception)
            {
                return null;
            }
        }

        public static object Get(Dictionary<string, object> d, string key)
        {
            object v;
            return d.TryGetValue(key, out v) ? v : null;
        }

        public static bool OnlyKeys(Dictionary<string, object> d, params string[] allowed)
        {
            foreach (string k in d.Keys)
            {
                if (Array.IndexOf(allowed, k) < 0) return false;
            }
            return true;
        }

        public static bool TryInt(object v, long min, long max, out long n)
        {
            n = 0;
            decimal m;
            if (v is int) m = (int)v;
            else if (v is long) m = (long)v;
            else if (v is decimal) m = (decimal)v;
            else if (v is double)
            {
                double x = (double)v;
                if (double.IsNaN(x) || x < -9.1e15 || x > 9.1e15) return false;
                m = (decimal)x;
            }
            else return false;
            if (m < min || m > max || decimal.Truncate(m) != m) return false;
            n = (long)m;
            return true;
        }

        // Digits only; 0 when the text is not a positive safe integer.
        public static long ParseId(string text)
        {
            string t = text.Trim();
            if (t.Length == 0 || t.Length > 16) return 0;
            for (int i = 0; i < t.Length; i++)
            {
                if (t[i] < '0' || t[i] > '9') return 0;
            }
            long n = long.Parse(t, CultureInfo.InvariantCulture);
            return n > 0 && n <= MaxSafe ? n : 0;
        }

        public static bool HasControl(string s)
        {
            for (int i = 0; i < s.Length; i++)
            {
                if (char.IsControl(s[i])) return true;
            }
            return false;
        }

        // Dictionary<string, object>, List<object>, bool, int, long and string only.
        public static string Write(object root)
        {
            StringBuilder b = new StringBuilder();
            WriteValue(b, root, 0);
            b.Append("\r\n");
            return b.ToString();
        }

        private static void WriteValue(StringBuilder b, object v, int indent)
        {
            Dictionary<string, object> d = v as Dictionary<string, object>;
            if (d != null)
            {
                if (d.Count == 0) { b.Append("{}"); return; }
                b.Append("{\r\n");
                int i = 0;
                foreach (KeyValuePair<string, object> kv in d)
                {
                    b.Append(' ', (indent + 1) * 2);
                    WriteString(b, kv.Key);
                    b.Append(": ");
                    WriteValue(b, kv.Value, indent + 1);
                    if (++i < d.Count) b.Append(',');
                    b.Append("\r\n");
                }
                b.Append(' ', indent * 2).Append('}');
                return;
            }
            List<object> list = v as List<object>;
            if (list != null)
            {
                if (list.Count == 0) { b.Append("[]"); return; }
                b.Append("[\r\n");
                for (int i = 0; i < list.Count; i++)
                {
                    b.Append(' ', (indent + 1) * 2);
                    WriteValue(b, list[i], indent + 1);
                    if (i + 1 < list.Count) b.Append(',');
                    b.Append("\r\n");
                }
                b.Append(' ', indent * 2).Append(']');
                return;
            }
            if (v is bool) { b.Append((bool)v ? "true" : "false"); return; }
            if (v is int) { b.Append(((int)v).ToString(CultureInfo.InvariantCulture)); return; }
            if (v is long) { b.Append(((long)v).ToString(CultureInfo.InvariantCulture)); return; }
            WriteString(b, v == null ? "" : v.ToString());
        }

        private static void WriteString(StringBuilder b, string s)
        {
            b.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '"') b.Append("\\\"");
                else if (c == '\\') b.Append("\\\\");
                else if (c < ' ' || c == (char)0x7F || c == (char)0x2028 || c == (char)0x2029)
                    b.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else b.Append(c);
            }
            b.Append('"');
        }

        // Synchronized compare-and-swap. Under an exclusive lock file the target must still carry the stamp seen
        // at load time and, when expectedRevision > 0, that revision. The new content is written to a fresh
        // temporary file and swapped in; the previous file is kept as <name>.bak.
        // Returns null on success, otherwise "changed", "busy" or "write". Nothing else in the folder is touched.
        public static string Swap(string path, string expectedStamp, long expectedRevision, byte[] bytes)
        {
            FileStream gate = null;
            string tmp = null;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                for (int attempt = 0; gate == null; attempt++)
                {
                    try
                    {
                        gate = new FileStream(path + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);
                    }
                    catch (IOException)
                    {
                        if (attempt >= 4) return "busy";
                        Thread.Sleep(40);
                    }
                }
                if (!string.Equals(Stamp(path), expectedStamp, StringComparison.Ordinal)) return "changed";
                bool exists = File.Exists(path);
                if (exists)
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return "write";
                    if (expectedRevision > 0)
                    {
                        Dictionary<string, object> current = Read(path);
                        long revision;
                        if (current == null || !TryInt(Get(current, "revision"), 1, MaxSafe, out revision) || revision != expectedRevision) return "changed";
                    }
                }
                tmp = path + ".tmp-" + Guid.NewGuid().ToString("N");
                using (FileStream fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                if (exists) File.Replace(tmp, path, path + ".bak", true);
                else File.Move(tmp, path); // fails instead of overwriting if something appeared meanwhile
                tmp = null;
                return null;
            }
            catch (Exception)
            {
                return "write";
            }
            finally
            {
                if (tmp != null)
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); }
                    catch (Exception) { }
                }
                if (gate != null) gate.Dispose();
            }
        }
    }

    internal sealed class CatalogRoute
    {
        public string Key = "";
        public string Label = "";
        public long ChatId;
        public long UserId;
        public string ThreadId = "";
        public bool Enabled;

        public CatalogRoute Clone()
        {
            return (CatalogRoute)MemberwiseClone();
        }
    }

    internal enum CatalogState { Missing, Ok, Unusable }

    internal sealed class CatalogLoad
    {
        public CatalogState State;
        public long Revision;   // 0 unless State is Ok
        public List<CatalogRoute> Routes = new List<CatalogRoute>();
        public string Stamp;    // null when the file did not exist at load time
    }

    // Chat and user pairs that bridge-route.json authorizes (schema 1: one pair; schema 2: one per route).
    internal sealed class Baseline
    {
        public string State = "missing"; // "missing", "ok" or "unusable"
        public readonly List<long[]> Pairs = new List<long[]>();

        public bool Allows(long chat, long user)
        {
            for (int i = 0; i < Pairs.Count; i++)
            {
                if (Pairs[i][0] == chat && Pairs[i][1] == user) return true;
            }
            return false;
        }
    }

    // UI-free file logic. Strict: unknown fields, duplicate keys or duplicate threads make the file unusable.
    internal static class RouteCatalogFile
    {
        public const string FileName = "route-catalog.json";
        public const int MaxRoutes = 32;
        public const int MaxLabel = 64;
        private static readonly Regex KeyRule = new Regex("^[a-z][a-z0-9_-]{0,31}\\z");

        public static string PathFor(string directory)
        {
            return Path.Combine(directory, FileName);
        }

        public static bool IsKey(string v)
        {
            return v != null && KeyRule.IsMatch(v);
        }

        // One route. Returns a resource key, or null when acceptable.
        public static string ValidateRoute(CatalogRoute r)
        {
            if (!IsKey(r.Key)) return "catalog.err.key";
            if (r.Label == null || r.Label.Trim().Length == 0 || r.Label.Length > MaxLabel || LocalJson.HasControl(r.Label)) return "catalog.err.label";
            if (r.ChatId <= 0 || r.ChatId > LocalJson.MaxSafe || r.UserId <= 0 || r.UserId > LocalJson.MaxSafe) return "catalog.err.id";
            if (!BridgeRouteFile.IsThread(r.ThreadId) || LocalJson.HasControl(r.ThreadId)) return "catalog.err.thread";
            if (SettingsStore.LooksSecret(r.Label) || SettingsStore.LooksSecret(r.ThreadId)) return "err.secret";
            return null;
        }

        // Thread IDs are distinct across the whole catalog, disabled routes included, so enabling a route
        // later can never create a conflict.
        public static bool Collides(CatalogRoute a, CatalogRoute b)
        {
            return string.Equals(a.ThreadId, b.ThreadId, StringComparison.Ordinal);
        }

        // The whole list: every route, at most 32, unique keys, and a distinct thread per route.
        public static string ValidateAll(List<CatalogRoute> routes)
        {
            if (routes.Count > MaxRoutes) return "catalog.err.full";
            for (int i = 0; i < routes.Count; i++)
            {
                string error = ValidateRoute(routes[i]);
                if (error != null) return error;
                for (int j = 0; j < i; j++)
                {
                    if (routes[j].Key == routes[i].Key) return "catalog.err.keyTaken";
                    if (Collides(routes[j], routes[i])) return "catalog.err.threadTaken";
                }
            }
            return null;
        }

        private static bool Parse(Dictionary<string, object> root, CatalogLoad r)
        {
            if (root == null || !LocalJson.OnlyKeys(root, "schemaVersion", "revision", "routes")) return false;
            long n;
            if (!LocalJson.TryInt(LocalJson.Get(root, "schemaVersion"), 1, 1, out n)) return false;
            if (!LocalJson.TryInt(LocalJson.Get(root, "revision"), 1, LocalJson.MaxSafe - 1, out n)) return false;
            r.Revision = n;
            IList list = LocalJson.Get(root, "routes") as IList;
            if (list == null || list.Count > MaxRoutes) return false;
            foreach (object item in list)
            {
                Dictionary<string, object> d = item as Dictionary<string, object>;
                if (d == null || !LocalJson.OnlyKeys(d, "key", "label", "chatId", "userId", "threadId", "enabled")) return false;
                CatalogRoute route = new CatalogRoute();
                route.Key = LocalJson.Get(d, "key") as string;
                route.Label = LocalJson.Get(d, "label") as string;
                route.ThreadId = LocalJson.Get(d, "threadId") as string;
                object on = LocalJson.Get(d, "enabled");
                if (route.Key == null || route.Label == null || route.ThreadId == null || !(on is bool)) return false;
                route.Enabled = (bool)on;
                if (!LocalJson.TryInt(LocalJson.Get(d, "chatId"), 1, LocalJson.MaxSafe, out route.ChatId)) return false;
                if (!LocalJson.TryInt(LocalJson.Get(d, "userId"), 1, LocalJson.MaxSafe, out route.UserId)) return false;
                r.Routes.Add(route);
            }
            return ValidateAll(r.Routes) == null;
        }

        public static CatalogLoad Load(string directory)
        {
            CatalogLoad r = new CatalogLoad();
            string path = PathFor(directory);
            r.Stamp = LocalJson.Stamp(path);
            if (r.Stamp == null)
            {
                r.State = CatalogState.Missing;
                return r;
            }
            if (Parse(LocalJson.Read(path), r)) r.State = CatalogState.Ok;
            else
            {
                r.State = CatalogState.Unusable;
                r.Revision = 0;
                r.Routes.Clear();
            }
            return r;
        }

        // Writes the whole list as revision + 1 (1 for a new file). An unusable file is never overwritten.
        // Returns a resource key, or null on success.
        public static string Save(string directory, List<CatalogRoute> routes, CatalogLoad loaded)
        {
            if (loaded.State == CatalogState.Unusable) return "catalog.err.unusable";
            string error = ValidateAll(routes);
            if (error != null) return error;

            long expected = loaded.State == CatalogState.Ok ? loaded.Revision : 0;
            List<object> list = new List<object>();
            for (int i = 0; i < routes.Count; i++)
            {
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["key"] = routes[i].Key;
                d["label"] = routes[i].Label;
                d["chatId"] = routes[i].ChatId;
                d["userId"] = routes[i].UserId;
                d["threadId"] = routes[i].ThreadId;
                d["enabled"] = routes[i].Enabled;
                list.Add(d);
            }
            Dictionary<string, object> root = new Dictionary<string, object>();
            root["schemaVersion"] = 1;
            root["revision"] = expected + 1;
            root["routes"] = list;

            string json = LocalJson.Write(root);
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            if (bytes.Length > LocalJson.MaxBytes || !Parse(LocalJson.Parse(json), new CatalogLoad())) return "catalog.err.write";
            string code = LocalJson.Swap(PathFor(directory), loaded.Stamp, expected, bytes);
            return code == null ? null : "catalog.err." + code;
        }

        private static bool AddPair(Baseline b, Dictionary<string, object> d)
        {
            long chat, user;
            if (!LocalJson.TryInt(LocalJson.Get(d, "chatId"), 1, LocalJson.MaxSafe, out chat)) return false;
            if (!LocalJson.TryInt(LocalJson.Get(d, "userId"), 1, LocalJson.MaxSafe, out user)) return false;
            if (!b.Allows(chat, user)) b.Pairs.Add(new long[] { chat, user });
            return true;
        }

        // Reads bridge-route.json only; it is never written from the catalog.
        public static Baseline ReadBaseline(string directory)
        {
            Baseline b = new Baseline();
            string path = BridgeRouteFile.PathFor(directory);
            if (LocalJson.Stamp(path) == null) return b;
            b.State = "unusable";
            Dictionary<string, object> root = LocalJson.Read(path);
            long version;
            if (root == null || !LocalJson.TryInt(LocalJson.Get(root, "schemaVersion"), 1, 2, out version)) return b;
            if (version == 1) AddPair(b, root);
            else
            {
                IList list = LocalJson.Get(root, "routes") as IList;
                if (list == null) return b;
                foreach (object item in list)
                {
                    Dictionary<string, object> d = item as Dictionary<string, object>;
                    if (d == null || !AddPair(b, d))
                    {
                        b.Pairs.Clear();
                        return b;
                    }
                }
            }
            if (b.Pairs.Count > 0) b.State = "ok";
            return b;
        }
    }

    internal sealed class RouteCatalogDialog : HubDialog
    {
        private readonly string home;
        private readonly ListView list;
        private readonly TextBox key, label, chat, user, thread;
        private readonly CheckBox enabled;
        private readonly Button create, apply, remove, save;
        private readonly Label baselineNote, usage, message;
        private readonly HashSet<string> savedKeys = new HashSet<string>();
        private List<CatalogRoute> routes = new List<CatalogRoute>();
        private CatalogLoad loaded;
        private Baseline baseline;
        private int current = -1;
        private bool filling;

        // home: SettingsStore.DirectoryPath.
        public RouteCatalogDialog(string home) : base(L.T("catalog.title"))
        {
            this.home = home;
            Palette p = Theme.P;
            int width = Theme.S(680);
            int y = pad;
            y = AddText(L.T("catalog.intro"), pad, y, width, p.Text).Bottom + gap;

            list = Ui.MakeList(new int[] { 100, 130, 150, 150 },
                L.T("catalog.col.key"), L.T("catalog.col.label"), L.T("catalog.col.pair"), L.T("catalog.col.thread"), L.T("catalog.col.state"));
            list.SetBounds(pad, y, width, Theme.S(150));
            Ui.FillLastColumn(list);
            list.AccessibleName = L.T("catalog.title");
            list.SelectedIndexChanged += delegate
            {
                if (filling) return;
                current = list.SelectedIndices.Count > 0 ? list.SelectedIndices[0] : -1;
                ShowCurrent();
            };
            Place(list);
            y = list.Bottom + Theme.S(6);
            baselineNote = AddNote(pad, y, width, Theme.S(34));
            y = baselineNote.Bottom + Theme.S(6);

            int keyW = Theme.S(170), onW = Theme.S(150);
            key = AddField(L.T("catalog.key"), pad, y, keyW, 32);
            label = AddField(L.T("catalog.label"), pad + keyW + gap, y, width - keyW - onW - 2 * gap, RouteCatalogFile.MaxLabel);
            enabled = AddCheck(L.T("catalog.enabled"), pad + width - onW, key.Top, onW, false);
            y = key.Bottom + gap;

            int idW = Theme.S(150);
            chat = AddField(L.T("route.chat"), pad, y, idW, 16);
            user = AddField(L.T("route.user"), pad + idW + gap, y, idW, 16);
            thread = AddField(L.T("route.thread"), pad + 2 * (idW + gap), y, width - 2 * (idW + gap), BridgeRouteFile.MaxThread);
            y = chat.Bottom + gap;

            apply = Ui.MakeButton(L.T("catalog.apply"), false);
            create = Ui.MakeButton(L.T("catalog.new"), false);
            remove = Ui.MakeButton(L.T("catalog.remove"), false);
            apply.Location = new Point(pad, y);
            create.Location = new Point(apply.Right + gap, y);
            remove.Location = new Point(create.Right + gap, y);
            apply.Click += delegate { ApplyRoute(); };
            create.Click += delegate { NewRoute(); };
            remove.Click += delegate { RemoveRoute(); };
            Place(apply);
            Place(create);
            Place(remove);
            y = apply.Bottom + gap;

            usage = AddNote(pad, y, width, Theme.S(34));
            usage.ForeColor = p.Text;
            y = usage.Bottom + Theme.S(4);
            key.TextChanged += delegate { ShowUsage(); };

            message = AddNote(pad, y, width, Theme.S(40));
            y = message.Bottom + gap;

            save = Ui.MakeButton(L.T("catalog.save"), true);
            Button reload = Ui.MakeButton(L.T("catalog.reload"), false);
            Button close = Ui.MakeButton(L.T("route.close"), false);
            save.Location = new Point(pad, y);
            reload.Location = new Point(save.Right + gap, y);
            close.Location = new Point(pad + width - close.Width, y);
            save.Click += delegate { SaveCatalog(); };
            reload.Click += delegate { Reload(null); };
            // Shown modally: the dialog result closes it, through the unsaved-changes prompt, exactly once.
            close.DialogResult = DialogResult.Cancel;
            CancelButton = close;
            Place(save);
            Place(reload);
            Place(close);
            y = save.Bottom + pad;

            Finish(width, y);
            Reload(null);
        }

        private void ShowUsage()
        {
            string k = key.Text.Trim();
            usage.Text = L.F("catalog.usage", RouteCatalogFile.IsKey(k) ? k : L.T("catalog.usage.key"));
        }

        private string StateText(CatalogRoute r)
        {
            if (!r.Enabled) return L.T("catalog.state.off");
            if (baseline.State == "ok" && !baseline.Allows(r.ChatId, r.UserId)) return L.T("catalog.state.unauth");
            return L.T("catalog.state.on");
        }

        private void FillList(string selectKey)
        {
            filling = true;
            list.BeginUpdate();
            list.Items.Clear();
            current = -1;
            for (int i = 0; i < routes.Count; i++)
            {
                CatalogRoute r = routes[i];
                ListViewItem item = new ListViewItem(r.Key);
                item.SubItems.Add(r.Label);
                item.SubItems.Add(r.ChatId.ToString(CultureInfo.InvariantCulture) + " / " + r.UserId.ToString(CultureInfo.InvariantCulture));
                item.SubItems.Add(r.ThreadId);
                item.SubItems.Add(StateText(r));
                list.Items.Add(item);
                if (r.Key == selectKey) current = i;
            }
            if (current < 0 && routes.Count > 0 && selectKey != "") current = 0;
            if (current >= 0)
            {
                list.Items[current].Selected = true;
                list.Items[current].Focused = true;
            }
            list.EndUpdate();
            Ui.FillLastColumn(list);
            filling = false;
            ShowCurrent();
        }

        // A selected route keeps its key; without a selection the fields describe a new route.
        private void ShowCurrent()
        {
            bool usable = loaded.State != CatalogState.Unusable;
            if (current >= 0 && current < routes.Count)
            {
                CatalogRoute r = routes[current];
                key.Text = r.Key;
                label.Text = r.Label;
                chat.Text = r.ChatId.ToString(CultureInfo.InvariantCulture);
                user.Text = r.UserId.ToString(CultureInfo.InvariantCulture);
                thread.Text = r.ThreadId;
                enabled.Checked = r.Enabled;
                SetLocked(key, true);
                remove.Enabled = usable && !savedKeys.Contains(r.Key);
            }
            else
            {
                key.Text = "";
                label.Text = "";
                chat.Text = "";
                user.Text = "";
                thread.Text = "";
                enabled.Checked = true;
                SetLocked(key, !usable);
                remove.Enabled = false;
            }
            ShowUsage();
        }

        private void Reload(string selectKey)
        {
            loaded = RouteCatalogFile.Load(home);
            baseline = RouteCatalogFile.ReadBaseline(home);
            routes = new List<CatalogRoute>();
            savedKeys.Clear();
            for (int i = 0; i < loaded.Routes.Count; i++)
            {
                routes.Add(loaded.Routes[i].Clone());
                savedKeys.Add(loaded.Routes[i].Key);
            }
            dirty = false;
            bool usable = loaded.State != CatalogState.Unusable;
            apply.Enabled = usable;
            create.Enabled = usable;
            save.Enabled = usable;
            baselineNote.Text = baseline.State == "ok"
                ? L.F("catalog.baseline.ok", baseline.Pairs.Count)
                : L.T("catalog.baseline." + baseline.State);
            FillList(selectKey);
            if (loaded.State == CatalogState.Ok) Say(message, L.F("catalog.loaded.ok", loaded.Revision), false);
            else Say(message, L.T("catalog.loaded." + loaded.State.ToString().ToLowerInvariant()), !usable);
        }

        private void NewRoute()
        {
            filling = true;
            list.SelectedItems.Clear();
            filling = false;
            current = -1;
            ShowCurrent();
            key.Focus();
        }

        // Adds the new route or updates the selected one in the list only; the file is written by Save.
        private void ApplyRoute()
        {
            bool existing = current >= 0 && current < routes.Count;
            CatalogRoute r = new CatalogRoute();
            r.Key = existing ? routes[current].Key : key.Text.Trim();
            r.Label = label.Text.Trim();
            r.ChatId = LocalJson.ParseId(chat.Text);
            r.UserId = LocalJson.ParseId(user.Text);
            r.ThreadId = thread.Text.Trim();
            r.Enabled = enabled.Checked;

            string error = RouteCatalogFile.ValidateRoute(r);
            if (error == null && !existing && routes.Count >= RouteCatalogFile.MaxRoutes) error = "catalog.err.full";
            for (int i = 0; error == null && i < routes.Count; i++)
            {
                if (existing && i == current) continue;
                if (routes[i].Key == r.Key) error = "catalog.err.keyTaken";
                else if (RouteCatalogFile.Collides(routes[i], r)) error = "catalog.err.threadTaken";
            }
            // Only the route being edited is checked, so an older entry never blocks unrelated changes.
            if (error == null && r.Enabled && baseline.State == "ok" && !baseline.Allows(r.ChatId, r.UserId)) error = "catalog.err.unauth";
            if (error != null)
            {
                Say(message, L.T(error), true);
                return;
            }
            if (existing) routes[current] = r;
            else routes.Add(r);
            dirty = Differs();
            FillList(r.Key);
            Say(message, L.T("catalog.applied"), false);
        }

        // Only a route that was added in this window and never saved can be removed; saved keys are stable.
        private void RemoveRoute()
        {
            if (current < 0 || current >= routes.Count || savedKeys.Contains(routes[current].Key)) return;
            routes.RemoveAt(current);
            dirty = Differs();
            FillList("");
            Say(message, L.T("catalog.applied"), false);
        }

        // True when the list in this window is not what was loaded from the file.
        private bool Differs()
        {
            if (routes.Count != loaded.Routes.Count) return true;
            for (int i = 0; i < routes.Count; i++)
            {
                CatalogRoute a = routes[i], b = loaded.Routes[i];
                if (a.Key != b.Key || a.Label != b.Label || a.ChatId != b.ChatId || a.UserId != b.UserId
                    || a.ThreadId != b.ThreadId || a.Enabled != b.Enabled) return true;
            }
            return false;
        }

        private void SaveCatalog()
        {
            if (!dirty)
            {
                Say(message, L.T("catalog.clean"), false);
                return;
            }
            string selected = current >= 0 && current < routes.Count ? routes[current].Key : null;
            string error = RouteCatalogFile.Save(home, routes, loaded);
            if (error != null)
            {
                Say(message, L.T(error), true);
                return;
            }
            Reload(selected);
            Say(message, L.F("catalog.saved", loaded.Revision), false);
        }
    }
}
