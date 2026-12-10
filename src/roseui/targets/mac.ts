/**
 * roseui platform shell: macOS (Swift + AppKit/Cocoa).
 *
 * The generated executable embeds every ROSE FRAME v1 as base64, decodes the
 * complete little-endian wire, and paints every opcode in a flipped NSView
 * with AppKit's graphics state, bezier paths, gradients and shadows.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'macos', 'swift', 'appkit', 'cocoa', 'nsview', 'nsgraphicscontext',
  'nsbezierpath', 'nsgradient', 'nsshadow', 'nsstring-baseline',
  'native-menu', 'keyboard-shortcuts', 'window-resize', 'adaptive-frames',
  'dpi-scaling', 'retina-backing-scale', 'app-bundle', 'decoder-v1',
];

interface EmbeddedFrame {
  readonly minWidth: number;
  readonly width: number;
  readonly height: number;
  readonly label: string;
  readonly base64: string;
}

function num(value: number): string {
  return Number.isFinite(value) ? String(value) : '0';
}

/** Swift string literal with portable Unicode scalar escapes. */
function swift(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp > 0x7e) out += `\\u{${cp.toString(16).toUpperCase()}}`;
    else out += ch;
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
    else if (cp < 0x20 || cp === 0x7f) out += `&#x${cp.toString(16).toUpperCase()};`;
    else out += ch;
  }
  return out;
}

function embeddedFrames(opts: RoseShellOptions): EmbeddedFrame[] {
  const extra = (opts.frames ?? []).map((frame, index) => ({
    minWidth: frame.minWidth,
    width: frame.width,
    height: frame.height,
    label: `breakpoint-${index + 1}-${num(frame.minWidth)}`,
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

function packageSwift(): string {
  return String.raw`// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "RoseApp",
    platforms: [.macOS(.v11)],
    products: [.executable(name: "RoseApp", targets: ["RoseApp"])],
    targets: [
        .executableTarget(name: "RoseApp", path: "Sources/RoseApp"),
    ]
)
`;
}

function frameSwift(): string {
  return String.raw`import Foundation
import AppKit

let roseNoString: UInt32 = 0xffff_ffff
let roseMagic: UInt32 = 0x524f_5345
let roseHeaderBytes = 32
let roseOpBytes = 40

struct RoseOp {
    let op: UInt8
    let flags: UInt8
    let node: UInt32
    let x: CGFloat
    let y: CGFloat
    let w: CGFloat
    let h: CGFloat
    let color: UInt32
    let param0: CGFloat
    let param1: CGFloat
    let endColor: UInt32
    let text: UInt32
}

struct RoseFrame {
    let width: CGFloat
    let height: CGFloat
    let flags: UInt16
    let ops: [RoseOp]
    let strings: [String]

    func string(_ index: UInt32) -> String {
        guard index != roseNoString, Int(index) < strings.count else { return "" }
        return strings[Int(index)]
    }
}

enum RoseFrameError: Error, CustomStringConvertible {
    case message(String)

    var description: String {
        switch self {
        case .message(let text): return text
        }
    }
}

struct RoseReader {
    let bytes: [UInt8]
    var offset = 0

    mutating func require(_ count: Int) throws {
        let result = offset.addingReportingOverflow(count)
        if result.overflow || result.partialValue > bytes.count {
            throw RoseFrameError.message("ROSE: read of \(count) bytes at \(offset) exceeds \(bytes.count)")
        }
    }

    mutating func u8() throws -> UInt8 {
        try require(1)
        defer { offset += 1 }
        return bytes[offset]
    }

    mutating func u16() throws -> UInt16 {
        try require(2)
        let value = UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
        offset += 2
        return value
    }

    mutating func u32() throws -> UInt32 {
        try require(4)
        let value = UInt32(bytes[offset])
            | (UInt32(bytes[offset + 1]) << 8)
            | (UInt32(bytes[offset + 2]) << 16)
            | (UInt32(bytes[offset + 3]) << 24)
        offset += 4
        return value
    }

    mutating func f32() throws -> CGFloat {
        let bits = try u32()
        return CGFloat(Float(bitPattern: bits))
    }

    mutating func utf8(_ count: Int) throws -> String {
        try require(count)
        let slice = bytes[offset..<(offset + count)]
        guard let text = String(bytes: slice, encoding: .utf8) else {
            throw RoseFrameError.message("ROSE: invalid UTF-8 string at \(offset)")
        }
        offset += count
        return text
    }
}

func decodeRoseBytes(_ bytes: [UInt8]) throws -> RoseFrame {
    guard bytes.count >= roseHeaderBytes else {
        throw RoseFrameError.message("ROSE: header shorter than 32 bytes")
    }
    var reader = RoseReader(bytes: bytes)
    guard try reader.u32() == roseMagic else {
        throw RoseFrameError.message("ROSE: bad magic")
    }
    guard try reader.u16() == 1 else {
        throw RoseFrameError.message("ROSE: unsupported wire version")
    }
    let flags = try reader.u16()
    guard flags & ~UInt16(3) == 0 else {
        throw RoseFrameError.message("ROSE: undefined header flags")
    }
    let width = try reader.f32()
    let height = try reader.f32()
    guard width.isFinite, width > 0, height.isFinite, height > 0 else {
        throw RoseFrameError.message("ROSE: invalid viewport")
    }
    let opCount = try reader.u32()
    let stringCount = try reader.u32()
    guard try reader.u32() == 0, try reader.u32() == 0 else {
        throw RoseFrameError.message("ROSE: reserved header words must be zero")
    }
    let opsEnd = roseHeaderBytes + Int(opCount) * roseOpBytes
    guard opsEnd <= bytes.count else {
        throw RoseFrameError.message("ROSE: truncated op table")
    }
    var ops: [RoseOp] = []
    ops.reserveCapacity(Int(opCount))
    for _ in 0..<Int(opCount) {
        let op = try reader.u8()
        let opFlags = try reader.u8()
        guard try reader.u16() == 0 else {
            throw RoseFrameError.message("ROSE: op reserved word must be zero")
        }
        // Fixed 40-byte records: keep unknown (future) codes; the painter skips them.
        guard op >= 1 else {
            throw RoseFrameError.message("ROSE: unknown op \(op)")
        }
        let node = try reader.u32()
        let x = try reader.f32()
        let y = try reader.f32()
        let w = try reader.f32()
        let h = try reader.f32()
        let color = try reader.u32()
        let param0 = try reader.f32()
        let p1bits = try reader.u32()
        let param1 = CGFloat(Float(bitPattern: p1bits))
        let text = try reader.u32()
        guard text == roseNoString || text < stringCount else {
            throw RoseFrameError.message("ROSE: string index out of range")
        }
        ops.append(RoseOp(
            op: op, flags: opFlags, node: node, x: x, y: y, w: w, h: h,
            color: color, param0: param0, param1: param1,
            endColor: op == 8 ? p1bits : 0, text: text
        ))
    }
    var strings: [String] = []
    strings.reserveCapacity(Int(stringCount))
    for _ in 0..<Int(stringCount) {
        let count = Int(try reader.u32())
        strings.append(try reader.utf8(count))
    }
    guard reader.offset == bytes.count else {
        throw RoseFrameError.message("ROSE: trailing bytes")
    }
    return RoseFrame(width: width, height: height, flags: flags, ops: ops, strings: strings)
}

func decodeRoseFrame(_ base64: String) throws -> RoseFrame {
    guard let data = Data(base64Encoded: base64, options: []) else {
        throw RoseFrameError.message("ROSE: invalid embedded base64")
    }
    return try decodeRoseBytes([UInt8](data))
}
`;
}

function viewSwift(): string {
  return String.raw`import AppKit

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
`;
}

function mainSwift(opts: RoseShellOptions, frames: readonly EmbeddedFrame[]): string {
  const entries = frames.map((frame, index) =>
    `        RoseAdaptive(minWidth: ${num(frame.minWidth)}, width: ${num(frame.width)}, height: ${num(frame.height)}, label: ${swift(frame.label)}, base64: ${swift(frame.base64)})${index < frames.length - 1 ? ',' : ''}`).join('\n');
  return String.raw`import AppKit

let roseAppId = ${swift(opts.appId)}
let roseAppName = ${swift(opts.appName)}
let roseAppVersion = ${swift(opts.version)}
let roseInitialWidth: CGFloat = ${num(opts.viewport.width)}
let roseInitialHeight: CGFloat = ${num(opts.viewport.height)}

struct RoseAdaptive {
    let minWidth: Double
    let width: Double
    let height: Double
    let label: String
    let base64: String
}

final class RoseFrameCatalog {
    let entries: [RoseAdaptive]
    private var frames: [RoseFrame]

    init(entries: [RoseAdaptive]) {
        self.entries = entries
        do {
            self.frames = try entries.map { try decodeRoseFrame($0.base64) }
        } catch {
            fatalError("ROSE: embedded frame decode failed: \(error)")
        }
    }

    var count: Int { entries.count }

    func reload() throws {
        frames = try entries.map { try decodeRoseFrame($0.base64) }
    }

    func selectIndex(for windowWidth: Double) -> Int {
        var best = 0
        if entries.count > 1 {
            for index in 1..<entries.count where windowWidth >= entries[index].minWidth {
                best = index
            }
        }
        return best
    }

    func frame(at index: Int) -> RoseFrame {
        frames[min(max(0, index), frames.count - 1)]
    }

    func breakpoint(at index: Int) -> Double {
        entries[min(max(0, index), entries.count - 1)].minWidth
    }

    func lastIndex() -> Int { entries.count - 1 }
}

let roseAdaptiveFrames: [RoseAdaptive] = [
${entries}
]
let roseCatalog = RoseFrameCatalog(entries: roseAdaptiveFrames)

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var roseView: RoseView!

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Live relayout: start the engine (JavaScriptCore) when the bundle is
        // embedded; nil leaves the app on the embedded breakpoint frames.
        let engine = RoseEngine(bundle: roseEngineBundle)
        engine?.start(treesJSON: roseTreesJSON, themeJSON: roseThemeJSON)
        let first = roseCatalog.frame(at: roseCatalog.selectIndex(for: Double(roseInitialWidth)))
        let width = max(640, min(1440, CGFloat(first.width > 0 ? first.width : roseInitialWidth)))
        let height = max(400, min(900, CGFloat(first.height > 0 ? first.height : roseInitialHeight)))
        let content = NSRect(x: 0, y: 0, width: width, height: height)
        roseView = RoseView(frame: content, catalog: roseCatalog, initialWidth: Double(width), engine: engine)
        window = NSWindow(
            contentRect: content,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = roseAppName + " " + roseAppVersion
        window.minSize = NSSize(width: 640, height: 400)
        window.contentView = roseView
        window.delegate = self
        window.center()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(roseView)
        buildMenu()
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        roseView.updateBackingScale()
    }

    private func buildMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        let about = NSMenuItem(title: "About " + roseAppName, action: #selector(showAbout), keyEquivalent: "")
        about.target = self
        appMenu.addItem(about)
        appMenu.addItem(NSMenuItem.separator())
        let quit = NSMenuItem(title: "Quit " + roseAppName, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenu.addItem(quit)
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        let refresh = NSMenuItem(title: "Refresh Frame", action: #selector(refreshFrame), keyEquivalent: "r")
        refresh.target = self
        refresh.keyEquivalentModifierMask = [.command]
        viewMenu.addItem(refresh)
        let compact = NSMenuItem(title: "Compact Layout", action: #selector(compactLayout), keyEquivalent: "1")
        compact.target = self
        compact.keyEquivalentModifierMask = [.command]
        viewMenu.addItem(compact)
        let wide = NSMenuItem(title: "Wide Layout", action: #selector(wideLayout), keyEquivalent: "2")
        wide.target = self
        wide.keyEquivalentModifierMask = [.command]
        viewMenu.addItem(wide)
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)
        NSApp.mainMenu = mainMenu
    }

    @objc private func showAbout() {
        let alert = NSAlert()
        alert.messageText = roseAppName
        alert.informativeText = "Version " + roseAppVersion + "\n" + roseAppId + "\nROSE FRAME v1 / AppKit"
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    @objc private func refreshFrame() { roseView.refresh() }

    @objc private func compactLayout() {
        let index = min(1, roseCatalog.lastIndex())
        roseView.useFrame(at: index)
        roseView.selectFrame(forWidth: roseCatalog.breakpoint(at: index))
    }

    @objc private func wideLayout() {
        let index = roseCatalog.lastIndex()
        roseView.useFrame(at: index)
        roseView.selectFrame(forWidth: roseCatalog.breakpoint(at: index))
    }

    func windowDidResize(_ notification: Notification) {
        let content = window.contentRect(forFrameRect: window.frame)
        roseView.selectFrame(forWidth: Double(content.width))
        roseView.updateBackingScale()
    }

    func windowDidChangeBackingProperties(_ notification: Notification) {
        roseView.updateBackingScale()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let roseDelegate = AppDelegate()
NSApplication.shared.delegate = roseDelegate
NSApplication.shared.run()
`;
}

function infoPlist(opts: RoseShellOptions): string {
  return String.raw`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>RoseApp</string>
  <key>CFBundleIdentifier</key>
  <string>${xml(opts.appId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${xml(opts.appName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${xml(opts.version)}</string>
  <key>CFBundleVersion</key>
  <string>${xml(opts.version)}</string>
  <key>LSMinimumSystemVersion</key>
  <string>11.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
`;
}

function macWorkflow(): string {
  return String.raw`name: macos-shell
on: [push, pull_request, workflow_dispatch]

jobs:
  build-and-bundle:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
      - name: Swift version
        run: swift --version
      - name: Build release executable
        run: swift build -c release
      - name: Assemble .app bundle
        run: |
          set -euo pipefail
          APP="Rose.app"
          rm -rf "$APP" RoseApp-macOS.zip
          mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
          cp .build/release/RoseApp "$APP/Contents/MacOS/RoseApp"
          cp Info.plist "$APP/Contents/Info.plist"
          printf 'APPL????' > "$APP/Contents/PkgInfo"
          plutil -lint "$APP/Contents/Info.plist"
          codesign --force --deep --sign - "$APP"
          ditto -c -k --sequesterRsrc --keepParent "$APP" RoseApp-macOS.zip
      - uses: actions/upload-artifact@v4
        with:
          name: RoseApp-macOS
          path: RoseApp-macOS.zip
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const frames = embeddedFrames(opts);
  // Live relayout: when the CLI hands over the engine bundle plus the breakpoint trees and
  // theme …
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  const files: Record<string, string> = {
    'Package.swift': packageSwift(),
    'Sources/RoseApp/main.swift': mainSwift(opts, frames),
    'Sources/RoseApp/RoseFrame.swift': frameSwift(),
    'Sources/RoseApp/RoseView.swift': viewSwift(),
    'Info.plist': infoPlist(opts),
    '.github/workflows/mac.yml': macWorkflow(),
  };
  if (live) {
    files['Sources/RoseApp/RoseEngine.swift'] = engineSwift(
      opts.engineIife as string,
      JSON.stringify(opts.sceneTrees),
      JSON.stringify(opts.theme),
    );
  }
  return {
    files,
    entry: 'Sources/RoseApp/main.swift',
    capabilities: CAPABILITIES,
  };
}

/** A Swift raw string literal (#"..."#): no escaping at all. The delimiters
 *  are chosen so the payload cannot contain them (esbuild minified output has
 *  no "# sequences, and the JSON trees carry none either - verified by the
 *  assert in the runtime test). */
function swiftRawLiteral(value: string): string {
  let hashes = '#';
  while (value.includes(hashes + '"""')) hashes += '#';
  // Multiline raw literal: newlines stay literal, nothing is escaped.
  return hashes + '"""\n' + value + '\n"""' + hashes;
}

/** RoseEngine.swift: the engine bundle + scene JSON as Swift raw literals,
 *  plus the JavaScriptCore bridge that runs them. */
function engineSwift(bundle: string, trees: string, theme: string): string {
  const header = `import AppKit
import Foundation
import JavaScriptCore

// Generated by rosetack ui - the ROSE engine (the same TypeScript pipeline the
// web shell runs), bundled by esbuild, plus the scene trees and theme JSON.
// The app relayouts at the exact window width through JavaScriptCore.

let roseEngineBundle = ${swiftRawLiteral(bundle)}

let roseTreesJSON = ${swiftRawLiteral(trees)}

let roseThemeJSON = ${swiftRawLiteral(theme)}
`;
  return header + engineSwiftBody();
}

/** The JavaScriptCore bridge appended after the embedded bundle literals. */
function engineSwiftBody(): string {
  return String.raw`
import Foundation
import JavaScriptCore

/// Runs the ROSE engine (the same TypeScript pipeline the web shell runs)
/// inside JavaScriptCore, and hands back ROSE FRAME bytes for any width.
/// When the engine bundle is missing or fails, relayout returns nil and the
/// app falls back to the embedded breakpoint frames.
final class RoseEngine {
    private let context: JSContext
    private let initFn: JSValue
    private let relayoutFn: JSValue
    private let widthFn: JSValue
    private let heightFn: JSValue
    private let contentFn: JSValue

    init?(bundle: String) {
        context = JSContext()!
        context.exceptionHandler = { _, exception in
            NSLog("ROSE engine exception: \(exception?.toString() ?? "unknown")")
        }
        context.evaluateScript(bundle)
        guard
            let initFn = context.objectForKeyedSubscript("roseuiInit"),
            initFn.isObject,
            let relayoutFn = context.objectForKeyedSubscript("roseuiRelayout"),
            relayoutFn.isObject,
            let widthFn = context.objectForKeyedSubscript("roseuiFrameWidth"),
            let heightFn = context.objectForKeyedSubscript("roseuiFrameHeight"),
            let contentFn = context.objectForKeyedSubscript("roseuiContentHeight")
        else { return nil }
        self.initFn = initFn
        self.relayoutFn = relayoutFn
        self.widthFn = widthFn
        self.heightFn = heightFn
        self.contentFn = contentFn
    }

    func start(treesJSON: String, themeJSON: String) {
        // Native text measurement: the em-table fallback disagrees with
        // real font metrics by ~44% on this catalog. AppKit measures the
        // exact font the renderer draws with.
        let measure: @convention(block) (String, Double, Double) -> [String: Double] = {
            text, fontSize, fontWeight in
            let weight: NSFont.Weight = fontWeight >= 700 ? .bold
                : fontWeight >= 600 ? .semibold : fontWeight <= 300 ? .light : .regular
            let font = NSFont.systemFont(ofSize: fontSize, weight: weight)
            let attr = NSAttributedString(string: text, attributes: [.font: font])
            let size = attr.size()
            return ["width": Double(size.width), "height": Double(fontSize * 1.25)]
        }
        context.setObject(measure, forKeyedSubscript: "ROSE_MEASURE" as NSCopying & NSObject)
        initFn.call(withArguments: [treesJSON, themeJSON])
    }

    /// ROSE FRAME bytes for this width, nil when the engine declined.
    func relayout(width: Double, height: Double) -> [UInt8]? {
        let value = relayoutFn.call(withArguments: [width, height])
        guard let array = value?.toArray() as? [Int] else { return nil }
        if array.isEmpty { return nil }
        return array.map { UInt8(max(0, min(255, $0))) }
    }

    /// Interaction state, mirroring the web shell's facade. Each call writes
    /// one style in the live scene; the next relayout repaints it.
    @discardableResult
    func toggle(_ action: String) -> Double? {
        let fn = context.objectForKeyedSubscript("roseuiToggle")
        if fn == nil || !fn!.isObject { return nil }
        let result = fn!.call(withArguments: [action])
        if result == nil { return nil }
        return result!.toNumber().map { $0.doubleValue }
    }

    func select(_ action: String, _ index: Double) {
        let fn = context.objectForKeyedSubscript("roseuiSelect")
        if fn == nil || !fn!.isObject { return }
        fn!.call(withArguments: [action, index])
    }

    func setValue(_ action: String, _ ratio: Double) {
        let fn = context.objectForKeyedSubscript("roseuiSetValue")
        if fn == nil || !fn!.isObject { return }
        fn!.call(withArguments: [action, ratio])
    }

    func setPressed(_ action: String?) {
        let fn = context.objectForKeyedSubscript("roseuiSetPressed")
        if fn == nil || !fn!.isObject { return }
        if let value = action {
            fn!.call(withArguments: [value])
        } else {
            fn!.call(withArguments: [NSNull()])
        }
    }

    /// The engine re-resolves the point on every relayout, so a scroll keeps
    /// the hover on whatever is actually under the cursor.
    func setPointer(_ x: Double?, _ y: Double?) {
        let fn = context.objectForKeyedSubscript("roseuiSetPointer")
        if fn == nil || !fn!.isObject { return }
        if let px = x, let py = y {
            fn!.call(withArguments: [px, py])
        } else {
            fn!.call(withArguments: [NSNull(), NSNull()])
        }
    }

    /// The action id the pointer resolves to, or nil when it rests on nothing.
    func hoveredAction() -> String? {
        let fn = context.objectForKeyedSubscript("roseuiHoveredAction")
        if fn == nil || !fn!.isObject { return nil }
        return fn!.call(withArguments: [])?.toString()
    }

    func setFocus(_ action: String?) {
        let fn = context.objectForKeyedSubscript("roseuiSetFocus")
        if fn == nil || !fn!.isObject { return }
        if let value = action {
            fn!.call(withArguments: [value])
        } else {
            fn!.call(withArguments: [NSNull()])
        }
    }

    /// Advance the keyboard cursor (Tab / Shift+Tab) and return the action id
    /// it landed on. Wrapping stays opt-in: a Tab that silently jumps from the
    /// last control to the first is how users lose their place.
    @discardableResult
    func focusNext(_ backwards: Bool, _ wrap: Bool) -> String? {
        let fn = context.objectForKeyedSubscript("roseuiFocusNext")
        if fn == nil || !fn!.isObject { return nil }
        let result = fn!.call(withArguments: [backwards, wrap])
        return result?.toString()
    }

    /// The action id carrying the keyboard cursor, or nil when nothing holds it.
    func focusedAction() -> String? {
        let fn = context.objectForKeyedSubscript("roseuiFocusedAction")
        if fn == nil || !fn!.isObject { return nil }
        return fn!.call(withArguments: [])?.toString()
    }

    /// Scene index of the node carrying this action id, or -1. A keyboard
    /// activation has no pointer position to hit-test.
    func nodeIndex(_ action: String) -> Int {
        let fn = context.objectForKeyedSubscript("roseuiNodeIndex")
        if fn == nil || !fn!.isObject { return -1 }
        return Int(fn!.call(withArguments: [action])?.toDouble() ?? -1)
    }

    /// Deepest visible interactive node containing the logical point.
    /// kind is the scene's widget kind (17 = Input), so the view can route
    /// a hit to the right interaction without hardcoding action names.
    func hitTest(_ x: Double, _ y: Double) -> (action: String, kind: Double, x: Double, y: Double, w: Double, h: Double, tabsAction: String?, tabsCount: Double?, tabsIndex: Double?)? {
        let fn = context.objectForKeyedSubscript("roseuiHitTest")
        if fn == nil || !fn!.isObject { return nil }
        let obj = fn!.call(withArguments: [x, y])
        if obj == nil || !obj!.isObject { return nil }
        let action = obj!.objectForKeyedSubscript("action")
        let kind = obj!.objectForKeyedSubscript("kind")
        let hx = obj!.objectForKeyedSubscript("x")
        let hy = obj!.objectForKeyedSubscript("y")
        let hw = obj!.objectForKeyedSubscript("w")
        let hh = obj!.objectForKeyedSubscript("h")
        if action == nil || kind == nil || hx == nil || hy == nil || hw == nil || hh == nil { return nil }
        let actionText = action!.toString()
        if actionText == nil { return nil }
        // A Tabs band is a child button: select() needs the PARENT Tabs action.
        let tabs = obj!.objectForKeyedSubscript("tabsAction")
        let tabsText = tabs == nil ? nil : tabs!.toString()
        let count = obj!.objectForKeyedSubscript("tabsCount")
        let tabsCount = count == nil ? nil : count!.toDouble()
        let index = obj!.objectForKeyedSubscript("tabsIndex")
        let tabsIndex = index == nil ? nil : index!.toDouble()
        return (actionText!, kind!.toDouble(), hx!.toDouble(), hy!.toDouble(), hw!.toDouble(), hh!.toDouble(), tabsText, tabsCount, tabsIndex)
    }

    /// Replace an Input's text by action id (the engine re-measures it).
    func setText(_ action: String, _ text: String) {
        let fn = context.objectForKeyedSubscript("roseuiSetText")
        if fn == nil || !fn!.isObject { return }
        fn!.call(withArguments: [action, text])
    }

    /// Scroll the live document to this offset (clamped by the engine).
    func setScroll(_ offset: Double) {
        let fn = context.objectForKeyedSubscript("roseuiSetScroll")
        if fn == nil || !fn!.isObject { return }
        fn!.call(withArguments: [offset])
    }

    /// The clamped offset the engine actually rendered at.
    func currentScrollY() -> Double {
        let fn = context.objectForKeyedSubscript("roseuiCurrentScrollY")
        if fn == nil || !fn!.isObject { return 0 }
        return fn!.call(withArguments: [])?.toNumber().map { $0.doubleValue } ?? 0
    }

    /// The authored text of the node with this action id (for the local
    /// mirror the view keeps while typing). Empty when the node is absent.
    func fieldText(_ action: String) -> String {
        let fn = context.objectForKeyedSubscript("roseuiNodeText")
        if fn == nil || !fn!.isObject { return "" }
        let result = fn!.call(withArguments: [action])
        return result?.toString() ?? ""
    }

    /// Layout box of the node with this action id, in logical px, or nil.
    func nodeRect(_ action: String) -> NSRect? {
        let fn = context.objectForKeyedSubscript("roseuiNodeRect")
        if fn == nil || !fn!.isObject { return nil }
        let obj = fn!.call(withArguments: [action])
        if obj == nil || !obj!.isObject { return nil }
        let x = obj!.objectForKeyedSubscript("x")
        let y = obj!.objectForKeyedSubscript("y")
        let w = obj!.objectForKeyedSubscript("w")
        let h = obj!.objectForKeyedSubscript("h")
        if x == nil || y == nil || w == nil || h == nil { return nil }
        return NSRect(x: x!.toDouble(), y: y!.toDouble(), width: w!.toDouble(), height: h!.toDouble())
    }

    var frameWidth: Double { widthFn.call(withArguments: [])?.toDouble() ?? 0 }
    var frameHeight: Double { heightFn.call(withArguments: [])?.toDouble() ?? 0 }
    var contentHeight: Double { contentFn.call(withArguments: [])?.toDouble() ?? 0 }
}
`;
}
