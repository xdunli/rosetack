using System;
using System.Diagnostics;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace RoseApp;

public partial class MainWindow : Window
{
    public const string AppId = "dev.rosetack.showcase";
    public const string AppName = "RoseTack";
    public const string AppVersion = "0.1.0";
    public const double InitialWidth = 1280.0;
    public const double InitialHeight = 1080.0;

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
    private readonly RoseEngine? _engine = RoseEngine.TryStart();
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
