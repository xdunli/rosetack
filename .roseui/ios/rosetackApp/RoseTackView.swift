import UIKit

final class RoseImageCache {
    static let shared = RoseImageCache()
    private var images: [String: UIImage] = [:]

    func image(for source: String) -> UIImage? {
        if let cached = images[source] { return cached }
        guard let made = make(source) else { return nil }
        images[source] = made
        return made
    }

    private func make(_ source: String) -> UIImage? {
        if source.hasPrefix("data:"), let comma = source.firstIndex(of: ",") {
            let metadata = source[..<comma].lowercased()
            if metadata.contains(";base64") {
                let payload = String(source[source.index(after: comma)...])
                if let data = Data(base64Encoded: payload, options: []),
                   let image = UIImage(data: data) {
                    return image
                }
            }
        }
        if let image = UIImage(named: source) { return image }
        let name = (source as NSString).lastPathComponent
        if let url = Bundle.main.url(forResource: name, withExtension: nil),
           let image = UIImage(contentsOfFile: url.path) {
            return image
        }
        if let url = URL(string: source), url.isFileURL,
           let image = UIImage(contentsOfFile: url.path) {
            return image
        }
        let path = (source as NSString).expandingTildeInPath
        if FileManager.default.fileExists(atPath: path),
           let image = UIImage(contentsOfFile: path) {
            return image
        }
        return nil
    }
}

/**
 * The single UIView that paints the decoded ROSE FRAME v1 with CoreGraphics.
 * Wire coordinates are logical points; density drives contentScaleFactor.
 * Wire colors are packed 0xAARRGGBB and are unpacked for CGColor/UIColor.
 */
final class RoseTackView: UIView {
    static let viewportWidth: CGFloat = 1280.0
    static let viewportHeight: CGFloat = 2200.0
    static let density: CGFloat = 2.0

    /** Invoked with the originating scene node when a hit-testable op is tapped. */
    var onAction: ((UInt32) -> Void)?

    private var activeNode: UInt32? = nil
    private var clipDepth = 0
    // Live relayout: the engine (set by the view controller when the bundle
    // is embedded). Nil keeps the embedded breakpoint frame.
    var engine: RoseEngine?
    private var roseFrame: RoseFrame = (try? RoseTackFrame.decodeEmbedded()) ?? RoseFrame.empty

    override init(frame: CGRect) {
        super.init(frame: frame)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        contentScaleFactor = max(1.0, RoseTackView.density)
        isOpaque = false
        backgroundColor = .clear
        isUserInteractionEnabled = true
        installPanGesture()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // Preferred path: the engine relayouts at the EXACT view width (the
        // same Flutter constraint-change model the web/mac shells use). Only
        // a nil result keeps the scaled embedded frame.
        if let engine = engine {
            if let bytes = engine.relayout(width: Double(bounds.width), height: Double(bounds.height)) {
                if let live = try? RoseTackFrame.decode(Data(bytes)) {
                    if live.width != roseFrame.width {
                        roseFrame = live
                        setNeedsDisplay()
                    }
                    return
                }
            }
        }
    }

    override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        clipDepth = 0
        ctx.saveGState()
        ctx.setShadow(offset: .zero, blur: 0, color: nil)
        if (roseFrame.flags & 2) != 0 {
            UIColor(red: 17/255, green: 19/255, blue: 24/255, alpha: 1).setFill()
        } else {
            UIColor.white.setFill()
        }
        ctx.fill(bounds)
        for op in roseFrame.ops {
            paint(ctx, op)
        }
        while clipDepth > 0 {
            ctx.restoreGState()
            clipDepth -= 1
        }
        if let node = activeNode {
            ctx.setStrokeColor(UIColor(red: 0.13, green: 0.59, blue: 0.95, alpha: 0.75).cgColor)
            ctx.setLineWidth(2.0 / max(1.0, RoseTackView.density))
            for op in roseFrame.ops where op.node == node && op.w > 0 && op.h > 0 && isHittable(op.opcode) {
                ctx.stroke(CGRect(x: op.x, y: op.y, width: op.w, height: op.h))
            }
        }
        ctx.restoreGState()
    }

    private func cgColor(_ argb: UInt32) -> CGColor {
        UIColor(
            red: CGFloat((argb >> 16) & 0xFF) / 255.0,
            green: CGFloat((argb >> 8) & 0xFF) / 255.0,
            blue: CGFloat(argb & 0xFF) / 255.0,
            alpha: CGFloat((argb >> 24) & 0xFF) / 255.0
        ).cgColor
    }

    private func uiColor(_ argb: UInt32) -> UIColor {
        UIColor(cgColor: cgColor(argb))
    }

    private func paint(_ ctx: CGContext, _ op: FrameOp) {
        let r = CGRect(x: op.x, y: op.y, width: op.w, height: op.h)
        switch op.opcode {
        case 1:
            ctx.setFillColor(cgColor(op.color))
            ctx.fill(r)
        case 2:
            let path = UIBezierPath(roundedRect: r, cornerRadius: CGFloat(op.param0))
            ctx.addPath(path.cgPath)
            ctx.setFillColor(cgColor(op.color))
            ctx.fillPath()
        case 3:
            let size = CGFloat(op.param0)
            let font: UIFont = op.param1 >= 600
                ? UIFont.boldSystemFont(ofSize: size)
                : UIFont.systemFont(ofSize: size)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: uiColor(op.color)
            ]
            // Frozen baseline: y + (h + fontSize * 0.72) / 2
            let baseline = op.y + (op.h + size * 0.72) / 2
            (op.text as NSString).draw(
                at: CGPoint(x: op.x, y: baseline - font.ascender),
                withAttributes: attrs
            )
        case 4:
            let radius = min(op.w, op.h) / 2
            let cx = op.x + op.w / 2, cy = op.y + op.h / 2
            ctx.setFillColor(cgColor(op.color))
            ctx.fillEllipse(in: CGRect(
                x: cx - radius, y: cy - radius,
                width: radius * 2, height: radius * 2
            ))
        case 5:
            // For Line, w/h are the absolute end point.
            ctx.setStrokeColor(cgColor(op.color))
            ctx.setLineWidth(CGFloat(op.param0))
            ctx.beginPath()
            ctx.move(to: CGPoint(x: op.x, y: op.y))
            ctx.addLine(to: CGPoint(x: op.w, y: op.h))
            ctx.strokePath()
        case 6:
            // The wire carries the source id; decode real pixels when the
            // host can resolve it, and keep a labelled box as the fallback.
            if let image = RoseImageCache.shared.image(for: op.text) {
                ctx.saveGState()
                ctx.clip(to: r)
                image.draw(in: r)
                ctx.restoreGState()
                break
            }
            ctx.setFillColor(UIColor(white: 0.91, alpha: 1.0).cgColor)
            ctx.fill(r)
            ctx.setStrokeColor(UIColor(white: 0.72, alpha: 1.0).cgColor)
            ctx.setLineWidth(1.0)
            ctx.stroke(r)
            ctx.beginPath()
            ctx.move(to: CGPoint(x: r.minX, y: r.minY))
            ctx.addLine(to: CGPoint(x: r.maxX, y: r.maxY))
            ctx.move(to: CGPoint(x: r.maxX, y: r.minY))
            ctx.addLine(to: CGPoint(x: r.minX, y: r.maxY))
            ctx.strokePath()
            if !op.text.isEmpty {
                (op.text as NSString).draw(
                    at: CGPoint(x: r.minX + 4, y: r.midY - 6),
                    withAttributes: [
                        .font: UIFont.systemFont(ofSize: 10),
                        .foregroundColor: UIColor.darkGray
                    ]
                )
            }
        case 7:
            // Shadow is persistent state for the following shapes, cleared
            // by Restore - not a painted rectangle with a doubled y offset.
            ctx.setShadow(
                offset: CGSize(width: 0, height: CGFloat(op.param1)),
                blur: CGFloat(op.param0),
                color: cgColor(op.color)
            )
        case 8:
            // param1Bits are the raw u32 bits of the end 0xAARRGGBB color.
            let start = cgColor(op.color)
            let end = cgColor(op.param1Bits)
            let colors = [start, end] as CFArray
            if let gradient = CGGradient(
                colorsSpace: CGColorSpaceCreateDeviceRGB(),
                colors: colors,
                locations: [0.0, 1.0]
            ) {
                let angle = Double(op.param0) * Double.pi / 180.0
                let cx = op.x + op.w / 2, cy = op.y + op.h / 2
                let half = max(op.w, op.h) / 2
                let dx = CGFloat(cos(angle) * Double(half))
                let dy = CGFloat(sin(angle) * Double(half))
                ctx.saveGState()
                ctx.clip(to: r)
                ctx.drawLinearGradient(
                    gradient,
                    start: CGPoint(x: cx - dx, y: cy - dy),
                    end: CGPoint(x: cx + dx, y: cy + dy),
                    options: []
                )
                ctx.restoreGState()
            }
        case 9:
            ctx.saveGState()
            ctx.clip(to: r)
            clipDepth += 1
        case 10:
            ctx.setShadow(offset: .zero, blur: 0, color: nil)
            if clipDepth > 0 {
                ctx.restoreGState()
                clipDepth -= 1
            }
        case 11:
            let path = UIBezierPath(roundedRect: r, cornerRadius: CGFloat(op.param0))
            ctx.addPath(path.cgPath)
            ctx.setStrokeColor(cgColor(op.color))
            ctx.setLineWidth(CGFloat(op.param1))
            ctx.strokePath()
        case 12:
            // EXTENSION POINT: a host UIView (WKWebView, MKMapView, ...) is
            // added as a subview at this rect. Until one registers, frame it.
            ctx.setStrokeColor(UIColor(white: 0.55, alpha: 1.0).cgColor)
            ctx.setLineWidth(1.0)
            ctx.stroke(r)
        default:
            break
        }
    }

    private func isHittable(_ opcode: UInt8) -> Bool {
        switch opcode {
        case 1, 2, 3, 4,
             6, 8, 11, 12:
            return true
        default:
            return false
        }
    }

    private func hitTestNode(_ p: CGPoint) -> UInt32? {
        for op in roseFrame.ops.reversed() where isHittable(op.opcode) {
            if p.x >= op.x, p.x <= op.x + op.w, p.y >= op.y, p.y <= op.y + op.h {
                return op.node
            }
        }
        return nil
    }

    // MARK: live interaction - the same semantics the web and mac shells use:
    // tap = switch flip / tab select, drag = slider, press = tint. All state
    // lives in the engine; the view forwards pointer geometry and repaints.

    private var draggingSlider: String? = nil

    /// The hit under the touch point: action id, widget kind and node box.
    private func hit(_ p: CGPoint) -> (action: String, kind: Double, rect: CGRect, tabsAction: String?, tabsCount: Double?, tabsIndex: Double?)? {
        guard let engine = engine else { return nil }
        guard let result = engine.hitTest(Double(p.x), Double(p.y)) else { return nil }
        return (result.action, result.kind, CGRect(x: result.x, y: result.y,
                                                   width: result.w, height: result.h),
                result.tabsAction, result.tabsCount, result.tabsIndex)
    }

    // The focused text field's action id; typing feeds it through setText.
    private var focusedField: String? = nil
    // Local mirror of the focused field's text (the engine has no getter).
    private var fieldMirror: [String: String] = [:]

    private func fieldText(_ action: String) -> String { fieldMirror[action] ?? "" }

    override var canBecomeFirstResponder: Bool { true }

    // Hardware keyboard traversal (iPad, Mac Catalyst, a paired keyboard):
    // Tab / Shift+Tab move the cursor, Return or Space activates it, Escape
    // drops it. A canvas app that only answers touches is unusable with a
    // keyboard attached.
    override var keyCommands: [UIKeyCommand]? {
        let flags: UIKeyModifierFlags = []
        return [
            UIKeyCommand(input: "\t", modifierFlags: flags, action: #selector(keyTab(_:))),
            UIKeyCommand(input: "\t", modifierFlags: .shift, action: #selector(keyTabBack(_:))),
            UIKeyCommand(input: "\r", modifierFlags: flags, action: #selector(keyActivate(_:))),
            UIKeyCommand(input: " ", modifierFlags: flags, action: #selector(keyActivate(_:))),
            UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: flags, action: #selector(keyEscape(_:))),
        ]
    }

    @objc private func keyTab(_ command: UIKeyCommand) { moveCursor(false) }
    @objc private func keyTabBack(_ command: UIKeyCommand) { moveCursor(true) }

    @objc private func keyEscape(_ command: UIKeyCommand) {
        engine?.setFocus(nil)
        relayoutLive()
    }

    /// Advance the cursor and keep it on screen: a Tab that focuses a control
    /// scrolled out of view looks like a dead key.
    private func moveCursor(_ backwards: Bool) {
        guard let engine = engine else { return }
        let before = engine.focusedAction()
        guard let moved = engine.focusNext(backwards, false), moved != before else { return }
        if let rect = engine.nodeRect(moved) {
            let visible = Double(bounds.height) / max(1, pxPerPoint().y)
            let margin: CGFloat = 8
            var next = engine.currentScrollY()
            if rect.minY < margin {
                next += Double(rect.minY) - Double(margin)
            } else if rect.maxY > CGFloat(visible) - margin {
                next += Double(rect.maxY) - visible + Double(margin)
            }
            if next != engine.currentScrollY() { engine.setScroll(next) }
        }
        relayoutLive()
    }

    /// Keyboard activation, mirroring the touch path so a control answers both
    /// input methods identically.
    @objc private func keyActivate(_ command: UIKeyCommand) {
        guard let engine = engine, let action = engine.focusedAction() else { return }
        guard engine.nodeIndex(action) >= 0 else { return }
        if let rect = engine.nodeRect(action) {
            let hitResult = engine.hitTest(Double(rect.midX), Double(rect.midY))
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

    // Live scrolling: a pan gesture maps finger travel to the document offset
    // (the same semantics the web wheel and Android swipe handlers use).
    private var scrollOffset: Double = 0

    @objc func handlePan(_ gesture: UIPanGestureRecognizer) {
        guard let engine = engine else { return }
        // Base on the engine's ACTUAL clamped value: over-scroll at the
        // document end desyncs a local accumulator (users could not scroll
        // back to the top).
        scrollOffset = engine.currentScrollY()
        let travel = gesture.translation(in: self).y
        scrollOffset -= Double(travel)
        gesture.setTranslation(.zero, in: self)
        engine.setScroll(scrollOffset)
        relayoutLive()
    }

    private func installPanGesture() {
        let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
        addGestureRecognizer(pan)
    }

    /// Relayout through the engine and accept its frame; returns false when
    /// the engine is absent or declined (the embedded frame stays).
    @discardableResult
    private func relayoutLive() -> Bool {
        guard let engine = engine,
              let bytes = engine.relayout(width: Double(bounds.width),
                                          height: Double(bounds.height)),
              let live = try? RoseTackFrame.decode(Data(bytes)) else { return false }
        roseFrame = live
        setNeedsDisplay()
        return true
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let p = touches.first?.location(in: self) else { return }
        guard let engine = engine, let hitResult = hit(p) else {
            activeNode = hitTestNode(p)
            setNeedsDisplay()
            return
        }
        let action = hitResult.action
        if Int(hitResult.kind) != 17, let focused = focusedField {
            focusedField = nil
            engine.setFocus(nil)
        }
        if Int(hitResult.kind) == 19, let rect = engine.nodeRect(action) {
            draggingSlider = action
            let ratio = max(0, min(1, (Double(p.x) - rect.minX) / max(1, rect.width)))
            engine.setValue(action, ratio)
            engine.setPressed(action)
            relayoutLive()
            return
        }
        // A text field takes keyboard focus instead of toggling: the view
        // becomes first responder and UIKeyInput feeds the engine.
        if Int(hitResult.kind) == 17 {
            focusedField = action
            if fieldMirror[action] == nil {
                fieldMirror[action] = engine.fieldText(action)
            }
            becomeFirstResponder()
            engine.setPressed(action)
            engine.setFocus(action)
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
                let idx = max(0, min(count - 1, Int((Double(p.x) - tabsRect.minX) / bandWidth)))
                engine.select(tabsAction, Double(idx))
            }
        } else {
            engine.toggle(action)
        }
        engine.setPressed(action)
        activeNode = hitTestNode(p)
        relayoutLive()
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let action = draggingSlider, let engine = engine,
              let rect = engine.nodeRect(action) else { return }
        guard let p = touches.first?.location(in: self) else { return }
        let ratio = max(0, min(1, (Double(p.x) - rect.minX) / max(1, rect.width)))
        engine.setValue(action, ratio)
        relayoutLive()
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        draggingSlider = nil
        engine?.setPressed(nil)
        guard let p = touches.first?.location(in: self) else { return }
        let node = hitTestNode(p)
        activeNode = node
        if let node = node {
            onAction?(node)
        }
        relayoutLive()
    }
}

// UIKeyInput: typing on the focused text field, mirroring the macOS view.
extension RoseTackView: UIKeyInput {
    var hasText: Bool { true }
    func insertText(_ text: String) {
        guard let action = focusedField, let engine = engine else { return }
        var current = fieldText(action)
        for ch in text {
            if ch == "\u{8}" || ch == "\u{7f}" {
                if !current.isEmpty { current.removeLast() }
            } else {
                current.append(ch)
            }
        }
        fieldMirror[action] = current
        engine.setText(action, current)
        relayoutLive()
    }
    func deleteBackward() {
        guard let action = focusedField, let engine = engine else { return }
        var current = fieldText(action)
        if !current.isEmpty { current.removeLast() }
        fieldMirror[action] = current
        engine.setText(action, current)
        relayoutLive()
    }
}
