// ABrosko Desktop Hub - local automation.json editor for quota automation (schemaVersion 2).
// Saved choices only: this file is the single thing written here, with the same synchronized compare-and-swap
// as the route catalog. Routes are referred to by their catalog key; chat, user and thread stay in
// route-catalog.json. A schemaVersion 1 file is never converted silently: it is imported into the form for
// review and replaced only by an explicit, confirmed save (the previous file is kept as automation.json.bak).
// Status is shown apart from the saved choices. What the worker reports comes from automation-status.json
// (AutomationStatus.cs), read again on every load, reload and after the history window; automation.sqlite is
// never opened. Dispatch is presented as active only when a recent worker report says it is armed.
// The "cancel" list (opaque plan references) is kept as loaded on every save; a reference is added only by
// an explicit cancel from the history window, which writes the loaded file, never the unsaved form.
// Prompt and delay rules mirror packages/automation/automation-config.cjs.
// All user-facing text lives in Strings.cs ("auto.*"). C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Globalization;
    using System.Text;
    using System.Text.RegularExpressions;
    using System.Windows.Forms;

    internal sealed class AutoRoute
    {
        public string Key = "";
        public bool Enabled;
        public long? DelayMs;                      // null = as in the general settings
        public string Prompt;                      // null = as in the general settings
        public bool?[] Conditions = new bool?[5];  // null = as in the general settings; order of AutomationFile.ConditionNames

        public bool HasConditions
        {
            get
            {
                for (int i = 0; i < Conditions.Length; i++)
                {
                    if (Conditions[i].HasValue) return true;
                }
                return false;
            }
        }
    }

    internal sealed class AutoConfig
    {
        public bool Enabled;
        public string Mode = "observe";            // "observe" or "dispatch"
        public long DelayMs = AutomationFile.DefaultDelayMs;
        public string Prompt = "Продолжай выполнение предыдущей задачи с места остановки.";
        public bool[] Conditions = { true, true, true, true, true };
        public long? ProbeIntervalMs;              // null = not written; the worker uses its own default
        public List<AutoRoute> Routes = new List<AutoRoute>();
        public List<string> Cancel = new List<string>(); // opaque plan references, in file order

        // The same choices with one more cancelled plan; this object is left unchanged.
        public AutoConfig WithCancel(List<string> requests)
        {
            AutoConfig c = (AutoConfig)MemberwiseClone();
            c.Cancel = requests;
            return c;
        }
    }

    internal enum AutoState { Missing, Ok, Legacy, Unusable }

    internal sealed class AutoLoad
    {
        public AutoState State;
        public long Revision;                      // 0 unless State is Ok
        public AutoConfig Config = new AutoConfig();
        public List<long> LegacyChats = new List<long>(); // schemaVersion 1 "chats", for the import review
        public string Stamp;                       // null when the file did not exist at load time
    }

    // UI-free file logic. Strict: unknown fields or out-of-range values make the file unusable.
    internal static class AutomationFile
    {
        public const string FileName = "automation.json";
        public const long DefaultDelayMs = 180000;
        public const long MaxDelayMs = 86400000;
        public const long MinProbeMs = 15000;
        public const long MaxProbeMs = 600000;
        public const int MaxSelectedRoutes = 8;
        public const int MaxPrompt = 500;
        public const int MaxCancel = 20;
        private static readonly Regex RefRule = new Regex("^[a-f0-9]{12}\\z");
        public static readonly string[] ConditionNames = { "onlyUnfinished", "skipIfWorking", "skipIfManuallyContinued", "skipArchived", "waitForCurrentTask" };

        // A continuation prompt may never grant or imply consent, and may never carry secrets.
        private static readonly Regex ApprovalLike = new Regex(
            "\\b(approve[ds]?|accept(?:ed)?|grant(?:ed)?|allow(?:ed)?|yes to all|bypass|override)\\b"
            + "|" + L.ConsentWords,
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        private static readonly Regex CredentialLike = new Regex(
            "(token|secret|password|api[_-]?key|bearer)\\s*[:=]|\\bsk-[A-Za-z0-9]{10,}|\\b[0-9]{6,}:[A-Za-z0-9_-]{20,}",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        public static string PathFor(string directory)
        {
            return System.IO.Path.Combine(directory, FileName);
        }

        // An opaque plan reference as the worker reports it: 12 lowercase hexadecimal characters.
        public static bool IsRef(string v)
        {
            return v != null && RefRule.IsMatch(v);
        }

        // Returns a resource key, or null when the (trimmed) prompt is acceptable.
        public static string PromptError(string text)
        {
            if (text == null) return "auto.err.prompt";
            string t = text.Trim();
            if (t.Length == 0 || t.Length > MaxPrompt || LocalJson.HasControl(t)) return "auto.err.prompt";
            if (ApprovalLike.IsMatch(t) || CredentialLike.IsMatch(t) || SettingsStore.LooksSecret(t)) return "auto.err.promptUnsafe";
            return null;
        }

        public static string Validate(AutoConfig c)
        {
            if (c.Mode != "observe" && c.Mode != "dispatch") return "auto.err.mode";
            if (c.DelayMs < 0 || c.DelayMs > MaxDelayMs) return "auto.err.delay";
            string error = PromptError(c.Prompt);
            if (error != null) return error;
            if (c.ProbeIntervalMs.HasValue && (c.ProbeIntervalMs.Value < MinProbeMs || c.ProbeIntervalMs.Value > MaxProbeMs)) return "auto.err.probe";
            if (c.Conditions == null || c.Conditions.Length != ConditionNames.Length) return "auto.err.write";
            if (c.Routes.Count > RouteCatalogFile.MaxRoutes) return "auto.err.routes";
            bool dispatch = c.Enabled && c.Mode == "dispatch";
            for (int i = 0; dispatch && i < ConditionNames.Length - 1; i++)
                if (!c.Conditions[i]) return "auto.err.dispatchConditions";
            int selected = 0;
            for (int i = 0; i < c.Routes.Count; i++)
            {
                AutoRoute r = c.Routes[i];
                if (r.Enabled) selected++;
                if (!RouteCatalogFile.IsKey(r.Key)) return "auto.err.routes";
                for (int j = 0; j < i; j++)
                {
                    if (c.Routes[j].Key == r.Key) return "auto.err.routes";
                }
                if (r.DelayMs.HasValue && (r.DelayMs.Value < 0 || r.DelayMs.Value > MaxDelayMs)) return "auto.err.delay";
                if (r.Prompt != null)
                {
                    error = PromptError(r.Prompt);
                    if (error != null) return error;
                }
                if (r.Conditions == null || r.Conditions.Length != ConditionNames.Length) return "auto.err.write";
                for (int j = 0; dispatch && r.Enabled && j < ConditionNames.Length - 1; j++)
                    if (r.Conditions[j] == false) return "auto.err.dispatchConditions";
            }
            if (c.Enabled && (selected < 1 || selected > MaxSelectedRoutes)) return "auto.err.routeCount";
            if (c.Cancel == null || c.Cancel.Count > MaxCancel) return "auto.err.cancel";
            for (int i = 0; i < c.Cancel.Count; i++)
            {
                if (!IsRef(c.Cancel[i]) || c.Cancel.IndexOf(c.Cancel[i]) != i) return "auto.err.cancel";
            }
            return null;
        }

        // Partial object: only the five known names, booleans only.
        private static bool ReadConditions(object v, bool?[] target)
        {
            Dictionary<string, object> d = v as Dictionary<string, object>;
            if (d == null || !LocalJson.OnlyKeys(d, ConditionNames)) return false;
            for (int i = 0; i < ConditionNames.Length; i++)
            {
                object x;
                if (!d.TryGetValue(ConditionNames[i], out x)) continue;
                if (!(x is bool)) return false;
                target[i] = (bool)x;
            }
            return true;
        }

        private static bool ParseCurrent(Dictionary<string, object> root, AutoLoad r)
        {
            if (!LocalJson.OnlyKeys(root, "schemaVersion", "revision", "enabled", "mode", "routes", "delayMs", "prompt", "conditions", "probeIntervalMs", "cancel")) return false;
            AutoConfig c = r.Config;
            long n;
            if (!LocalJson.TryInt(LocalJson.Get(root, "revision"), 1, int.MaxValue, out n)) return false;
            r.Revision = n;
            object on = LocalJson.Get(root, "enabled");
            if (!(on is bool)) return false;
            c.Enabled = (bool)on;
            if (root.ContainsKey("mode")) c.Mode = LocalJson.Get(root, "mode") as string;
            if (root.ContainsKey("prompt")) c.Prompt = LocalJson.Get(root, "prompt") as string;
            if (c.Mode == null || c.Prompt == null) return false;
            if (root.ContainsKey("delayMs") && !LocalJson.TryInt(LocalJson.Get(root, "delayMs"), 0, MaxDelayMs, out c.DelayMs)) return false;
            if (root.ContainsKey("probeIntervalMs"))
            {
                if (!LocalJson.TryInt(LocalJson.Get(root, "probeIntervalMs"), MinProbeMs, MaxProbeMs, out n)) return false;
                c.ProbeIntervalMs = n;
            }
            if (root.ContainsKey("conditions"))
            {
                bool?[] given = new bool?[ConditionNames.Length];
                if (!ReadConditions(LocalJson.Get(root, "conditions"), given)) return false;
                for (int i = 0; i < given.Length; i++)
                {
                    if (given[i].HasValue) c.Conditions[i] = given[i].Value;
                }
            }
            IList list = !c.Enabled && !root.ContainsKey("routes") ? new ArrayList() : LocalJson.Get(root, "routes") as IList;
            if (list == null || list.Count > RouteCatalogFile.MaxRoutes) return false;
            foreach (object item in list)
            {
                Dictionary<string, object> d = item as Dictionary<string, object>;
                if (d == null || !LocalJson.OnlyKeys(d, "key", "enabled", "delayMs", "prompt", "conditions")) return false;
                AutoRoute route = new AutoRoute();
                route.Key = LocalJson.Get(d, "key") as string;
                object routeOn = LocalJson.Get(d, "enabled");
                if (route.Key == null || (d.ContainsKey("enabled") && !(routeOn is bool))) return false;
                route.Enabled = !d.ContainsKey("enabled") || (bool)routeOn;
                if (d.ContainsKey("delayMs"))
                {
                    if (!LocalJson.TryInt(LocalJson.Get(d, "delayMs"), 0, MaxDelayMs, out n)) return false;
                    route.DelayMs = n;
                }
                if (d.ContainsKey("prompt"))
                {
                    route.Prompt = LocalJson.Get(d, "prompt") as string;
                    if (route.Prompt == null) return false;
                }
                if (d.ContainsKey("conditions") && !ReadConditions(LocalJson.Get(d, "conditions"), route.Conditions)) return false;
                c.Routes.Add(route);
            }
            if (root.ContainsKey("cancel"))
            {
                IList refs = LocalJson.Get(root, "cancel") as IList;
                if (refs == null || refs.Count > MaxCancel) return false;
                foreach (object item in refs)
                {
                    string planRef = item as string;
                    if (planRef == null) return false;
                    c.Cancel.Add(planRef);
                }
            }
            return Validate(c) == null;
        }

        // schemaVersion 1: { enabled, mode: "observe", chats: [...], delayMs, prompt, probeIntervalMs }.
        private static bool ParseLegacy(Dictionary<string, object> root, AutoLoad r)
        {
            if (!LocalJson.OnlyKeys(root, "schemaVersion", "enabled", "mode", "chats", "delayMs", "prompt", "probeIntervalMs")) return false;
            AutoConfig c = r.Config;
            object on = LocalJson.Get(root, "enabled");
            if (root.ContainsKey("enabled") && !(on is bool)) return false;
            c.Enabled = on is bool && (bool)on;
            if (root.ContainsKey("mode") && (LocalJson.Get(root, "mode") as string) != "observe") return false;
            c.Mode = "observe";
            long n;
            if (root.ContainsKey("delayMs") && !LocalJson.TryInt(LocalJson.Get(root, "delayMs"), 0, MaxDelayMs, out c.DelayMs)) return false;
            if (root.ContainsKey("probeIntervalMs"))
            {
                if (!LocalJson.TryInt(LocalJson.Get(root, "probeIntervalMs"), MinProbeMs, MaxProbeMs, out n)) return false;
                c.ProbeIntervalMs = n;
            }
            // An absent or unacceptable prompt is left empty, so the review has to supply one.
            string prompt = LocalJson.Get(root, "prompt") as string;
            c.Prompt = prompt != null && PromptError(prompt) == null ? prompt : "";
            IList chats = LocalJson.Get(root, "chats") as IList;
            if (chats != null)
            {
                foreach (object item in chats)
                {
                    if (!LocalJson.TryInt(item, 1, LocalJson.MaxSafe, out n)) return false;
                    if (!r.LegacyChats.Contains(n)) r.LegacyChats.Add(n);
                }
            }
            else if (root.ContainsKey("chats")) return false;
            return true;
        }

        public static AutoLoad Load(string directory)
        {
            AutoLoad r = new AutoLoad();
            string path = PathFor(directory);
            r.Stamp = LocalJson.Stamp(path);
            if (r.Stamp == null)
            {
                r.State = AutoState.Missing;
                return r;
            }
            r.State = AutoState.Unusable;
            Dictionary<string, object> root = LocalJson.Read(path);
            long version;
            if (root != null && LocalJson.TryInt(LocalJson.Get(root, "schemaVersion"), 1, 2, out version))
            {
                if (version == 2 && ParseCurrent(root, r)) r.State = AutoState.Ok;
                else if (version == 1 && ParseLegacy(root, r)) r.State = AutoState.Legacy;
            }
            if (r.State == AutoState.Unusable)
            {
                r.Revision = 0;
                r.Config = new AutoConfig();
                r.LegacyChats.Clear();
            }
            return r;
        }

        private static string Serialize(AutoConfig c, long revision)
        {
            Dictionary<string, object> root = new Dictionary<string, object>();
            root["schemaVersion"] = 2;
            root["revision"] = revision;
            root["enabled"] = c.Enabled;
            root["mode"] = c.Mode;
            root["delayMs"] = c.DelayMs;
            root["prompt"] = c.Prompt.Trim();
            Dictionary<string, object> conditions = new Dictionary<string, object>();
            for (int i = 0; i < ConditionNames.Length; i++) conditions[ConditionNames[i]] = c.Conditions[i];
            root["conditions"] = conditions;
            if (c.ProbeIntervalMs.HasValue) root["probeIntervalMs"] = c.ProbeIntervalMs.Value;
            List<object> list = new List<object>();
            for (int i = 0; i < c.Routes.Count; i++)
            {
                AutoRoute r = c.Routes[i];
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["key"] = r.Key;
                d["enabled"] = r.Enabled;
                if (r.DelayMs.HasValue) d["delayMs"] = r.DelayMs.Value;
                if (r.Prompt != null) d["prompt"] = r.Prompt.Trim();
                if (r.HasConditions)
                {
                    Dictionary<string, object> own = new Dictionary<string, object>();
                    for (int k = 0; k < ConditionNames.Length; k++)
                    {
                        if (r.Conditions[k].HasValue) own[ConditionNames[k]] = r.Conditions[k].Value;
                    }
                    d["conditions"] = own;
                }
                list.Add(d);
            }
            root["routes"] = list;
            if (c.Cancel.Count > 0)
            {
                List<object> refs = new List<object>();
                for (int i = 0; i < c.Cancel.Count; i++) refs.Add(c.Cancel[i]);
                root["cancel"] = refs;
            }
            return LocalJson.Write(root);
        }

        // Writes schemaVersion 2 as revision + 1 (1 for a new or imported file). An unusable file is never
        // overwritten. Returns a resource key, or null on success.
        public static string Save(string directory, AutoConfig c, AutoLoad loaded)
        {
            if (loaded.State == AutoState.Unusable) return "auto.err.unusable";
            string error = Validate(c);
            if (error != null) return error;
            long expected = loaded.State == AutoState.Ok ? loaded.Revision : 0;
            string json = Serialize(c, expected + 1);
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            Dictionary<string, object> again = LocalJson.Parse(json);
            if (bytes.Length > LocalJson.MaxBytes || again == null || !ParseCurrent(again, new AutoLoad())) return "auto.err.write";
            string code = LocalJson.Swap(PathFor(directory), loaded.Stamp, expected, bytes);
            return code == null ? null : "auto.err." + code;
        }
    }

    internal sealed class AutomationDialog : HubDialog
    {
        // One catalog route and what the form currently holds for it.
        private sealed class Row
        {
            public string Key, Label;
            public bool CatalogOn;
            public bool Include, OwnDelay, OwnPrompt;
            public string DelayText = "", PromptText = "";
            public long DelayMs = -1; // value loaded from the file, kept exactly while its text is unchanged
            public CheckState[] Conditions = new CheckState[5];

            public bool HasOwn
            {
                get
                {
                    if (OwnDelay || OwnPrompt) return true;
                    for (int i = 0; i < Conditions.Length; i++)
                    {
                        if (Conditions[i] != CheckState.Indeterminate) return true;
                    }
                    return false;
                }
            }
        }

        private readonly string home;
        private readonly int width, pillX;
        private readonly int[] pillY = new int[3];
        private readonly string[] pillCaption = new string[3];
        private readonly Pill[] pills = new Pill[3];
        private readonly CheckBox enabled, include, ownDelay, ownPrompt;
        private readonly ComboBox mode;
        private readonly TextBox delay, probe, prompt, routeDelay, routePrompt;
        private readonly CheckBox[] conditions = new CheckBox[5];
        private readonly CheckBox[] routeConditions = new CheckBox[5];
        private readonly ListView list;
        private readonly Label message, statusNote;
        private readonly Button save;
        private readonly List<Row> rows = new List<Row>();
        private AutoLoad loaded;
        private AutoStatus status;
        private CatalogLoad catalog;
        private long loadedDelay = -1, loadedProbe = -1;
        private int current = -1;
        private bool filling;

        // home: SettingsStore.DirectoryPath.
        public AutomationDialog(string home) : base(L.T("auto.title"))
        {
            this.home = home;
            Palette p = Theme.P;
            width = Theme.S(720);
            int y = pad;
            y = AddText(L.T("auto.intro"), pad, y, width, p.Text).Bottom + gap;

            // ---- status, apart from the saved choices ----
            y = AddHeading(L.T("auto.status"), pad, y, width).Bottom + Theme.S(2);
            int captionW = Theme.S(200);
            pillX = pad + captionW + gap;
            string[] captions = { "auto.status.saved", "auto.status.worker", "auto.status.dispatch" };
            for (int i = 0; i < captions.Length; i++)
            {
                pillCaption[i] = L.T(captions[i]);
                Label caption = AddCaption(pillCaption[i], pad, y, captionW);
                caption.Height = Theme.S(24);
                caption.TextAlign = ContentAlignment.MiddleLeft;
                pillY[i] = y + Theme.S(1);
                y += Theme.S(26);
            }
            statusNote = AddNote(pad, y + Theme.S(2), width, Theme.S(68));
            y = statusNote.Bottom + gap;

            // ---- general settings ----
            y = AddHeading(L.T("auto.general"), pad, y, width).Bottom + Theme.S(2);
            int onW = Theme.S(210), modeW = Theme.S(200), delayW = Theme.S(120);
            // The check box sits on the input line of the captioned fields beside it (caption 20 + 2).
            enabled = AddCheck(L.T("auto.enabled"), pad, y + Theme.S(22), onW, false);
            mode = AddCombo(L.T("auto.mode"), pad + onW + gap, y, modeW, L.T("auto.mode.observe"), L.T("auto.mode.dispatch"));
            delay = AddField(L.T("auto.delay"), mode.Right + gap, y, delayW, 6);
            probe = AddField(L.T("auto.probe"), delay.Right + gap, y, pad + width - delay.Right - gap, 6);
            y = mode.Bottom + gap;
            prompt = AddField(L.T("auto.prompt"), pad, y, width, AutomationFile.MaxPrompt);
            y = prompt.Bottom + Theme.S(6);
            int third = (width - 2 * gap) / 3;
            for (int i = 0; i < conditions.Length; i++)
            {
                conditions[i] = AddCheck(L.T("auto.cond." + AutomationFile.ConditionNames[i]), pad + (i % 3) * (third + gap), y + (i / 3) * Theme.S(24), third, true);
                conditions[i].CheckedChanged += delegate { Edited(); };
            }
            y += 2 * Theme.S(24) + gap;
            enabled.CheckedChanged += delegate { Edited(); };
            mode.SelectedIndexChanged += delegate { Edited(); };
            delay.TextChanged += delegate { Edited(); };
            probe.TextChanged += delegate { Edited(); };
            prompt.TextChanged += delegate { Edited(); };

            // ---- routes ----
            y = AddHeading(L.T("auto.routes"), pad, y, width).Bottom + Theme.S(2);
            y = AddText(L.T("auto.routes.note"), pad, y, width, p.Muted).Bottom + Theme.S(4);
            list = Ui.MakeList(new int[] { 120, 190, 150 },
                L.T("catalog.col.key"), L.T("catalog.col.label"), L.T("auto.col.catalog"), L.T("auto.col.auto"));
            list.SetBounds(pad, y, width, Theme.S(104));
            Ui.FillLastColumn(list);
            list.AccessibleName = L.T("auto.routes");
            list.SelectedIndexChanged += delegate
            {
                if (filling) return;
                current = list.SelectedIndices.Count > 0 ? list.SelectedIndices[0] : -1;
                ShowRoute();
            };
            Place(list);
            y = list.Bottom + Theme.S(8);

            int checkW = Theme.S(230);
            include = AddCheck(L.T("auto.route.include"), pad, y, checkW, false);
            ownDelay = AddCheck(L.T("auto.route.ownDelay"), pad + checkW + gap, y, checkW, false);
            routeDelay = Ui.MakeTextBox(Theme.S(100), 6);
            routeDelay.Location = new Point(ownDelay.Right + gap, y);
            routeDelay.AccessibleName = L.T("auto.route.ownDelay");
            Place(routeDelay);
            y = Math.Max(include.Bottom, routeDelay.Bottom) + Theme.S(6);
            ownPrompt = AddCheck(L.T("auto.route.ownPrompt"), pad, y, checkW, false);
            routePrompt = Ui.MakeTextBox(width - checkW - gap, AutomationFile.MaxPrompt);
            routePrompt.Location = new Point(pad + checkW + gap, y);
            routePrompt.AccessibleName = L.T("auto.route.ownPrompt");
            Place(routePrompt);
            y = Math.Max(ownPrompt.Bottom, routePrompt.Bottom) + Theme.S(6);
            for (int i = 0; i < routeConditions.Length; i++)
            {
                CheckBox c = AddCheck(L.T("auto.cond." + AutomationFile.ConditionNames[i]), pad + (i % 3) * (third + gap), y + (i / 3) * Theme.S(24), third, true);
                c.ThreeState = true;
                c.AccessibleDescription = L.T("auto.route.inherit");
                c.CheckStateChanged += delegate { RouteEdited(); };
                routeConditions[i] = c;
            }
            y += 2 * Theme.S(24) + Theme.S(6);
            include.CheckedChanged += delegate { RouteEdited(); };
            ownDelay.CheckedChanged += delegate { RouteEdited(); };
            ownPrompt.CheckedChanged += delegate { RouteEdited(); };
            routeDelay.TextChanged += delegate { RouteEdited(); };
            routePrompt.TextChanged += delegate { RouteEdited(); };

            message = AddNote(pad, y, width, Theme.S(52));
            y = message.Bottom + gap;

            save = Ui.MakeButton(L.T("auto.save"), true);
            Button reload = Ui.MakeButton(L.T("catalog.reload"), false);
            Button history = Ui.MakeButton(L.T("auto.hist.open"), false);
            Button close = Ui.MakeButton(L.T("route.close"), false);
            save.Location = new Point(pad, y);
            reload.Location = new Point(save.Right + gap, y);
            history.Location = new Point(reload.Right + gap, y);
            close.Location = new Point(pad + width - close.Width, y);
            save.Click += delegate { SaveFile(); };
            reload.Click += delegate { Reload(null); };
            history.Click += delegate
            {
                using (AutomationHistoryDialog dialog = new AutomationHistoryDialog(this.home, this)) dialog.ShowDialog(this);
                ShowStatus(); // the report may have moved on while the history was open
            };
            // Shown modally: the dialog result closes it, through the unsaved-changes prompt, exactly once.
            close.DialogResult = DialogResult.Cancel;
            CancelButton = close;
            Place(save);
            Place(reload);
            Place(history);
            Place(close);
            y = save.Bottom + pad;

            Finish(width, y);
            Reload(null);
        }

        // ---- used by the history window ----

        // Revision of the loaded automation.json; 0 when there is no usable version 2 file.
        internal long SavedRevision
        {
            get { return loaded.State == AutoState.Ok ? loaded.Revision : 0; }
        }

        internal bool IsCancelRequested(string planRef)
        {
            return loaded.State == AutoState.Ok && loaded.Config.Cancel.Contains(planRef);
        }

        // Localized reason why a plan cannot be cancelled right now, or null. Nothing is written.
        internal string CancelBlock(string planRef)
        {
            if (dirty) return L.T("auto.cancel.dirty");
            if (loaded.State != AutoState.Ok) return L.T("auto.cancel.noFile");
            if (!string.Equals(LocalJson.Stamp(AutomationFile.PathFor(home)), loaded.Stamp, StringComparison.Ordinal)) return L.T("auto.cancel.stale");
            if (!AutomationFile.IsRef(planRef)) return L.T("auto.cancel.gone");
            if (loaded.Config.Cancel.Contains(planRef)) return L.T("auto.cancel.already");
            if (PendingCancelRefs().Count >= AutomationFile.MaxCancel) return L.T("auto.cancel.full");
            return null;
        }

        private List<string> PendingCancelRefs()
        {
            AutoStatus latest = AutomationStatusFile.Load(home);
            var pending = new List<string>(loaded.Config.Cancel);
            if (latest.FileState != AutoStatusState.Ok || latest.Revision < SavedRevision) return pending;
            foreach (AutoPlan p in latest.Plans)
                if (latest.CountRef(p.Ref) == 1 && (p.Status == "cancelled" || p.Status == "skipped" ||
                    p.Status == "queued" || p.Status == "unknown_dispatch")) pending.Remove(p.Ref);
            return pending;
        }

        // Adds the reference to the cancel list of the file exactly as it was loaded (the form has no unsaved
        // edits at this point) and writes it with the usual stamp and revision compare-and-swap.
        // Returns localized text when nothing was written, or null on success.
        internal string RequestCancel(string planRef)
        {
            string block = CancelBlock(planRef);
            if (block != null) return block;
            List<string> requests = PendingCancelRefs();
            requests.Add(planRef);
            string error = AutomationFile.Save(home, loaded.Config.WithCancel(requests), loaded);
            if (error != null) return L.T(error);
            string selected = current >= 0 && current < rows.Count ? rows[current].Key : null;
            Reload(selected);
            Say(message, L.F("auto.cancel.saved", loaded.Revision), false);
            return null;
        }

        // ---- seconds in the form, milliseconds in the file ----

        private static string SecText(long ms)
        {
            return ((ms + 500) / 1000).ToString(CultureInfo.InvariantCulture);
        }

        // A value loaded from the file is kept exactly while its text is unchanged.
        private static bool TrySec(string text, long loadedMs, long minSec, long maxSec, out long ms)
        {
            ms = 0;
            string t = text.Trim();
            if (loadedMs >= 0 && t == SecText(loadedMs))
            {
                ms = loadedMs;
                return true;
            }
            if (t.Length == 0 || t.Length > 6) return false;
            for (int i = 0; i < t.Length; i++)
            {
                if (t[i] < '0' || t[i] > '9') return false;
            }
            long n = long.Parse(t, CultureInfo.InvariantCulture);
            if (n < minSec || n > maxSec) return false;
            ms = n * 1000;
            return true;
        }

        // ---- status ----

        private void SetPill(int index, string text, string kind)
        {
            if (pills[index] != null)
            {
                Controls.Remove(pills[index]);
                pills[index].Dispose();
            }
            Pill pill = new Pill(text, kind);
            pill.BackColor = Theme.P.Ground;
            pill.AccessibleName = pillCaption[index] + ": " + text;
            pill.Width = Math.Min(pill.Width, pad + width - pillX);
            // Positions are relative to the scrolled origin when the dialog scrolls on a small screen.
            pill.Location = new Point(pillX + AutoScrollPosition.X, pillY[index] + AutoScrollPosition.Y);
            Controls.Add(pill);
            pills[index] = pill;
        }

        // First row: the file as loaded from disk, never the unsaved edits in the form. Second and third rows:
        // what the worker last reported, read again here. A report that is missing, unreadable or old never
        // shows sending as active.
        private void ShowStatus()
        {
            status = AutomationStatusFile.Load(home);
            bool reported = status.FileState == AutoStatusState.Ok;
            bool live = reported && !AutoStatusText.IsOld(status);
            AutoConfig c = loaded.Config;
            int on = 0;
            for (int i = 0; i < c.Routes.Count; i++)
            {
                if (c.Routes[i].Enabled) on++;
            }
            bool dispatch = false;
            if (loaded.State == AutoState.Missing) SetPill(0, L.T("auto.saved.missing"), "neutral");
            else if (loaded.State == AutoState.Unusable) SetPill(0, L.T("auto.saved.unusable"), "warn");
            else if (loaded.State == AutoState.Legacy) SetPill(0, L.T("auto.saved.legacy"), "warn");
            else if (!c.Enabled) SetPill(0, L.T("auto.saved.off"), "neutral");
            else if (c.Mode == "dispatch")
            {
                dispatch = true;
                SetPill(0, L.F("auto.saved.dispatch", on), "warn");
            }
            else SetPill(0, L.F("auto.saved.observe", on), "info");

            if (status.FileState == AutoStatusState.Missing) SetPill(1, L.T("auto.worker.none"), "neutral");
            else if (!reported) SetPill(1, L.T("auto.worker.unusable"), "warn");
            else if (!live)
                SetPill(1, string.Format(L.Culture, L.T("auto.worker.old"), AutoStatusText.State(status), AutoStatusText.Age(status.UpdatedAt)), "warn");
            else
            {
                string s = status.State;
                string kind = s == "off" ? "neutral" : s == "observing" || s == "dispatch_held" ? "info" : s == "dispatch_armed" ? "warn" : "neg";
                SetPill(1, AutoStatusText.State(status), kind);
            }

            if (live && status.State == "dispatch_armed") SetPill(2, L.T("auto.dispatch.armed"), "warn");
            else if (live && status.State == "dispatch_held") SetPill(2, L.T("auto.dispatch.held"), "info");
            else SetPill(2, L.T(dispatch ? "auto.dispatch.requested" : "auto.dispatch.off"), dispatch ? "warn" : "neutral");

            Say(statusNote, AutoStatusText.Report(status, SavedRevision), status.FileState == AutoStatusState.Unusable);
        }

        // ---- form state ----

        private void Edited()
        {
            if (!filling) dirty = true;
        }

        private string CatalogText(Row row)
        {
            return L.T(row.CatalogOn ? "catalog.state.on" : "catalog.state.off");
        }

        private string AutoText(Row row)
        {
            string text = L.T(row.Include ? "auto.row.on" : "auto.row.off");
            return row.HasOwn ? text + ", " + L.T("auto.row.own") : text;
        }

        private void ShowRoute()
        {
            filling = true;
            bool usable = loaded.State != AutoState.Unusable;
            Row row = current >= 0 && current < rows.Count ? rows[current] : null;
            bool on = usable && row != null;
            include.Enabled = on;
            ownDelay.Enabled = on;
            ownPrompt.Enabled = on;
            include.Checked = row != null && row.Include;
            ownDelay.Checked = row != null && row.OwnDelay;
            ownPrompt.Checked = row != null && row.OwnPrompt;
            routeDelay.Text = row == null ? "" : row.DelayText;
            routePrompt.Text = row == null ? "" : row.PromptText;
            SetLocked(routeDelay, !on || !row.OwnDelay);
            SetLocked(routePrompt, !on || !row.OwnPrompt);
            for (int i = 0; i < routeConditions.Length; i++)
            {
                routeConditions[i].Enabled = on;
                routeConditions[i].CheckState = row == null ? CheckState.Indeterminate : row.Conditions[i];
            }
            filling = false;
        }

        // Keeps the selected route's row in step with its controls.
        private void RouteEdited()
        {
            if (filling || current < 0 || current >= rows.Count) return;
            Row row = rows[current];
            filling = true;
            // Turning on an own value starts from the general one.
            if (ownDelay.Checked && !row.OwnDelay && routeDelay.Text.Trim().Length == 0) routeDelay.Text = delay.Text.Trim();
            if (ownPrompt.Checked && !row.OwnPrompt && routePrompt.Text.Trim().Length == 0) routePrompt.Text = prompt.Text.Trim();
            filling = false;
            row.Include = include.Checked;
            row.OwnDelay = ownDelay.Checked;
            row.OwnPrompt = ownPrompt.Checked;
            row.DelayText = routeDelay.Text;
            row.PromptText = routePrompt.Text;
            for (int i = 0; i < routeConditions.Length; i++) row.Conditions[i] = routeConditions[i].CheckState;
            SetLocked(routeDelay, !row.OwnDelay);
            SetLocked(routePrompt, !row.OwnPrompt);
            list.Items[current].SubItems[3].Text = AutoText(row);
            dirty = true;
        }

        private void Reload(string selectKey)
        {
            loaded = AutomationFile.Load(home);
            catalog = RouteCatalogFile.Load(home);
            AutoConfig c = loaded.Config;
            bool usable = loaded.State != AutoState.Unusable;
            bool legacy = loaded.State == AutoState.Legacy;

            rows.Clear();
            int matched = 0;
            HashSet<long> matchedChats = new HashSet<long>();
            HashSet<string> known = new HashSet<string>();
            for (int i = 0; i < catalog.Routes.Count; i++)
            {
                CatalogRoute route = catalog.Routes[i];
                known.Add(route.Key);
                Row row = new Row();
                row.Key = route.Key;
                row.Label = route.Label;
                row.CatalogOn = route.Enabled;
                for (int k = 0; k < row.Conditions.Length; k++) row.Conditions[k] = CheckState.Indeterminate;
                AutoRoute entry = null;
                for (int k = 0; k < c.Routes.Count; k++)
                {
                    if (c.Routes[k].Key == route.Key) entry = c.Routes[k];
                }
                if (entry != null)
                {
                    row.Include = entry.Enabled;
                    if (entry.DelayMs.HasValue)
                    {
                        row.OwnDelay = true;
                        row.DelayMs = entry.DelayMs.Value;
                        row.DelayText = SecText(row.DelayMs);
                    }
                    if (entry.Prompt != null)
                    {
                        row.OwnPrompt = true;
                        row.PromptText = entry.Prompt;
                    }
                    for (int k = 0; k < row.Conditions.Length; k++)
                    {
                        if (entry.Conditions[k].HasValue) row.Conditions[k] = entry.Conditions[k].Value ? CheckState.Checked : CheckState.Unchecked;
                    }
                }
                else if (legacy && route.Enabled && loaded.LegacyChats.Contains(route.ChatId))
                {
                    // Import review: a chat selected in the schema 1 file selects its catalog routes.
                    row.Include = true;
                    matched++;
                    matchedChats.Add(route.ChatId);
                }
                rows.Add(row);
            }
            int stale = 0;
            for (int k = 0; k < c.Routes.Count; k++)
            {
                if (!known.Contains(c.Routes[k].Key)) stale++;
            }

            filling = true;
            enabled.Checked = c.Enabled;
            mode.SelectedIndex = c.Mode == "dispatch" ? 1 : 0;
            loadedDelay = loaded.State == AutoState.Missing ? -1 : c.DelayMs;
            loadedProbe = c.ProbeIntervalMs.HasValue ? c.ProbeIntervalMs.Value : -1;
            delay.Text = SecText(c.DelayMs);
            probe.Text = loadedProbe >= 0 ? SecText(loadedProbe) : "";
            prompt.Text = loaded.State == AutoState.Missing ? L.T("auto.prompt.default") : c.Prompt;
            for (int i = 0; i < conditions.Length; i++) conditions[i].Checked = c.Conditions[i];
            enabled.Enabled = usable;
            mode.Enabled = usable;
            SetLocked(delay, !usable);
            SetLocked(probe, !usable);
            SetLocked(prompt, !usable);
            for (int i = 0; i < conditions.Length; i++) conditions[i].Enabled = usable;

            list.BeginUpdate();
            list.Items.Clear();
            current = -1;
            for (int i = 0; i < rows.Count; i++)
            {
                ListViewItem item = new ListViewItem(rows[i].Key);
                item.SubItems.Add(rows[i].Label);
                item.SubItems.Add(CatalogText(rows[i]));
                item.SubItems.Add(AutoText(rows[i]));
                list.Items.Add(item);
                if (rows[i].Key == selectKey) current = i;
            }
            if (current < 0 && rows.Count > 0) current = 0;
            if (current >= 0)
            {
                list.Items[current].Selected = true;
                list.Items[current].Focused = true;
            }
            list.EndUpdate();
            Ui.FillLastColumn(list);
            filling = false;
            ShowRoute();

            // An imported schema 1 file counts as an unsaved change: closing asks before dropping the review.
            dirty = legacy;
            save.Enabled = usable && catalog.State != CatalogState.Unusable;
            ShowStatus();

            string note;
            bool problem = !usable;
            if (loaded.State == AutoState.Ok) note = L.F("auto.loaded.ok", loaded.Revision);
            else if (legacy)
                note = string.Format(L.Culture, L.T("auto.loaded.legacy"), matched, loaded.LegacyChats.Count - matchedChats.Count);
            else note = L.T("auto.loaded." + loaded.State.ToString().ToLowerInvariant());
            if (stale > 0) note += " " + L.F("auto.loaded.stale", stale);
            if (catalog.State == CatalogState.Unusable)
            {
                note += " " + L.T("auto.catalog.unusable");
                problem = true;
            }
            else if (rows.Count == 0) note += " " + L.T("auto.catalog.empty");
            Say(message, note, problem);
        }

        private string RouteError(Row row, string error)
        {
            return string.Format(L.Culture, L.T("auto.err.route"), row.Key, L.T(error));
        }

        // Builds the configuration from the form. Returns localized text, or null when it is acceptable.
        private string Collect(out AutoConfig c)
        {
            c = new AutoConfig();
            c.Enabled = enabled.Checked;
            c.Mode = mode.SelectedIndex == 1 ? "dispatch" : "observe";
            if (!TrySec(delay.Text, loadedDelay, 0, AutomationFile.MaxDelayMs / 1000, out c.DelayMs)) return L.T("auto.err.delay");
            if (probe.Text.Trim().Length > 0)
            {
                long ms;
                if (!TrySec(probe.Text, loadedProbe, AutomationFile.MinProbeMs / 1000, AutomationFile.MaxProbeMs / 1000, out ms))
                    return L.T("auto.err.probe");
                c.ProbeIntervalMs = ms;
            }
            c.Prompt = prompt.Text.Trim();
            string error = AutomationFile.PromptError(c.Prompt);
            if (error != null) return L.T(error);
            for (int i = 0; i < conditions.Length; i++) c.Conditions[i] = conditions[i].Checked;
            // The cancel list is not edited in this form; it is written back exactly as loaded.
            c.Cancel.AddRange(PendingCancelRefs());

            // Only routes that are selected or carry own values are written; keys missing from the catalog are dropped.
            for (int i = 0; i < rows.Count; i++)
            {
                Row row = rows[i];
                if (!row.Include && !row.HasOwn) continue;
                AutoRoute r = new AutoRoute();
                r.Key = row.Key;
                r.Enabled = row.Include;
                if (row.OwnDelay)
                {
                    long ms;
                    if (!TrySec(row.DelayText, row.DelayMs, 0, AutomationFile.MaxDelayMs / 1000, out ms)) return RouteError(row, "auto.err.delay");
                    r.DelayMs = ms;
                }
                if (row.OwnPrompt)
                {
                    r.Prompt = row.PromptText.Trim();
                    error = AutomationFile.PromptError(r.Prompt);
                    if (error != null) return RouteError(row, error);
                }
                for (int k = 0; k < row.Conditions.Length; k++)
                {
                    if (row.Conditions[k] != CheckState.Indeterminate) r.Conditions[k] = row.Conditions[k] == CheckState.Checked;
                }
                c.Routes.Add(r);
            }
            return null;
        }

        private void SaveFile()
        {
            // A file that does not exist yet can be created from the values shown, without further edits.
            if (!dirty && loaded.State == AutoState.Ok)
            {
                Say(message, L.T("catalog.clean"), false);
                return;
            }
            AutoConfig c;
            string problem = Collect(out c);
            if (problem != null)
            {
                Say(message, problem, true);
                return;
            }
            // Replacing a schema 1 file changes what an older worker can read, so it is confirmed explicitly.
            if (loaded.State == AutoState.Legacy
                && MessageBox.Show(this, L.T("auto.legacy.confirm"), Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
            string selected = current >= 0 && current < rows.Count ? rows[current].Key : null;
            string error = AutomationFile.Save(home, c, loaded);
            if (error != null)
            {
                Say(message, L.T(error), true);
                return;
            }
            Reload(selected);
            Say(message, L.F("auto.saved", loaded.Revision), false);
        }
    }
}
