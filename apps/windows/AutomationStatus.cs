// ABrosko Desktop Hub - what the worker last reported about quota automation: automation-status.json, written by
// packages/runtime/automation-status.cjs next to automation.json. Read only, bounded and strict: fixed codes,
// counters, times and 12-character opaque plan references. Anything malformed makes the whole report unusable.
// Codes are shown only through localized text ("auto.state.*", "auto.plan.*", "auto.event.*", "auto.reason.*");
// a code without a text is shown as a generic "other" entry, never raw. The reference is the only identifier shown.
// A plan is cancelled by adding its reference to the cancel list of automation.json (AutomationDialog.RequestCancel);
// nothing is written to the report and automation.sqlite is never opened.
// All user-facing text lives in Strings.cs ("auto.*"). C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Text;
    using System.Text.RegularExpressions;
    using System.Windows.Forms;

    internal sealed class AutoPlan
    {
        public string Ref = "";
        public string Status = "";
        public List<string> Reasons = new List<string>();
        public long PlannedAt = -1;                // epoch milliseconds; -1 = not reported

        public bool Open
        {
            get { return Status == "planned" || Status == "blocked"; }
        }
    }

    internal sealed class AutoEvent
    {
        public long At = -1;                       // epoch milliseconds; -1 = not reported
        public string Ref = "";
        public string Kind = "";
        public List<string> Reasons = new List<string>();
    }

    internal enum AutoStatusState { Missing, Ok, Unusable }

    internal sealed class AutoStatus
    {
        public AutoStatusState FileState;
        public long UpdatedAt = -1;                // epoch milliseconds; -1 = not reported
        public string State = "";                  // one of AutomationStatusFile.States
        public string Mode;                        // "observe", "dispatch" or null
        public long Revision;                      // revision of automation.json the worker applied; 0 = not reported
        public string HoldReason;                  // code or null
        public long SelectedRoutes;
        public string QuotaState;                  // code or null
        public List<AutoPlan> Plans = new List<AutoPlan>();      // newest first, each plan with its current state
        public List<AutoEvent> History = new List<AutoEvent>();  // newest first, one entry per recorded event

        public int CountRef(string planRef)
        {
            int n = 0;
            for (int i = 0; i < Plans.Count; i++)
            {
                if (Plans[i].Ref == planRef) n++;
            }
            return n;
        }
    }

    // UI-free reading. Limits mirror packages/runtime/automation-status.cjs.
    internal static class AutomationStatusFile
    {
        public const string FileName = "automation-status.json";
        public const int MaxPlans = 20;
        public const int MaxHistory = 30;
        public const int MaxReasons = 8;
        public const long MaxTime = 253402300799999L; // end of year 9999, the last value DateTime can hold
        public static readonly string[] States = { "off", "observing", "dispatch_armed", "dispatch_held", "invalid", "unavailable", "error" };
        private static readonly Regex Code = new Regex("^[A-Za-z0-9_]{1,48}\\z");

        public static string PathFor(string directory)
        {
            return System.IO.Path.Combine(directory, FileName);
        }

        // null (JSON null or absent) is accepted and leaves -1.
        private static bool OptInt(Dictionary<string, object> d, string key, long max, out long n)
        {
            object v = LocalJson.Get(d, key);
            if (v == null)
            {
                n = -1;
                return true;
            }
            return LocalJson.TryInt(v, 0, max, out n);
        }

        // null (JSON null or absent) is accepted and leaves null.
        private static bool OptCode(Dictionary<string, object> d, string key, out string code)
        {
            object v = LocalJson.Get(d, key);
            code = v as string;
            return v == null || (code != null && Code.IsMatch(code));
        }

        private static bool ReadCodes(object v, List<string> target)
        {
            IList list = v as IList;
            if (list == null || list.Count > MaxReasons) return false;
            foreach (object x in list)
            {
                string s = x as string;
                if (s == null || !Code.IsMatch(s)) return false;
                target.Add(s);
            }
            return true;
        }

        private static bool Parse(Dictionary<string, object> root, AutoStatus r)
        {
            long n;
            if (root == null || !LocalJson.TryInt(LocalJson.Get(root, "schemaVersion"), 1, 1, out n)) return false;
            if (!OptInt(root, "updatedAt", MaxTime, out r.UpdatedAt)) return false;
            r.State = LocalJson.Get(root, "state") as string;
            if (r.State == null || Array.IndexOf(States, r.State) < 0) return false;
            object mode = LocalJson.Get(root, "mode");
            r.Mode = mode as string;
            if (mode != null && r.Mode != "observe" && r.Mode != "dispatch") return false;
            if (!OptInt(root, "revision", LocalJson.MaxSafe, out n)) return false;
            r.Revision = n > 0 ? n : 0;
            if (!OptCode(root, "holdReason", out r.HoldReason)) return false;
            if (!OptInt(root, "selectedRoutes", RouteCatalogFile.MaxRoutes, out n)) return false;
            r.SelectedRoutes = n > 0 ? n : 0;

            object quota = LocalJson.Get(root, "quota");
            if (quota != null)
            {
                Dictionary<string, object> q = quota as Dictionary<string, object>;
                if (q == null || !OptCode(q, "state", out r.QuotaState) || r.QuotaState == null) return false;
            }

            IList plans = LocalJson.Get(root, "plans") as IList;
            if (plans == null || plans.Count > MaxPlans) return false;
            foreach (object item in plans)
            {
                Dictionary<string, object> d = item as Dictionary<string, object>;
                if (d == null) return false;
                AutoPlan p = new AutoPlan();
                p.Ref = LocalJson.Get(d, "ref") as string;
                if (!AutomationFile.IsRef(p.Ref)) return false;
                if (!OptCode(d, "status", out p.Status) || p.Status == null) return false;
                if (!ReadCodes(LocalJson.Get(d, "reasons"), p.Reasons)) return false;
                if (!OptInt(d, "plannedAt", MaxTime, out p.PlannedAt)) return false;
                r.Plans.Add(p);
            }

            IList history = LocalJson.Get(root, "history") as IList;
            if (history == null || history.Count > MaxHistory) return false;
            foreach (object item in history)
            {
                Dictionary<string, object> d = item as Dictionary<string, object>;
                if (d == null) return false;
                AutoEvent e = new AutoEvent();
                e.Ref = LocalJson.Get(d, "ref") as string;
                if (!AutomationFile.IsRef(e.Ref)) return false;
                if (!OptCode(d, "kind", out e.Kind) || e.Kind == null) return false;
                if (!ReadCodes(LocalJson.Get(d, "reasons"), e.Reasons)) return false;
                if (!OptInt(d, "at", MaxTime, out e.At)) return false;
                r.History.Add(e);
            }
            return true;
        }

        // Never throws. The worker replaces the file by rename, so a read that fails once can simply be repeated.
        public static AutoStatus Load(string directory)
        {
            AutoStatus r = new AutoStatus();
            string path = PathFor(directory);
            if (LocalJson.Stamp(path) == null)
            {
                r.FileState = AutoStatusState.Missing;
                return r;
            }
            if (Parse(LocalJson.Read(path), r))
            {
                r.FileState = AutoStatusState.Ok;
                return r;
            }
            r = new AutoStatus();
            r.FileState = AutoStatusState.Unusable;
            return r;
        }
    }

    // Localized wording for the report. Raw codes never reach the screen.
    internal static class AutoStatusText
    {
        // The worker rewrites an unchanged report every minute; past this age it is no longer taken as current.
        public const long OldAfterMs = 180000;
        private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public static long NowMs
        {
            get { return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds; }
        }

        // The text of prefix + code, or of the fallback key when the code is absent or has no text.
        public static string Lookup(string prefix, string code, string fallback)
        {
            if (code == null) return L.T(fallback);
            string key = prefix + code;
            string text = L.T(key);
            return text == key ? L.T(fallback) : text;
        }

        public static string Time(long ms)
        {
            if (ms < 0 || ms > AutomationStatusFile.MaxTime) return "-";
            try
            {
                return Epoch.AddMilliseconds(ms).ToLocalTime().ToString("g", L.Culture);
            }
            catch (Exception)
            {
                return "-";
            }
        }

        public static string Age(long ms)
        {
            if (ms < 0) return L.T("state.unknown");
            long diff = Math.Max(0, NowMs - ms);
            if (diff < 60000) return L.T("diag.age.now");
            if (diff < 3600000) return L.F("diag.age.min", diff / 60000);
            if (diff < 86400000) return L.F("diag.age.hour", diff / 3600000);
            return L.F("diag.age.day", diff / 86400000);
        }

        public static bool IsOld(AutoStatus s)
        {
            return s.UpdatedAt < 0 || NowMs - s.UpdatedAt > OldAfterMs;
        }

        public static string State(AutoStatus s)
        {
            return Lookup("auto.state.", s.State, "state.unknown");
        }

        public static string Reasons(List<string> codes)
        {
            List<string> seen = new List<string>();
            for (int i = 0; i < codes.Count; i++)
            {
                string text = Lookup("auto.reason.", codes[i], "auto.reason.other");
                if (!seen.Contains(text)) seen.Add(text);
            }
            return seen.Count == 0 ? L.T("auto.reason.none") : string.Join("; ", seen.ToArray());
        }

        // The report in words. savedRevision: revision of the loaded automation.json, 0 when there is none.
        public static string Report(AutoStatus s, long savedRevision)
        {
            if (s.FileState == AutoStatusState.Missing) return L.T("auto.status.missing");
            if (s.FileState == AutoStatusState.Unusable) return L.T("auto.status.unusable");
            StringBuilder b = new StringBuilder();
            b.Append(string.Format(L.Culture, L.T("auto.status.report"), Time(s.UpdatedAt), Age(s.UpdatedAt)));
            if (IsOld(s)) b.Append(' ').Append(L.T("auto.status.old"));
            b.Append(' ').Append(L.F("auto.status.routes", s.SelectedRoutes));
            if (s.QuotaState != null) b.Append(' ').Append(L.F("auto.status.quota", Lookup("auto.quota.", s.QuotaState, "auto.quota.unknown")));
            if (s.State == "dispatch_held") b.Append(' ').Append(L.F("auto.status.held", Lookup("auto.hold.", s.HoldReason, "auto.hold.other")));
            if (savedRevision > 0 && s.Revision > 0 && s.Revision != savedRevision)
                b.Append(' ').Append(string.Format(L.Culture, L.T("auto.status.revision"), s.Revision, savedRevision));
            if (s.Plans.Count > 0)
            {
                int open = 0;
                for (int i = 0; i < s.Plans.Count; i++)
                {
                    if (s.Plans[i].Open) open++;
                }
                b.Append(' ').Append(string.Format(L.Culture, L.T("auto.status.plans"), open, s.Plans.Count));
            }
            return b.ToString();
        }
    }

    // Plans (current state of each) and recent events, kept as two separate lists exactly as reported.
    internal sealed class AutomationHistoryDialog : HubDialog
    {
        private readonly string home;
        private readonly AutomationDialog owner;
        private readonly ListView plans, events;
        private readonly Label summary, detail, message;
        private readonly Button cancel;
        private AutoStatus status;
        private bool filling;

        // home: SettingsStore.DirectoryPath. owner: the dialog that holds the loaded automation.json.
        public AutomationHistoryDialog(string home, AutomationDialog owner) : base(L.T("auto.hist.title"))
        {
            this.home = home;
            this.owner = owner;
            Palette p = Theme.P;
            int width = Theme.S(700);
            int y = pad;
            y = AddText(L.T("auto.hist.intro"), pad, y, width, p.Text).Bottom + Theme.S(4);
            summary = AddNote(pad, y, width, Theme.S(52));
            y = summary.Bottom + gap;

            y = AddHeading(L.T("auto.hist.plans"), pad, y, width).Bottom + Theme.S(2);
            plans = Ui.MakeList(new int[] { 110, 200, 140 },
                L.T("auto.hist.col.ref"), L.T("auto.hist.col.state"), L.T("auto.hist.col.planned"), L.T("auto.hist.col.reason"));
            plans.SetBounds(pad, y, width, Theme.S(132));
            Ui.FillLastColumn(plans);
            plans.AccessibleName = L.T("auto.hist.plans");
            plans.SelectedIndexChanged += delegate { if (!filling) ShowPlan(); };
            Place(plans);
            y = plans.Bottom + Theme.S(6);
            detail = AddNote(pad, y, width, Theme.S(52));
            detail.ForeColor = p.Text;
            y = detail.Bottom + Theme.S(6);

            cancel = Ui.MakeButton(L.T("auto.hist.cancel"), false);
            Button refresh = Ui.MakeButton(L.T("auto.hist.refresh"), false);
            cancel.Location = new Point(pad, y);
            refresh.Location = new Point(cancel.Right + gap, y);
            cancel.Click += delegate { CancelPlan(); };
            refresh.Click += delegate
            {
                Refill(SelectedRef());
                Say(message, L.T("auto.hist.refreshed"), false);
            };
            Place(cancel);
            Place(refresh);
            y = cancel.Bottom + gap;

            y = AddHeading(L.T("auto.hist.events"), pad, y, width).Bottom + Theme.S(2);
            events = Ui.MakeList(new int[] { 140, 110, 200 },
                L.T("auto.hist.col.time"), L.T("auto.hist.col.ref"), L.T("auto.hist.col.event"), L.T("auto.hist.col.reason"));
            events.SetBounds(pad, y, width, Theme.S(150));
            Ui.FillLastColumn(events);
            events.AccessibleName = L.T("auto.hist.events");
            Place(events);
            y = events.Bottom + Theme.S(6);

            message = AddNote(pad, y, width, Theme.S(52));
            y = message.Bottom + gap;
            Button close = Ui.MakeButton(L.T("route.close"), false);
            close.Location = new Point(pad + width - close.Width, y);
            close.DialogResult = DialogResult.Cancel; // shown modally: the dialog result closes it
            CancelButton = close;
            Place(close);
            y = close.Bottom + pad;

            Finish(width, y);
            Refill(null);
        }

        private AutoPlan Selected()
        {
            int i = plans.SelectedIndices.Count > 0 ? plans.SelectedIndices[0] : -1;
            return i >= 0 && i < status.Plans.Count ? status.Plans[i] : null;
        }

        private string SelectedRef()
        {
            AutoPlan p = Selected();
            return p == null ? null : p.Ref;
        }

        // A waiting plan whose reference is already in the saved cancel list is shown as such, not as waiting.
        private string PlanText(AutoPlan p)
        {
            if (p.Open && owner.IsCancelRequested(p.Ref)) return L.T("auto.plan.cancelPending");
            return AutoStatusText.Lookup("auto.plan.", p.Status, "auto.plan.other");
        }

        // Reads the report again and shows it; the selection follows the reference.
        private void Refill(string selectRef)
        {
            status = AutomationStatusFile.Load(home);
            Say(summary, AutoStatusText.Report(status, owner.SavedRevision), status.FileState == AutoStatusState.Unusable);

            filling = true;
            plans.BeginUpdate();
            plans.Items.Clear();
            int pick = -1;
            for (int i = 0; i < status.Plans.Count; i++)
            {
                AutoPlan p = status.Plans[i];
                ListViewItem item = new ListViewItem(p.Ref);
                item.SubItems.Add(PlanText(p));
                item.SubItems.Add(AutoStatusText.Time(p.PlannedAt));
                item.SubItems.Add(AutoStatusText.Reasons(p.Reasons));
                plans.Items.Add(item);
                if (pick < 0 && p.Ref == selectRef) pick = i;
            }
            if (pick >= 0)
            {
                plans.Items[pick].Selected = true;
                plans.Items[pick].Focused = true;
            }
            plans.EndUpdate();
            Ui.FillLastColumn(plans);

            events.BeginUpdate();
            events.Items.Clear();
            for (int i = 0; i < status.History.Count; i++)
            {
                AutoEvent e = status.History[i];
                ListViewItem item = new ListViewItem(AutoStatusText.Time(e.At));
                item.SubItems.Add(e.Ref);
                item.SubItems.Add(AutoStatusText.Lookup("auto.event.", e.Kind, "auto.event.other"));
                item.SubItems.Add(AutoStatusText.Reasons(e.Reasons));
                events.Items.Add(item);
            }
            events.EndUpdate();
            Ui.FillLastColumn(events);
            filling = false;
            ShowPlan();
        }

        private void ShowPlan()
        {
            AutoPlan p = Selected();
            if (p == null)
            {
                cancel.Enabled = false;
                if (status.FileState != AutoStatusState.Ok) detail.Text = "";
                else detail.Text = L.T(status.Plans.Count == 0 ? "auto.hist.noPlans" : "auto.hist.pick");
                return;
            }
            bool requested = owner.IsCancelRequested(p.Ref);
            bool unique = status.CountRef(p.Ref) == 1;
            cancel.Enabled = p.Open && !requested && unique;
            string hint = !p.Open ? "auto.hist.hint.final"
                : requested ? "auto.hist.hint.requested"
                : !unique ? "auto.hist.hint.ambiguous" : "auto.hist.hint.open";
            detail.Text = string.Format(L.Culture, L.T("auto.hist.detail"), p.Ref, PlanText(p), AutoStatusText.Reasons(p.Reasons))
                + " " + L.T(hint);
        }

        // Explicit and confirmed. The reference goes into automation.json through the owner; the report is only read.
        private void CancelPlan()
        {
            AutoPlan p = Selected();
            if (p == null) return;
            string planRef = p.Ref;
            string block = owner.CancelBlock(planRef);
            if (block != null)
            {
                Say(message, block, true);
                return;
            }
            // The plan must still be waiting, and unambiguous, in the report as it is on disk now.
            AutoStatus fresh = AutomationStatusFile.Load(home);
            AutoPlan now = null;
            for (int i = 0; i < fresh.Plans.Count; i++)
            {
                if (fresh.Plans[i].Ref == planRef) now = fresh.Plans[i];
            }
            if (fresh.FileState != AutoStatusState.Ok || now == null || !now.Open || fresh.CountRef(planRef) != 1)
            {
                Refill(planRef);
                Say(message, L.T("auto.cancel.gone"), true);
                return;
            }
            if (MessageBox.Show(this, L.F("auto.cancel.confirm", planRef), Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            string error = owner.RequestCancel(planRef);
            Refill(planRef);
            if (error != null) Say(message, error, true);
            else Say(message, L.F("auto.cancel.requested", planRef), false);
        }
    }
}
