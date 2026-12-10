/**
 * roseui platform shell: Windows (C# / WPF).
 *
 * The generated custom FrameworkElement decodes every embedded ROSE FRAME v1
 * with an explicitly little-endian BinaryReader and paints every opcode
 * through DrawingContext. Resize and per-monitor DPI changes select the right
 * adaptive frame.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'windows', 'csharp', 'wpf', 'xaml', 'framework-element', 'drawingcontext',
  'linear-gradient-brush', 'drop-shadow-effect', 'bitmapimage', 'native-menu',
  'keyboard-shortcuts', 'window-resize', 'adaptive-frames', 'dpi-scaling',
  'per-monitor-dpi', 'binary-reader-le', 'base64-embedded-frame', 'decoder-v1',
];

interface EmbeddedFrame {
  readonly minWidth: number;
  readonly width: number;
  readonly height: number;
  readonly label: string;
  readonly base64: string;
}

function dbl(value: number): string {
  if (!Number.isFinite(value)) return '0.0';
  const text = String(value);
  return /[.eE]/.test(text) ? text : text + '.0';
}

function clampWindow(value: number, min: number, max: number, fallback: number): number {
  const finite = Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, finite));
}

/** C# string literal with BMP/surrogate-pair Unicode escapes. */
function cs(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp > 0x7e) {
      if (cp <= 0xffff) {
        out += `\\u${cp.toString(16).padStart(4, '0').toUpperCase()}`;
      } else {
        const scalar = cp - 0x10000;
        const high = 0xd800 + (scalar >> 10);
        const low = 0xdc00 + (scalar & 0x3ff);
        out += `\\u${high.toString(16).toUpperCase()}\\u${low.toString(16).toUpperCase()}`;
      }
    } else out += ch;
  }
  return out + '"';
}

function xml(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === "'") out += '&apos;';
    else if (cp < 0x20 || cp > 0x7e) out += `&#x${cp.toString(16).toUpperCase()};`;
    else out += ch;
  }
  return out;
}

function embeddedFrames(opts: RoseShellOptions): EmbeddedFrame[] {
  const extra = (opts.frames ?? []).map((frame, index) => ({
    minWidth: frame.minWidth,
    width: frame.width,
    height: frame.height,
    label: `breakpoint-${index + 1}-${dbl(frame.minWidth)}`,
    base64: Buffer.from(frame.frame).toString('base64'),
  })).sort((a, b) =>
    a.minWidth - b.minWidth || a.width - b.width || a.height - b.height ||
    (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return extra.length > 0 ? extra : [{
    minWidth: 0,
    width: opts.viewport.width,
    height: opts.viewport.height,
    label: 'base',
    base64: Buffer.from(opts.frame).toString('base64'),
  }];
}

function csproj(opts: RoseShellOptions, live: boolean): string {
  const engine = live
    ? `  <ItemGroup>
    <!-- The live engine host. A pure managed JavaScript interpreter, so the
         shell runs the same ROSE engine bundle as every other surface without
         a native runtime, a second process or a second layout implementation. -->
    <PackageReference Include="Jint" Version="4.18.0" />
  </ItemGroup>
`
    : '';
  return String.raw`<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>WinExe</OutputType>
    <TargetFramework>net8.0-windows</TargetFramework>
    <UseWPF>true</UseWPF>
    <Nullable>enable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <RootNamespace>RoseApp</RootNamespace>
    <AssemblyName>RoseApp</AssemblyName>
    <InformationalVersion>${xml(opts.version)}</InformationalVersion>
    <EnableDefaultApplicationDefinition>true</EnableDefaultApplicationDefinition>
    <GenerateAssemblyInfo>true</GenerateAssemblyInfo>
    <!-- The shell targets Windows; this lets every host compile it too, so a
         CI run on Linux can still prove the generated project builds. -->
    <EnableWindowsTargeting>true</EnableWindowsTargeting>
  </PropertyGroup>
` + engine + String.raw`</Project>
`;
}

function appXaml(): string {
  return String.raw`<Application x:Class="RoseApp.App"
             xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
             xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
             Startup="OnStartup"
             ShutdownMode="OnMainWindowClose">
  <Application.Resources />
</Application>
`;
}

function appXamlCs(): string {
  return String.raw`using System.Windows;

namespace RoseApp;

public partial class App : Application
{
    private void OnStartup(object sender, StartupEventArgs e)
    {
        FrameCatalog.VerifyAll();
        MainWindow = new MainWindow();
        MainWindow.Show();
    }
}
`;
}

function frameCs(frames: readonly EmbeddedFrame[]): string {
  const rows = frames.map((frame, index) =>
    `        new RoseAdaptive(${dbl(frame.minWidth)}, ${dbl(frame.width)}, ${dbl(frame.height)}, ${cs(frame.label)}, ${cs(frame.base64)})${index < frames.length - 1 ? ',' : ''}`).join('\n');
  return String.raw`using System;
using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace RoseApp;

public sealed class RoseOp
{
    public byte Op { get; init; }
    public byte Flags { get; init; }
    public uint Node { get; init; }
    public float X { get; init; }
    public float Y { get; init; }
    public float W { get; init; }
    public float H { get; init; }
    public uint Color { get; init; }
    public float Param0 { get; init; }
    public float Param1 { get; init; }
    public uint EndColor { get; init; }
    public uint Text { get; init; }
}

public sealed class RoseFrame
{
    public float Width { get; init; }
    public float Height { get; init; }
    public ushort Flags { get; init; }
    public IReadOnlyList<RoseOp> Ops { get; init; } = Array.Empty<RoseOp>();
    public IReadOnlyList<string> Strings { get; init; } = Array.Empty<string>();

    public string StringAt(uint index)
    {
        return index == RoseFrameDecoder.NoString || index >= (uint)Strings.Count
            ? string.Empty
            : Strings[(int)index];
    }
}

public static class RoseFrameDecoder
{
    public const uint NoString = 0xffffffffu;
    private const uint Magic = 0x524f5345u;
    private const int HeaderBytes = 32;
    private const int OpBytes = 40;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    public static RoseFrame Decode(byte[] bytes)
    {
        if (bytes.Length < HeaderBytes)
            throw new InvalidDataException("ROSE: header shorter than 32 bytes");
        using var stream = new MemoryStream(bytes, false);
        using var reader = new BinaryReader(stream, Encoding.UTF8, true);
        if (ReadU32LE(reader) != Magic)
            throw new InvalidDataException("ROSE: bad magic");
        if (ReadU16LE(reader) != 1)
            throw new InvalidDataException("ROSE: unsupported wire version");
        ushort flags = ReadU16LE(reader);
        if (flags > 3)
            throw new InvalidDataException("ROSE: undefined header flags");
        float width = ReadSingleLE(reader);
        float height = ReadSingleLE(reader);
        if (!(width > 0) || !(height > 0) || float.IsNaN(width) || float.IsNaN(height)
            || float.IsInfinity(width) || float.IsInfinity(height))
            throw new InvalidDataException("ROSE: invalid viewport");
        uint opCount = ReadU32LE(reader);
        uint stringCount = ReadU32LE(reader);
        if (ReadU32LE(reader) != 0 || ReadU32LE(reader) != 0)
            throw new InvalidDataException("ROSE: reserved header words must be zero");
        if (opCount > int.MaxValue || stringCount > int.MaxValue)
            throw new InvalidDataException("ROSE: table too large");
        long opsEnd = (long)HeaderBytes + (long)opCount * OpBytes;
        if (opsEnd > bytes.Length)
            throw new InvalidDataException("ROSE: truncated op table");

        var ops = new List<RoseOp>((int)opCount);
        for (int i = 0; i < (int)opCount; i++)
        {
            byte op = reader.ReadByte();
            byte opFlags = reader.ReadByte();
            if (ReadU16LE(reader) != 0)
                throw new InvalidDataException("ROSE: op reserved word must be zero");
            // Fixed 40-byte records: keep unknown (future) codes; the painter skips them.
            if (op < 1)
                throw new InvalidDataException("ROSE: unknown op " + op);
            uint node = ReadU32LE(reader);
            float x = ReadSingleLE(reader);
            float y = ReadSingleLE(reader);
            float w = ReadSingleLE(reader);
            float h = ReadSingleLE(reader);
            uint color = ReadU32LE(reader);
            float param0 = ReadSingleLE(reader);
            uint p1bits = ReadU32LE(reader);
            float param1 = BitConverter.Int32BitsToSingle(unchecked((int)p1bits));
            uint text = ReadU32LE(reader);
            if (text != NoString && text >= stringCount)
                throw new InvalidDataException("ROSE: string index out of range");
            ops.Add(new RoseOp
            {
                Op = op,
                Flags = opFlags,
                Node = node,
                X = x,
                Y = y,
                W = w,
                H = h,
                Color = color,
                Param0 = param0,
                Param1 = param1,
                EndColor = op == 8 ? p1bits : 0u,
                Text = text,
            });
        }

        var strings = new List<string>((int)stringCount);
        for (int i = 0; i < (int)stringCount; i++)
        {
            uint length = ReadU32LE(reader);
            if (length > int.MaxValue || stream.Position + length > stream.Length)
                throw new InvalidDataException("ROSE: truncated string table");
            byte[] payload = reader.ReadBytes((int)length);
            if (payload.Length != (int)length)
                throw new InvalidDataException("ROSE: short string payload");
            strings.Add(StrictUtf8.GetString(payload));
        }
        if (stream.Position != stream.Length)
            throw new InvalidDataException("ROSE: trailing bytes");
        return new RoseFrame
        {
            Width = width,
            Height = height,
            Flags = flags,
            Ops = ops,
            Strings = strings,
        };
    }

    private static ushort ReadU16LE(BinaryReader reader)
    {
        ushort value = reader.ReadUInt16();
        return BitConverter.IsLittleEndian ? value : BinaryPrimitives.ReverseEndianness(value);
    }

    private static uint ReadU32LE(BinaryReader reader)
    {
        uint value = reader.ReadUInt32();
        return BitConverter.IsLittleEndian ? value : BinaryPrimitives.ReverseEndianness(value);
    }

    private static float ReadSingleLE(BinaryReader reader)
    {
        uint bits = ReadU32LE(reader);
        return BitConverter.Int32BitsToSingle(unchecked((int)bits));
    }
}

public sealed class RoseAdaptive
{
    public double MinWidth { get; }
    public double Width { get; }
    public double Height { get; }
    public string Label { get; }
    public string Base64 { get; }

    public RoseAdaptive(double minWidth, double width, double height, string label, string base64)
    {
        MinWidth = minWidth;
        Width = width;
        Height = height;
        Label = label;
        Base64 = base64;
    }
}

public static class FrameCatalog
{
    private static readonly RoseAdaptive[] Frames =
    {
${rows}
    };
    private static readonly ConcurrentDictionary<int, RoseFrame> Cache = new();

    public static int Count => Frames.Length;

    public static int SelectIndex(double windowWidth)
    {
        int best = 0;
        for (int i = 1; i < Frames.Length; i++)
        {
            if (windowWidth >= Frames[i].MinWidth)
                best = i;
        }
        return best;
    }

    public static RoseFrame Get(int index) => Cache.GetOrAdd(Clamp(index), DecodeAt);

    public static void Clear() => Cache.Clear();

    public static string Description(int index)
    {
        RoseAdaptive entry = Frames[Clamp(index)];
        return $"{entry.Label} ({entry.Width:0.#}x{entry.Height:0.#})";
    }

    public static void VerifyAll()
    {
        for (int i = 0; i < Frames.Length; i++)
        {
            RoseFrame frame = DecodeAt(i);
            if (frame.Width <= 0 || frame.Height <= 0 || frame.Ops is null || frame.Strings is null)
                throw new InvalidDataException("ROSE: invalid embedded frame " + i);
            foreach (RoseOp op in frame.Ops)
            {
                if (op.Op < 1)
                    throw new InvalidDataException("ROSE: invalid opcode in frame " + i);
            }
        }
    }

    private static RoseFrame DecodeAt(int index)
    {
        byte[] bytes = Convert.FromBase64String(Frames[index].Base64);
        return RoseFrameDecoder.Decode(bytes);
    }

    private static int Clamp(int index) => Math.Min(Frames.Length - 1, Math.Max(0, index));
}
`;
}

function painterCs(): string {
  return String.raw`using System;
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
`;
}

/** C# string literal, chunked so no single literal exceeds what the compiler
 *  will happily hold (the engine bundle is ~85 KB of minified JS, the trees
 *  can reach a few hundred KB, and csc rejects a single literal past ~16 MB
 *  with a much worse error than a chunk list would). */
function csChunks(varName: string, value: string, chunk = 8000): string {
  const parts: string[] = [];
  for (let i = 0; i < value.length; i += chunk) {
    parts.push('        ' + cs(value.slice(i, i + chunk)) + ',');
  }
  if (parts.length === 0) parts.push('        "",');
  return '    private static readonly string[] ' + varName + ' =\n    {\n'
    + parts.join('\n') + '\n    };\n';
}

function mainWindowXaml(opts: RoseShellOptions, width: number, height: number, live: boolean): string {
  // Live: the engine paints the window and owns the document offset, so the surface fills
  // the panel instead of scrolling inside a ScrollViewer.
  const surface = live
    ? '    <local:RoseSurface x:Name="Surface" />'
    : '    <ScrollViewer VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Disabled">\n'
      + '      <local:RoseSurface x:Name="Surface" />\n'
      + '    </ScrollViewer>';
  return String.raw`<Window x:Class="RoseApp.MainWindow"
        xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        xmlns:local="clr-namespace:RoseApp"
        Title="${xml(opts.appName)}"
        Width="${dbl(width)}" Height="${dbl(height)}"
        MinWidth="640" MinHeight="400"
        Loaded="OnLoaded" SizeChanged="OnSizeChanged" DpiChanged="OnDpiChanged">
  <DockPanel>
    <Menu DockPanel.Dock="Top">
      <MenuItem Header="_File">
        <MenuItem Header="_Refresh" InputGestureText="Ctrl+R" Click="OnRefresh" />
        <Separator />
        <MenuItem Header="E_xit" InputGestureText="Alt+F4" Click="OnExit" />
      </MenuItem>
      <MenuItem Header="_View">
        <MenuItem Header="_Compact frame" InputGestureText="Ctrl+1" Click="OnCompact" />
        <MenuItem Header="_Wide frame" InputGestureText="Ctrl+2" Click="OnWide" />
        <MenuItem Header="Toggle _dark" InputGestureText="Ctrl+D" Click="OnToggleDark" />
      </MenuItem>
    </Menu>
` + surface + String.raw`
  </DockPanel>
</Window>
`;
}

/** RoseEngine.cs: the live engine host. Jint is a pure managed JavaScript
 *  interpreter, so the shell runs the SAME engine bundle the web, mac, Android
 *  and HarmonyOS shells run - no second layout implementation, no native
 *  runtime, no child process. The bridge is synchronous and in-process, which
 *  is what a 60 Hz pointer needs. */
function engineCs(bundle: string, trees: string, theme: string): string {
  return `using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using Jint;
using Jint.Native;

// Generated by rosetack ui - the ROSE engine (the same TypeScript pipeline every
// other shell runs), bundled by esbuild, plus the breakpoint trees and theme.
// Layout happens in JavaScript; this class only moves bytes across the bridge.
public sealed class RoseEngine
{
${csChunks('ENGINE_CHUNKS', bundle)}
${csChunks('ROSE_TREES_CHUNKS', trees)}
${csChunks('ROSE_THEME_CHUNKS', theme)}

    private static readonly string Bundle = string.Concat(ENGINE_CHUNKS);
    private static readonly string Trees = string.Concat(ROSE_TREES_CHUNKS);
    private static readonly string Theme = string.Concat(ROSE_THEME_CHUNKS);

    private readonly Engine _js = new();

    private RoseEngine()
    {
        _js.Execute(Bundle);
        // The bundle sets ROSE_AUTORUN=false, so nothing self-starts: the host
        // owns initialization and hands roseuiInit the JSON strings.
        _js.SetValue("__roseTrees", Trees);
        _js.SetValue("__roseTheme", Theme);
        _js.Execute("roseuiInit(__roseTrees, __roseTheme)");
    }

    /// Build the engine, or null when the bundle is absent or refused to run.
    /// Callers then keep painting the embedded frame, which is the floor.
    public static RoseEngine? TryStart()
    {
        if (Bundle.Length == 0)
            return null;
        try
        {
            return new RoseEngine();
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: live engine unavailable - " + error.Message);
            return null;
        }
    }

    /// ROSE FRAME v1 bytes for this exact content size, or null when the
    /// engine declined (the caller keeps the last good frame).
    public byte[]? Relayout(double width, double height)
    {
        if (!(width > 0) || !(height > 0) || double.IsNaN(width) || double.IsNaN(height))
            return null;
        try
        {
            string csv = _js.Evaluate("roseuiRelayout("
                + Number(width) + ", " + Number(height) + ").join(',')").ToString();
            return Bytes(csv);
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: relayout failed - " + error.Message);
            return null;
        }
    }

    /// Report the pointer POSITION, not a node. The engine re-resolves it after
    /// every layout, so a scroll keeps the tint on the control that is actually
    /// under the cursor instead of the row that scrolled away.
    public void SetPointer(double? x, double? y)
    {
        string expr = x.HasValue && y.HasValue
            ? "roseuiSetPointer(" + Number(x.Value) + ", " + Number(y.Value) + ")"
            : "roseuiSetPointer(null, null)";
        try
        {
            _js.Execute(expr);
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: setPointer failed - " + error.Message);
        }
    }

    /// The action id the pointer resolves to, or null when it rests on nothing.
    /// A shell reads it to skip a repaint when a move stayed on one control.
    public string? HoveredAction()
    {
        try
        {
            JsValue value = _js.Evaluate("roseuiHoveredAction()");
            if (value.IsNull() || value.IsUndefined())
                return null;
            string text = value.ToString();
            return text.Length == 0 ? null : text;
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: hoveredAction failed - " + error.Message);
            return null;
        }
    }

    /// Deepest interactive node at this point, or null. Jint hands the engine's
    /// own object back, so nothing is re-parsed out of JSON text.
    public RoseHit? HitTest(double x, double y)
    {
        try
        {
            JsValue value = _js.Evaluate("roseuiHitTest(" + Number(x) + ", " + Number(y) + ")");
            if (value.IsNull() || value.IsUndefined() || !value.IsObject())
                return null;
            JsValue action = value.AsObject().Get("action");
            if (action.IsNull() || action.IsUndefined())
                return null;
            string text = action.ToString();
            if (text.Length == 0)
                return null;
            return new RoseHit
            {
                Action = text,
                Kind = Long(value.AsObject().Get("kind")),
                Node = Long(value.AsObject().Get("node")),
            };
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: hitTest failed - " + error.Message);
            return null;
        }
    }

    public double ContentHeight()
    {
        try
        {
            return _js.Evaluate("roseuiContentHeight()").AsNumber();
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: contentHeight failed - " + error.Message);
            return 0;
        }
    }

    public double CurrentScrollY()
    {
        try
        {
            return _js.Evaluate("roseuiCurrentScrollY()").AsNumber();
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: currentScrollY failed - " + error.Message);
            return 0;
        }
    }

    public void SetScroll(double offset)
    {
        try
        {
            _js.Execute("roseuiSetScroll(" + Number(offset) + ")");
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine("roseui: setScroll failed - " + error.Message);
        }
    }

    private static string Number(double value) =>
        value.ToString("0.###", CultureInfo.InvariantCulture);

    /// A JS number as an integer. Anything unreadable is 0, never an exception:
    /// a malformed hit must not take the window down.
    private static long Long(JsValue value)
    {
        if (value.IsNull() || value.IsUndefined())
            return 0;
        try
        {
            return (long)value.AsNumber();
        }
        catch (Exception)
        {
            return 0;
        }
    }

    /// The engine answers with a comma-joined byte list: no JSON bridge, no
    /// quoting layer, and a 5 KB frame stays 5 KB.
    private static byte[]? Bytes(string csv)
    {
        if (csv.Length == 0)
            return null;
        var bytes = new List<byte>(csv.Length / 3 + 1);
        int start = 0;
        while (start < csv.Length)
        {
            int end = csv.IndexOf(',', start);
            if (end < 0)
                end = csv.Length;
            if (!byte.TryParse(csv.AsSpan(start, end - start), NumberStyles.Integer,
                    CultureInfo.InvariantCulture, out byte value))
                return null;
            bytes.Add(value);
            start = end + 1;
        }
        return bytes.ToArray();
    }
}

/// One hit-test answer, straight from the engine's own resolution.
public sealed class RoseHit
{
    public string Action { get; init; } = string.Empty;
    public long Kind { get; init; }
    public long Node { get; init; }
}

`;
}

function mainWindowXamlCs(opts: RoseShellOptions, width: number, height: number, live: boolean): string {
  return String.raw`using System;
using System.Diagnostics;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace RoseApp;

public partial class MainWindow : Window
{
    public const string AppId = ${cs(opts.appId)};
    public const string AppName = ${cs(opts.appName)};
    public const string AppVersion = ${cs(opts.version)};
    public const double InitialWidth = ${dbl(width)};
    public const double InitialHeight = ${dbl(height)};

    public static readonly RoutedCommand RefreshCommand =
        new RoutedCommand("Refresh", typeof(MainWindow));
    public static readonly RoutedCommand CompactCommand =
        new RoutedCommand("Compact", typeof(MainWindow));
    public static readonly RoutedCommand WideCommand =
        new RoutedCommand("Wide", typeof(MainWindow));
    public static readonly RoutedCommand DarkCommand =
        new RoutedCommand("Dark", typeof(MainWindow));

    public MainWindow()
    {
        InitializeComponent();
        Title = AppName + " " + AppVersion + " - " + AppId;
        CommandBindings.Add(new CommandBinding(RefreshCommand, (_, _) => Surface.Refresh()));
        CommandBindings.Add(new CommandBinding(CompactCommand, (_, _) => OnCompact(this, null!)));
        CommandBindings.Add(new CommandBinding(WideCommand, (_, _) => OnWide(this, null!)));
        CommandBindings.Add(new CommandBinding(DarkCommand, (_, _) => Surface.ToggleDark()));
        InputBindings.Add(new KeyBinding(RefreshCommand,
            new KeyGesture(Key.R, ModifierKeys.Control)));
        InputBindings.Add(new KeyBinding(CompactCommand,
            new KeyGesture(Key.D1, ModifierKeys.Control)));
        InputBindings.Add(new KeyBinding(WideCommand,
            new KeyGesture(Key.D2, ModifierKeys.Control)));
        InputBindings.Add(new KeyBinding(DarkCommand,
            new KeyGesture(Key.D, ModifierKeys.Control)));
    }

    private void OnLoaded(object sender, RoutedEventArgs e) => Surface.Focus();

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) =>
        Surface.SelectFrame(e.NewSize.Width);

    private void OnDpiChanged(object sender, DpiChangedEventArgs e) => Surface.SetDpi(e.NewDpi);

    private void OnRefresh(object sender, RoutedEventArgs e) => Surface.Refresh();

    private void OnExit(object sender, RoutedEventArgs e) => Close();

    private void OnCompact(object sender, RoutedEventArgs e)
    {
        Width = 720;
        Surface.SelectFrame(720);
    }

    private void OnWide(object sender, RoutedEventArgs e)
    {
        Width = Math.Max(1200, InitialWidth);
        Surface.SelectFrame(Width);
    }

    private void OnToggleDark(object sender, RoutedEventArgs e) => Surface.ToggleDark();
}

public sealed class RoseSurface : FrameworkElement
{
    private int _frameIndex;
    private double _pixelsPerDip = 1.0;
    private bool? _darkOverride;
    // Live relayout: set when the engine bundle started, null otherwise. A
    // missing engine is not an error - the embedded frames are the floor.
    private readonly RoseEngine? _engine = ${live ? 'RoseEngine.TryStart()' : 'null'};
    private RoseFrame _liveFrame;
    /// The action id the pointer rests on, so a move inside one control does
    /// not ask the engine for a repaint.
    private string? _hoverAction;

    public RoseSurface()
    {
        _frameIndex = FrameCatalog.SelectIndex(MainWindow.InitialWidth);
        _liveFrame = FrameCatalog.Get(_frameIndex);
        UseLayoutRounding = true;
        SnapsToDevicePixels = true;
        Focusable = true;
        FocusVisualStyle = null;
        MouseMove += OnSurfaceMouseMove;
        MouseLeave += OnSurfaceMouseLeave;
        MouseWheel += OnSurfaceWheel;
        MouseLeftButtonDown += OnSurfaceLeftDown;
    }

    /// The frame on screen: the engine's when it is live, the embedded one
    /// otherwise. Every other method reads THIS, so the two paths differ only
    /// in where their pixels come from.
    private RoseFrame Frame => _engine is null ? FrameCatalog.Get(_frameIndex) : _liveFrame;

    protected override Size MeasureOverride(Size availableSize)
    {
        if (_engine is not null)
        {
            // Viewport mode: the engine paints the window, so the surface is
            // the window and the document offset lives in the engine.
            double vw = double.IsInfinity(availableSize.Width) ? MainWindow.InitialWidth : availableSize.Width;
            double vh = double.IsInfinity(availableSize.Height) ? MainWindow.InitialHeight : availableSize.Height;
            RelayoutLive(vw, vh);
            return new Size(Math.Max(1, vw), Math.Max(1, vh));
        }
        // Fit the authored width; let the ScrollViewer own the full document
        // height. Painting at the window height squashed every glyph.
        double width = double.IsInfinity(availableSize.Width)
            ? MainWindow.InitialWidth
            : Math.Max(1, availableSize.Width);
        var frame = FrameCatalog.Get(_frameIndex);
        double scale = width / Math.Max(1, frame.Width);
        return new Size(width, Math.Max(1, frame.Height * scale));
    }

    public void SelectFrame(double logicalWidth)
    {
        if (_engine is not null)
        {
            RelayoutLive(logicalWidth, RenderSize.Height > 0 ? RenderSize.Height : MainWindow.InitialHeight);
            return;
        }
        int next = FrameCatalog.SelectIndex(logicalWidth);
        if (next != _frameIndex)
        {
            _frameIndex = next;
            Debug.WriteLine("roseui frame " + next + ": " + FrameCatalog.Description(next));
            InvalidateMeasure();
        }
        InvalidateVisual();
    }

    public void Refresh()
    {
        if (_engine is not null)
        {
            RelayoutLive(RenderSize.Width, RenderSize.Height);
            return;
        }
        FrameCatalog.Clear();
        FrameCatalog.VerifyAll();
        InvalidateVisual();
    }

    public void ToggleDark()
    {
        _darkOverride = !(_darkOverride ?? false);
        InvalidateVisual();
    }

    public void SetDpi(DpiScale dpi)
    {
        _pixelsPerDip = Math.Max(0.5, dpi.PixelsPerDip);
        InvalidateVisual();
    }

    /// Ask the engine for a frame at this exact size. A null answer keeps the
    /// last good frame on screen: a dropped relayout must not blank the window.
    private void RelayoutLive(double width, double height)
    {
        if (_engine is null)
            return;
        if (!(width > 0) || !(height > 0))
            return;
        byte[]? bytes = _engine.Relayout(width, height);
        if (bytes is null)
            return;
        try
        {
            _liveFrame = RoseFrameDecoder.Decode(bytes);
            InvalidateMeasure();
            InvalidateVisual();
        }
        catch (System.IO.InvalidDataException error)
        {
            Debug.WriteLine("roseui: undecodable live frame - " + error.Message);
        }
    }

    /// Report the pointer POSITION and let the engine resolve it. The engine
    /// re-resolves the point after every layout, so a scroll keeps the tint on
    /// the control under the cursor instead of the row that scrolled away.
    private void ReportPointer(double? x, double? y)
    {
        if (_engine is null)
            return;
        _engine.SetPointer(x, y);
        string? after = _engine.HoveredAction();
        if (after == _hoverAction)
            return;
        _hoverAction = after;
        ToolTip = after;
        RelayoutLive(RenderSize.Width, RenderSize.Height);
    }

    private void OnSurfaceMouseMove(object sender, MouseEventArgs e)
    {
        Point at = e.GetPosition(this);
        ReportPointer(at.X, at.Y);
    }

    private void OnSurfaceMouseLeave(object sender, MouseEventArgs e) => ReportPointer(null, null);

    /// A click resolves through the engine's own hit test, so it lands on the
    /// action id the scene carries rather than on whatever the wire painted.
    private void OnSurfaceLeftDown(object sender, MouseButtonEventArgs e)
    {
        if (_engine is null)
            return;
        Point at = e.GetPosition(this);
        RoseHit? hit = _engine.HitTest(at.X, at.Y);
        if (hit is null)
            return;
        Debug.WriteLine("roseui action " + hit.Action + " node=" + hit.Node + " kind=" + hit.Kind);
        e.Handled = true;
    }

    private void OnSurfaceWheel(object sender, MouseWheelEventArgs e)
    {
        if (_engine is null)
            return;
        // Base the next offset on the engine's ACTUAL clamped value: over-scroll
        // at the document end desyncs a local accumulator, and users cannot
        // scroll back to the top.
        double next = _engine.CurrentScrollY() - e.Delta;
        _engine.SetScroll(next);
        RelayoutLive(RenderSize.Width, RenderSize.Height);
        e.Handled = true;
    }

    protected override void OnRenderSizeChanged(SizeChangedInfo sizeInfo)
    {
        base.OnRenderSizeChanged(sizeInfo);
        SelectFrame(sizeInfo.NewSize.Width);
    }

    protected override void OnRender(DrawingContext drawingContext)
    {
        base.OnRender(drawingContext);
        DpiScale dpi = VisualTreeHelper.GetDpi(this);
        _pixelsPerDip = Math.Max(0.5, dpi.PixelsPerDip);
        RoseFrame frame = Frame;
        bool dark = _darkOverride ?? ((frame.Flags & 2) != 0);
        RosePainter.Paint(drawingContext, frame, RenderSize.Width, RenderSize.Height,
            _pixelsPerDip, dark);
    }

    protected override void OnKeyDown(KeyEventArgs e)
    {
        if (e.Key >= Key.D1 && e.Key <= Key.D9)
        {
            Debug.WriteLine("roseui action node=" + ((int)e.Key - (int)Key.D1 + 1));
            e.Handled = true;
            return;
        }
        if (e.Key == Key.R)
        {
            Refresh();
            e.Handled = true;
            return;
        }
        base.OnKeyDown(e);
    }
}
`;
}

function winWorkflow(): string {
  return String.raw`name: windows-shell
on: [push, pull_request, workflow_dispatch]

jobs:
  build:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-dotnet@v4
        with:
          dotnet-version: 8.0.x
      - name: Restore
        run: dotnet restore
      - name: Build release
        run: dotnet build --configuration Release --no-restore
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const frames = embeddedFrames(opts);
  const width = clampWindow(opts.viewport.width, 640, 1920, 1100);
  const height = clampWindow(opts.viewport.height, 400, 1080, 720);
  // Live relayout: the engine bundle plus the breakpoint trees and the theme ride into a
  // managed JS interpreter …
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  const files: Record<string, string> = {
    'RoseApp.csproj': csproj(opts, live),
    'App.xaml': appXaml(),
    'App.xaml.cs': appXamlCs(),
    'MainWindow.xaml': mainWindowXaml(opts, width, height, live),
    'MainWindow.xaml.cs': mainWindowXamlCs(opts, width, height, live),
    'RoseFrame.cs': frameCs(frames),
    'RosePainter.cs': painterCs(),
    '.github/workflows/win.yml': winWorkflow(),
  };
  if (live) {
    files['RoseEngine.cs'] = engineCs(
      opts.engineIife as string,
      JSON.stringify(opts.sceneTrees),
      JSON.stringify(opts.theme),
    );
  }
  return {
    files,
    entry: 'App.xaml',
    capabilities: CAPABILITIES,
  };
}
