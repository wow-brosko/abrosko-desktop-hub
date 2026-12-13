// ABrosko Desktop Hub - local configuration (schemaVersion 1).
// Non-secret fields and references only. No network. Atomic, fail-safe writes.
// C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.Globalization;
    using System.IO;
    using System.Text;
    using System.Text.RegularExpressions;
    using System.Web.Script.Serialization;

    internal sealed class HubSettings
    {
        public string Language = "en";
        public string Theme = "system";
        public bool OnboardingCompleted;
        public bool CloseToTray;
        public bool TelegramEnabled;
        public string TelegramRouteKey = "";
        public string TelegramTokenRef = "";
        public bool CodexEnabled;
        public string CodexRouteKey = "";
        public string CodexHomePath = "";
        public bool Sub2ApiEnabled;
        public bool AutomationEnabled;
        public bool DeliveryEnabled;
        public bool DeliveryNotifyOnErrors;
        public int DeliveryMaxAttempts = 3;
        public int DeliveryRetryDelaySeconds = 30;

        public HubSettings Clone()
        {
            return (HubSettings)MemberwiseClone();
        }

        // Language follows the Windows UI language; nothing personal is prefilled.
        public static HubSettings CreateDefaults()
        {
            HubSettings s = new HubSettings();
            s.Language = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ru" ? "ru" : "en";
            return s;
        }
    }

    internal enum LoadStatus { Missing, Ok, Invalid, Unreadable }

    internal sealed class LoadResult
    {
        public LoadStatus Status;
        public HubSettings Settings;
        public string ErrorKey;
        public int Dropped;
    }

    internal sealed class SettingsStore
    {
        public const int SchemaVersion = 1;
        public const int MinAttempts = 1;
        public const int MaxAttempts = 10;
        public const int MinRetrySeconds = 5;
        public const int MaxRetrySeconds = 3600;
        private const int MaxFileBytes = 262144;

        private static readonly Regex RouteKey = new Regex("^[A-Za-z0-9._:-]{1,100}$");
        private static readonly Regex Reference = new Regex("^[A-Za-z_][A-Za-z0-9_.-]{0,47}$");
        private static readonly Regex LocalPath = new Regex("^[A-Za-z]:\\\\");
        private static readonly Regex SecretValue = new Regex(
            "(?:github_pat_|ghp_|gho_|xox[baprs]-|sk-ant-|sk-)[A-Za-z0-9_-]{12,}|Bearer\\s+\\S{16,}|\\b\\d{6,}:[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY");
        private static readonly Regex SecretAssignment = new Regex(
            "(token|secret|password|passwd|api[_-]?key|bearer)\\s*[:=]\\s*\\S", RegexOptions.IgnoreCase);
        private static readonly Regex SecretKeyName = new Regex(
            "^(password|passwd|pwd|token|bottoken|accesstoken|refreshtoken|secret|clientsecret|api[_-]?key|authorization|cookie)$", RegexOptions.IgnoreCase);

        private readonly string path;
        private string knownStamp;

        public SettingsStore() : this(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ABrosko", "DesktopHub"))
        {
        }

        internal SettingsStore(string directory)
        {
            path = Path.Combine(directory, "settings.json");
        }

        public string FilePath { get { return path; } }
        public string DirectoryPath { get { return Path.GetDirectoryName(path); } }

        public bool TryGetLastWrite(out DateTime local)
        {
            local = DateTime.MinValue;
            try
            {
                FileInfo fi = new FileInfo(path);
                if (!fi.Exists) return false;
                local = fi.LastWriteTime;
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        private string Stamp()
        {
            try
            {
                FileInfo fi = new FileInfo(path);
                if (!fi.Exists) return null;
                return fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture) + ":" + fi.Length.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                return "?";
            }
        }

        public LoadResult Load()
        {
            LoadResult r = new LoadResult();
            r.Settings = HubSettings.CreateDefaults();
            knownStamp = Stamp();
            if (knownStamp == null)
            {
                r.Status = LoadStatus.Missing;
                return r;
            }
            string json;
            try
            {
                FileInfo fi = new FileInfo(path);
                if (fi.Length > MaxFileBytes)
                {
                    r.Status = LoadStatus.Invalid;
                    r.ErrorKey = "err.tooLarge";
                    return r;
                }
                json = File.ReadAllText(path, new UTF8Encoding(false, true));
            }
            catch (Exception)
            {
                r.Status = LoadStatus.Unreadable;
                r.ErrorKey = "err.read";
                return r;
            }
            int dropped;
            HubSettings parsed = HubSettings.CreateDefaults();
            string err = Parse(json, parsed, out dropped);
            if (err != null)
            {
                r.Status = LoadStatus.Invalid;
                r.ErrorKey = err;
                return r;
            }
            r.Status = LoadStatus.Ok;
            r.Settings = parsed;
            r.Dropped = dropped;
            return r;
        }

        // Returns an error resource key, or null on success.
        public string Save(HubSettings s)
        {
            string err = Validate(s);
            if (err != null) return err;
            if (!string.Equals(Stamp(), knownStamp, StringComparison.Ordinal)) return "err.changed";

            string json = Serialize(s);
            int dropped;
            if (Parse(json, HubSettings.CreateDefaults(), out dropped) != null || dropped != 0) return "err.write";

            string tmp = null;
            try
            {
                Directory.CreateDirectory(DirectoryPath);
                tmp = path + ".tmp-" + Guid.NewGuid().ToString("N");
                byte[] bytes = new UTF8Encoding(false).GetBytes(json);
                using (FileStream fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                if (File.Exists(path)) File.Replace(tmp, path, path + ".bak", true);
                else File.Move(tmp, path);
                tmp = null;
            }
            catch (Exception)
            {
                return "err.write";
            }
            finally
            {
                if (tmp != null)
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); }
                    catch (Exception) { }
                }
            }
            knownStamp = Stamp();
            return null;
        }

        // Renames an unusable file next to itself. Returns the new path, "" if there was no file, null on failure.
        public string SetAside()
        {
            try
            {
                if (!File.Exists(path))
                {
                    knownStamp = null;
                    return "";
                }
                string dest = Path.Combine(DirectoryPath,
                    "settings.invalid-" + DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + ".json");
                File.Move(path, dest);
                knownStamp = null;
                return dest;
            }
            catch (Exception)
            {
                return null;
            }
        }

        public static bool IsLocalPath(string p)
        {
            if (string.IsNullOrEmpty(p) || p.Length > 248 || !LocalPath.IsMatch(p)) return false;
            if (p.IndexOfAny(Path.GetInvalidPathChars()) >= 0) return false;
            for (int i = 0; i < p.Length; i++)
            {
                if (char.IsControl(p[i])) return false;
            }
            return true;
        }

        public static bool IsRouteKey(string v)
        {
            return v != null && RouteKey.IsMatch(v);
        }

        public static bool IsReference(string v)
        {
            return v != null && Reference.IsMatch(v);
        }

        public static bool LooksSecret(string v)
        {
            if (string.IsNullOrEmpty(v)) return false;
            return SecretValue.IsMatch(v) || SecretAssignment.IsMatch(v);
        }

        // A reference is a short name. Long digit-heavy strings are treated as a pasted credential.
        public static bool LooksLikeRawToken(string v)
        {
            if (string.IsNullOrEmpty(v) || v.Length < 24) return false;
            int digits = 0;
            for (int i = 0; i < v.Length; i++)
            {
                if (v[i] >= '0' && v[i] <= '9') digits++;
            }
            return digits >= 6;
        }

        public static string Validate(HubSettings s)
        {
            if (s.Language != "ru" && s.Language != "en") return "err.lang";
            if (s.Theme != "system" && s.Theme != "light" && s.Theme != "dark") return "err.type";
            if (LooksSecret(s.TelegramRouteKey) || LooksSecret(s.TelegramTokenRef) || LooksSecret(s.CodexRouteKey) || LooksSecret(s.CodexHomePath))
                return "err.secret";
            if (LooksLikeRawToken(s.TelegramTokenRef)) return "err.secret";
            if (s.TelegramRouteKey.Length > 0 && !RouteKey.IsMatch(s.TelegramRouteKey)) return "err.routeKey";
            if (s.CodexRouteKey.Length > 0 && !RouteKey.IsMatch(s.CodexRouteKey)) return "err.routeKey";
            if (s.TelegramTokenRef.Length > 0 && !Reference.IsMatch(s.TelegramTokenRef)) return "err.ref";
            if (s.CodexHomePath.Length > 0 && !IsLocalPath(s.CodexHomePath)) return "err.path";
            if (s.DeliveryMaxAttempts < MinAttempts || s.DeliveryMaxAttempts > MaxAttempts) return "err.range";
            if (s.DeliveryRetryDelaySeconds < MinRetrySeconds || s.DeliveryRetryDelaySeconds > MaxRetrySeconds) return "err.range";
            return null;
        }

        // ---- reading ----

        private static string Parse(string json, HubSettings s, out int dropped)
        {
            dropped = 0;
            object rootObj;
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = MaxFileBytes * 2;
                js.RecursionLimit = 16;
                rootObj = js.DeserializeObject(json);
            }
            catch (Exception)
            {
                return "err.parse";
            }
            Dictionary<string, object> root = rootObj as Dictionary<string, object>;
            if (root == null) return "err.parse";
            object ver;
            if (!root.TryGetValue("schemaVersion", out ver) || !(ver is int) || (int)ver != SchemaVersion) return "err.schema";
            if (ContainsSecret(root)) return "err.secret";

            bool bad = false;
            dropped += Unknown(root, "schemaVersion", "language", "theme", "onboardingCompleted", "window", "routes", "integrations", "delivery");
            s.Language = Str(root, "language", s.Language, ref bad);
            s.Theme = Str(root, "theme", s.Theme, ref bad);
            s.OnboardingCompleted = Bool(root, "onboardingCompleted", s.OnboardingCompleted, ref bad);

            Dictionary<string, object> window = Section(root, "window", ref bad);
            dropped += Unknown(window, "closeToTray");
            s.CloseToTray = Bool(window, "closeToTray", s.CloseToTray, ref bad);

            Dictionary<string, object> routes = Section(root, "routes", ref bad);
            dropped += Unknown(routes, "telegram", "codex");
            Dictionary<string, object> tg = Section(routes, "telegram", ref bad);
            dropped += Unknown(tg, "enabled", "routeKey", "tokenRef");
            s.TelegramEnabled = Bool(tg, "enabled", s.TelegramEnabled, ref bad);
            s.TelegramRouteKey = Str(tg, "routeKey", s.TelegramRouteKey, ref bad);
            s.TelegramTokenRef = Str(tg, "tokenRef", s.TelegramTokenRef, ref bad);
            Dictionary<string, object> cx = Section(routes, "codex", ref bad);
            dropped += Unknown(cx, "enabled", "routeKey", "homePath");
            s.CodexEnabled = Bool(cx, "enabled", s.CodexEnabled, ref bad);
            s.CodexRouteKey = Str(cx, "routeKey", s.CodexRouteKey, ref bad);
            s.CodexHomePath = Str(cx, "homePath", s.CodexHomePath, ref bad);

            Dictionary<string, object> integ = Section(root, "integrations", ref bad);
            dropped += Unknown(integ, "sub2api", "automation");
            Dictionary<string, object> sub2api = Section(integ, "sub2api", ref bad);
            dropped += Unknown(sub2api, "enabled");
            s.Sub2ApiEnabled = Bool(sub2api, "enabled", s.Sub2ApiEnabled, ref bad);
            Dictionary<string, object> auto = Section(integ, "automation", ref bad);
            dropped += Unknown(auto, "enabled");
            s.AutomationEnabled = Bool(auto, "enabled", s.AutomationEnabled, ref bad);

            Dictionary<string, object> del = Section(root, "delivery", ref bad);
            dropped += Unknown(del, "enabled", "notifyOnErrors", "maxAttempts", "retryDelaySeconds");
            s.DeliveryEnabled = Bool(del, "enabled", s.DeliveryEnabled, ref bad);
            s.DeliveryNotifyOnErrors = Bool(del, "notifyOnErrors", s.DeliveryNotifyOnErrors, ref bad);
            s.DeliveryMaxAttempts = Int(del, "maxAttempts", s.DeliveryMaxAttempts, ref bad);
            s.DeliveryRetryDelaySeconds = Int(del, "retryDelaySeconds", s.DeliveryRetryDelaySeconds, ref bad);

            if (bad) return "err.type";
            return Validate(s);
        }

        private static bool ContainsSecret(object node)
        {
            string str = node as string;
            if (str != null) return LooksSecret(str);
            Dictionary<string, object> d = node as Dictionary<string, object>;
            if (d != null)
            {
                foreach (KeyValuePair<string, object> kv in d)
                {
                    string sv = kv.Value as string;
                    if (SecretKeyName.IsMatch(kv.Key) && !(sv != null && sv.Length == 0) && kv.Value != null) return true;
                    if (ContainsSecret(kv.Value)) return true;
                }
                return false;
            }
            IEnumerable list = node as IEnumerable;
            if (list != null)
            {
                foreach (object item in list)
                {
                    if (ContainsSecret(item)) return true;
                }
            }
            return false;
        }

        private static int Unknown(Dictionary<string, object> d, params string[] allowed)
        {
            int n = 0;
            foreach (string k in d.Keys)
            {
                if (Array.IndexOf(allowed, k) < 0) n++;
            }
            return n;
        }

        private static Dictionary<string, object> Section(Dictionary<string, object> d, string key, ref bool bad)
        {
            object v;
            if (!d.TryGetValue(key, out v)) return new Dictionary<string, object>();
            Dictionary<string, object> r = v as Dictionary<string, object>;
            if (r == null)
            {
                bad = true;
                return new Dictionary<string, object>();
            }
            return r;
        }

        private static bool Bool(Dictionary<string, object> d, string key, bool def, ref bool bad)
        {
            object v;
            if (!d.TryGetValue(key, out v)) return def;
            if (v is bool) return (bool)v;
            bad = true;
            return def;
        }

        private static string Str(Dictionary<string, object> d, string key, string def, ref bool bad)
        {
            object v;
            if (!d.TryGetValue(key, out v)) return def;
            string s = v as string;
            if (s != null) return s;
            bad = true;
            return def;
        }

        private static int Int(Dictionary<string, object> d, string key, int def, ref bool bad)
        {
            object v;
            if (!d.TryGetValue(key, out v)) return def;
            if (v is int) return (int)v;
            bad = true;
            return def;
        }

        // ---- writing ----

        private static Dictionary<string, object> Obj(params object[] pairs)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            for (int i = 0; i + 1 < pairs.Length; i += 2) d.Add((string)pairs[i], pairs[i + 1]);
            return d;
        }

        private static string Serialize(HubSettings s)
        {
            Dictionary<string, object> root = Obj(
                "schemaVersion", SchemaVersion,
                "language", s.Language,
                "theme", s.Theme,
                "onboardingCompleted", s.OnboardingCompleted,
                "window", Obj("closeToTray", s.CloseToTray),
                "routes", Obj(
                    "telegram", Obj("enabled", s.TelegramEnabled, "routeKey", s.TelegramRouteKey, "tokenRef", s.TelegramTokenRef),
                    "codex", Obj("enabled", s.CodexEnabled, "routeKey", s.CodexRouteKey, "homePath", s.CodexHomePath)),
                "integrations", Obj(
                    "sub2api", Obj("enabled", s.Sub2ApiEnabled),
                    "automation", Obj("enabled", s.AutomationEnabled)),
                "delivery", Obj(
                    "enabled", s.DeliveryEnabled,
                    "notifyOnErrors", s.DeliveryNotifyOnErrors,
                    "maxAttempts", s.DeliveryMaxAttempts,
                    "retryDelaySeconds", s.DeliveryRetryDelaySeconds));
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
                b.Append("{\r\n");
                int i = 0;
                foreach (KeyValuePair<string, object> kv in d)
                {
                    b.Append(' ', (indent + 1) * 2);
                    WriteString(b, kv.Key);
                    b.Append(": ");
                    WriteValue(b, kv.Value, indent + 1);
                    i++;
                    if (i < d.Count) b.Append(',');
                    b.Append("\r\n");
                }
                b.Append(' ', indent * 2);
                b.Append('}');
                return;
            }
            if (v is bool)
            {
                b.Append((bool)v ? "true" : "false");
                return;
            }
            if (v is int)
            {
                b.Append(((int)v).ToString(CultureInfo.InvariantCulture));
                return;
            }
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
                else if (c < ' ' || c == '\u2028' || c == '\u2029')
                    b.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else b.Append(c);
            }
            b.Append('"');
        }
    }
}
