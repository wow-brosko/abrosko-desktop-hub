// ABrosko Desktop Hub - shared native controls and the page layout builder.
// C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Drawing;
    using System.Drawing.Drawing2D;
    using System.Windows.Forms;

    internal sealed class Card : Panel
    {
        public Color Fill;
        public Color Edge;
        public int Radius;

        public Card()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.Clear(BackColor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
            using (GraphicsPath p = Ui.Rounded(r, Radius))
            using (SolidBrush b = new SolidBrush(Fill))
            using (Pen pen = new Pen(Edge))
            {
                g.FillPath(b, p);
                g.DrawPath(pen, p);
            }
        }
    }

    // Status chip. The state is always carried by the text; colour only reinforces it.
    internal sealed class Pill : Control
    {
        private readonly Color bg;
        private readonly Color ink;

        public Pill(string text, string kind)
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            SetStyle(ControlStyles.Selectable, false);
            TabStop = false;
            Palette p = Theme.P;
            switch (kind)
            {
                case "pos": bg = p.PillPosBg; ink = p.PillPosInk; break;
                case "neg": bg = p.PillNegBg; ink = p.PillNegInk; break;
                case "warn": bg = p.PillWarnBg; ink = p.PillWarnInk; break;
                case "info": bg = p.PillInfoBg; ink = p.PillInfoInk; break;
                default: bg = p.PillNeutralBg; ink = p.PillNeutralInk; break;
            }
            Font = Theme.GetFont(Theme.FsSmall, true);
            Text = text;
            AccessibleRole = AccessibleRole.StaticText;
            AccessibleName = text;
            Size m = TextRenderer.MeasureText(text, Font);
            Size = new Size(m.Width + Theme.S(16), Theme.S(22));
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.Clear(BackColor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
            using (GraphicsPath path = Ui.Rounded(r, Theme.S(Theme.RadiusChip)))
            using (SolidBrush b = new SolidBrush(bg))
            {
                g.FillPath(b, path);
                if (Theme.HighContrast)
                {
                    using (Pen pen = new Pen(ink)) g.DrawPath(pen, path);
                }
            }
            TextRenderer.DrawText(g, Text, Font, ClientRectangle, ink,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
        }
    }

    internal static class Ui
    {
        public static GraphicsPath Rounded(Rectangle r, int radius)
        {
            GraphicsPath p = new GraphicsPath();
            int d = Math.Max(2, radius * 2);
            if (d > r.Width) d = r.Width;
            if (d > r.Height) d = r.Height;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        public static Button MakeButton(string text, bool primary)
        {
            Palette p = Theme.P;
            Button b = new Button();
            b.Text = text;
            b.UseMnemonic = false;
            b.FlatStyle = FlatStyle.Flat;
            b.Font = Theme.GetFont(Theme.FsBody, primary);
            b.BackColor = primary ? p.Primary : p.Surface;
            b.ForeColor = primary ? p.PrimaryInk : p.Text;
            Color edge = primary ? p.Primary : p.Control;
            b.FlatAppearance.BorderColor = edge;
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.MouseOverBackColor = primary ? p.Primary : p.Raised;
            b.FlatAppearance.MouseDownBackColor = primary ? p.Primary : p.Active;
            Size m = TextRenderer.MeasureText(text, b.Font);
            b.Size = new Size(m.Width + Theme.S(28), Theme.S(Theme.ControlH));
            b.AccessibleName = text;
            b.GotFocus += delegate
            {
                b.FlatAppearance.BorderColor = Theme.P.Focus;
                b.FlatAppearance.BorderSize = 2;
            };
            b.LostFocus += delegate
            {
                b.FlatAppearance.BorderColor = edge;
                b.FlatAppearance.BorderSize = 1;
            };
            return b;
        }

        public static TextBox MakeTextBox(int width, int maxLength)
        {
            TextBox t = new TextBox();
            t.BorderStyle = BorderStyle.FixedSingle;
            t.Font = Theme.GetFont(Theme.FsBody, false);
            t.BackColor = Theme.P.Surface;
            t.ForeColor = Theme.P.Text;
            t.Width = width;
            t.MaxLength = maxLength;
            return t;
        }

        public static ComboBox MakeCombo(int width, params string[] items)
        {
            ComboBox c = new ComboBox();
            c.DropDownStyle = ComboBoxStyle.DropDownList;
            c.FlatStyle = FlatStyle.Flat;
            c.Font = Theme.GetFont(Theme.FsBody, false);
            c.BackColor = Theme.P.Surface;
            c.ForeColor = Theme.P.Text;
            c.Width = width;
            for (int i = 0; i < items.Length; i++) c.Items.Add(items[i]);
            return c;
        }

        public static NumericUpDown MakeNumber(int min, int max, int value)
        {
            NumericUpDown n = new NumericUpDown();
            n.Font = Theme.GetFont(Theme.FsBody, false);
            n.BackColor = Theme.P.Surface;
            n.ForeColor = Theme.P.Text;
            n.Minimum = min;
            n.Maximum = max;
            n.Value = Math.Max(min, Math.Min(max, value));
            n.Width = Theme.S(120);
            return n;
        }
    }

    // Top-down layout in a fixed readable column; all metrics are DPI-scaled tokens.
    internal sealed class PageBuilder
    {
        public readonly Panel Page;
        private Control host;
        private Color bg;
        private int left;
        private int width;
        private int y;
        private int tab;
        private Card card;

        public PageBuilder()
        {
            Page = new Panel();
            Page.Dock = DockStyle.Fill;
            Page.AutoScroll = true;
            Page.BackColor = Theme.P.Ground;
            Page.AutoScrollMargin = new Size(Theme.S(Theme.Pad), Theme.S(Theme.Pad));
            host = Page;
            bg = Theme.P.Ground;
            left = Theme.S(Theme.Pad);
            width = Theme.S(Theme.ContentW);
            y = Theme.S(Theme.Pad);
        }

        private void Place(Control c, int gapAfter)
        {
            c.Location = new Point(left, y);
            c.TabIndex = tab++;
            host.Controls.Add(c);
            y += c.Height + gapAfter;
        }

        public Label AddText(string text, float px, bool strong, Color color, int gapAfter)
        {
            Label l = new Label();
            l.AutoSize = false;
            l.UseMnemonic = false;
            l.Text = text;
            l.Font = Theme.GetFont(px, strong);
            l.ForeColor = color;
            l.BackColor = bg;
            // Measured narrower than the label so the label's own text padding cannot add a clipped line.
            Size m = TextRenderer.MeasureText(text, l.Font, new Size(width - Theme.S(10), 100000),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            l.Size = new Size(width, m.Height + Theme.S(4));
            Place(l, gapAfter);
            return l;
        }

        public void Title(string text)
        {
            AddText(text, Theme.FsTitle, true, Theme.P.Text, Theme.S(4));
            Page.AccessibleName = text;
        }

        public void Lead(string text) { AddText(text, Theme.FsLead, false, Theme.P.Muted, Theme.S(16)); }
        public void Section(string text) { AddText(text, Theme.FsSection, true, Theme.P.Text, Theme.S(8)); }
        public Label Body(string text) { return AddText(text, Theme.FsBody, false, Theme.P.Text, Theme.S(8)); }
        public Label Small(string text) { return AddText(text, Theme.FsSmall, false, Theme.P.Muted, Theme.S(8)); }

        public void BeginCard()
        {
            card = new Card();
            card.BackColor = Theme.P.Ground;
            card.Fill = Theme.P.Surface;
            card.Edge = Theme.P.Border;
            card.Radius = Theme.S(Theme.RadiusCard);
            card.Location = new Point(left, y);
            card.Width = width;
            card.TabIndex = tab++;
            Page.Controls.Add(card);
            host = card;
            bg = Theme.P.Surface;
            left = Theme.S(Theme.CardPad);
            width = width - 2 * Theme.S(Theme.CardPad);
            y = Theme.S(Theme.CardPad);
        }

        public void EndCard()
        {
            card.Height = y + Theme.S(8);
            int bottom = card.Bottom;
            host = Page;
            bg = Theme.P.Ground;
            left = Theme.S(Theme.Pad);
            width = Theme.S(Theme.ContentW);
            y = bottom + Theme.S(Theme.Gap);
            card = null;
        }

        // kind: "info", "warn" or "neg". The message text itself states the condition.
        public void Notice(string text, string kind)
        {
            Palette p = Theme.P;
            Color fill = kind == "neg" ? p.PillNegBg : (kind == "warn" ? p.PillWarnBg : p.PillInfoBg);
            Color ink = kind == "neg" ? p.PillNegInk : (kind == "warn" ? p.PillWarnInk : p.PillInfoInk);
            Color edge = kind == "neg" ? p.NoticeNegBorder : (kind == "warn" ? p.NoticeWarnBorder : p.Border);
            BeginCard();
            card.Fill = fill;
            card.Edge = edge;
            bg = fill;
            y = Theme.S(12);
            AddText(text, Theme.FsBody, false, ink, Theme.S(4));
            EndCard();
        }

        public void Row(int gapAfter, params Control[] cs)
        {
            int x = left;
            int h = 0;
            for (int i = 0; i < cs.Length; i++) h = Math.Max(h, cs[i].Height);
            for (int i = 0; i < cs.Length; i++)
            {
                Control c = cs[i];
                c.Location = new Point(x, y + (h - c.Height) / 2);
                c.TabIndex = tab++;
                host.Controls.Add(c);
                x += c.Width + Theme.S(8);
            }
            y += h + gapAfter;
        }

        // Visible label, then the input (cs[0]) with optional companions, then an optional hint.
        public void Field(string label, string hint, params Control[] cs)
        {
            AddText(label, Theme.FsSmall, true, Theme.P.Muted, Theme.S(4));
            cs[0].AccessibleName = label;
            if (hint != null) cs[0].AccessibleDescription = hint;
            Row(hint == null ? Theme.S(Theme.Gap) : Theme.S(4), cs);
            if (hint != null) AddText(hint, Theme.FsSmall, false, Theme.P.Muted, Theme.S(Theme.Gap));
        }

        public CheckBox Check(string text, bool value)
        {
            CheckBox c = new CheckBox();
            c.UseMnemonic = false;
            c.Text = text;
            c.Checked = value;
            c.Font = Theme.GetFont(Theme.FsBody, false);
            c.ForeColor = Theme.P.Text;
            c.BackColor = bg;
            c.AutoSize = false;
            Size m = TextRenderer.MeasureText(text, c.Font);
            c.Size = new Size(Math.Min(width, m.Width + Theme.S(32)), Theme.S(28));
            c.AccessibleName = text;
            Place(c, Theme.S(6));
            return c;
        }

        public void KeyPill(string key, string value, string kind)
        {
            Label k = new Label();
            k.AutoSize = false;
            k.UseMnemonic = false;
            k.Text = key;
            k.Font = Theme.GetFont(Theme.FsBody, false);
            k.ForeColor = Theme.P.Muted;
            k.BackColor = bg;
            k.TextAlign = ContentAlignment.MiddleLeft;
            k.Size = new Size(Theme.S(240), Theme.S(24));
            Pill pill = new Pill(value, kind);
            pill.BackColor = bg;
            pill.AccessibleName = key + ": " + value;
            Row(Theme.S(6), k, pill);
        }

        public void KeyValue(string key, string value)
        {
            AddText(key, Theme.FsSmall, false, Theme.P.Muted, Theme.S(2));
            AddText(value, Theme.FsBody, false, Theme.P.Text, Theme.S(8));
        }

        public Label Status()
        {
            Label l = new Label();
            l.AutoSize = false;
            l.UseMnemonic = false;
            l.Font = Theme.GetFont(Theme.FsBody, false);
            l.ForeColor = Theme.P.Muted;
            l.BackColor = bg;
            l.Size = new Size(width, Theme.S(44));
            Place(l, Theme.S(4));
            return l;
        }
    }
}
