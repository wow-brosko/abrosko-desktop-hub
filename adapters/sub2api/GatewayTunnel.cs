using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

// Sub2API gateway tunnel controller for the Desktop Hub tray.
// Compiled by Windows PowerShell Add-Type (C# 5): no string interpolation, no ?. and no expression-bodied members.
// The controller has no UI dependency. The tray polls State/Failure, so no cross-thread UI calls happen here.

internal enum GatewayState { Disconnected, Connecting, Connected, Failed }

internal enum GatewayFailure
{
    None, SshMissing, PortBusy, HostKey, Authentication, Network, ForwardFailed,
    ForeignListener, NotReady, ForeignRedirect, Lost, Internal,
    Config, // invalid per-user profile file: fail closed, never start ssh
    Cancelled // internal marker for a superseded attempt; never displayed
}

// Every value that reaches the SSH process or the browser is fixed here. Nothing comes from the web, Telegram or the environment.
internal sealed class GatewayConfig
{
    // No built-in server: the SSH host alias comes only from the per-user profile file. Null = not configured (fail closed).
    internal string Profile = null;
    internal string BindAddress = "127.0.0.1";
    internal int LocalPort = 18080;
    internal string RemoteHost = "127.0.0.1";
    internal int RemotePort = 8080;
    internal string PanelPath = "/admin/accounts";
    internal int ListenerTimeoutMs = 20000;
    internal int ReadyTimeoutMs = 20000;
    internal int ProbeTimeoutMs = 4000;
    internal int PollMs = 250;
    internal int MonitorMs = 1000;
    // Bounded opt-in recovery: at most this many attempts, with these delays, per loss incident.
    internal int[] ReconnectDelaysMs = new int[] { 5000, 15000, 45000 };
    // A connection that lived at least this long counts as stable and resets the attempt counter.
    internal int StableMs = 120000;
    // Application health while connected: bounded probe interval, consecutive failures before the service counts as down,
    // then at most ServiceBackoffMs.Length same-tunnel rechecks (only when auto-recovery is enabled).
    internal int HealthIntervalMs = 15000;
    internal int HealthFailures = 3;
    internal int[] ServiceBackoffMs = new int[] { 5000, 15000, 45000 };
    // Non-null when the per-user profile file was rejected. The controller then refuses to start ssh.
    internal string Fault;

    internal string[] SshArguments()
    {
        if (Fault != null || Profile == null) throw new InvalidOperationException("gateway_config");
        string[] arguments = new string[] {
            "-N", "-T",
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=yes",
            "-o", "ExitOnForwardFailure=yes",
            "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=3",
            "-o", "ConnectTimeout=10",
            "-o", "ControlMaster=no",
            "-o", "ControlPath=none",
            "-o", "ForwardAgent=no",
            "-o", "ForwardX11=no",
            "-o", "PermitLocalCommand=no",
            "-L", BindAddress + ":" + LocalPort + ":" + RemoteHost + ":" + RemotePort,
            Profile
        };
        foreach (string argument in arguments)
            if (argument.Length == 0 || argument.IndexOfAny(new char[] { ' ', '\t', '"', '\'', '%', '^', '&', '|', '<', '>' }) >= 0)
                throw new InvalidOperationException("gateway_argument");
        return arguments;
    }

    // Fixed, unauthenticated Sub2API page used as readiness evidence. It is never followed to anywhere else.
    internal string LoginPath = "/login";

    internal Uri PanelUri()
    {
        return new Uri("http://" + BindAddress + ":" + LocalPort + PanelPath);
    }

    internal Uri LoginUri()
    {
        return new Uri("http://" + BindAddress + ":" + LocalPort + LoginPath);
    }
}

internal sealed class ListenerEntry
{
    internal string Address;
    internal int Port;
    internal int Pid;
}

internal sealed class GatewayProbeResult
{
    internal bool Responded;
    internal int Status;
    internal string Location;
    internal string Body; // only filled for a 200 text/html answer, bounded by GatewayHttp.MaxBody
}

internal interface IGatewayProcess
{
    int Id { get; }
    bool HasExited { get; }
    GatewayFailure Diagnosis { get; }
    bool WaitForExit(int milliseconds);
    void Kill();
}

internal interface IGatewaySystem
{
    bool SshAvailable();
    IGatewayProcess StartSsh(string[] arguments);
    List<ListenerEntry> Listeners(int port);
    GatewayProbeResult Probe(Uri uri, int timeoutMs);
    void OpenBrowser(Uri uri);
}

// Windows IP Helper: owner PID of every IPv4 TCP listener (TCP_TABLE_OWNER_PID_LISTENER).
internal static class IpHelper
{
    [DllImport("iphlpapi.dll", SetLastError = true)]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int tableClass, uint reserved);

    internal static List<ListenerEntry> Listeners(int port)
    {
        int size = 0;
        for (int attempt = 0; attempt < 6; attempt++)
        {
            IntPtr buffer = Marshal.AllocHGlobal(Math.Max(size, 8));
            try
            {
                uint result = GetExtendedTcpTable(buffer, ref size, false, 2, 3, 0);
                if (result == 0)
                {
                    byte[] raw = new byte[size];
                    Marshal.Copy(buffer, raw, 0, size);
                    return Decode(raw, port);
                }
                if (result != 122) throw new InvalidOperationException("listener_table");
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new InvalidOperationException("listener_table");
    }

    // MIB_TCPTABLE_OWNER_PID: DWORD count, then rows of six DWORDs
    // (state, local address, local port, remote address, remote port, owning pid). Port bytes are in network order.
    internal static List<ListenerEntry> Decode(byte[] raw, int port)
    {
        List<ListenerEntry> entries = new List<ListenerEntry>();
        if (raw == null || raw.Length < 4) return entries;
        int count = BitConverter.ToInt32(raw, 0);
        for (int i = 0; i < count; i++)
        {
            int offset = 4 + i * 24;
            if (offset + 24 > raw.Length) break;
            uint portRaw = BitConverter.ToUInt32(raw, offset + 8);
            int local = (int)(((portRaw & 0xFF) << 8) | ((portRaw >> 8) & 0xFF));
            if (local != port) continue;
            entries.Add(new ListenerEntry {
                Address = raw[offset + 4] + "." + raw[offset + 5] + "." + raw[offset + 6] + "." + raw[offset + 7],
                Port = local,
                Pid = (int)BitConverter.ToUInt32(raw, offset + 20)
            });
        }
        return entries;
    }
}

internal static class GatewayHttp
{
    internal const int MaxBody = 65536;

    // One GET to the owned loopback address. No redirects are followed and no credentials, cookies or proxy are used.
    // The body is read (at most MaxBody bytes) only for a 200 text/html answer.
    internal static GatewayProbeResult Probe(Uri uri, int timeoutMs)
    {
        GatewayProbeResult result = new GatewayProbeResult();
        HttpWebResponse response = null;
        try
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(uri);
            request.Method = "GET";
            request.AllowAutoRedirect = false;
            request.Proxy = null;
            request.Timeout = timeoutMs;
            request.ReadWriteTimeout = timeoutMs;
            request.KeepAlive = false;
            request.UserAgent = "ABroskoDesktopHub/1";
            request.Accept = "text/html,*/*";
            response = (HttpWebResponse)request.GetResponse();
        }
        catch (WebException ex) { response = ex.Response as HttpWebResponse; }
        catch (Exception) { }
        if (response != null)
        {
            using (response)
            {
                result.Responded = true;
                result.Status = (int)response.StatusCode;
                result.Location = response.Headers["Location"];
                string type = response.ContentType;
                if (result.Status == 200 && type != null && type.ToLowerInvariant().StartsWith("text/html"))
                {
                    try
                    {
                        using (Stream stream = response.GetResponseStream())
                        {
                            byte[] buffer = new byte[MaxBody];
                            int total = 0, read;
                            while (total < MaxBody && (read = stream.Read(buffer, total, MaxBody - total)) > 0) total += read;
                            result.Body = Encoding.UTF8.GetString(buffer, 0, total);
                        }
                    }
                    catch (Exception) { result.Body = null; }
                }
            }
        }
        return result;
    }
}

internal static class GatewayVerdict
{
    // None only when the fixed Sub2API login page (requested) answered 200 with the Sub2API HTML bootstrap.
    // Status 2xx alone, 401/403, and same-origin redirects are NOT evidence of the application: they are NotReady
    // (a redirect is never followed). A redirect to another origin is fatal (ForeignRedirect).
    internal static GatewayFailure Evaluate(GatewayProbeResult result, Uri requested)
    {
        if (result == null || !result.Responded) return GatewayFailure.NotReady;
        int status = result.Status;
        if (status == 200) return HasSignature(result.Body) ? GatewayFailure.None : GatewayFailure.NotReady;
        if (status >= 300 && status < 400)
        {
            if (String.IsNullOrEmpty(result.Location)) return GatewayFailure.NotReady;
            Uri target;
            if (!Uri.TryCreate(requested, result.Location, out target)) return GatewayFailure.ForeignRedirect;
            bool same = String.Equals(target.Scheme, requested.Scheme, StringComparison.OrdinalIgnoreCase) &&
                String.Equals(target.Host, requested.Host, StringComparison.OrdinalIgnoreCase) && target.Port == requested.Port;
            return same ? GatewayFailure.NotReady : GatewayFailure.ForeignRedirect;
        }
        return GatewayFailure.NotReady;
    }

    // The pinned upstream entry page has <title>Sub2API - AI API Gateway</title>. The check requires a <title>
    // element that begins with the name (case-insensitive, since localized assets vary the casing/suffix).
    internal static bool HasSignature(string body)
    {
        if (String.IsNullOrEmpty(body)) return false;
        return System.Text.RegularExpressions.Regex.IsMatch(body, @"<title>\s*sub2api(\s[^<]{0,80})?\s*</title>",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }
}

internal static class GatewayDiagnosis
{
    // Maps one OpenSSH stderr line to a code. The raw text is never stored, logged or shown.
    internal static GatewayFailure Classify(string line)
    {
        if (String.IsNullOrEmpty(line)) return GatewayFailure.None;
        if (line.Length > 512) line = line.Substring(0, 512);
        string text = line.ToLowerInvariant();
        if (text.Contains("host key verification failed") || text.Contains("remote host identification has changed") ||
            text.Contains("no matching host key") || text.Contains("host key is not known"))
            return GatewayFailure.HostKey;
        if (text.Contains("permission denied") || text.Contains("no more authentication methods") ||
            text.Contains("too many authentication failures") || text.Contains("load key") || text.Contains("invalid format"))
            return GatewayFailure.Authentication;
        if (text.Contains("address already in use") || text.Contains("could not request local forwarding") ||
            text.Contains("cannot listen to port") || text.Contains("bind ["))
            return GatewayFailure.ForwardFailed;
        if (text.Contains("could not resolve hostname") || text.Contains("timed out") || text.Contains("connection refused") ||
            text.Contains("network is unreachable") || text.Contains("no route to host") || text.Contains("connection reset") ||
            text.Contains("connection closed") || text.Contains("kex_exchange_identification") || text.Contains("broken pipe"))
            return GatewayFailure.Network;
        return GatewayFailure.None;
    }
}

// Explicit child environments for the two outward launches. Pure functions over a given dictionary (never process state),
// so they are testable with synthetic data. No Telegram/worker credential, proxy, tool-selection or token variable is ever
// included: SSH authenticates with the user's own ssh config, keys and Windows agent pipe, not with environment secrets.
internal static class GatewayLaunchEnvironment
{
    // OS values OpenSSH for Windows needs to find the user profile (.ssh, config, known_hosts), temp files, and its own DLLs.
    // SSH_AUTH_SOCK is an agent location (a path, not a secret) and is kept only if it looks like a plain path or pipe name.
    internal static readonly string[] Ssh = new string[] {
        "path", "pathext", "systemroot", "windir", "systemdrive", "comspec", "temp", "tmp",
        "userprofile", "homedrive", "homepath", "home", "appdata", "localappdata", "programdata",
        "username", "userdomain", "computername", "lang", "lc_all", "lc_ctype", "term", "ssh_auth_sock" };

    // Browser activation helper (rundll32 url.dll) only needs the shell to resolve the default handler.
    internal static readonly string[] Browser = new string[] {
        "path", "pathext", "systemroot", "windir", "systemdrive", "comspec", "temp", "tmp",
        "userprofile", "homedrive", "homepath", "appdata", "localappdata", "programdata",
        "programfiles", "programfiles(x86)", "programw6432", "commonprogramfiles", "commonprogramfiles(x86)", "commonprogramw6432",
        "username", "userdomain", "computername", "lang" };

    private static readonly string[] Credential = new string[] {
        @"\d{5,}:[A-Za-z0-9_-]{20,}", @"gh[pousr]_[A-Za-z0-9]{20,}", @"github_pat_[A-Za-z0-9_]{20,}",
        @"sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}", @"\bAKIA[0-9A-Z]{16}\b",
        @"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", @"-----BEGIN [A-Z ]*PRIVATE KEY",
        @"https?://[^/\s:@]+:[^/\s@]+@", @"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}" };

    // Allowlisted names only, minus null/NUL values and credential-looking values.
    internal static Dictionary<string, string> Build(IDictionary<string, string> source, string[] allow)
    {
        Dictionary<string, string> result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (KeyValuePair<string, string> pair in source)
        {
            if (pair.Value == null || pair.Key == null || pair.Key.Length == 0 || pair.Value.IndexOf('\0') >= 0) continue;
            string name = pair.Key.ToLowerInvariant();
            if (Array.IndexOf(allow, name) < 0) continue;
            if (name == "ssh_auth_sock" && !System.Text.RegularExpressions.Regex.IsMatch(pair.Value, @"\A[A-Za-z0-9_.:\\/ -]{1,260}\z")) continue;
            bool secret = false;
            foreach (string pattern in Credential)
                if (System.Text.RegularExpressions.Regex.IsMatch(pair.Value, pattern)) { secret = true; break; }
            if (!secret) result[pair.Key] = pair.Value;
        }
        return result;
    }

    internal static Dictionary<string, string> Snapshot()
    {
        Dictionary<string, string> copy = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables())
            if (e.Key is string && e.Value is string) copy[(string)e.Key] = (string)e.Value;
        return copy;
    }

    // Replaces ONLY the child's block (ProcessStartInfo copy); this process's own environment is never modified.
    internal static void Apply(ProcessStartInfo info, Dictionary<string, string> environment)
    {
        info.EnvironmentVariables.Clear();
        foreach (KeyValuePair<string, string> pair in environment) info.EnvironmentVariables[pair.Key] = pair.Value;
    }

    // Only a plain loopback http URL reaches the shell helper.
    internal static bool IsActivatable(Uri uri)
    {
        return uri != null && uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback && String.IsNullOrEmpty(uri.UserInfo) &&
            uri.AbsoluteUri.IndexOfAny(new char[] { '"', ' ', '\t', '\r', '\n', '^', '&', '|', '<', '>' }) < 0;
    }

    internal static ProcessStartInfo BrowserStartInfo(Uri uri, Dictionary<string, string> source)
    {
        if (!IsActivatable(uri)) throw new InvalidOperationException("gateway_browser_uri");
        string rundll = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "rundll32.exe");
        ProcessStartInfo info = new ProcessStartInfo(rundll, "url.dll,FileProtocolHandler " + uri.AbsoluteUri)
        {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Environment.SystemDirectory
        };
        Apply(info, Build(source, Browser));
        return info;
    }
}

internal sealed class OpenSshProcess : IGatewayProcess
{
    private readonly Process process;
    private int id;
    private int diagnosis;

    private OpenSshProcess(Process process) { this.process = process; }

    public int Id { get { return id; } }

    public bool HasExited
    {
        get { try { return process.HasExited; } catch (Exception) { return true; } }
    }

    public GatewayFailure Diagnosis
    {
        get
        {
            // After exit, wait for the redirected pipes to drain so the last stderr line is classified.
            if (HasExited) { try { process.WaitForExit(); } catch (Exception) { } }
            return (GatewayFailure)Thread.VolatileRead(ref diagnosis);
        }
    }

    public bool WaitForExit(int milliseconds)
    {
        try { return process.WaitForExit(milliseconds); } catch (Exception) { return true; }
    }

    public void Kill()
    {
        try { if (!process.HasExited) process.Kill(); } catch (Exception) { }
    }

    internal int ExitCodeOrMinusOne()
    {
        try { return process.ExitCode; } catch (Exception) { return -1; }
    }

    private void OnError(object sender, DataReceivedEventArgs e)
    {
        if (e.Data == null) return;
        GatewayFailure found = GatewayDiagnosis.Classify(e.Data);
        if (found != GatewayFailure.None && Thread.VolatileRead(ref diagnosis) == 0) Thread.VolatileWrite(ref diagnosis, (int)found);
    }

    private static void OnOutput(object sender, DataReceivedEventArgs e) { }

    // Starts exactly the given executable with the given pre-validated arguments. No shell is involved.
    internal static OpenSshProcess Start(string path, string arguments)
    {
        return Start(path, arguments, GatewayLaunchEnvironment.Snapshot());
    }

    // Environment is an explicit allowlist (GatewayLaunchEnvironment.Ssh); stdout/stderr stay redirected, stdout is
    // discarded and stderr is reduced to a fixed failure code by GatewayDiagnosis (raw lines are never kept).
    internal static OpenSshProcess Start(string path, string arguments, Dictionary<string, string> source)
    {
        ProcessStartInfo info = new ProcessStartInfo(path, arguments)
        {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Environment.SystemDirectory,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        GatewayLaunchEnvironment.Apply(info, GatewayLaunchEnvironment.Build(source, GatewayLaunchEnvironment.Ssh));
        Process process = new Process();
        process.StartInfo = info;
        OpenSshProcess wrapper = new OpenSshProcess(process);
        process.ErrorDataReceived += wrapper.OnError;
        process.OutputDataReceived += OnOutput;
        process.Start();
        wrapper.id = process.Id;
        process.BeginErrorReadLine();
        process.BeginOutputReadLine();
        return wrapper;
    }
}

internal sealed class WindowsGatewaySystem : IGatewaySystem
{
    private static string SshPath()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "OpenSSH", "ssh.exe");
    }

    public bool SshAvailable() { return File.Exists(SshPath()); }

    public IGatewayProcess StartSsh(string[] arguments)
    {
        return OpenSshProcess.Start(SshPath(), String.Join(" ", arguments));
    }

    public List<ListenerEntry> Listeners(int port) { return IpHelper.Listeners(port); }

    public GatewayProbeResult Probe(Uri uri, int timeoutMs) { return GatewayHttp.Probe(uri, timeoutMs); }

    public void OpenBrowser(Uri uri)
    {
        // Default browser is preserved: rundll32 url.dll,FileProtocolHandler performs the same default-handler shell
        // activation as ShellExecute, but from a helper whose environment is the explicit Browser allowlist, so the
        // browser is not started with this process's full environment. Documented limit: a browser instance that is
        // already running keeps its own environment.
        using (Process helper = Process.Start(GatewayLaunchEnvironment.BrowserStartInfo(uri, GatewayLaunchEnvironment.Snapshot()))) { }
    }
}

internal static class GatewaySettings
{
    // Local settings only. Reconnection stays off unless the user turns it on.
    internal static bool LoadAutoReconnect(string path)
    {
        try
        {
            using (FileStream file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader reader = new StreamReader(file, Encoding.UTF8))
            {
                Dictionary<string, object> values = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                object value;
                return values != null && values.TryGetValue("autoReconnect", out value) && value is bool && (bool)value;
            }
        }
        catch (Exception) { return false; }
    }

    internal static void SaveAutoReconnect(string path, bool enabled)
    {
        try { File.WriteAllText(path, "{\"autoReconnect\":" + (enabled ? "true" : "false") + "}", new UTF8Encoding(false)); }
        catch (Exception) { }
    }
}

// Per-user profile selection (gateway-profile.json). Typed schema, no free text reaches ssh:
// {"schema":1,"profile":"<ssh config Host alias>","localPort":1024-65535,"remotePort":1-65535}.
// The alias must be a plain Host entry in the user's own ssh config (host, user, key and known_hosts live there, never here).
// Missing file or any other problem = Fault (fail closed, ssh is never started). Auto-reconnect lives in a different file.
internal static class GatewayProfileStore
{
    internal const int MaxBytes = 1024;
    internal const int LocalPortMin = 1024, LocalPortMax = 65535, RemotePortMin = 1, RemotePortMax = 65535;

    internal static string PathFor(string home) { return Path.Combine(home, "gateway-profile.json"); }

    internal static GatewayConfig Load(string path)
    {
        byte[] buffer = new byte[MaxBytes + 1];
        int total = 0, read;
        try
        {
            using (FileStream file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                while (total < buffer.Length && (read = file.Read(buffer, total, buffer.Length - total)) > 0) total += read;
        }
        catch (FileNotFoundException) { return Faulted("unconfigured"); }
        catch (DirectoryNotFoundException) { return Faulted("unconfigured"); }
        catch (Exception) { return Faulted("unreadable"); }
        if (total > MaxBytes) return Faulted("size");
        GatewayConfig config = new GatewayConfig();
        string reason = Apply(config, Encoding.UTF8.GetString(buffer, 0, total));
        return reason == null ? config : Faulted(reason);
    }

    private static GatewayConfig Faulted(string reason)
    {
        GatewayConfig config = new GatewayConfig();
        config.Fault = reason;
        return config;
    }

    // Strict token: starts alphanumeric (never "-", so it cannot be read as an ssh option), no spaces, quotes or shell characters.
    internal static bool IsValidAlias(string alias)
    {
        return alias != null && System.Text.RegularExpressions.Regex.IsMatch(alias, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,62}\z");
    }

    private static string Validate(object profile, object local, object remote)
    {
        string alias = profile as string;
        if (!IsValidAlias(alias)) return "profile";
        if (!(local is int) || (int)local < LocalPortMin || (int)local > LocalPortMax) return "localPort";
        if (!(remote is int) || (int)remote < RemotePortMin || (int)remote > RemotePortMax) return "remotePort";
        return null;
    }

    private static string Apply(GatewayConfig config, string text)
    {
        Dictionary<string, object> values;
        try { values = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text); }
        catch (Exception) { return "format"; }
        if (values == null || values.Count != 4) return "schema";
        object schema, profile, local, remote;
        if (!values.TryGetValue("schema", out schema) || !(schema is int) || (int)schema != 1) return "schema";
        if (!values.TryGetValue("profile", out profile) || !values.TryGetValue("localPort", out local) ||
            !values.TryGetValue("remotePort", out remote)) return "schema";
        string reason = Validate(profile, local, remote);
        if (reason != null) return reason;
        config.Profile = (string)profile;
        config.LocalPort = (int)local;
        config.RemotePort = (int)remote;
        return null;
    }

    // Validated, atomic replace. Returns false (and writes nothing) for unsafe values or I/O failure.
    internal static bool Save(string path, string profile, int localPort, int remotePort)
    {
        if (Validate(profile, localPort, remotePort) != null) return false;
        string json = "{\"schema\":1,\"profile\":\"" + profile + "\",\"localPort\":" + localPort + ",\"remotePort\":" + remotePort + "}";
        string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temp, json, new UTF8Encoding(false));
            if (File.Exists(path)) File.Replace(temp, path, null); else File.Move(temp, path);
            return true;
        }
        catch (Exception)
        {
            try { File.Delete(temp); } catch (Exception) { }
            return false;
        }
    }
}

// Bounded structured journal: {"ts","module":"gateway","state","reason"} only. Lines that are not an exact
// "state=<GatewayState> code=<GatewayFailure>" shape (or the two panel markers) are dropped, so host names, stderr,
// commands and profile contents cannot reach disk. Writes happen on a pool thread; Record never blocks the caller.
internal sealed class GatewayJournal
{
    internal const int MaxPending = 128;
    private readonly string path;
    private readonly int maxBytes;
    private readonly object sync = new object();
    private readonly Queue<string> pending = new Queue<string>();
    private bool draining;

    internal GatewayJournal(string path, int maxBytes) { this.path = path; this.maxBytes = maxBytes; }

    internal static string PathFor(string home) { return Path.Combine(Path.Combine(home, "logs"), "gateway.jsonl"); }

    internal static string Format(string line)
    {
        if (line == null || line.Length > 80) return null;
        string state, reason;
        if (line == "panel_opened") { state = "Connected"; reason = "PanelOpened"; }
        else if (line == "panel_open_failed") { state = "Connected"; reason = "PanelOpenFailed"; }
        else
        {
            if (!line.StartsWith("state=", StringComparison.Ordinal)) return null;
            string[] parts = line.Substring(6).Split(new string[] { " code=" }, StringSplitOptions.None);
            if (parts.Length != 2 || !Enum.IsDefined(typeof(GatewayState), parts[0]) || !Enum.IsDefined(typeof(GatewayFailure), parts[1])) return null;
            state = parts[0]; reason = parts[1];
        }
        return "{\"ts\":\"" + DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", System.Globalization.CultureInfo.InvariantCulture) +
            "\",\"module\":\"gateway\",\"state\":\"" + state + "\",\"reason\":\"" + reason + "\"}";
    }

    internal void Record(string line)
    {
        string record = Format(line);
        if (record == null) return;
        bool start = false;
        lock (sync)
        {
            if (pending.Count >= MaxPending) pending.Dequeue();
            pending.Enqueue(record);
            if (!draining) { draining = true; start = true; }
        }
        if (start) ThreadPool.QueueUserWorkItem(delegate { Drain(); });
    }

    internal bool WaitIdle(int milliseconds)
    {
        Stopwatch clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < milliseconds)
        {
            lock (sync) if (!draining && pending.Count == 0) return true;
            Thread.Sleep(5);
        }
        lock (sync) return !draining && pending.Count == 0;
    }

    private void Drain()
    {
        while (true)
        {
            string[] batch;
            lock (sync)
            {
                if (pending.Count == 0) { draining = false; return; }
                batch = pending.ToArray();
                pending.Clear();
            }
            try { Write(batch); } catch (Exception) { }
        }
    }

    private void Write(string[] batch)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        FileInfo info = new FileInfo(path);
        if (info.Exists && info.Length > maxBytes)
        {
            string old = path + ".1";
            if (File.Exists(old)) File.Delete(old);
            File.Move(path, old);
        }
        File.AppendAllText(path, String.Join("\n", batch) + "\n", new UTF8Encoding(false));
    }
}

// UI-free logic behind the tray's profile settings dialog, so it can be tested without a native window.
// Messages are fixed strings: no path, exception text or user input is ever echoed.
internal static class GatewayProfileEditor
{
    // Current selection for the dialog. A missing or rejected file shows an empty alias and the default ports.
    // Note is null when the file is valid or absent; otherwise a fixed hint that saving replaces the invalid file.
    internal static void Current(string path, out string alias, out int localPort, out int remotePort, out string note)
    {
        GatewayConfig config = GatewayProfileStore.Load(path);
        alias = config.Profile == null ? "" : config.Profile; localPort = config.LocalPort; remotePort = config.RemotePort;
        note = (config.Fault == null || config.Fault == "unconfigured") ? null : "Текущий файл профиля неверен; сохранение заменит его.";
    }

    private static bool TryPort(string text, out int value)
    {
        value = 0;
        if (text == null) return false;
        text = text.Trim();
        if (text.Length == 0 || text.Length > 5) return false;
        foreach (char c in text) if (c < '0' || c > '9') return false;
        return int.TryParse(text, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out value);
    }

    // Validates typed input, then calls the validated atomic Save. Returns true only when the file was written.
    internal static bool TrySave(string path, string alias, string localText, string remoteText, out string message)
    {
        int local, remote;
        if (!GatewayProfileStore.IsValidAlias(alias)) { message = "Укажите имя SSH-профиля (Host из вашего ssh config)."; return false; }
        if (!TryPort(localText, out local) || local < GatewayProfileStore.LocalPortMin || local > GatewayProfileStore.LocalPortMax)
        { message = "Локальный порт: число от " + GatewayProfileStore.LocalPortMin + " до " + GatewayProfileStore.LocalPortMax + "."; return false; }
        if (!TryPort(remoteText, out remote) || remote < GatewayProfileStore.RemotePortMin || remote > GatewayProfileStore.RemotePortMax)
        { message = "Удалённый порт: число от " + GatewayProfileStore.RemotePortMin + " до " + GatewayProfileStore.RemotePortMax + "."; return false; }
        if (!GatewayProfileStore.Save(path, alias, local, remote)) { message = "Не удалось сохранить профиль. Ничего не изменено."; return false; }
        message = "Профиль сохранён. Изменения вступят в силу при следующем подключении.";
        return true;
    }
}

// Read-only, bounded view of the gateway journal. Only lines that match the journal's own strict shape are shown.
internal static class GatewayJournalView
{
    internal const int TailBytes = 8192, MaxLines = 40;

    internal static string Read(string path)
    {
        byte[] buffer;
        int total = 0;
        try
        {
            using (FileStream file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                long start = Math.Max(0, file.Length - TailBytes);
                file.Seek(start, SeekOrigin.Begin);
                buffer = new byte[TailBytes];
                int read;
                while (total < TailBytes && (read = file.Read(buffer, total, TailBytes - total)) > 0) total += read;
            }
        }
        catch (FileNotFoundException) { return "Журнал пока пуст."; }
        catch (DirectoryNotFoundException) { return "Журнал пока пуст."; }
        catch (Exception) { return "Журнал недоступен."; }
        List<string> shown = new List<string>();
        foreach (string line in Encoding.UTF8.GetString(buffer, 0, total).Split('\n'))
        {
            string item = Describe(line.Trim());
            if (item != null) shown.Add(item);
        }
        if (shown.Count == 0) return "Журнал пока пуст.";
        if (shown.Count > MaxLines) shown.RemoveRange(0, shown.Count - MaxLines);
        return String.Join("\r\n", shown.ToArray());
    }

    private static string Describe(string line)
    {
        if (line.Length == 0 || line.Length > 200) return null;
        try
        {
            Dictionary<string, object> v = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(line);
            object ts, module, state, reason;
            if (v == null || v.Count != 4 || !v.TryGetValue("ts", out ts) || !v.TryGetValue("module", out module) ||
                !v.TryGetValue("state", out state) || !v.TryGetValue("reason", out reason)) return null;
            string t = ts as string, s = state as string, r = reason as string;
            if (t == null || !(module is string) || (string)module != "gateway" || s == null || r == null) return null;
            if (!System.Text.RegularExpressions.Regex.IsMatch(t, @"\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\z") || !Enum.IsDefined(typeof(GatewayState), s)) return null;
            if (r != "PanelOpened" && r != "PanelOpenFailed" && !Enum.IsDefined(typeof(GatewayFailure), r)) return null;
            return t.Replace('T', ' ').Replace("Z", " UTC") + "  " + s + "  " + r;
        }
        catch (Exception) { return null; }
    }
}

// Production wiring used by the tray (and by the tests, with a temporary home).
internal static class GatewayWiring
{
    internal static GatewayController Create(string home, IGatewaySystem system, out GatewayJournal journal)
    {
        GatewayJournal sink = new GatewayJournal(GatewayJournal.PathFor(home), 65536);
        journal = sink;
        string profile = GatewayProfileStore.PathFor(home);
        GatewayController controller = new GatewayController(delegate { return GatewayProfileStore.Load(profile); }, system,
            delegate(string line) { sink.Record(line); });
        controller.AutoReconnect = GatewaySettings.LoadAutoReconnect(Path.Combine(home, "gateway-settings.json"));
        return controller;
    }
}

internal sealed class GatewayMenuModel
{
    internal string Status;
    internal bool Connect;
    internal bool Open;
    internal bool Reconnect;
    internal bool Disconnect;

    internal static GatewayMenuModel Describe(GatewayState state, GatewayFailure failure, bool configFault)
    {
        // An invalid profile file stays visible while idle; Connect remains enabled so a fixed file is picked up on the next click.
        if (configFault && state == GatewayState.Disconnected) return Describe(GatewayState.Failed, GatewayFailure.Config);
        return Describe(state, failure);
    }

    internal static GatewayMenuModel Describe(GatewayState state, GatewayFailure failure)
    {
        GatewayMenuModel model = new GatewayMenuModel();
        model.Status = GatewayText.Status(state, failure);
        // Connect stays enabled while connecting/connected: a repeat click joins the active attempt or reuses the connection.
        model.Connect = true;
        model.Open = state == GatewayState.Connected;
        model.Reconnect = state != GatewayState.Disconnected;
        model.Disconnect = state != GatewayState.Disconnected;
        return model;
    }

    public override string ToString()
    {
        return Status + " | connect=" + Connect + " open=" + Open + " reconnect=" + Reconnect + " disconnect=" + Disconnect;
    }
}

internal static class GatewayText
{
    internal static string Status(GatewayState state, GatewayFailure failure)
    {
        switch (state)
        {
            case GatewayState.Connecting:
                return failure == GatewayFailure.None ? "Gateway: подключение…" : "Gateway: восстанавливаем связь…";
            case GatewayState.Connected: return "Gateway: подключено";
            case GatewayState.Failed: return "Gateway: ошибка — " + Reason(failure);
            default: return "Gateway: отключено";
        }
    }

    internal static string Reason(GatewayFailure failure)
    {
        switch (failure)
        {
            case GatewayFailure.SshMissing: return "OpenSSH не найден";
            case GatewayFailure.PortBusy: return "локальный порт уже занят";
            case GatewayFailure.HostKey: return "ключ сервера не подтверждён";
            case GatewayFailure.Authentication: return "SSH-ключ не принят";
            case GatewayFailure.Network: return "сервер недоступен";
            case GatewayFailure.ForwardFailed: return "не удалось открыть локальный порт";
            case GatewayFailure.ForeignListener: return "локальный порт принадлежит другой программе";
            case GatewayFailure.Config: return "неверная настройка профиля";
            case GatewayFailure.NotReady: return "Gateway не отвечает";
            case GatewayFailure.ForeignRedirect: return "ответ ведёт на чужой адрес";
            case GatewayFailure.Lost: return "связь потеряна";
            default: return "внутренняя ошибка";
        }
    }
}

internal sealed class GatewayController : IDisposable
{
    // Replaced only under gate, and only when a new attempt starts (or while idle), so a running tunnel keeps the values it was started with.
    private GatewayConfig config;
    private readonly Func<GatewayConfig> provider;
    private readonly IGatewaySystem system;
    private readonly Action<string> log;
    private readonly object gate = new object();
    private long configCheckedAt;
    private bool configChecking;
    private GatewayState state = GatewayState.Disconnected;
    private GatewayFailure failure = GatewayFailure.None;
    private IGatewayProcess current;
    private IGatewayProcess killed;
    private ManualResetEvent cancel;
    private int generation;
    private int attempts;
    private bool openWhenReady;
    private bool autoReconnect;
    private bool verifying;
    private bool disposed;
    private bool stableLoss;

    internal GatewayController(GatewayConfig config, IGatewaySystem system, Action<string> log)
    {
        this.config = config;
        this.system = system;
        this.log = log;
    }

    // Profile is re-read from the provider for every new attempt, so a changed per-user file applies without a rebuild.
    internal GatewayController(Func<GatewayConfig> provider, IGatewaySystem system, Action<string> log)
        : this(provider(), system, log)
    {
        this.provider = provider;
    }

    // True while the last profile read was rejected. While idle, a throttled re-read runs on a pool thread (never the caller's).
    internal bool ConfigFault
    {
        get
        {
            bool refresh = false;
            lock (gate)
            {
                if (provider != null && state == GatewayState.Disconnected && !configChecking && !disposed &&
                    Environment.TickCount - (int)configCheckedAt >= 5000) { configChecking = true; refresh = true; }
                if (!refresh) return config.Fault != null;
            }
            ThreadPool.QueueUserWorkItem(delegate {
                GatewayConfig next = null;
                try { next = provider(); } catch (Exception) { next = new GatewayConfig(); next.Fault = "unreadable"; }
                lock (gate)
                {
                    configChecking = false;
                    configCheckedAt = Environment.TickCount;
                    if (state == GatewayState.Disconnected && !disposed) config = next;
                }
            });
            lock (gate) return config.Fault != null;
        }
    }

    internal GatewayState State { get { lock (gate) return state; } }
    internal GatewayFailure Failure { get { lock (gate) return failure; } }

    internal bool AutoReconnect
    {
        get { lock (gate) return autoReconnect; }
        set { lock (gate) autoReconnect = value; }
    }

    // "Connect and open": reuses an attempt in progress or an existing verified connection. Never blocks the caller.
    internal void ConnectAndOpen()
    {
        bool verify = false;
        lock (gate)
        {
            if (disposed) return;
            if (state == GatewayState.Connecting) { openWhenReady = true; return; }
            if (state == GatewayState.Connected) verify = true;
            else StartLocked(true);
        }
        if (verify) QueueVerify();
    }

    internal void OpenPanel()
    {
        lock (gate) { if (disposed || state != GatewayState.Connected) return; }
        QueueVerify();
    }

    internal void Disconnect()
    {
        IGatewayProcess old;
        lock (gate)
        {
            if (disposed) return;
            old = TearDownLocked();
            state = GatewayState.Disconnected;
            failure = GatewayFailure.None;
            attempts = 0;
        }
        KillQuick(old);
        LogState();
    }

    internal void Reconnect()
    {
        IGatewayProcess old;
        lock (gate)
        {
            if (disposed) return;
            old = TearDownLocked();
            StartLocked(false);
        }
        KillQuick(old);
    }

    // Used on tray exit: no retries afterwards, only the process object this controller started is terminated.
    public void Dispose()
    {
        IGatewayProcess old;
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            old = TearDownLocked();
            state = GatewayState.Disconnected;
            failure = GatewayFailure.None;
        }
        KillQuick(old);
        if (old != null) old.WaitForExit(1500);
    }

    private void QueueVerify()
    {
        int gen;
        lock (gate)
        {
            if (verifying || state != GatewayState.Connected) return;
            verifying = true;
            gen = generation;
        }
        ThreadPool.QueueUserWorkItem(delegate { VerifyAndOpen(gen); });
    }

    private void StartLocked(bool open)
    {
        generation++;
        int gen = generation;
        if (provider != null)
        {
            try { config = provider(); }
            catch (Exception) { config = new GatewayConfig(); config.Fault = "unreadable"; }
        }
        ManualResetEvent ev = new ManualResetEvent(false);
        cancel = ev;
        state = GatewayState.Connecting;
        failure = GatewayFailure.None;
        openWhenReady = open;
        attempts = 0;
        IGatewayProcess previous = killed;
        killed = null;
        Thread worker = new Thread(delegate() { Run(gen, ev, previous); });
        worker.IsBackground = true;
        worker.Name = "GatewayTunnel";
        worker.Start();
    }

    private IGatewayProcess TearDownLocked()
    {
        generation++;
        if (cancel != null) { cancel.Set(); cancel = null; }
        IGatewayProcess old = current;
        current = null;
        if (old != null) killed = old;
        openWhenReady = false;
        return old;
    }

    private static void KillQuick(IGatewayProcess process)
    {
        if (process == null) return;
        try { process.Kill(); } catch (Exception) { }
    }

    private bool Stale(int gen)
    {
        lock (gate) return gen != generation || disposed;
    }

    private void LogState()
    {
        if (log == null) return;
        GatewayState s; GatewayFailure f;
        lock (gate) { s = state; f = failure; }
        try { log("state=" + s + " code=" + f); } catch (Exception) { }
    }

    private void Run(int gen, ManualResetEvent ev, IGatewayProcess previous)
    {
        try
        {
            if (previous != null) previous.WaitForExit(3000);
            LogState();
            bool reconnecting = false;
            while (true)
            {
                GatewayFailure result = Attempt(gen, ev);
                if (result == GatewayFailure.Cancelled) return;
                bool retry;
                int delay = 0;
                lock (gate)
                {
                    if (gen != generation || disposed) return;
                    if (result == GatewayFailure.Lost && stableLoss) attempts = 0;
                    bool transient = result == GatewayFailure.Lost || result == GatewayFailure.Network || result == GatewayFailure.NotReady;
                    retry = autoReconnect && (result == GatewayFailure.Lost || (reconnecting && transient)) && attempts < config.ReconnectDelaysMs.Length;
                    if (retry)
                    {
                        delay = config.ReconnectDelaysMs[attempts];
                        attempts++;
                        state = GatewayState.Connecting;
                        failure = result;
                    }
                    else
                    {
                        state = GatewayState.Failed;
                        failure = result;
                        openWhenReady = false;
                        current = null;
                    }
                }
                LogState();
                if (!retry) return;
                if (ev.WaitOne(delay)) return;
                lock (gate)
                {
                    if (gen != generation || disposed) return;
                    retry = autoReconnect;
                    if (!retry)
                    {
                        state = GatewayState.Failed;
                        openWhenReady = false;
                    }
                }
                if (!retry)
                {
                    LogState();
                    return;
                }
                reconnecting = true;
            }
        }
        catch (Exception)
        {
            lock (gate)
            {
                if (gen != generation || disposed) return;
                state = GatewayState.Failed;
                failure = GatewayFailure.Internal;
                current = null;
            }
            LogState();
        }
    }

    // One start-to-loss cycle. Returns Cancelled when superseded, None never (a finished cycle always ends in a failure code).
    private GatewayFailure Attempt(int gen, ManualResetEvent ev)
    {
        if (config.Fault != null || config.Profile == null) return GatewayFailure.Config;
        if (!system.SshAvailable()) return GatewayFailure.SshMissing;
        List<ListenerEntry> existing;
        try { existing = system.Listeners(config.LocalPort); } catch (Exception) { return GatewayFailure.Internal; }
        if (existing.Count > 0) return GatewayFailure.PortBusy;

        IGatewayProcess process;
        try { process = system.StartSsh(config.SshArguments()); } catch (Exception) { return GatewayFailure.Internal; }
        lock (gate)
        {
            if (gen != generation || disposed) { KillQuick(process); return GatewayFailure.Cancelled; }
            current = process;
        }

        // Starting the process is not readiness: the listener must be owned by this exact process and the app must answer.
        GatewayFailure outcome = WaitForListener(gen, ev, process);
        if (outcome == GatewayFailure.None) outcome = WaitForReady(gen, ev, process, config.ReadyTimeoutMs);
        if (outcome != GatewayFailure.None)
        {
            KillQuick(process);
            lock (gate) { if (current == process) current = null; }
            return outcome;
        }

        lock (gate)
        {
            if (gen != generation || disposed) { KillQuick(process); return GatewayFailure.Cancelled; }
            state = GatewayState.Connected;
            failure = GatewayFailure.None;
            bool open = openWhenReady;
            openWhenReady = false;
            // Same critical section as the generation check: a Disconnect/Dispose/Reconnect cannot slip in before the handoff.
            if (open) OpenBrowserIfCurrentLocked(gen, process);
        }
        LogState();

        Stopwatch lived = Stopwatch.StartNew();
        outcome = Monitor(gen, ev, process);
        lock (gate)
        {
            stableLoss = lived.ElapsedMilliseconds >= config.StableMs;
            if (current == process) current = null;
        }
        KillQuick(process);
        return outcome;
    }

    private bool IsOwned(List<ListenerEntry> listeners, IGatewayProcess process)
    {
        return listeners.Count == 1 && listeners[0].Address == config.BindAddress &&
            listeners[0].Port == config.LocalPort && listeners[0].Pid == process.Id;
    }

    private GatewayFailure Exited(IGatewayProcess process)
    {
        GatewayFailure diagnosis = process.Diagnosis;
        return diagnosis == GatewayFailure.None || diagnosis == GatewayFailure.Cancelled ? GatewayFailure.Network : diagnosis;
    }

    private GatewayFailure WaitForListener(int gen, ManualResetEvent ev, IGatewayProcess process)
    {
        Stopwatch clock = Stopwatch.StartNew();
        while (true)
        {
            if (Stale(gen)) return GatewayFailure.Cancelled;
            if (process.HasExited) return Exited(process);
            List<ListenerEntry> listeners;
            try { listeners = system.Listeners(config.LocalPort); } catch (Exception) { return GatewayFailure.Internal; }
            if (listeners.Count > 0) return IsOwned(listeners, process) ? GatewayFailure.None : GatewayFailure.ForeignListener;
            if (clock.ElapsedMilliseconds >= config.ListenerTimeoutMs) return GatewayFailure.Network;
            if (ev.WaitOne(config.PollMs)) return GatewayFailure.Cancelled;
        }
    }

    private GatewayFailure WaitForReady(int gen, ManualResetEvent ev, IGatewayProcess process, int timeoutMs)
    {
        Stopwatch clock = Stopwatch.StartNew();
        Uri uri = config.LoginUri();
        while (true)
        {
            if (Stale(gen)) return GatewayFailure.Cancelled;
            if (process.HasExited) return Exited(process);
            List<ListenerEntry> listeners;
            try { listeners = system.Listeners(config.LocalPort); } catch (Exception) { return GatewayFailure.Internal; }
            if (listeners.Count == 0) return GatewayFailure.Network;
            if (!IsOwned(listeners, process)) return GatewayFailure.ForeignListener;
            GatewayProbeResult probe = null;
            try { probe = system.Probe(uri, config.ProbeTimeoutMs); } catch (Exception) { }
            GatewayFailure verdict = GatewayVerdict.Evaluate(probe, uri);
            if (verdict == GatewayFailure.ForeignRedirect) return verdict;
            if (verdict == GatewayFailure.None)
            {
                // Ownership is confirmed again after the response, so a listener swap during the probe is caught.
                try { listeners = system.Listeners(config.LocalPort); } catch (Exception) { return GatewayFailure.Internal; }
                return IsOwned(listeners, process) ? GatewayFailure.None : GatewayFailure.ForeignListener;
            }
            if (clock.ElapsedMilliseconds >= timeoutMs) return GatewayFailure.NotReady;
            if (ev.WaitOne(config.PollMs)) return GatewayFailure.Cancelled;
        }
    }

    // Transport (ssh exit / listener) is checked every MonitorMs; the application (LoginUri + Sub2API signature) every
    // HealthIntervalMs. Probes never open the browser. SSH loss returns Lost; application loss returns NotReady, so the two
    // are distinguishable. HealthFailures consecutive misses mark the service down; with auto-recovery on, up to
    // ServiceBackoffMs.Length same-tunnel rechecks follow, and Connected is restored only by a positive Sub2API answer.
    private GatewayFailure Monitor(int gen, ManualResetEvent ev, IGatewayProcess process)
    {
        Stopwatch sinceProbe = Stopwatch.StartNew();
        int due = config.HealthIntervalMs;
        int misses = 0;
        int backoff = -1; // -1: service healthy; otherwise index of the next bounded recheck
        Uri uri = config.LoginUri();
        while (true)
        {
            bool exited = process.WaitForExit(config.MonitorMs);
            if (Stale(gen)) return GatewayFailure.Cancelled;
            if (exited) return GatewayFailure.Lost;
            List<ListenerEntry> listeners = null;
            try { listeners = system.Listeners(config.LocalPort); } catch (Exception) { }
            if (listeners == null) continue;
            if (listeners.Count == 0) return GatewayFailure.Lost;
            if (!IsOwned(listeners, process)) return GatewayFailure.ForeignListener;
            if (sinceProbe.ElapsedMilliseconds < due) continue;
            sinceProbe.Reset(); sinceProbe.Start();

            GatewayProbeResult probe = null;
            try { probe = system.Probe(uri, config.ProbeTimeoutMs); } catch (Exception) { }
            if (Stale(gen)) return GatewayFailure.Cancelled;
            GatewayFailure verdict = GatewayVerdict.Evaluate(probe, uri);
            if (verdict == GatewayFailure.ForeignRedirect) return verdict;
            if (verdict == GatewayFailure.None)
            {
                // Ownership again after the answer: a listener swap during the probe is not a healthy service.
                try { listeners = system.Listeners(config.LocalPort); } catch (Exception) { continue; }
                if (listeners.Count == 0) return GatewayFailure.Lost;
                if (!IsOwned(listeners, process)) return GatewayFailure.ForeignListener;
                misses = 0;
                due = config.HealthIntervalMs;
                if (backoff >= 0)
                {
                    backoff = -1;
                    lock (gate)
                    {
                        if (gen != generation || disposed) return GatewayFailure.Cancelled;
                        state = GatewayState.Connected;
                        failure = GatewayFailure.None;
                    }
                    LogState();
                }
                continue;
            }
            if (backoff < 0)
            {
                if (++misses < config.HealthFailures) { due = config.HealthIntervalMs; continue; }
                if (!AutoReconnect || config.ServiceBackoffMs.Length == 0) return GatewayFailure.NotReady;
                lock (gate)
                {
                    if (gen != generation || disposed) return GatewayFailure.Cancelled;
                    state = GatewayState.Connecting; // Open stays disabled: the panel is never opened while the app is unavailable
                    failure = GatewayFailure.NotReady;
                    openWhenReady = false;
                }
                LogState();
                backoff = 0;
            }
            else
            {
                backoff++;
                if (backoff >= config.ServiceBackoffMs.Length || !AutoReconnect) return GatewayFailure.NotReady;
            }
            due = config.ServiceBackoffMs[backoff];
        }
    }

    private void VerifyAndOpen(int gen)
    {
        try
        {
            IGatewayProcess process;
            ManualResetEvent ev;
            lock (gate)
            {
                if (gen != generation || state != GatewayState.Connected) return;
                process = current;
                ev = cancel;
            }
            if (process == null || ev == null) return;
            GatewayFailure result = process.HasExited ? GatewayFailure.Lost : WaitForReady(gen, ev, process, config.ReadyTimeoutMs);
            if (result == GatewayFailure.None)
            {
                lock (gate) OpenBrowserIfCurrentLocked(gen, process);
                return;
            }
            // Cancelled: superseded. Lost: the monitor thread owns that transition (including opt-in recovery).
            if (result == GatewayFailure.Cancelled || result == GatewayFailure.Lost) return;
            IGatewayProcess old = null;
            lock (gate)
            {
                if (gen == generation && state == GatewayState.Connected)
                {
                    old = TearDownLocked();
                    state = GatewayState.Failed;
                    failure = result;
                }
            }
            KillQuick(old);
            LogState();
        }
        catch (Exception) { }
        finally { lock (gate) verifying = false; }
    }

    // Caller holds gate. Opens only for the current generation, Connected state, the exact retained live process.
    private void OpenBrowserIfCurrentLocked(int gen, IGatewayProcess process)
    {
        if (disposed || gen != generation || state != GatewayState.Connected) return;
        if (process == null || !object.ReferenceEquals(current, process) || process.HasExited) return;
        OpenBrowser();
    }

    private void OpenBrowser()
    {
        try { system.OpenBrowser(config.PanelUri()); if (log != null) log("panel_opened"); }
        catch (Exception) { if (log != null) log("panel_open_failed"); }
    }
}
