package dev.rosetack.showcase

import android.content.Context
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.view.MotionEvent
import android.view.View
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * The single View that paints the decoded ROSE FRAME v1 on a Canvas.
 * Every opcode is handled; logical frame coordinates are scaled by DENSITY.
 * Wire colors are already packed 0xAARRGGBB, which is android.graphics.Color.
 *
 * Live relayout: the engine host relayouts at the exact view size and this
 * view paints the frame it last decoded (see acceptFrame). The bridge is
 * ASYNC: WebView JavaScript runs on the main thread via handlers, so engine
 * results arrive in evaluateJavascript callbacks a few frames later.
 */
class RoseTackView(context: Context) : View(context) {
    companion object {
        const val VIEWPORT_W = 1280.0f
        const val VIEWPORT_H = 2200.0f
        // Filled at view construction from the device's real metrics; the
        // baked value is only the fallback before the view exists.
        var DENSITY = 2.0f
            private set
    }

    /** Invoked with the originating scene node when a hit-testable op is tapped. */
    var onAction: ((Long) -> Unit)? = null


    // Live relayout: the engine host, set by MainActivity when the engine
    // bundle is embedded. Null keeps the embedded fixed-viewport frame.
    var engine: RoseEngineHost? = null

    /** Invoked on the UI thread after a live frame was decoded and can paint. */
    var onFrameDecoded: (() -> Unit)? = null

    // Live touch state: the slider being dragged and the DOWN point.
    private var draggingSlider: String? = null
    // The action id a tap would commit on UP (null once movement passes the
    // slop, so a swipe never toggles the control it started on).
    private var pendingTapAction: String? = null
    // The parent Tabs action when the tap landed on a tab band, plus the
    // logical x the band index is computed from.
    private var pendingTabsAction: String? = null
    private var pendingTabsCount: Int = 3
    private var pendingTabsIndex: Int = -1
    private var pendingTapX: Float = 0f
    // Scroll gesture state: finger travel accumulates into document offsets.
    private var lastY: Float = 0f
    private var scrollAccum: Float = 0f
    private var scrollOffset: Float = 0f
    // Document scroll bounds, refreshed from the engine after each frame:
    // gestures clamp against this LOCALLY (no per-gesture async syncs, which
    // the WebView's serialized JS queue lands mid-next-gesture).
    private var maxScroll: Int = Int.MAX_VALUE
    // True while a relayout answer is in flight: the WebView serializes JS
    // calls, and flooding it with per-MOVE relayouts saturates the queue
    // (scroll stalls after ~8 fast swipes). The NEXT absolute offset is
    // sent as soon as the current one lands, so no motion is lost.
    private var relayoutInFlight: Boolean = false
    // A relayoutLive was skipped while one was in flight; the callback
    // re-fires it so the latest state always paints.
    private var relayoutPending: Boolean = false
    // The engine's last reported scroll offset (read inside contentBounds).
    var currentEngineScrollY: Int = 0
    // Gesture completion tracking: the DOWN hitTest is async, so a quick
    // tap's UP usually arrives before the hit. Both sides call
    // commitPendingTap; whichever sees both the hit and the UP commits.
    private var upSeen: Boolean = false
    private var upX: Float = 0f
    private var upY: Float = 0f
    // Bumped on every DOWN; async callbacks capture it and only touch the
    // tap state if their gesture is still the current one.
    private var gestureGen: Int = 0

    /** Commit the armed tap when the gesture stayed within the slop. */
    private fun commitPendingTap(eventX: Float, eventY: Float) {
        val tap = pendingTapAction ?: return
        if (!upSeen) return
        if (Math.abs(eventY - downY) >= 24f) return
        pendingTapAction = null
        val tabs = pendingTabsAction
        val tabCount = pendingTabsCount
        val tabIndex = pendingTabsIndex
        val tapX = pendingTapX
        pendingTabsAction = null
        pendingTabsIndex = -1
        upSeen = false
        if (tabs != null) {
            // A tab band is a child button: select() needs the PARENT Tabs.
            val host = engine
            if (host != null) {
                if (tabIndex >= 0) {
                    host.select(tabs, tabIndex) { relayoutLive() }
                } else {
                    host.nodeRect(tabs) { rect ->
                        val base = rect ?: RoseRect(0f, 0f, 0f, 0f)
                        val band = if (base.w > 0f) base.w / tabCount else 0f
                        val idx = if (band > 0f) ((tapX - base.x) / band).toInt().coerceIn(0, tabCount - 1) else 0
                        host.select(tabs, idx) { relayoutLive() }
                    }
                }
            }
        } else {
            val host = engine
            if (host != null) {
                host.toggle(tap) { relayoutLive() }
            } else {
                relayoutLive()
            }
        }
        val node = hitTest(eventX, eventY)
        activeNode = node
        if (node != null) {
            onAction?.invoke(node)
        }
    }
    private var downX = 0f
    private var downY = 0f
    private var frame: RoseFrame = RoseTackFrame.embedded
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG)
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val box = RectF()
    private var clipDepth = 0
    private var activeNode: Long? = null

    init {
        // BlurMaskFilter only renders on a software layer.
        setLayerType(LAYER_TYPE_SOFTWARE, null)
        // The baked density is a build-time guess; the REAL device density
        // decides the logical-pixel math. A hardcoded 2.0 mislaid out on
        // 440dpi screens (768-logical frame squeezed onto 1080px).
        RoseTackView.Companion.DENSITY = resources.displayMetrics.density
    }


    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (engine != null && w > 0 && h > 0) {
            relayoutLive()
        }
    }

    /** Decode a ROSE FRAME v1 payload handed back by the engine and repaint. */
    fun acceptFrame(bytes: ByteArray) {
        val decoded = try {
            RoseTackFrame.decode(bytes)
        } catch (e: FrameFormatException) {
            null
        }
        if (decoded != null) {
            frame = decoded
            invalidate()
            onFrameDecoded?.invoke()
        }
    }

    /** Ask the engine for a frame at the exact view size; the result is async.
     *  The engine lays out in LOGICAL px (the paint path scales by DENSITY),
     *  so the pixel size is divided by DENSITY on the way in. */
    fun relayoutLive() {
        val host = engine ?: return
        val pxW = if (width > 0) width else (VIEWPORT_W * DENSITY).toInt()
        val pxH = if (height > 0) height else (VIEWPORT_H * DENSITY).toInt()
        // A state write may finish while a frame is already in flight; queue
        // one more frame instead of dropping the newer state.
        if (relayoutInFlight) { relayoutPending = true; return }
        relayoutInFlight = true
        host.relayout((pxW / DENSITY).toInt(), (pxH / DENSITY).toInt()) { bytes ->
            relayoutInFlight = false
            acceptFrame(bytes)
            host.contentBounds { content, viewport ->
                if (content > viewport) maxScroll = content - viewport
            }
            if (relayoutPending) {
                relayoutPending = false
                relayoutLive()
            }
        }
    }

    /** Scroll the live document; a passthrough to the engine, then relayout. */
    fun setScroll(offset: Float) {
        val host = engine
        if (host != null) {
            host.setScroll(offset.toInt()) { relayoutLive() }
        } else {
            relayoutLive()
        }
    }
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        // Live mode fills the window; the engine relayouts at the exact
        // pixel size. Static mode keeps the fixed authored viewport.
        if (engine != null) {
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        } else {
            val pw = (VIEWPORT_W * DENSITY).toInt()
            val ph = (VIEWPORT_H * DENSITY).toInt()
            setMeasuredDimension(
                resolveSize(pw, widthMeasureSpec),
                resolveSize(ph, heightMeasureSpec)
            )
        }
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        canvas.drawColor(if ((frame.flags and 2) != 0) Color.rgb(17, 19, 24) else Color.WHITE)
        canvas.save()
        canvas.scale(DENSITY, DENSITY)
        clipDepth = 0
        for (op in frame.ops) {
            drawOp(canvas, op)
        }
        while (clipDepth > 0) {
            canvas.restore()
            clipDepth--
        }
        val node = activeNode
        if (node != null) {
            stroke.style = Paint.Style.STROKE
            stroke.color = Color.argb(190, 33, 150, 243)
            stroke.strokeWidth = 2f / DENSITY
            for (op in frame.ops) {
                if (op.node == node && op.w > 0f && op.h > 0f && isHittable(op.opcode)) {
                    box.set(op.x, op.y, op.x + op.w, op.y + op.h)
                    canvas.drawRect(box, stroke)
                }
            }
        }
        canvas.restore()
    }

    private fun drawOp(canvas: Canvas, op: FrameOp) {
        box.set(op.x, op.y, op.x + op.w, op.y + op.h)
        when (op.opcode) {
            RoseTackFrame.OP_RECT -> {
                fill.style = Paint.Style.FILL
                fill.shader = null
                fill.color = op.color
                canvas.drawRect(box, fill)
            }
            RoseTackFrame.OP_ROUNDED_RECT -> {
                fill.style = Paint.Style.FILL
                fill.shader = null
                fill.color = op.color
                canvas.drawRoundRect(box, op.param0, op.param0, fill)
            }
            RoseTackFrame.OP_TEXT -> {
                val size = op.param0
                textPaint.style = Paint.Style.FILL
                textPaint.color = op.color
                textPaint.textSize = size
                textPaint.typeface = if (op.param1 >= 600f) {
                    Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
                } else {
                    Typeface.DEFAULT
                }
                // Frozen baseline: y + (h + fontSize * 0.72) / 2
                val baseline = op.y + (op.h + size * 0.72f) / 2f
                canvas.drawText(op.text, op.x, baseline, textPaint)
            }
            RoseTackFrame.OP_CIRCLE -> {
                fill.style = Paint.Style.FILL
                fill.shader = null
                fill.color = op.color
                val radius = min(op.w, op.h) / 2f
                canvas.drawCircle(op.x + op.w / 2f, op.y + op.h / 2f, radius, fill)
            }
            RoseTackFrame.OP_LINE -> {
                // For Line, w/h are the absolute end point.
                stroke.style = Paint.Style.STROKE
                stroke.color = op.color
                stroke.strokeWidth = op.param0
                canvas.drawLine(op.x, op.y, op.w, op.h, stroke)
            }
            RoseTackFrame.OP_IMAGE -> {
                // Image op: the wire ships only a source identifier, so paint
                // a boxed cross marker with the identifier as a caption.
                fill.style = Paint.Style.FILL
                fill.shader = null
                fill.color = Color.argb(255, 232, 232, 232)
                canvas.drawRect(box, fill)
                stroke.style = Paint.Style.STROKE
                stroke.color = Color.argb(255, 176, 176, 176)
                stroke.strokeWidth = 1f
                canvas.drawRect(box, stroke)
                canvas.drawLine(op.x, op.y, op.x + op.w, op.y + op.h, stroke)
                canvas.drawLine(op.x + op.w, op.y, op.x, op.y + op.h, stroke)
                if (op.text.isNotEmpty()) {
                    textPaint.textSize = min(12f, op.h / 4f)
                    textPaint.color = Color.argb(255, 96, 96, 96)
                    canvas.drawText(op.text, op.x + 4f, op.y + op.h / 2f, textPaint)
                }
            }
            RoseTackFrame.OP_SHADOW -> {
                val blur = op.param0
                shadowPaint.style = Paint.Style.FILL
                shadowPaint.color = op.color
                shadowPaint.maskFilter = if (blur > 0f) {
                    BlurMaskFilter(blur, BlurMaskFilter.Blur.NORMAL)
                } else {
                    null
                }
                box.set(op.x, op.y + op.param1, op.x + op.w, op.y + op.h + op.param1)
                canvas.drawRect(box, shadowPaint)
                shadowPaint.maskFilter = null
            }
            RoseTackFrame.OP_GRADIENT -> {
                // param0 is the angle in degrees; 0.0174532925 is pi / 180.
                val angle = op.param0 * 0.0174532925f
                val cx = op.x + op.w / 2f
                val cy = op.y + op.h / 2f
                val half = max(op.w, op.h) / 2f
                val dx = cos(angle) * half
                val dy = sin(angle) * half
                fill.style = Paint.Style.FILL
                // param1Bits are the raw u32 bits of the end 0xAARRGGBB color.
                fill.shader = LinearGradient(
                    cx - dx, cy - dy, cx + dx, cy + dy,
                    op.color, op.param1Bits, Shader.TileMode.CLAMP
                )
                canvas.drawRect(box, fill)
                fill.shader = null
            }
            RoseTackFrame.OP_CLIP -> {
                canvas.save()
                canvas.clipRect(op.x, op.y, op.x + op.w, op.y + op.h)
                clipDepth++
            }
            RoseTackFrame.OP_RESTORE -> {
                if (clipDepth > 0) {
                    canvas.restore()
                    clipDepth--
                }
            }
            RoseTackFrame.OP_BORDER -> {
                stroke.style = Paint.Style.STROKE
                stroke.color = op.color
                stroke.strokeWidth = op.param1
                canvas.drawRoundRect(box, op.param0, op.param0, stroke)
            }
            RoseTackFrame.OP_NATIVE -> {
                // EXTENSION POINT: a host AndroidView (WebView, MapView, ...)
                // attaches at this rect. Until one registers, frame the slot.
                stroke.style = Paint.Style.STROKE
                stroke.color = 0xFF888888.toInt()
                stroke.strokeWidth = 1f
                canvas.drawRect(box, stroke)
            }
        }
    }

    private fun isHittable(opcode: Int): Boolean = when (opcode) {
        RoseTackFrame.OP_RECT,
        RoseTackFrame.OP_ROUNDED_RECT,
        RoseTackFrame.OP_TEXT,
        RoseTackFrame.OP_CIRCLE,
        RoseTackFrame.OP_IMAGE,
        RoseTackFrame.OP_GRADIENT,
        RoseTackFrame.OP_BORDER,
        RoseTackFrame.OP_NATIVE -> true
        else -> false
    }

    private fun hitTest(x: Float, y: Float): Long? {
        for (i in frame.ops.indices.reversed()) {
            val op = frame.ops[i]
            if (!isHittable(op.opcode)) continue
            if (x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h) {
                return op.node
            }
        }
        return null
    }

    // MARK: live interaction - tap = switch flip / tab select, drag = slider,
    // press = tint. The bridge is ASYNC: every engine answer arrives in an
    // evaluateJavascript callback on the UI thread, a few frames later.
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x / DENSITY
                downY = event.y / DENSITY
                lastY = downY
                scrollAccum = 0f
                upSeen = false
                pendingTapAction = null
                pendingTabsAction = null
                pendingTabsIndex = -1
                gestureGen++
                val gen = gestureGen
                activeNode = hitTest(downX, downY)
                val host = engine
                if (host == null) {
                    invalidate()
                    return true
                }
                // Tap semantics are decided on UP (a swipe starting on a
                // control must scroll, not toggle it first). DOWN only arms
                // the slider drag and shows the pressed tint. The hitTest
                // answer is ASYNC — a quick tap's UP usually arrives first —
                // so the UP state is captured and the tap commits inside
                // this callback when both pieces are present.
                host.hitTest(downX, downY) { hit ->
                    if (hit == null) return@hitTest
                    if (gen != gestureGen) return@hitTest
                    val action = hit.action
                    pendingTapAction = action
                    pendingTabsAction = hit.tabsAction
                    pendingTabsCount = hit.tabsCount.toInt().coerceAtLeast(1)
                    pendingTabsIndex = hit.tabsIndex
                    pendingTapX = downX
                    // W.Slider = 19; the action id is authored text, not a type tag.
                    if (hit.kind.toInt() == 19) {
                        draggingSlider = action
                        host.nodeRect(action) { rect ->
                            if (rect != null && rect.w > 0f) {
                                val ratio = ((downX - rect.x) / rect.w).coerceIn(0f, 1f)
                                host.setValue(action, ratio) {
                                    host.setPressed(action) { relayoutLive() }
                                }
                            } else {
                                host.setPressed(action) { relayoutLive() }
                            }
                        }
                        return@hitTest
                    }
                    host.setPressed(action) { relayoutLive() }
                    // The gesture may have already ended: commit now.
                    if (upSeen) commitPendingTap(upX, upY)
                }
            }
            MotionEvent.ACTION_MOVE -> {
                // MotionEvent objects are recycled: capture the point before
                // any asynchronous bridge call.
                val mx = event.x / DENSITY
                val my = event.y / DENSITY
                val action = draggingSlider
                val host = engine
                if (action != null && host != null) {
                    host.nodeRect(action) { rect ->
                        if (rect != null && rect.w > 0f) {
                            val ratio = ((mx - rect.x) / rect.w).coerceIn(0f, 1f)
                            host.setValue(action, ratio) { relayoutLive() }
                        }
                    }
                } else if (host != null) {
                    // A tab drag keeps selecting the band under the finger
                    // (same semantics as the web pointerdown path).
                    val tabAction = pendingTabsAction
                    val tabDrag = draggingSlider == null && tabAction != null
                    if (tabDrag) {
                        // Ask the engine which real band the finger is over;
                        // widths/padding/gap make parent-width math wrong.
                        host.hitTest(mx, my) { hit ->
                            if (hit != null && hit.tabsAction == tabAction && hit.tabsIndex >= 0) {
                                host.select(tabAction, hit.tabsIndex)
                                relayoutLive()
                            }
                        }
                    } else {
                        // Scroll: finger travel translates 1:1 into a document
                        // offset; upward movement reads the content further
                        // down. Movement past the slop cancels the pending tap.
                        scrollAccum += lastY - my
                        lastY = my
                        if (Math.abs(scrollAccum) >= 8f) {
                            pendingTapAction = null
                            host.setPressed(null)
                            host.setScroll((scrollOffset + scrollAccum).toInt())
                            scrollOffset += scrollAccum
                            scrollAccum = 0f
                            relayoutLive()
                        }
                    }
                    // Scroll: finger travel translates 1:1 into a document
                    // offset; upward movement reads the content further down.
                    // Movement past the slop cancels the pending tap.
                    val my = event.y / DENSITY
                    scrollAccum += lastY - my
                    lastY = my
                    if (Math.abs(scrollAccum) >= 8f) {
                        // Accumulate during the gesture; the WebView JS
                        // queue drops per-MOVE calls under fast flings, so
                        // the engine gets ONE absolute offset on UP.
                        pendingTapAction = null
                        host.setPressed(null)
                        scrollOffset = (scrollOffset + scrollAccum)
                            .coerceIn(0f, maxScroll.toFloat())
                        scrollAccum = 0f
                    }
                }
            }
            MotionEvent.ACTION_UP -> {
                draggingSlider = null
                engine?.setPressed(null)
                scrollAccum = 0f
                engine?.setScroll(scrollOffset.toInt())
                relayoutLive()
                upSeen = true
                upX = event.x / DENSITY
                upY = event.y / DENSITY
                // The DOWN hitTest answer may not have landed yet; commit
                // here only if it has (the callback retries otherwise).
                commitPendingTap(upX, upY)
                performClick()
                invalidate()
            }
        }
        return true
    }

    override fun performClick(): Boolean {
        super.performClick()
        return true
    }
}
