// ABrosko Desktop Hub - native mirror of design/hub-tokens.css.
// Every colour/size below is the value of the CSS token named in the comment; change both together.
// C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Windows.Forms;
    using Microsoft.Win32;

    internal sealed class Palette
    {
        public bool Dark;
        public Color Ground, Surface, Raised, Active;                 // --ground --surface --raised --active
        public Color Border, Control;                                 // --border --control
        public Color Text, Muted;                                     // --text --muted
        public Color AccentSoft, AccentInk, Focus;                    // --accent-soft --accent-ink --focus
        public Color Primary, PrimaryInk;                             // --primary --primary-ink
        public Color Positive, Negative;                              // --positive --negative
        public Color PillPosBg, PillPosInk, PillNegBg, PillNegInk;    // --pill-*
        public Color PillWarnBg, PillWarnInk, PillNeutralBg, PillNeutralInk, PillInfoBg, PillInfoInk;
        public Color NoticeWarnBorder, NoticeNegBorder;               // --notice-*-border
    }

    internal static class Theme
    {
        // px tokens: --fs-title 20, --fs-lead 16, --fs-section 15, --fs-body 14, --fs-small 12
        public const float FsTitle = 20f, FsLead = 16f, FsSection = 15f, FsBody = 14f, FsSmall = 12f;
        // --pad 24, --card-pad 16, --gap 12, --control-h 32, --row-h 40, --nav-w 240, --radius-card 8, --radius-chip 4
        public const int Pad = 24, CardPad = 16, Gap = 12, ControlH = 32, RowH = 40, NavW = 240, RadiusCard = 8, RadiusChip = 4;
        public const int ContentW = 680; // --content-w

        public static Palette P = Light();
        // Device px per CSS px. Fonts are sized in points and follow the process DPI by themselves, so the px
        // tokens have to follow the same DPI or text outgrows its boxes. A DPI-unaware process reports 96 (x1).
        // Read once, before the first control is built (NavList is created by a field initializer).
        public static float Scale = DeviceScale();
        public static bool HighContrast;
        // The method below is named Font (shared API), so the type is written out in full inside this class.
        private static readonly Dictionary<string, System.Drawing.Font> Fonts = new Dictionary<string, System.Drawing.Font>();

        public static int S(int px)
        {
            return (int)Math.Round(px * Scale);
        }

        private static float DeviceScale()
        {
            try
            {
                using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
                {
                    float s = g.DpiX / 96f;
                    return s < 1f ? 1f : (s > 4f ? 4f : s);
                }
            }
            catch (Exception)
            {
                return 1f;
            }
        }

        // Point sizes scale with the process DPI, so CSS px map to pt at 96 dpi (x0.75).
        public static System.Drawing.Font Font(float px, bool strong)
        {
            string key = px.ToString(System.Globalization.CultureInfo.InvariantCulture) + (strong ? "s" : "r");
            System.Drawing.Font f;
            if (!Fonts.TryGetValue(key, out f))
            {
                f = new System.Drawing.Font(strong ? "Segoe UI Semibold" : "Segoe UI", px * 0.75f, FontStyle.Regular, GraphicsUnit.Point);
                Fonts.Add(key, f);
            }
            return f;
        }

        public static void Apply(string mode)
        {
            HighContrast = SystemInformation.HighContrast;
            if (HighContrast)
            {
                P = Contrast();
                return;
            }
            bool dark = mode == "dark" || (mode != "light" && SystemPrefersDark());
            P = dark ? DarkPalette() : Light();
        }

        private static bool SystemPrefersDark()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"))
                {
                    if (k == null) return false;
                    object v = k.GetValue("AppsUseLightTheme");
                    return v is int && (int)v == 0;
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static Color H(string hex)
        {
            return ColorTranslator.FromHtml(hex);
        }

        private static Palette Light()
        {
            Palette p = new Palette();
            p.Dark = false;
            p.Ground = H("#f2f4f7"); p.Surface = H("#ffffff"); p.Raised = H("#f5f7f9"); p.Active = H("#e6e9ed");
            p.Border = H("#e1e4e8"); p.Control = H("#c9ced5");
            p.Text = H("#14171a"); p.Muted = H("#555b63");
            p.AccentSoft = H("#e3f1f4"); p.AccentInk = H("#0f4c5b"); p.Focus = H("#1b6c80");
            p.Primary = H("#1d2023"); p.PrimaryInk = H("#ffffff");
            p.Positive = H("#1e7b4f"); p.Negative = H("#c4242a");
            p.PillPosBg = H("#dcfae5"); p.PillPosInk = H("#04250e");
            p.PillNegBg = H("#ffedea"); p.PillNegInk = H("#831c1e");
            p.PillWarnBg = H("#fff4d6"); p.PillWarnInk = H("#7a3a0b");
            p.PillNeutralBg = H("#e9ecef"); p.PillNeutralInk = H("#33383d");
            p.PillInfoBg = H("#e3f1f4"); p.PillInfoInk = H("#0f4c5b");
            p.NoticeWarnBorder = H("#f0d48a"); p.NoticeNegBorder = H("#f3b9b3");
            return p;
        }

        private static Palette DarkPalette()
        {
            Palette p = new Palette();
            p.Dark = true;
            p.Ground = H("#0c0d0f"); p.Surface = H("#15171a"); p.Raised = H("#1d2024"); p.Active = H("#24282d");
            p.Border = H("#24272b"); p.Control = H("#4a4f56");
            p.Text = H("#f2f4f6"); p.Muted = H("#b3b8be");
            p.AccentSoft = H("#12292f"); p.AccentInk = H("#8fd3e3"); p.Focus = H("#5fbcd2");
            p.Primary = H("#f2f4f6"); p.PrimaryInk = H("#0c0d0f");
            p.Positive = H("#4cc38a"); p.Negative = H("#ee6a75");
            p.PillPosBg = H("#14291e"); p.PillPosInk = H("#6fd3a0");
            p.PillNegBg = H("#2e181c"); p.PillNegInk = H("#f08a93");
            p.PillWarnBg = H("#2b2414"); p.PillWarnInk = H("#e5a93b");
            p.PillNeutralBg = H("#24282d"); p.PillNeutralInk = H("#d5d9dd");
            p.PillInfoBg = H("#12292f"); p.PillInfoInk = H("#8fd3e3");
            p.NoticeWarnBorder = H("#4a3c17"); p.NoticeNegBorder = H("#5a2a30");
            return p;
        }

        // Windows high contrast: system colours only, borders carry the structure.
        private static Palette Contrast()
        {
            Palette p = new Palette();
            Color w = SystemColors.Window, t = SystemColors.WindowText;
            p.Dark = w.GetBrightness() < 0.5f;
            p.Ground = w; p.Surface = w; p.Raised = w; p.Active = SystemColors.Highlight;
            p.Border = t; p.Control = t;
            p.Text = t; p.Muted = t;
            p.AccentSoft = SystemColors.Highlight; p.AccentInk = SystemColors.HighlightText; p.Focus = SystemColors.Highlight;
            p.Primary = SystemColors.Highlight; p.PrimaryInk = SystemColors.HighlightText;
            p.Positive = t; p.Negative = t;
            p.PillPosBg = w; p.PillPosInk = t; p.PillNegBg = w; p.PillNegInk = t;
            p.PillWarnBg = w; p.PillWarnInk = t; p.PillNeutralBg = w; p.PillNeutralInk = t;
            p.PillInfoBg = w; p.PillInfoInk = t;
            p.NoticeWarnBorder = t; p.NoticeNegBorder = t;
            return p;
        }
    }
}
