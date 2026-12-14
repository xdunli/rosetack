import AppKit

final class RoseImageCache {
    static let shared = RoseImageCache()
    private var images: [String: NSImage] = [:]

    func image(for source: String) -> NSImage? {
        if let cached = images[source] { return cached }
        guard let made = make(source) else { return nil }
        images[source] = made
        return made
    }

    private func make(_ source: String) -> NSImage? {
        if source.hasPrefix("data:"), let comma = source.firstIndex(of: ",") {
            let metadata = source[..<comma].lowercased()
            if metadata.contains(";base64") {
                let payload = String(source[source.index(after: comma)...])
                if let data = Data(base64Encoded: payload, options: []),
                   let image = NSImage(data: data) {
                    return image
                }
            }
        }
        if let image = NSImage(named: NSImage.Name(source)) { return image }
        let name = (source as NSString).lastPathComponent
        if let url = Bundle.main.url(forResource: name, withExtension: nil),
           let image = NSImage(contentsOf: url) {
            return image
        }
        if let url = URL(string: source), url.isFileURL,
           let image = NSImage(contentsOf: url) {
            return image
        }
        let path = (source as NSString).expandingTildeInPath
        if FileManager.default.fileExists(atPath: path),
           let image = NSImage(contentsOfFile: path) {
            return image
        }
        return nil
    }
}

final class RoseView: NSView {
    private let catalog: RoseFrameCatalog
    private var frameIndex: Int
    private var roseFrame: RoseFrame
    private var backingScale: CGFloat = 1
    // Live relayout: set when the engine bundle started; nil otherwise.
    private var engine: RoseEngine?
    /// The action id the pointer rests on, so a move inside one control does
    /// not ask the engine for a repaint.
    private var hoverAction: String?

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    init(frame frameRect: NSRect, catalog: RoseFrameCatalog, initialWidth: Double, engine: RoseEngine? = nil) {
        self.catalog = catalog
        self.engine = engine
        self.frameIndex = catalog.selectIndex(for: initialWidth)
        self.roseFrame = catalog.frame(at: frameIndex)
        // The engine relayouts at the REAL window size once the view is
        // in a window (viewDidMoveToWindow); a pre-init relayout would
        // embed a wrong-height frame and squash the first paint.
        super.init(frame: frameRect)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }

    required init?(coder: NSCoder) {
        fatalError("RoseView requires frame decoding")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil {
            _ = relayoutLive()
            updateBackingScale()
            // Scroll self-test: ROSE_SCROLL_TEST=<px> drives the same
            // scrollWheel path without synthetic HID events (which do
            // not reach a background-launched process reliably).
            if let raw = ProcessInfo.processInfo.environment["ROSE_SCROLL_TEST"],
               let px = Double(raw), px > 0 {
                scrollOffset = px
                engine?.setScroll(px)
                relayoutLive()
                let msg = "ROSE scroll test: offset " + String(px) + " engine now " + String(engine?.currentScrollY() ?? -1) + "\n"
                FileHandle.standardError.write(msg.data(using: .utf8)!)
            }
        }
    }

    func updateBackingScale() {
        let scale = max(1, window?.backingScaleFactor ?? 1)
        if scale != backingScale {
            backingScale = scale
            layer?.contentsScale = scale
            setNeedsDisplay(bounds)
        }
    }

    @discardableResult
    func selectFrame(forWidth width: Double) -> Bool {
        // Preferred path: the engine relayouts at the EXACT width (the same
        // Flutter constraint-change model the web shell uses). Only a nil
        // result falls back to scaling the nearest embedded frame.
        if let engine = engine {
            if let bytes = engine.relayout(width: width, height: Double(bounds.height)) {
                if let live = try? decodeRoseBytes(bytes) {
                    let changed = live.width != roseFrame.width
                    roseFrame = live
                    updateBackingScale()
                    setNeedsDisplay(bounds)
                    return changed
                }
            }
        }
        let next = catalog.selectIndex(for: width)
        let changed = next != frameIndex
        frameIndex = next
        roseFrame = catalog.frame(at: next)
        updateBackingScale()
        setNeedsDisplay(bounds)
        return changed
    }

    func refresh() {
        do {
            try catalog.reload()
            roseFrame = catalog.frame(at: frameIndex)
            setNeedsDisplay(bounds)
        } catch {
            NSLog("ROSE: refresh failed: \(error)")
        }
    }

    // MARK: live interaction - click = switch flip / tab select, drag = slider,
    // press = tint. All state lives in the engine; the view only forwards
    // pointer geometry and repaints the frame the engine hands back.

    private var draggingSlider: String? = nil
    // The focused text field's action id; keyDown feeds it through setText.
    private var focusedField: String? = nil
    // Local mirror of the focused field's text (the engine has no getter).
    private var fieldMirror: [String: String] = [:]

    private func fieldText(_ action: String) -> String { fieldMirror[action] ?? "" }

    /// Logical px per view point: the frame is authored at the window width,
    /// so the x scale is the same factor paint uses.
    private func pxPerPoint() -> (x: Double, y: Double) {
        let fx = Double(roseFrame.width > 0 ? roseFrame.width : 1)
        let fy = Double(roseFrame.height > 0 ? roseFrame.height : 1)
        return (Double(bounds.width) / fx, Double(bounds.height) / fy)
    }

    /// Relayout through the engine and accept its frame; returns false when
    /// the engine is absent or declined (the embedded frame stays).
    @discardableResult
    private func relayoutLive() -> Bool {
        guard let engine = engine else { return false }
        guard let bytes = engine.relayout(width: Double(bounds.width),
                                          height: Double(bounds.height)) else {
            FileHandle.standardError.write("ROSE: relayout declined\n".data(using: .utf8)!)
            return false
        }
        do {
            let live = try decodeRoseBytes(bytes)
            roseFrame = live
            setNeedsDisplay(bounds)
            return true
        } catch {
            let msg = "ROSE: decode failed " + error.localizedDescription + "\n"
            FileHandle.standardError.write(msg.data(using: .utf8)!)
            return false
        }
    }

    /// The hit under the window point: action id, widget kind and node box.
    private func hit(in windowPoint: NSPoint) -> (action: String, kind: Double, rect: NSRect, tabsAction: String?, tabsCount: Double?, tabsIndex: Double?)? {
        guard let engine = engine else { return nil }
        let local = convert(windowPoint, from: nil)
        let logical = NSPoint(x: local.x / pxPerPoint().x, y: local.y / pxPerPoint().y)
        guard let hit = engine.hitTest(logical.x, logical.y) else { return nil }
        return (hit.action, hit.kind, NSRect(x: hit.x, y: hit.y, width: hit.w, height: hit.h),
                hit.tabsAction, hit.tabsCount, hit.tabsIndex)
    }

    override func mouseDown(with event: NSEvent) {
        guard let hitResult = hit(in: event.locationInWindow) else { return }
        let action = hitResult.action
        if let engine = engine {
            // A text field takes keyboard focus instead of toggling: the
            // view becomes first responder and keyDown feeds the engine.
            if Int(hitResult.kind) == 17 {
                focusedField = action
                if fieldMirror[action] == nil {
                    fieldMirror[action] = engine.fieldText(action)
                }
                window?.makeFirstResponder(self)
                engine.setPressed(action)
                engine.setFocus(action)
                relayoutLive()
                return
            }
            if focusedField != nil {
                focusedField = nil
                engine.setFocus(nil)
            }
            if Int(hitResult.kind) == 19, let rect = engine.nodeRect(action) {
                draggingSlider = action
                let local = convert(event.locationInWindow, from: nil)
                let logicalX = local.x / pxPerPoint().x
                let ratio = max(0, min(1, (logicalX - rect.minX) / max(1, rect.width)))
                engine.setValue(action, ratio)
                engine.setPressed(action)
                relayoutLive()
                return
            }
            if let tabsAction = hitResult.tabsAction {
                // The engine reports the REAL band ordinal (widths can differ).
                if let tabsIndex = hitResult.tabsIndex, tabsIndex >= 0 {
                    engine.select(tabsAction, tabsIndex)
                } else {
                    // Older engine: estimate from the parent box.
                    let tabsRect = engine.nodeRect(tabsAction) ?? hitResult.rect
                    let count = Int(hitResult.tabsCount ?? 3)
                    let bandWidth = max(1, tabsRect.width / Double(max(1, count)))
                    let local = convert(event.locationInWindow, from: nil)
                    let logicalX = local.x / pxPerPoint().x
                    let rel = logicalX - tabsRect.minX
                    let idx = max(0, min(count - 1, Int(floor(rel / bandWidth))))
                    engine.select(tabsAction, Double(idx))
                }
            } else {
                engine.toggle(action)
            }
            engine.setPressed(action)
            relayoutLive()
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let action = draggingSlider, let engine = engine,
              let rect = engine.nodeRect(action) else { return }
        let local = convert(event.locationInWindow, from: nil)
        let logicalX = local.x / pxPerPoint().x
        let ratio = max(0, min(1, (logicalX - rect.minX) / max(1, rect.width)))
        engine.setValue(action, ratio)
        relayoutLive()
    }

    override func mouseUp(with event: NSEvent) {
        draggingSlider = nil
        engine?.setPressed(nil)
        relayoutLive()
    }

    /// Pointer hover: the tracking area already delivers mouseMoved, so the
    /// point that fed the tooltip now feeds the engine. The ENGINE resolves it,
    /// because only the engine knows the layout a scroll just changed - a shell
    /// that resolved the action itself would leave the tint on the row that
    /// slid out from under the cursor.
    override func mouseMoved(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        let scale = pxPerPoint()
        reportPointer(local.x / max(0.0001, scale.x), local.y / max(0.0001, scale.y))
    }

    override func mouseExited(with event: NSEvent) {
        reportPointer(nil, nil)
    }

    /// Hand the engine the pointer position and repaint only when the node it
    /// resolves to changed: a move inside one control is not a state change.
    private func reportPointer(_ x: Double?, _ y: Double?) {
        guard let engine = engine else {
            return
        }
        if let px = x, let py = y {
            engine.setPointer(px, py)
        } else {
            engine.setPointer(nil, nil)
        }
        let after = engine.hoveredAction()
        if after == hoverAction {
            return
        }
        hoverAction = after
        toolTip = after
        relayoutLive()
    }

    /// Trackpad / mouse-wheel scrolling: the document offset follows the
    /// wheel deltas and the engine repaints the exact window.
    override func scrollWheel(with event: NSEvent) {
        guard let engine = engine else {
            super.scrollWheel(with: event)
            return
        }
        let m = "ROSE scroll dy " + String(describing: event.scrollingDeltaY) + "\n"
        FileHandle.standardError.write(m.data(using: .utf8)!)
        // Base the next offset on the engine's ACTUAL clamped value: the
        // view-side accumulator drifted after over-scroll (engine clamps at
        // the document end, the accumulator kept counting), leaving users
        // unable to scroll back to the top.
        scrollOffset = engine.currentScrollY()
        scrollOffset -= event.scrollingDeltaY
        engine.setScroll(scrollOffset)
        relayoutLive()
    }

    /// The document offset the view is currently scrolled to.
    private var scrollOffset: Double = 0

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        // Enable mouseMoved without holding any button.
        let options: NSTrackingArea.Options = [.mouseMoved, .mouseEnteredAndExited,
                                              .activeInKeyWindow]
        if let existing = trackingAreas.first(where: { $0.options.contains(.mouseMoved) }) {
            removeTrackingArea(existing)
        }
        addTrackingArea(NSTrackingArea(rect: bounds, options: options,
                                       owner: self, userInfo: nil))
    }

    func useFrame(at index: Int) {
        let safe = min(max(0, index), catalog.count - 1)
        frameIndex = safe
        roseFrame = catalog.frame(at: safe)
        setNeedsDisplay(bounds)
    }


    override func keyDown(with event: NSEvent) {
        // Typing goes to the focused text field: printable characters and
        // backspace mutate the field through the engine; everything else
        // keeps the existing shortcut behavior.
        if let action = focusedField, let engine = engine,
           let chars = event.characters, !event.modifierFlags.contains(.command) {
            for ch in chars where ch == "\u{8}" || ch == "\u{7f}" {
                let current = fieldText(action)
                if !current.isEmpty {
                    engine.setText(action, String(current.dropLast()))
                    relayoutLive()
                }
                return
            }
            for ch in chars where ch.unicodeScalars.allSatisfy({ $0.value >= 32 }) && ch != "\u{8}" {
                let current = fieldText(action)
                engine.setText(action, current + String(ch))
                relayoutLive()
            }
            return
        }
        // Keyboard traversal: Tab / Shift+Tab move the cursor, Return or Space
        // activates whatever it landed on, Escape drops it. A desktop app whose
        // canvas answers only the mouse is not a desktop app.
        if event.keyCode == 48 {
            guard let engine = engine else { super.keyDown(with: event); return }
            let backwards = event.modifierFlags.contains(.shift)
            let before = engine.focusedAction()
            guard let moved = engine.focusNext(backwards, false) else {
                super.keyDown(with: event)
                return
            }
            if moved != before {
                if let rect = engine.nodeRect(moved) {
                    revealCursor(rect)
                }
                relayoutLive()
            }
            return
        }
        if event.keyCode == 53 {
            if engine != nil {
                engine?.setFocus(nil)
                relayoutLive()
                return
            }
        }
        if (event.keyCode == 36 || event.keyCode == 49), let engine = engine,
           let action = engine.focusedAction() {
            activateCursor(action, engine)
            return
        }
        let key = event.charactersIgnoringModifiers ?? ""
        if key == "r" || key == "R" {
            refresh()
            return
        }
        if let digit = Int(key), digit >= 1, digit <= 9 {
            NSLog("roseui action node=\(digit)")
            return
        }
        super.keyDown(with: event)
    }

    /// Keyboard activation, mirroring the pointer path: the same engine calls
    /// in the same order, so a control answers both input methods alike.
    private func activateCursor(_ action: String, _ engine: RoseEngine) {
        let node = engine.nodeIndex(action)
        guard node >= 0 else { return }
        if let rect = engine.nodeRect(action) {
            let hitResult = engine.hitTest(rect.midX, rect.midY)
            if let tabsAction = hitResult?.tabsAction, let tabsIndex = hitResult?.tabsIndex {
                engine.select(tabsAction, tabsIndex)
            } else {
                engine.toggle(action)
            }
        }
        engine.setPressed(action)
        relayoutLive()
        engine.setPressed(nil)
        relayoutLive()
    }

    /// Scroll the keyboard cursor into view. Tabbing through a long document
    /// must not leave the cursor focused somewhere off screen.
    private func revealCursor(_ rect: NSRect) {
        guard let engine = engine else { return }
        let visible = bounds.height / max(1, pxPerPoint().y)
        let margin: CGFloat = 8
        var next = engine.currentScrollY()
        if rect.minY < margin {
            next += Double(rect.minY) - margin
        } else if rect.maxY > visible - margin {
            next += Double(rect.maxY) - Double(visible) + margin
        }
        if next != engine.currentScrollY() {
            engine.setScroll(next)
        }
    }

    private func color(_ argb: UInt32) -> NSColor {
        let a = CGFloat((argb >> 24) & 0xff) / 255
        let r = CGFloat((argb >> 16) & 0xff) / 255
        let g = CGFloat((argb >> 8) & 0xff) / 255
        let b = CGFloat(argb & 0xff) / 255
        return NSColor(deviceRed: r, green: g, blue: b, alpha: a)
    }

    private func box(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> NSRect {
        NSRect(x: min(x, x + w), y: min(y, y + h), width: abs(w), height: abs(h))
    }

    private func font(_ size: CGFloat, _ weight: CGFloat) -> NSFont {
        let resolved: NSFont.Weight = weight >= 700 ? .bold : (weight >= 500 ? .medium : .regular)
        return NSFont.systemFont(ofSize: size, weight: resolved)
    }

    private func label(_ text: String, at point: NSPoint, size: CGFloat, tint: NSColor) {
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: size),
            .foregroundColor: tint,
        ]
        NSString(string: text).draw(at: point, withAttributes: attributes)
    }

    private func drawImage(_ source: String, in rect: NSRect, tint: NSColor) {
        if let image = RoseImageCache.shared.image(for: source) {
            NSGraphicsContext.saveGraphicsState()
            NSBezierPath(rect: rect).addClip()
            image.draw(in: rect)
            NSGraphicsContext.restoreGraphicsState()
        } else {
            NSColor(deviceWhite: 0.92, alpha: 1).setFill()
            NSBezierPath.fill(rect)
            tint.setStroke()
            NSBezierPath.stroke(rect)
            label(source, at: NSPoint(x: rect.minX + 4, y: rect.minY + 4), size: 11, tint: tint)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard NSGraphicsContext.current != nil else { return }
        let bounds = self.bounds
        let frame = roseFrame
        let sx = bounds.width / max(1, frame.width)
        let sy = bounds.height / max(1, frame.height)
        let dark = (frame.flags & 2) != 0
        (dark ? NSColor(deviceWhite: 0.07, alpha: 1) : NSColor.white).setFill()
        NSBezierPath.fill(bounds)

        var clipDepth = 0
        var currentShadow: NSShadow?
        func applyShadow() {
            if let shadow = currentShadow {
                shadow.set()
            } else {
                NSShadow().set()
            }
        }

        for op in frame.ops {
            let x = op.x * sx
            let y = op.y * sy
            let w = op.w * sx
            let h = op.h * sy
            let rect = box(x, y, w, h)
            switch op.op {
            case 1:
                applyShadow()
                color(op.color).setFill()
                NSBezierPath.fill(rect)
            case 2:
                let radius = min(max(0, op.param0 * min(sx, sy)), min(rect.width, rect.height) / 2)
                applyShadow()
                color(op.color).setFill()
                NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            case 3:
                let fontSize = max(1, op.param0 * sy)
                // Flipped view: draw(at:) puts the TOP of the ink band at
                // the point, not the baseline. Center the ~0.927em ink band
                // in the op box; adding an ascent here pushed every line
                // down into the next row.
                let textTop = y + (h - fontSize * 0.927) / 2
                let attributes: [NSAttributedString.Key: Any] = [
                    .font: font(fontSize, op.param1),
                    .foregroundColor: color(op.color),
                ]
                // Text never carries a shadow: an inherited white shadow
                // (from a previous op) paints over neighboring glyphs.
                NSShadow().set()
                NSGraphicsContext.saveGraphicsState()
                NSString(string: frame.string(op.text)).draw(
                    at: NSPoint(x: x, y: textTop), withAttributes: attributes)
                NSGraphicsContext.restoreGraphicsState()
            case 4:
                // A Circle op is a diameter box: the painted disc is centered
                // with radius min(w,h)/2, not an ellipse filling the box.
                let r = min(w, h) / 2
                let disc = NSRect(x: x + (w - 2 * r) / 2, y: y + (h - 2 * r) / 2,
                                  width: 2 * r, height: 2 * r)
                applyShadow()
                color(op.color).setFill()
                NSBezierPath(ovalIn: disc).fill()
            case 5:
                let pen = NSBezierPath()
                pen.move(to: NSPoint(x: x, y: y))
                pen.line(to: NSPoint(x: op.w * sx, y: op.h * sy))
                pen.lineWidth = max(0.5, op.param0 * min(sx, sy))
                applyShadow()
                color(op.color).setStroke()
                pen.stroke()
            case 6:
                applyShadow()
                drawImage(frame.string(op.text), in: rect, tint: color(op.color))
            case 7:
                let shadow = NSShadow()
                shadow.shadowBlurRadius = max(0, op.param0 * min(sx, sy))
                shadow.shadowOffset = NSSize(width: 0, height: op.param1 * sy)
                shadow.shadowColor = color(op.color)
                currentShadow = shadow
                shadow.set()
            case 8:
                guard let gradient = NSGradient(
                    starting: color(op.color), ending: color(op.endColor)) else { continue }
                applyShadow()
                gradient.draw(in: rect, angle: -CGFloat(op.param0))
            case 9:
                NSGraphicsContext.saveGraphicsState()
                NSBezierPath(rect: rect).addClip()
                clipDepth += 1
                applyShadow()
            case 10:
                if clipDepth > 0 {
                    NSGraphicsContext.restoreGraphicsState()
                    clipDepth -= 1
                }
                currentShadow = nil
                NSShadow().set()
            case 11:
                let radius = min(max(0, op.param0 * min(sx, sy)), min(rect.width, rect.height) / 2)
                let path = radius > 0
                    ? NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
                    : NSBezierPath(rect: rect)
                path.lineWidth = max(0.5, op.param1 * min(sx, sy))
                applyShadow()
                color(op.color).setStroke()
                path.stroke()
            case 12:
                // EXTENSION POINT: add the host NSView (WKWebView, MKMapView,
                // ...) at this rect. Until one registers, frame the slot.
                NSShadow().set()
                NSColor(white: 0.55, alpha: 1).setStroke()
                let slot = NSBezierPath(rect: rect)
                slot.lineWidth = 1
                slot.stroke()
            default:
                break
            }
        }
        while clipDepth > 0 {
            NSGraphicsContext.restoreGraphicsState()
            clipDepth -= 1
        }
        NSShadow().set()
    }
}
