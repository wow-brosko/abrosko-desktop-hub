// ABrosko Desktop Hub - read-only Connector status report (CONNECTOR-STATUS-V1, schema 1).
// Parses the fixed file hub-connector-status.json written by adapters/codex/connector-status.cjs.
// Bounded (8192 bytes), fresh for 30 s, strict allowlist. No network, no writes, no delivery inference.
// Nothing free-form from the file is ever exposed: only enums, bounded integers and timestamps.
// C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
    using System.IO;
    using System.Text;
    using System.Web.Script.Serialization;

    internal sealed class ConnectorReport
    {
        public const string FileName = "hub-connector-status.json";
        public const int MaxBytes = 8192;
        public const long FreshMs = 30000;
        public const int MaxRoutes = 1000;
        // 2020-01-01T00:00:00Z; anything earlier is implausible. Small clock skew into the future is tolerated.
        public const long MinPlausibleMs = 1577836800000L;
        public const long FutureSkewMs = 5000;

        // State: "online" | "offline" | "unknown" (fresh report, transport not known; or no usable report)
        //        | "stale" (valid report older than FreshMs).
        public string State = "unknown";
        // Transport: "online" | "offline" | "unknown". Always "unknown" unless the report is fresh.
        public string Transport = "unknown";
        // File: "ok" | "absent" | "invalid".
        public string File = "absent";
        // Route counts; -1 when not reported or not fresh.
        public int Configured = -1;
        public int Present = -1;
        // Last redacted source HTTP rejection (400..599) and its time; 0 when none or not fresh.
        public int SourceStatus;
        public long SourceAtMs;
        // Report time from the file; 0 when unusable.
        public long TimeMs;

        public static ConnectorReport Read(string directory, long nowMs)
        {
            ConnectorReport r = new ConnectorReport();
            try
            {
                string text;
                int io = Load(directory, out text);
                if (io == 0) { r.File = "absent"; return r; }
                if (io < 0) { r.File = "invalid"; return r; }

                ConnectorReport parsed = Parse(text);
                if (parsed == null || nowMs < MinPlausibleMs || parsed.TimeMs > nowMs + FutureSkewMs)
                {
                    r.File = "invalid";
                    return r;
                }
                r.File = "ok";
                r.TimeMs = parsed.TimeMs;
                if (nowMs - parsed.TimeMs > FreshMs)
                {
                    r.State = "stale";
                    return r;
                }
                r.Transport = parsed.Transport;
                r.State = parsed.Transport;
                r.Configured = parsed.Configured;
                r.Present = parsed.Present;
                r.SourceStatus = parsed.SourceStatus;
                r.SourceAtMs = parsed.SourceAtMs;
                return r;
            }
            catch (Exception)
            {
                return new ConnectorReport { File = "invalid" };
            }
        }

        // 1 = text loaded, 0 = absent, -1 = unusable (too large, reparse point, unreadable, bad encoding).
        private static int Load(string directory, out string text)
        {
            text = null;
            if (string.IsNullOrEmpty(directory) || directory.IndexOfAny(Path.GetInvalidPathChars()) >= 0) return 0;
            string path = Path.Combine(directory, FileName);
            FileInfo info = new FileInfo(path);
            if (!info.Exists) return 0;
            if ((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return -1;
            if (info.Length > MaxBytes) return -1;
            byte[] buffer = new byte[MaxBytes + 1];
            int total = 0;
            using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                int n;
                while (total < buffer.Length && (n = fs.Read(buffer, total, buffer.Length - total)) > 0) total += n;
            }
            if (total > MaxBytes) return -1;
            text = new UTF8Encoding(false, true).GetString(buffer, 0, total);
            return 1;
        }

        // Returns a report with validated fields only, or null for anything outside the schema.
        private static ConnectorReport Parse(string text)
        {
            object rootObj;
            JavaScriptSerializer js = new JavaScriptSerializer();
            js.MaxJsonLength = MaxBytes * 2;
            js.RecursionLimit = 8;
            rootObj = js.DeserializeObject(text);
            Dictionary<string, object> root = rootObj as Dictionary<string, object>;
            if (root == null) return null;
            if (!OnlyKeys(root, "schema", "time", "transport", "routes", "lastSourceError")) return null;

            long schema, time;
            if (!Int(root, "schema", out schema) || schema != 1) return null;
            if (!Int(root, "time", out time) || time < MinPlausibleMs) return null;

            object tv;
            string transport = root.TryGetValue("transport", out tv) ? tv as string : null;
            if (transport != "online" && transport != "offline" && transport != "unknown") return null;

            ConnectorReport r = new ConnectorReport();
            r.TimeMs = time;
            r.Transport = transport;

            object routes;
            if (root.TryGetValue("routes", out routes) && routes != null)
            {
                Dictionary<string, object> d = routes as Dictionary<string, object>;
                long configured, present;
                if (d == null || !OnlyKeys(d, "configured", "sourceFilesPresent")) return null;
                if (!Int(d, "configured", out configured) || !Int(d, "sourceFilesPresent", out present)) return null;
                if (configured < 0 || configured > MaxRoutes || present < 0 || present > configured) return null;
                r.Configured = (int)configured;
                r.Present = (int)present;
            }

            object err;
            if (root.TryGetValue("lastSourceError", out err) && err != null)
            {
                Dictionary<string, object> d = err as Dictionary<string, object>;
                long at, status;
                object reason;
                if (d == null || !OnlyKeys(d, "time", "status", "reason")) return null;
                if (!Int(d, "time", out at) || !Int(d, "status", out status)) return null;
                if (at < MinPlausibleMs || at > time) return null;
                if (status < 400 || status > 599) return null;
                // The reason is validated as a short string but deliberately never exposed.
                string rs = d.TryGetValue("reason", out reason) ? reason as string : null;
                if (rs == null || rs.Length == 0 || rs.Length > 64) return null;
                r.SourceStatus = (int)status;
                r.SourceAtMs = at;
            }
            return r;
        }

        private static bool OnlyKeys(Dictionary<string, object> d, params string[] allowed)
        {
            foreach (string k in d.Keys)
            {
                if (Array.IndexOf(allowed, k) < 0) return false;
            }
            return true;
        }

        // Only JSON integers (int or long); floats, decimals, strings and booleans are rejected.
        private static bool Int(Dictionary<string, object> d, string key, out long value)
        {
            value = 0;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return false;
            if (v is int) { value = (int)v; return true; }
            if (v is long) { value = (long)v; return true; }
            return false;
        }
    }
}
