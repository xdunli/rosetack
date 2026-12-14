using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;

namespace RoseApp;

/// A drop shadow as the op stream describes it: a color, an opacity, a blur
/// radius and a signed depth. Kept a plain record so the painter can draw it
/// with plain drawing calls - the framework has no effect stack to push onto.
public readonly record struct RoseShadow(
    System.Windows.Media.Color Color,
    double Opacity,
    double Blur,
    double Depth,
    int Direction);

public static class RosePainter
{
    private static readonly FontFamily UiFont = new("Segoe UI");
    private static readonly Dictionary<string, ImageSource?> ImageCache = new();
    private static readonly object ImageLock = new();

    public static void Paint(
        DrawingContext dc,
        RoseFrame frame,
        double width,
        double height,
        double pixelsPerDip,
        bool dark)
    {
        double w = Math.Max(1, width);
        double h = Math.Max(1, height);
        double sx = w / Math.Max(1, frame.Width);
        double sy = h / Math.Max(1, frame.Height);
        double dip = Math.Max(0.5, pixelsPerDip);
        var background = new SolidColorBrush(dark ? FromArgb(0xff111318u) : Colors.White);
        background.Freeze();
        dc.DrawRectangle(background, null, new Rect(0, 0, w, h));

        int clipDepth = 0;
        RoseShadow? shadow = null;
        foreach (RoseOp op in frame.Ops)
        {
            double x = op.X * sx;
            double y = op.Y * sy;
            double rw = op.W * sx;
            double rh = op.H * sy;
            Rect rect = MakeRect(x, y, rw, rh);
            switch (op.Op)
            {
                case 1:
                    WithShadow(dc, shadow, rect, 0, target => target.DrawRectangle(BrushOf(op.Color), null, rect));
                    break;
                case 2:
                {
                    double radius = ClampRadius(op.Param0 * Math.Min(sx, sy), rect);
                    WithShadow(dc, shadow, rect, radius,
                        target => target.DrawRoundedRectangle(BrushOf(op.Color), null, rect, radius, radius));
                    break;
                }
                case 3:
                {
                    double fontSize = Math.Max(1, op.Param0 * sy);
                    DrawText(dc, frame.StringAt(op.Text), rect, fontSize, op.Param1,
                        op.Color, dip, shadow);
                    break;
                }
                case 4:
                {
                    var center = new Point(rect.X + rect.Width / 2, rect.Y + rect.Height / 2);
                    WithShadow(dc, shadow, rect, Math.Min(rect.Width, rect.Height) / 2,
                        target => target.DrawEllipse(BrushOf(op.Color), null, center,
                            Math.Max(0, rect.Width / 2), Math.Max(0, rect.Height / 2)));
                    break;
                }
                case 5:
                {
                    var pen = FrozenPen(BrushOf(op.Color), Math.Max(0.5, op.Param0 * Math.Min(sx, sy)));
                    var start = new Point(x, y);
                    var end = new Point(op.W * sx, op.H * sy);
                    WithShadow(dc, shadow, rect, 0, target => target.DrawLine(pen, start, end));
                    break;
                }
                case 6:
                    DrawImage(dc, frame.StringAt(op.Text), rect, op.Color, dip, shadow);
                    break;
                case 7:
                    shadow = MakeShadow(op, sx, sy);
                    break;
                case 8:
                {
                    var gradient = new LinearGradientBrush(
                        FromArgb(op.Color), FromArgb(op.EndColor), op.Param0);
                    gradient.Freeze();
                    WithShadow(dc, shadow, rect, 0, target => target.DrawRectangle(gradient, null, rect));
                    break;
                }
                case 9:
                {
                    var clip = new RectangleGeometry(rect);
                    clip.Freeze();
                    dc.PushClip(clip);
                    clipDepth++;
                    break;
                }
                case 10:
                    if (clipDepth > 0)
                    {
                        dc.Pop();
                        clipDepth--;
                    }
                    shadow = null;
                    break;
                case 11:
                {
                    double radius = ClampRadius(op.Param0 * Math.Min(sx, sy), rect);
                    var pen = FrozenPen(BrushOf(op.Color), Math.Max(0.5, op.Param1 * Math.Min(sx, sy)));
                    if (radius > 0)
                        WithShadow(dc, shadow, rect, radius,
                            target => target.DrawRoundedRectangle(null, pen, rect, radius, radius));
                    else
                        WithShadow(dc, shadow, rect, 0, target => target.DrawRectangle(null, pen, rect));
                    break;
                }
                case 12:
                {
                    // EXTENSION POINT: add the host UIElement (WebView2,
                    // MediaElement, ...) at this rect. Until one registers,
                    // frame the slot.
                    var slotPen = FrozenPen(new SolidColorBrush(Color.FromRgb(0x88, 0x88, 0x88)), 1);
                    dc.DrawRectangle(null, slotPen, rect);
                    break;
                }
                default:
                    break;
            }
        }
        while (clipDepth > 0)
        {
            dc.Pop();
            clipDepth--;
        }
    }

    private static Rect MakeRect(double x, double y, double w, double h)
    {
        return new Rect(Math.Min(x, x + w), Math.Min(y, y + h), Math.Abs(w), Math.Abs(h));
    }

    private static double ClampRadius(double radius, Rect rect)
    {
        double ceiling = Math.Max(0, Math.Min(rect.Width, rect.Height) / 2);
        return Math.Clamp(radius, 0, ceiling);
    }

    private static System.Windows.Media.Color FromArgb(uint argb)
    {
        return System.Windows.Media.Color.FromArgb(
            unchecked((byte)(argb >> 24)),
            unchecked((byte)(argb >> 16)),
            unchecked((byte)(argb >> 8)),
            unchecked((byte)argb));
    }

    private static SolidColorBrush BrushOf(uint argb)
    {
        var brush = new SolidColorBrush(FromArgb(argb));
        brush.Freeze();
        return brush;
    }

    private static Pen FrozenPen(Brush brush, double thickness)
    {
        var pen = new Pen(brush, thickness);
        pen.Freeze();
        return pen;
    }

    private static RoseShadow MakeShadow(RoseOp op, double sx, double sy)
    {
        return new RoseShadow(
            FromArgb(op.Color),
            FromArgb(op.Color).A / 255.0,
            Math.Max(0, op.Param0 * Math.Min(sx, sy)),
            Math.Abs(op.Param1 * sy),
            op.Param1 < 0 ? -1 : 1);
    }

    /// Paint one op under the active drop shadow.
    /// DrawingContext has no effect stack on this framework: PushEffect takes a
    /// legacy BitmapEffect, and neither DrawingGroup nor DrawingVisual can carry
    /// a DropShadowEffect through a recording context. So the shadow is drawn
    /// the way a drawing context CAN draw one: a stack of increasingly large,
    /// increasingly faint copies of the op's box, offset by the shadow depth.
    /// The geometry is what a shadow is; the blur is what it costs.
    private static void WithShadow(
        DrawingContext dc, RoseShadow? shadow, Rect rect, double radius, Action<DrawingContext> draw)
    {
        if (shadow is null || shadow.Value.Opacity <= 0)
        {
            draw(dc);
            return;
        }
        RoseShadow spec = shadow.Value;
        var color = System.Windows.Media.Color.FromArgb(
            (byte)Math.Clamp(spec.Opacity * 255.0, 0, 255), spec.Color.R, spec.Color.G, spec.Color.B);
        int layers = spec.Blur > 0.5 ? 4 : 1;
        for (int i = layers; i >= 1; i--)
        {
            double spread = spec.Blur * i / layers;
            var box = new Rect(
                rect.X - spread, rect.Y - spread + spec.Depth * spec.Direction,
                rect.Width + spread * 2, rect.Height + spread * 2);
            var brush = new SolidColorBrush(System.Windows.Media.Color.FromArgb(
                (byte)Math.Clamp(color.A / (double)(layers + 1), 0, 255), color.R, color.G, color.B));
            brush.Freeze();
            double r = radius > 0 ? radius + spread : 0;
            if (r > 0)
                dc.DrawRoundedRectangle(brush, null, box, r, r);
            else
                dc.DrawRectangle(brush, null, box);
        }
        draw(dc);
    }

    private static FormattedText Formatted(
        string text,
        double fontSize,
        double weight,
        uint color,
        double pixelsPerDip)
    {
        int openTypeWeight = Math.Clamp((int)Math.Round(weight), 1, 999);
        var typeface = new Typeface(UiFont, FontStyles.Normal,
            FontWeight.FromOpenTypeWeight(openTypeWeight), FontStretches.Normal);
        return new FormattedText(
            text,
            CultureInfo.InvariantCulture,
            FlowDirection.LeftToRight,
            typeface,
            fontSize,
            BrushOf(color),
            pixelsPerDip);
    }

    private static void DrawText(
        DrawingContext dc,
        string text,
        Rect rect,
        double fontSize,
        double weight,
        uint color,
        double pixelsPerDip,
        RoseShadow? shadow)
    {
        FormattedText formatted = Formatted(text, fontSize, weight, color, pixelsPerDip);
        formatted.MaxTextWidth = Math.Max(1, rect.Width);
        formatted.MaxLineCount = 1;
        formatted.Trimming = TextTrimming.CharacterEllipsis;
        double baseline = rect.Y + (rect.Height + fontSize * 0.72) / 2.0;
        var origin = new Point(rect.X, baseline - formatted.Baseline);
        WithShadow(dc, shadow, rect, 0, target =>
        {
            var clip = new RectangleGeometry(rect);
            clip.Freeze();
            target.PushClip(clip);
            target.DrawText(formatted, origin);
            target.Pop();
        });
    }

    private static void DrawLabel(
        DrawingContext dc,
        string text,
        Point origin,
        uint color,
        double pixelsPerDip)
    {
        FormattedText formatted = Formatted(text, 11, 400, color, pixelsPerDip);
        formatted.MaxLineCount = 1;
        formatted.Trimming = TextTrimming.CharacterEllipsis;
        dc.DrawText(formatted, origin);
    }

    private static void DrawImage(
        DrawingContext dc,
        string source,
        Rect rect,
        uint color,
        double pixelsPerDip,
        RoseShadow? shadow)
    {
        ImageSource? image = GetImage(source);
        if (image is not null)
        {
            WithShadow(dc, shadow, rect, 0, target => target.DrawImage(image, rect));
            return;
        }
        WithShadow(dc, shadow, rect, 0, target =>
        {
            var wash = new SolidColorBrush(System.Windows.Media.Color.FromArgb(32, 0, 0, 0));
            wash.Freeze();
            target.DrawRectangle(wash, null, rect);
            target.DrawRectangle(null, FrozenPen(BrushOf(color), 1), rect);
            DrawLabel(target, source, new Point(rect.X + 4, rect.Y + 4), color, pixelsPerDip);
        });
    }

    private static ImageSource? GetImage(string source)
    {
        if (string.IsNullOrEmpty(source))
            return null;
        lock (ImageLock)
        {
            if (ImageCache.TryGetValue(source, out ImageSource? cached))
                return cached;
            ImageSource? loaded = CreateImage(source);
            ImageCache[source] = loaded;
            return loaded;
        }
    }

    private static ImageSource? CreateImage(string source)
    {
        try
        {
            if (source.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
            {
                int comma = source.IndexOf(',');
                if (comma < 0 || source.Substring(0, comma).IndexOf(
                        ";base64", StringComparison.OrdinalIgnoreCase) < 0)
                    return null;
                byte[] bytes = Convert.FromBase64String(source.Substring(comma + 1));
                using var stream = new MemoryStream(bytes);
                var bitmap = new BitmapImage();
                bitmap.BeginInit();
                bitmap.CacheOption = BitmapCacheOption.OnLoad;
                bitmap.StreamSource = stream;
                bitmap.EndInit();
                bitmap.Freeze();
                return bitmap;
            }
            string path = source;
            if (!File.Exists(path))
            {
                string bundled = Path.Combine(AppContext.BaseDirectory, source);
                if (!File.Exists(bundled))
                    return null;
                path = bundled;
            }
            var fileImage = new BitmapImage();
            fileImage.BeginInit();
            fileImage.CacheOption = BitmapCacheOption.OnLoad;
            fileImage.UriSource = new Uri(Path.GetFullPath(path));
            fileImage.EndInit();
            fileImage.Freeze();
            return fileImage;
        }
        catch (Exception)
        {
            return null;
        }
    }
}
