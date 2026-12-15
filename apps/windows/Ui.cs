// ABrosko Desktop Hub - shared native controls and the page layout builder.
// C# 5 / .NET Framework 4.x; pure ASCII source.
namespace ABrosko.DesktopHub
{
    using System;
    using System.Collections.Generic;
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

    // Scrollable page that can take keyboard focus, so pages without inputs can still be scrolled from the keyboard.
    internal sealed class ScrollPage : Panel
    {
        // Set by PageBuilder: lays the page out again when the room for its column has changed.
        internal Action Reflow;

        public ScrollPage()
        {
            SetStyle(ControlStyles.Selectable, true);
            TabStop = true;
            AccessibleRole = AccessibleRole.Pane;
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (Reflow != null) Reflow();
        }

        protected override bool IsInputKey(Keys keyData)
        {
            if (keyData == Keys.Up || keyData == Keys.Down || keyData == Keys.PageUp || keyData == Keys.PageDown) return true;
            return base.IsInputKey(keyData);
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            int step = 0;
            if (e.KeyCode == Keys.Down) step = Theme.S(Theme.RowH);
            else if (e.KeyCode == Keys.Up) step = -Theme.S(Theme.RowH);
            else if (e.KeyCode == Keys.PageDown) step = Math.Max(Theme.S(Theme.RowH), ClientSize.Height - Theme.S(Theme.RowH));
            else if (e.KeyCode == Keys.PageUp) step = -Math.Max(Theme.S(Theme.RowH), ClientSize.Height - Theme.S(Theme.RowH));
            if (step != 0)
            {
                Point p = AutoScrollPosition;
                AutoScrollPosition = new Point(-p.X, Math.Max(0, -p.Y + step));
                e.Handled = true;
            }
            base.OnKeyDown(e);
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
            Font = Theme.Font(Theme.FsSmall, true);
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
            // The ellipsis only shows when a compact column made the chip narrower than its text.
            TextRenderer.DrawText(g, Text, Font, ClientRectangle, ink,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix
                | TextFormatFlags.EndEllipsis);
        }
    }

    // Left navigation. A native list box keeps arrow keys, Home/End, type-ahead and screen-reader item
    // announcements; only the painting is custom. Selection is shown by fill, weight and a bar, not colour alone.
    internal sealed class NavList : ListBox
    {
        public NavList()
        {
            DrawMode = DrawMode.OwnerDrawFixed;
            BorderStyle = BorderStyle.None;
            IntegralHeight = false;
            ItemHeight = Math.Min(255, Theme.S(Theme.RowH));
            Font = Theme.Font(Theme.FsBody, false);
            AccessibleRole = AccessibleRole.List;
        }

        protected override void OnGotFocus(EventArgs e) { base.OnGotFocus(e); Invalidate(); }
        protected override void OnLostFocus(EventArgs e) { base.OnLostFocus(e); Invalidate(); }

        protected override void OnDrawItem(DrawItemEventArgs e)
        {
            if (e.Index < 0 || e.Index >= Items.Count) return;
            Palette p = Theme.P;
            Graphics g = e.Graphics;
            bool selected = (e.State & DrawItemState.Selected) != 0;
            using (SolidBrush back = new SolidBrush(BackColor)) g.FillRectangle(back, e.Bounds);
            Rectangle r = Rectangle.Inflate(e.Bounds, -Theme.S(8), -Theme.S(3));
            if (selected)
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (GraphicsPath path = Ui.Rounded(r, Theme.S(Theme.RadiusCard)))
                using (SolidBrush fill = new SolidBrush(p.AccentSoft))
                {
                    g.FillPath(fill, path);
                    if (Focused)
                    {
                        using (Pen pen = new Pen(Theme.HighContrast ? p.Text : p.Focus, 2f)) g.DrawPath(pen, path);
                    }
                }
                using (SolidBrush bar = new SolidBrush(p.AccentInk))
                    g.FillRectangle(bar, r.X + Theme.S(4), r.Y + Theme.S(9), Theme.S(3), Math.Max(1, r.Height - Theme.S(18)));
            }
            Rectangle textRect = new Rectangle(r.X + Theme.S(16), r.Y, Math.Max(1, r.Width - Theme.S(24)), r.Height);
            TextRenderer.DrawText(g, Convert.ToString(Items[e.Index]), Theme.Font(Theme.FsBody, selected), textRect,
                selected ? p.AccentInk : p.Text,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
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
            b.Font = Theme.Font(Theme.FsBody, primary);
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
            t.Font = Theme.Font(Theme.FsBody, false);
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
            c.Font = Theme.Font(Theme.FsBody, false);
            c.BackColor = Theme.P.Surface;
            c.ForeColor = Theme.P.Text;
            c.Width = width;
            for (int i = 0; i < items.Length; i++) c.Items.Add(items[i]);
            return c;
        }

        public static NumericUpDown MakeNumber(int min, int max, int value)
        {
            NumericUpDown n = new NumericUpDown();
            n.Font = Theme.Font(Theme.FsBody, false);
            n.BackColor = Theme.P.Surface;
            n.ForeColor = Theme.P.Text;
            n.Minimum = min;
            n.Maximum = max;
            n.Value = Math.Max(min, Math.Min(max, value));
            n.Width = Theme.S(120);
            return n;
        }

        // Read-only details list with a themed header. widths are CSS px for the leading columns; the last
        // column is sized by FillLastColumn once the list has its bounds.
        public static ListView MakeList(int[] widths, params string[] columns)
        {
            ListView v = new ListView();
            v.View = View.Details;
            v.FullRowSelect = true;
            v.MultiSelect = false;
            v.HideSelection = false;
            v.HeaderStyle = ColumnHeaderStyle.Nonclickable;
            v.BorderStyle = BorderStyle.FixedSingle;
            v.Font = Theme.Font(Theme.FsSmall, false);
            v.BackColor = Theme.P.Surface;
            v.ForeColor = Theme.P.Text;
            for (int i = 0; i < columns.Length; i++)
                v.Columns.Add(columns[i], Theme.S(i < widths.Length ? widths[i] : 120));
            v.OwnerDraw = true;
            v.DrawColumnHeader += delegate(object sender, DrawListViewColumnHeaderEventArgs e)
            {
                Palette p = Theme.P;
                Rectangle r = e.Bounds;
                using (SolidBrush b = new SolidBrush(p.Raised)) e.Graphics.FillRectangle(b, r);
                using (Pen pen = new Pen(p.Border)) e.Graphics.DrawLine(pen, r.Left, r.Bottom - 1, r.Right, r.Bottom - 1);
                Rectangle t = new Rectangle(e.Bounds.Left + Theme.S(6), e.Bounds.Top, Math.Max(1, e.Bounds.Width - Theme.S(8)), e.Bounds.Height);
                TextRenderer.DrawText(e.Graphics, e.Header.Text, Theme.Font(Theme.FsSmall, true), t, p.Muted,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
            };
            v.DrawItem += delegate(object sender, DrawListViewItemEventArgs e) { e.DrawDefault = true; };
            v.DrawSubItem += delegate(object sender, DrawListViewSubItemEventArgs e) { e.DrawDefault = true; };
            // Follows the client width, so the last column gives way when the vertical scrollbar appears.
            v.ClientSizeChanged += delegate { FillLastColumn(v); };
            return v;
        }

        // The last column takes the rest of the client width, so the header has no unthemed remainder.
        public static void FillLastColumn(ListView v)
        {
            if (v.Columns.Count == 0) return;
            int used = 0;
            for (int i = 0; i < v.Columns.Count - 1; i++) used += v.Columns[i].Width;
            int room = Math.Max(Theme.S(60), v.ClientSize.Width - used);
            ColumnHeader last = v.Columns[v.Columns.Count - 1];
            if (last.Width != room) last.Width = room;
        }
    }

    // Fixed-size settings dialog laid out top-down by its constructor. Shared by the route catalog and the
    // quota automation dialogs: themed controls, tab order in creation order, and a prompt before unsaved
    // changes are dropped.
    internal abstract class HubDialog : Form
    {
        protected readonly int pad, gap;
        protected bool dirty;
        private int tab;

        protected HubDialog(string title)
        {
            pad = Theme.S(Theme.Pad);
            gap = Theme.S(10);
            Text = title;
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Theme.P.Ground;
            ForeColor = Theme.P.Text;
            Font = Theme.Font(Theme.FsBody, false);
        }

        protected void Place(Control c)
        {
            c.TabIndex = tab++;
            Controls.Add(c);
        }

        private Label MakeLabel(string text, float px, bool strong, Color color)
        {
            Label l = new Label();
            l.AutoSize = false;
            l.UseMnemonic = false;
            l.Text = text;
            l.Font = Theme.Font(px, strong);
            l.ForeColor = color;
            l.BackColor = Theme.P.Ground;
            return l;
        }

        // Wrapping small text sized to its content.
        protected Label AddText(string text, int x, int y, int w, Color color)
        {
            Label l = MakeLabel(text, Theme.FsSmall, false, color);
            Size m = TextRenderer.MeasureText(text, l.Font, new Size(Math.Max(1, w - Theme.S(10)), 100000),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            l.SetBounds(x, y, w, m.Height + Theme.S(4));
            Place(l);
            return l;
        }

        protected Label AddHeading(string text, int x, int y, int w)
        {
            Label l = MakeLabel(text, Theme.FsBody, true, Theme.P.Text);
            l.AutoEllipsis = true;
            l.SetBounds(x, y, w, Theme.S(22));
            Place(l);
            return l;
        }

        protected Label AddCaption(string text, int x, int y, int w)
        {
            Label l = MakeLabel(text, Theme.FsSmall, true, Theme.P.Muted);
            l.AutoEllipsis = true;
            l.SetBounds(x, y, w, Theme.S(20));
            Place(l);
            return l;
        }

        // Small text of a fixed size whose content changes while the dialog is open.
        protected Label AddNote(int x, int y, int w, int h)
        {
            Label l = MakeLabel("", Theme.FsSmall, false, Theme.P.Muted);
            l.SetBounds(x, y, w, h);
            Place(l);
            return l;
        }

        // Caption above the input; the caller advances y from the returned control.
        protected TextBox AddField(string label, int x, int y, int w, int maxLength)
        {
            Label l = AddCaption(label, x, y, w);
            TextBox box = Ui.MakeTextBox(w, maxLength);
            box.Location = new Point(x, l.Bottom + Theme.S(2));
            box.AccessibleName = label;
            Place(box);
            return box;
        }

        protected ComboBox AddCombo(string label, int x, int y, int w, params string[] items)
        {
            Label l = AddCaption(label, x, y, w);
            ComboBox box = Ui.MakeCombo(w, items);
            box.Location = new Point(x, l.Bottom + Theme.S(2));
            box.AccessibleName = label;
            Place(box);
            return box;
        }

        protected CheckBox AddCheck(string text, int x, int y, int w, bool small)
        {
            CheckBox c = new CheckBox();
            c.UseMnemonic = false;
            c.AutoSize = false;
            c.AutoEllipsis = true;
            c.Text = text;
            c.Font = Theme.Font(small ? Theme.FsSmall : Theme.FsBody, false);
            c.ForeColor = Theme.P.Text;
            c.BackColor = Theme.P.Ground;
            c.AccessibleName = text;
            c.SetBounds(x, y, w, Theme.S(small ? 24 : 26));
            Place(c);
            return c;
        }

        protected static void SetLocked(TextBox box, bool locked)
        {
            box.ReadOnly = locked;
            box.TabStop = !locked;
            box.BackColor = locked ? Theme.P.Raised : Theme.P.Surface;
        }

        protected static void Say(Label target, string text, bool problem)
        {
            target.ForeColor = problem ? Theme.P.Negative : Theme.P.Muted;
            target.Text = text;
        }

        // Fits small screens: the dialog scrolls instead of growing past the work area.
        protected void Finish(int width, int bottom)
        {
            int limit = Screen.PrimaryScreen.WorkingArea.Height - Theme.S(72);
            if (bottom > limit)
            {
                AutoScroll = true;
                ClientSize = new Size(width + 2 * pad + SystemInformation.VerticalScrollBarWidth, Math.Max(Theme.S(240), limit));
            }
            else ClientSize = new Size(width + 2 * pad, bottom);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // A modal dialog closed through a button's DialogResult reports CloseReason.None.
            if (dirty && (e.CloseReason == CloseReason.UserClosing || e.CloseReason == CloseReason.None))
            {
                if (MessageBox.Show(this, L.T("dialog.discard"), Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                    dirty = false;
                else e.Cancel = true;
            }
            base.OnFormClosing(e);
        }
    }

    // Top-down layout in one readable column; all metrics are DPI-scaled tokens. The column is --content-w wide
    // when there is room and narrows with a compact window, so a page at the minimum window size wraps its text
    // instead of scrolling sideways. Every block registers a layout step; the steps are replayed, on the same
    // controls, when the column width changes.
    internal sealed class PageBuilder
    {
        public readonly ScrollPage Page;
        private readonly List<Action> steps = new List<Action>();
        // Build-time state: where the next control is parented and how it is coloured.
        private Control host;
        private Color bg;
        private int tab;
        private Card card;
        // Layout-time state, reset before every replay.
        private int column;
        private int left;
        private int width;
        private int y;
        private int lastGap;
        private bool reflowing;
        // Width of the key column in card rows; KeyPill and KeyValue share it so values line up.
        private const int KeyW = 240;
        // Narrowest column; below it the page scrolls sideways rather than squeezing further.
        private const int MinColumnW = 360;

        public PageBuilder()
        {
            Page = new ScrollPage();
            Page.Dock = DockStyle.Fill;
            Page.AutoScroll = true;
            Page.BackColor = Theme.P.Ground;
            Page.AutoScrollMargin = new Size(Theme.S(Theme.Pad), Theme.S(Theme.Pad));
            host = Page;
            bg = Theme.P.Ground;
            column = Theme.S(Theme.ContentW);
            Start();
            Page.Reflow = Reflow;
        }

        private void Start()
        {
            left = Theme.S(Theme.Pad);
            width = column;
            y = Theme.S(Theme.Pad);
            lastGap = 0;
        }

        private void Step(Action layout)
        {
            steps.Add(layout);
            layout();
        }

        private void Adopt(Control c)
        {
            c.TabIndex = tab++;
            host.Controls.Add(c);
        }

        // Room is always kept for the vertical scrollbar, so its appearing cannot change the column width.
        private static int ColumnFor(int pageWidth)
        {
            int room = pageWidth - 2 * Theme.S(Theme.Pad) - SystemInformation.VerticalScrollBarWidth;
            return Math.Max(Theme.S(MinColumnW), Math.Min(Theme.S(Theme.ContentW), room));
        }

        private void Reflow()
        {
            if (reflowing || Page.Parent == null) return;
            int target = ColumnFor(Page.Width);
            if (target == column) return;
            reflowing = true;
            Point at = Page.AutoScrollPosition;
            // Child locations are relative to the scrolled origin, so the steps run with the page at the top.
            Page.AutoScrollPosition = Point.Empty;
            Page.SuspendLayout();
            try
            {
                column = target;
                Start();
                for (int i = 0; i < steps.Count; i++) steps[i]();
            }
            finally
            {
                Page.ResumeLayout(true);
                Page.AutoScrollPosition = new Point(-at.X, -at.Y);
                reflowing = false;
            }
        }

        private Label MakeLabel(string text, float px, bool strong, Color color)
        {
            Label l = new Label();
            l.AutoSize = false;
            l.UseMnemonic = false;
            l.Text = text;
            l.Font = Theme.Font(px, strong);
            l.ForeColor = color;
            l.BackColor = bg;
            return l;
        }

        private static void Fit(Label l, int w)
        {
            // Measured narrower than the label so the label's own text padding cannot add a clipped line.
            Size m = TextRenderer.MeasureText(l.Text, l.Font, new Size(Math.Max(1, w - Theme.S(10)), 100000),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
            l.Size = new Size(w, m.Height + Theme.S(4));
        }

        private void PlaceAt(Control c, int gapAfter)
        {
            c.Location = new Point(left, y);
            y += c.Height + gapAfter;
            lastGap = gapAfter;
        }

        public Label AddText(string text, float px, bool strong, Color color, int gapAfter)
        {
            Label l = MakeLabel(text, px, strong, color);
            Adopt(l);
            Step(delegate
            {
                Fit(l, width);
                PlaceAt(l, gapAfter);
            });
            return l;
        }

        public void Title(string text)
        {
            AddText(text, Theme.FsTitle, true, Theme.P.Text, Theme.S(4));
            Page.AccessibleName = text;
        }

        public void Lead(string text) { AddText(text, Theme.FsLead, false, Theme.P.Muted, Theme.S(16)); }
        // A section heading always gets clear space above it, whatever block came before.
        public void Section(string text)
        {
            Step(delegate { y += Math.Max(0, Theme.S(20) - lastGap); });
            AddText(text, Theme.FsSection, true, Theme.P.Text, Theme.S(8));
        }
        public Label Body(string text) { return AddText(text, Theme.FsBody, false, Theme.P.Text, Theme.S(8)); }
        public Label Small(string text) { return AddText(text, Theme.FsSmall, false, Theme.P.Muted, Theme.S(8)); }

        public void BeginCard()
        {
            Card c = new Card();
            c.BackColor = Theme.P.Ground;
            c.Fill = Theme.P.Surface;
            c.Edge = Theme.P.Border;
            c.Radius = Theme.S(Theme.RadiusCard);
            c.TabIndex = tab++;
            Page.Controls.Add(c);
            card = c;
            host = c;
            bg = Theme.P.Surface;
            Step(delegate
            {
                c.Location = new Point(left, y);
                c.Width = width;
                left = Theme.S(Theme.CardPad);
                width = width - 2 * Theme.S(Theme.CardPad);
                y = Theme.S(Theme.CardPad);
            });
        }

        public void EndCard()
        {
            Card c = card;
            card = null;
            host = Page;
            bg = Theme.P.Ground;
            Step(delegate
            {
                c.Height = y + Theme.S(8);
                left = Theme.S(Theme.Pad);
                width = column;
                y = c.Bottom + Theme.S(Theme.Gap);
                lastGap = Theme.S(Theme.Gap);
            });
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
            Step(delegate { y = Theme.S(12); });
            AddText(text, Theme.FsBody, false, ink, Theme.S(4));
            EndCard();
        }

        // Controls side by side, centred on a common line. Text inputs wider than the column are narrowed to it,
        // and a control that does not fit beside the previous one starts a new line.
        public void Row(int gapAfter, params Control[] cs)
        {
            int[] natural = new int[cs.Length];
            for (int i = 0; i < cs.Length; i++)
            {
                natural[i] = cs[i].Width;
                Adopt(cs[i]);
            }
            Step(delegate
            {
                int space = Theme.S(8);
                int i = 0;
                while (i < cs.Length)
                {
                    int x = left, h = 0, end = i;
                    while (end < cs.Length)
                    {
                        Control c = cs[end];
                        if (c is TextBoxBase || c is ComboBox) c.Width = Math.Min(natural[end], width);
                        if (end > i && x + c.Width > left + width) break;
                        x += c.Width + space;
                        h = Math.Max(h, c.Height);
                        end++;
                    }
                    x = left;
                    for (int k = i; k < end; k++)
                    {
                        cs[k].Location = new Point(x, y + (h - cs[k].Height) / 2);
                        x += cs[k].Width + space;
                    }
                    y += h;
                    i = end;
                    if (i < cs.Length) y += space;
                }
                y += gapAfter;
                lastGap = gapAfter;
            });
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
            c.Font = Theme.Font(Theme.FsBody, false);
            c.ForeColor = Theme.P.Text;
            c.BackColor = bg;
            c.AutoSize = false;
            c.AccessibleName = text;
            int box = Theme.S(32);
            int natural = TextRenderer.MeasureText(text, c.Font).Width + box;
            Adopt(c);
            Step(delegate
            {
                int h = Theme.S(28);
                if (natural > width)
                {
                    // The caption wraps in a compact column instead of being cut off.
                    Size wrapped = TextRenderer.MeasureText(text, c.Font, new Size(Math.Max(1, width - box), 100000),
                        TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
                    h = Math.Max(h, wrapped.Height + Theme.S(8));
                }
                c.Size = new Size(Math.Min(width, natural), h);
                PlaceAt(c, Theme.S(6));
            });
            return c;
        }

        // The key column gives way only when the value column would otherwise become too narrow to read.
        private int KeyWidth()
        {
            int k = Theme.S(KeyW);
            if (width - k - Theme.S(8) < Theme.S(160)) k = Math.Max(Theme.S(96), (width - Theme.S(8)) / 2);
            return k;
        }

        public void KeyPill(string key, string value, string kind)
        {
            Label k = MakeLabel(key, Theme.FsBody, false, Theme.P.Muted);
            k.AutoEllipsis = true;
            k.TextAlign = ContentAlignment.MiddleLeft;
            Pill pill = new Pill(value, kind);
            pill.BackColor = bg;
            pill.AccessibleName = key + ": " + value;
            int natural = pill.Width;
            Adopt(k);
            Adopt(pill);
            Step(delegate
            {
                int keyW = KeyWidth();
                int h = Theme.S(24);
                k.SetBounds(left, y, keyW, h);
                pill.Width = Math.Min(natural, Math.Max(Theme.S(40), width - keyW - Theme.S(8)));
                pill.Location = new Point(left + keyW + Theme.S(8), y + (h - pill.Height) / 2);
                lastGap = Theme.S(6);
                y += h + lastGap;
            });
        }

        // Key on the left, value in the same column as KeyPill values; either side wraps if it has to.
        public void KeyValue(string key, string value)
        {
            Label k = MakeLabel(key, Theme.FsBody, false, Theme.P.Muted);
            Label v = MakeLabel(value, Theme.FsBody, false, Theme.P.Text);
            Adopt(k);
            Adopt(v);
            Step(delegate
            {
                int keyW = KeyWidth();
                Fit(k, keyW);
                Fit(v, Math.Max(Theme.S(80), width - keyW - Theme.S(8)));
                k.Location = new Point(left, y);
                v.Location = new Point(left + keyW + Theme.S(8), y);
                lastGap = Theme.S(6);
                y += Math.Max(Theme.S(24), Math.Max(k.Height, v.Height)) + lastGap;
            });
        }

        public Label Status()
        {
            Label l = MakeLabel("", Theme.FsBody, false, Theme.P.Muted);
            Adopt(l);
            Step(delegate
            {
                l.Size = new Size(width, Theme.S(44));
                PlaceAt(l, Theme.S(4));
            });
            return l;
        }
    }
}
