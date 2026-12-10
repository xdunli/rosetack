/**
 * roseui platform shell emitter: Android (Gradle + Kotlin).
 *
 * The emitted project has no widgets and no XML layouts: UI is one custom View
 * that decodes the embedded ROSE FRAME v1 bytes and paints every opcode on an
 * android.graphics.Canvas. Comments in the generated sources name the wire as
 * "ROSE FRAME v1" so the framework name never drifts into generated code.
 *
 * When the CLI hands over the engine bundle plus the breakpoint trees and
 * theme, the shell is LIVE: RoseEngineHost.kt runs the same ROSE engine the
 * web and macOS shells run inside a headless WebView, and RoseTackView paints
 * the frames it hands back at the exact view size. Without them the emitted
 * project is byte-identical to the static embedded-frame shell.
 *
 * Everything below is pure string generation. The wire constants (magic,
 * version, header/op sizes, NO_STRING and the opcode table) are taken from the
 * frozen ../contract.js at generation time, so a decoder can never disagree
 * with the encoder. String templates are written with String.raw so that
 * generated Kotlin/Swift/Gradle/Swift-UIKit source keeps its own backslashes;
 * no `${` sequence appears in the static text (Kotlin uses `+` concatenation).
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';
import {
  NO_STRING, OP, ROSE_HEADER_BYTES, ROSE_MAGIC, ROSE_OP_BYTES, ROSE_WIRE_VERSION,
} from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'rose-frame-v1-decoder',
  'android-canvas-painter',
  'all-11-opcodes',
  'density-scaling',
  'hit-testing-action-ids',
  'base64-embedded-frame',
  'gradle-unsigned-release-apk',
  'github-actions-ci',
  'live-relayout-webview-engine',
];

const xmlEsc = (s: string): string => s
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

/** Escape a JS value for a Kotlin/Swift/Gradle double-quoted string literal. */
const esc = (s: string): string => s
  .replace(/\\/g, '\\\\')
  .replace(/"/g, '\\"')
  .replace(/\n/g, '\\n')
  .replace(/\r/g, '\\r')
  .replace(/\t/g, '\\t');

/** Kotlin and Gradle Kotlin DSL also interpolate `$`, so escape it too. */
const escKt = (s: string): string => esc(s).replace(/\$/g, '\\$');

const hex32 = (n: number): string =>
  '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');

/** Deterministic, valid Java/Kotlin package derived from an arbitrary appId. */
const pkgName = (appId: string): string => {
  const segs = appId
    .split(/[^A-Za-z0-9]+/)
    .filter((x) => x.length > 0)
    .map((x) => (/^[0-9]/.test(x) ? '_' + x : x).toLowerCase());
  return segs.length > 0 ? segs.join('.') : 'roseui.app';
};

/** A stable integer versionCode from a dotted version string. */
const versionCode = (v: string): number => {
  const nums = v.split(/[^0-9]+/).filter((x) => x.length > 0).slice(0, 3).map(Number);
  const a = nums[0] ?? 0;
  const b = nums[1] ?? 0;
  const c = nums[2] ?? 0;
  return Math.max(1, Math.min(2_100_000_000, a * 10_000 + b * 100 + c));
};

/** A float literal with a decimal point, so Kotlin `f` and Swift `CGFloat` agree. */
const fnum = (n: number): string => {
  if (!Number.isFinite(n)) return '0.0';
  const s = String(n);
  return /[.eE]/.test(s) ? s : s + '.0';
};

/* Live-relayout view fragments. The static branches reproduce today's
 * non-live output byte-for-byte; the live ones add the engine bridge paths. */

const STATIC_MEASURE_BODY = String.raw`
        val pw = (VIEWPORT_W * DENSITY).toInt()
        val ph = (VIEWPORT_H * DENSITY).toInt()
        setMeasuredDimension(
            resolveSize(pw, widthMeasureSpec),
            resolveSize(ph, heightMeasureSpec)
        )`;

const LIVE_MEASURE_BODY = String.raw`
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
        }`;

const LIVE_VIEW_DOC = String.raw`
 *
 * Live relayout: the engine host relayouts at the exact view size and this
 * view paints the frame it last decoded (see acceptFrame). The bridge is
 * ASYNC: WebView JavaScript runs on the main thread via handlers, so engine
 * results arrive in evaluateJavascript callbacks a few frames later.`;

const LIVE_VIEW_FIELDS = String.raw`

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
    private var downY = 0f`;

const LIVE_VIEW_API = String.raw`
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
`;

const STATIC_TOUCH = String.raw`    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_UP) {
            val node = hitTest(event.x / DENSITY, event.y / DENSITY)
            activeNode = node
            if (node != null) {
                onAction?.invoke(node)
            }
            performClick()
            invalidate()
        }
        return true
    }`;

const LIVE_TOUCH = String.raw`    // MARK: live interaction - tap = switch flip / tab select, drag = slider,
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
    }`;


export function emitShell(opts: RoseShellOptions): RoseShell {
  const b64 = Buffer.from(opts.frame).toString('base64');
  const pkg = pkgName(opts.appId);
  const pkgPath = pkg.split('.').join('/');
  const appId = escKt(opts.appId);
  const appName = opts.appName;
  const appNameKt = escKt(appName);
  const version = opts.version;
  const versionKt = escKt(version);
  const w = fnum(opts.viewport.width);
  const h = fnum(opts.viewport.height);
  const density = fnum(opts.viewport.density);
  const magic = hex32(ROSE_MAGIC);
  const wireVersion = ROSE_WIRE_VERSION;
  const headerBytes = ROSE_HEADER_BYTES;
  const opBytes = ROSE_OP_BYTES;
  const noString = hex32(NO_STRING);

  const entry = `app/src/main/java/${pkgPath}/MainActivity.kt`;

  const files: Record<string, string> = {};

  files['settings.gradle.kts'] = String.raw`pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "${escKt(appName)}"
include(":app")
`;

  files['build.gradle.kts'] = String.raw`plugins {
    id("com.android.application") version "8.5.2" apply false
    id("org.jetbrains.kotlin.android") version "1.9.24" apply false
}
`;

  files['app/build.gradle.kts'] = String.raw`plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "${pkg}"
    compileSdk = 35

    defaultConfig {
        applicationId = "${appId}"
        minSdk = 24
        targetSdk = 35
        versionCode = ${versionCode(version)}
        versionName = "${versionKt}"
    }

    buildTypes {
        release {
            // No signingConfig: assembleRelease emits an unsigned APK.
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}
`;

  files['app/src/main/AndroidManifest.xml'] = String.raw`<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application
        android:allowBackup="true"
        android:label="${xmlEsc(appName)}"
        android:supportsRtl="true"
        android:theme="@android:style/Theme.Material.Light.NoActionBar">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

  // Live relayout: when the CLI hands over the engine bundle plus the breakpoint trees and
  // theme …
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;

  files[entry] = String.raw`package ${pkg}

import android.app.Activity
import android.os.Bundle
import android.widget.Toast

/** The appcompat-free Activity that installs RoseTackView as its content view. */
class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = "${appNameKt}"
        val view = RoseTackView(this)
        view.onAction = { node ->
            Toast.makeText(
                this@MainActivity,
                "${appNameKt} action node " + node,
                Toast.LENGTH_SHORT
            ).show()
        }
        setContentView(view)
    }
}
`;

  // Live MainActivity: the engine host runs the ROSE engine in a headless
  // WebView; every relayout feeds the decoded frame back to the view.
  if (live) {
    files[entry] = String.raw`package ${pkg}

import android.app.Activity
import android.os.Bundle

/** Live shell: the Activity starts the engine host and wires the view to it. */
class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = "${appNameKt}"
        val host = RoseEngineHost(this)
        val view = RoseTackView(this)
        view.engine = host
        view.onAction = { node ->
            android.widget.Toast.makeText(
                this@MainActivity,
                "${appNameKt} action node " + node,
                android.widget.Toast.LENGTH_SHORT
            ).show()
        }
        setContentView(view)
        host.start()
    }
}
`;
  }


  files[`app/src/main/java/${pkgPath}/RoseTackFrame.kt`] = String.raw`package ${pkg}

import android.util.Base64
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** One 40-byte ROSE FRAME v1 op record. */
data class FrameOp(
    val opcode: Int,
    val flags: Int,
    val node: Long,
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float,
    val color: Int,
    val param0: Float,
    val param1: Float,
    val param1Bits: Int,
    val textIndex: Long,
    val text: String
)

/** Fully decoded ROSE FRAME v1: header, op stream and UTF-8 string table. */
data class RoseFrame(
    val width: Float,
    val height: Float,
    val flags: Int,
    val ops: List<FrameOp>,
    val strings: List<String>
)

class FrameFormatException(message: String) : IllegalArgumentException(message)

/** ByteBuffer LITTLE_ENDIAN decoder for the frozen ROSE FRAME v1 wire layout. */
object RoseTackFrame {
    const val MAGIC = ${magic}
    const val VERSION = ${wireVersion}
    const val HEADER_BYTES = ${headerBytes}
    const val OP_BYTES = ${opBytes}
    const val NO_STRING = ${noString}L

    const val OP_RECT = ${OP.Rect}
    const val OP_ROUNDED_RECT = ${OP.RoundedRect}
    const val OP_TEXT = ${OP.Text}
    const val OP_CIRCLE = ${OP.Circle}
    const val OP_LINE = ${OP.Line}
    const val OP_IMAGE = ${OP.Image}
    const val OP_SHADOW = ${OP.Shadow}
    const val OP_GRADIENT = ${OP.Gradient}
    const val OP_CLIP = ${OP.Clip}
    const val OP_RESTORE = ${OP.Restore}
    const val OP_BORDER = ${OP.Border}
    const val OP_NATIVE = ${OP.Native}

    private const val FRAME_BASE64 = "${b64}"

    /** The first frame shipped with the app, decoded once on first use. */
    val embedded: RoseFrame by lazy { decode(Base64.decode(FRAME_BASE64, Base64.DEFAULT)) }

    fun decode(bytes: ByteArray): RoseFrame {
        if (bytes.size < HEADER_BYTES) {
            throw FrameFormatException("ROSE: truncated header")
        }
        val bb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        if (bb.getInt(0) != MAGIC) {
            throw FrameFormatException("ROSE: bad magic")
        }
        val version = bb.getShort(4).toInt() and 0xFFFF
        if (version != VERSION) {
            throw FrameFormatException("ROSE: unsupported version " + version)
        }
        val flags = bb.getShort(6).toInt() and 0xFFFF
        val width = bb.getFloat(8)
        val height = bb.getFloat(12)
        if (!width.isFinite() || width <= 0f || !height.isFinite() || height <= 0f) {
            throw FrameFormatException("ROSE: invalid viewport")
        }
        val opCount = bb.getInt(16).toLong() and 0xFFFFFFFFL
        val stringCount = bb.getInt(20).toLong() and 0xFFFFFFFFL
        // Bytes 24..31 are reserved and must be ignored.

        val opsEnd = HEADER_BYTES.toLong() + opCount * OP_BYTES.toLong()
        if (opsEnd > bytes.size.toLong()) {
            throw FrameFormatException("ROSE: op table out of bounds")
        }
        if (stringCount > bytes.size.toLong()) {
            throw FrameFormatException("ROSE: string table out of bounds")
        }

        val rawOps = ArrayList<FrameOp>(opCount.toInt())
        var i = 0L
        while (i < opCount) {
            val base = HEADER_BYTES + i.toInt() * OP_BYTES
            val opcode = bb.get(base).toInt() and 0xFF
            // Fixed 40-byte records: keep unknown (future) codes; the painter skips them.
            if (opcode < 1) {
                throw FrameFormatException("ROSE: unknown op " + opcode)
            }
            val opFlags = bb.get(base + 1).toInt() and 0xFF
            // base + 2: reserved u16
            val node = bb.getInt(base + 4).toLong() and 0xFFFFFFFFL
            val x = bb.getFloat(base + 8)
            val y = bb.getFloat(base + 12)
            val ow = bb.getFloat(base + 16)
            val oh = bb.getFloat(base + 20)
            val color = bb.getInt(base + 24)
            val param0 = bb.getFloat(base + 28)
            val param1Bits = bb.getInt(base + 32)
            val param1 = Float.fromBits(param1Bits)
            val textIndex = bb.getInt(base + 36).toLong() and 0xFFFFFFFFL
            if (textIndex != NO_STRING && textIndex >= stringCount) {
                throw FrameFormatException("ROSE: string index out of bounds")
            }
            rawOps.add(
                FrameOp(
                    opcode, opFlags, node, x, y, ow, oh, color,
                    param0, param1, param1Bits, textIndex, ""
                )
            )
            i++
        }

        var p = opsEnd.toInt()
        val strings = ArrayList<String>(stringCount.toInt())
        var s = 0L
        while (s < stringCount) {
            if (p + 4 > bytes.size) {
                throw FrameFormatException("ROSE: truncated string length")
            }
            val len = bb.getInt(p)
            p += 4
            if (len < 0 || len > bytes.size - p) {
                throw FrameFormatException("ROSE: truncated string")
            }
            strings.add(String(bytes, p, len, Charsets.UTF_8))
            p += len
            s++
        }

        val ops = rawOps.map { op ->
            val idx = op.textIndex
            if (idx == NO_STRING || idx < 0 || idx >= strings.size.toLong()) {
                op
            } else {
                op.copy(text = strings[idx.toInt()])
            }
        }
        return RoseFrame(width, height, flags, ops, strings)
    }
}
`;

  files[`app/src/main/java/${pkgPath}/RoseTackView.kt`] = String.raw`package ${pkg}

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
 * Wire colors are already packed 0xAARRGGBB, which is android.graphics.Color.${live ? LIVE_VIEW_DOC : ''}
 */
class RoseTackView(context: Context) : View(context) {
    companion object {
        const val VIEWPORT_W = ${w}f
        const val VIEWPORT_H = ${h}f
        // Filled at view construction from the device's real metrics; the
        // baked value is only the fallback before the view exists.
        var DENSITY = ${density}f
            private set
    }

    /** Invoked with the originating scene node when a hit-testable op is tapped. */
    var onAction: ((Long) -> Unit)? = null
${live ? LIVE_VIEW_FIELDS : ''}
    private ${live ? 'var' : 'val'} frame: RoseFrame = RoseTackFrame.embedded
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

${live ? LIVE_VIEW_API : ''}    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {${live ? LIVE_MEASURE_BODY : STATIC_MEASURE_BODY}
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

${live ? LIVE_TOUCH : STATIC_TOUCH}

    override fun performClick(): Boolean {
        super.performClick()
        return true
    }
}
`;

  files['app/proguard-rules.pro'] = String.raw`# ROSE FRAME v1 generated shell: keep the decoder and the painter.
-keep class ${pkg}.** { *; }
-keepattributes SourceFile,LineNumberTable
-dontwarn kotlin.**
`;

  files['.github/workflows/android.yml'] = String.raw`name: android-unsigned-apk

on:
  push:
  pull_request:
  workflow_dispatch:

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Set up JDK 17
        uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'
      - name: Set up Gradle
        uses: gradle/actions/setup-gradle@v3
        with:
          gradle-version: '8.7'
      - name: Build unsigned release APK
        run: |
          if [ -f ./gradlew ]; then
            ./gradlew assembleRelease
          else
            gradle assembleRelease
          fi
      - name: Upload unsigned APK
        uses: actions/upload-artifact@v4
        with:
          name: app-release-unsigned
          path: app/build/outputs/apk/release/*-unsigned.apk
          if-no-files-found: ignore
`;

  if (live) {
    files[`app/src/main/java/${pkgPath}/RoseEngineHost.kt`] = engineHostKt(
      pkg,
      opts.engineIife as string,
      JSON.stringify(opts.sceneTrees),
      JSON.stringify(opts.theme),
    );
  }

  return { files, entry, capabilities: CAPABILITIES };
}

/** One escaped Kotlin string per payload chunk. Kotlinc caps ONE string
 *  constant at 65535 UTF-8 bytes (the JVM constant pool) AND constant-folds
 *  literal `+` chains back into one string, so the chunks travel inside
 *  arrayOf(...) and are joined at runtime instead. */
function ktChunkStrings(varName: string, value: string, chunkBytes = 8000): string {
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += chunkBytes) {
    chunks.push('    "' + escKt(value.slice(i, i + chunkBytes)) + '"');
  }
  if (chunks.length === 0) chunks.push('    ""');
  return 'private val ' + varName + ': String = arrayOf(\n'
    + chunks.join(',\n') + '\n).joinToString(separator = "")';
}

/** RoseEngineHost.kt: a headless WebView that runs the same ROSE engine
 *  bundle the web/mac shells run, initialized with the scene trees and theme,
 *  queried asynchronously through evaluateJavascript. The bridge is ASYNC by
 *  design: WebView JavaScript executes on the main thread via handlers, so
 *  every answer arrives in an evaluateJavascript callback, never inline. */
function engineHostKt(pkg: string, bundle: string, trees: string, theme: string): string {
  // Chunks for the three embedded payloads. The engine page assembles itself from these
  // constants at runtime …
  const bundleKt = ktChunkStrings('ENGINE_BUNDLE', bundle);
  const treesKt = ktChunkStrings('ROSE_TREES_JSON', trees);
  const themeKt = ktChunkStrings('ROSE_THEME_JSON', theme);
  return `package ${pkg}

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * The live-relayout engine host: a HEADLESS WebView (never attached to any
 * view hierarchy, never displayed) that runs the ROSE engine bundle plus the
 * scene trees and theme. The bridge is ASYNC: WebView JavaScript executes on
 * the main thread via handlers, so every result arrives through an
 * evaluateJavascript callback - relayout(w, h, onFrame), toggle, select,
 * setValue, setPressed, hitTest, nodeRect and contentHeight all take a
 * callback instead of returning a value.
 */
@SuppressLint("SetJavaScriptEnabled")
class RoseEngineHost(context: Context) {
    companion object {
        // The engine bundle and the scene inputs, each split into escaped
        // string chunks (<= 8000 bytes) so no single constant exceeds the
        // JVM 65535-byte pool limit; arrayOf + joinToString defeats kotlinc's
        // constant folding, which would fold a `+` chain right back into one
        // oversized constant.

${bundleKt}

${treesKt}

${themeKt}
    }

    private val webView: WebView = WebView(context)
    private val mainHandler = Handler(Looper.getMainLooper())
    private var ready = false
    // Calls made before the engine page finished loading, replayed on ready.
    private val pending = ArrayList<Pair<String, (String) -> Unit>>()
    private var pendingRelayout: Triple<Int, Int, (ByteArray) -> Unit>? = null
    // The one engine page, built once on first use: the bundle (it sets
    // ROSE_AUTORUN=false itself, so it only defines the roseui* facade),
    // then the trees/theme globals the facade consumes.
    private val pageBase64: String by lazy {
        val html = "<html><body><script>" + ENGINE_BUNDLE + "\\n;" +
            "window.ROSE_TREES = " + ROSE_TREES_JSON + ";\\n" +
            "window.ROSE_THEME = " + ROSE_THEME_JSON + ";\\n" +
            "</" + "script></body></html>"
        Base64.encodeToString(html.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
    }

    /** Build the headless WebView and load the engine page. */
    fun start() {
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = false
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                // The bundle ships with ROSE_AUTORUN=false (a 0x0 headless
                // page must not self-start), so the host owns initialization:
                // parse the trees/theme here, then replay anything queued.
                // The page already parsed ROSE_TREES/ROSE_THEME into objects;
                // roseuiInit wants JSON STRINGS, so serialize them here.
                webView.evaluateJavascript(
                    "roseuiInit(JSON.stringify(window.ROSE_TREES), " +
                    "JSON.stringify(window.ROSE_THEME))"
                ) { _ ->
                    ready = true
                    for ((expr, cb) in pending) {
                        webView.evaluateJavascript(expr) { result -> cb(result) }
                    }
                    pending.clear()
                    // A relayout queued before ready replays now that the
                    // facade exists.
                    pendingRelayout?.let { relayout(it.first, it.second, it.third) }
                    pendingRelayout = null
                }
            }
        }
        webView.webChromeClient = android.webkit.WebChromeClient()
        // One base64 HTML page: bundle (it sets ROSE_AUTORUN=false itself, so
        // it only defines the roseui* facade) + trees + theme globals.
        webView.loadData(pageBase64, "text/html", "base64")
    }

    /** True once the engine page finished loading. */
    fun isReady(): Boolean = ready

    /** Run one JS expression on the engine page; the answer is a JSON string. */
    private fun eval(expr: String, onResult: ((String) -> Unit)?) {
        if (!ready) {
            if (onResult != null) pending.add(Pair(expr, onResult))
            return
        }
        mainHandler.post {
            webView.evaluateJavascript(expr) { result ->
                if (onResult != null && result != null) {
                    onResult(result)
                }
            }
        }
    }

    /** Run one JS expression and unwrap its answer to raw text. The
     *  expression is evaluated under String(...) so EVERY result arrives
     *  JSON-quoted - a bare array/object answer would surface as raw JSON,
     *  which evaluateJavascript does not quote (only string results are). */
    private fun evalStr(expr: String, onResult: (String) -> Unit) {
        eval("String(" + expr + ")") { result ->
            onResult(unquote(result))
        }
    }

    /** evaluateJavascript returns a JS string result already JSON-quoted;
     *  JSONObject.quote(json) unwraps it. Non-string answers under
     *  String(...) are plain text ("1", "null", or raw JSON for arrays and
     *  objects), so those pass through untouched. */
    private fun unquote(json: String): String {
        return try {
            if (json.length >= 2 && json[0] == '"' && json[json.length - 1] == '"') {
                JSONObject.quote(json)
            } else {
                json
            }
        } catch (e: JSONException) {
            json
        }
    }

    /** The engine's ROSE FRAME v1 payload for this exact size. */
    fun relayout(w: Int, h: Int, onFrame: (ByteArray) -> Unit) {
        // Raw evaluateJavascript (no String() wrapper): the engine's Array
        // answer arrives as a proper JSON array literal, which JSONArray
        // parses directly. evalStr's String() coercion turned it into a
        // comma string, and the double bridge quoting then broke the parse.
        if (!ready) { pendingRelayout = Triple(w, h, onFrame); return }
        webView.evaluateJavascript(
            // join(',') avoids the JSON bridge entirely: the answer is a
            // plain comma string, and evaluateJavascript quotes it once.
            "roseuiRelayout(" + w.toString() + ", " + h.toString() + ").join(',')"
        ) { result ->
            val bytes = bytesFromCsv(result ?: "")
            if (bytes != null) onFrame(bytes)
        }
    }

    /** Parse a JSON array of byte values into a ROSE FRAME payload. */
    /** Parse the comma-string form of a byte array: "69,83,...". Strips the
     *  single JSON quote layer evaluateJavascript adds to string answers. */
    private fun bytesFromCsv(raw: String): ByteArray? {
        var csv = raw
        if (csv.length >= 2 && csv[0] == '"' && csv[csv.length - 1] == '"') {
            csv = csv.substring(1, csv.length - 1)
        }
        if (csv == "null" || csv.isEmpty()) return null
        return try {
            val parts = csv.split(',')
            val out = ByteArray(parts.size)
            for (i in parts.indices) {
                out[i] = (parts[i].trim().toInt() and 0xFF).toByte()
            }
            if (out.size > 0) out else null
        } catch (e: NumberFormatException) {
            null
        }
    }

    private fun bytesFromJson(raw: String): ByteArray? {
        // evalStr wraps the answer in String(...), so a JS ARRAY answer
        // arrives as the raw text "69,83,..." and evaluateJavascript then
        // JSON-quotes the whole thing: the host receives a quoted STRING of
        // a comma string, not an array literal. Unquote first, then parse.
        var json = raw
        if (json.length >= 2 && json[0] == '"' && json[json.length - 1] == '"') {
            // Strip the outer JSON quotes and unescape the standard JSON
            // escapes the quoting introduced (\\" -> ", \\\\ -> \\).
            val inner = json.substring(1, json.length - 1)
            json = inner.replace(String(charArrayOf(0x5C.toChar(), 0x22.toChar())), String(charArrayOf(0x22.toChar())))
            json = json.replace(String(charArrayOf(0x5C.toChar(), 0x5C.toChar())), String(charArrayOf(0x5C.toChar())))
        }
        // evalStr's String(...) wrapper turns the ARRAY answer into a comma
        // STRING, and evaluateJavascript then JSON-quotes that — and the
        // engine's own answer was ALSO a string, so a quote layer can remain.
        // Strip layers until the head is a digit (the byte array's form).
        var layers = 0
        while (json.length >= 2 && json[0] == '"' && json[json.length - 1] == '"' && layers < 8) {
            json = json.substring(1, json.length - 1)
                .replace(String(charArrayOf(0x5C.toChar(), 0x22.toChar())), String(charArrayOf(0x22.toChar())))
                .replace(String(charArrayOf(0x5C.toChar(), 0x5C.toChar())), String(charArrayOf(0x5C.toChar())))
            layers++
        }
        if (json == "null" || json.isEmpty()) return null
        return try {
            if (json[0] == '{') {
                // JSON.stringify of a sparse/quoted-array bridge answer:
                // numeric keys map to bytes.
                val obj = JSONObject(json)
                val out = ByteArray(obj.length())
                for (i in 0 until obj.length()) {
                    out[i] = (obj.getInt(i.toString()) and 0xFF).toByte()
                }
                if (out.size > 0) out else null
            } else {
                val array = JSONArray(json)
                val out = ByteArray(array.length())
                for (i in 0 until array.length()) {
                    out[i] = (array.getInt(i) and 0xFF).toByte()
                }
                if (out.size > 0) out else null
            }
        } catch (e: JSONException) {
            null
        }
    }

    /** Flip a Switch by action id; cb receives the new value (0.0/1.0) or null. */
    /** Scroll the live document (the view's scroll passthrough). The view
     *  calls relayout afterwards with its own pixel size. */
    fun setScroll(offset: Int, cb: (() -> Unit)? = null) {
        // evalStr wraps in String(...): ONE expression only. A second
        // statement here is a JS syntax error and silently no-ops.
        evalStr("roseuiSetScroll(" + offset.toString() + ")") { _ -> cb?.invoke() }
    }

    /** The clamped offset the engine actually rendered at. The view must
     *  base its next gesture on THIS value: an optimistic accumulator drifts
     *  after the engine clamps at the document end. */
    fun currentScrollY(onValue: (Int) -> Unit) {
        evalStr("roseuiCurrentScrollY()") { json ->
            onValue(((json.toDoubleOrNull() ?: 0.0)).toInt())
        }
    }

    /** Document bounds plus the engine's actual scroll offset. */
    fun contentBounds(onBounds: (Int, Int) -> Unit) {
        evalStr(
            "String(roseuiContentHeight()) + ':' + String(roseuiFrameHeight()) + " +
            "':' + String(roseuiCurrentScrollY())"
        ) { json ->
            val parts = json.split(':')
            if (parts.size == 3) {
                onBounds(parts[0].toDoubleOrNull()?.toInt() ?: 0,
                    parts[1].toDoubleOrNull()?.toInt() ?: 0)
            }
        }
    }

    fun toggle(action: String, cb: ((Float?) -> Unit)? = null) {
        evalStr("roseuiToggle(" + q(action) + ")") { json ->
            cb?.invoke(if (json == "null" || json.isEmpty()) null else json.toFloatOrNull())
        }
    }

    /** Set a Tabs' active index by action id. */
    fun select(action: String, index: Int, cb: (() -> Unit)? = null) {
        eval("roseuiSelect(" + q(action) + ", " + index.toString() + ")") { cb?.invoke() }
    }

    /** Set a Slider's value by action id as a ratio 0..1 of its max. */
    fun setValue(action: String, ratio: Float, cb: (() -> Unit)? = null) {
        eval("roseuiSetValue(" + q(action) + ", " + ratio.toString() + ")") { cb?.invoke() }
    }

    /** Mark the pressed control by action id, or null to clear. */
    fun setPressed(action: String?, cb: (() -> Unit)? = null) {
        val expr = if (action != null) {
            "roseuiSetPressed(" + q(action) + ")"
        } else {
            "roseuiSetPressed(null)"
        }
        eval(expr) { cb?.invoke() }
    }

    /** Deepest interactive node containing the point, or null. */
    fun hitTest(x: Float, y: Float, cb: (RoseHit?) -> Unit) {
        evalStr("roseuiHitTest(" + x.toString() + ", " + y.toString() + ")") { json ->
            cb(hitFrom(json))
        }
    }

    /** Layout box of the node with this action id, or null. */
    fun nodeRect(action: String, cb: (RoseRect?) -> Unit) {
        evalStr("roseuiNodeRect(" + q(action) + ")") { json ->
            cb(rectFrom(json))
        }
    }

    /** The engine's last laid-out content height in logical px, or null. */
    fun contentHeight(cb: (Float?) -> Unit) {
        evalStr("roseuiContentHeight()") { json ->
            cb.invoke(if (json == "null" || json.isEmpty()) null else json.toFloatOrNull())
        }
    }

    /** Release the headless WebView. */
    fun destroy() {
        ready = false
        pending.clear()
        webView.destroy()
    }

    /** JSON-quote an action id so any text is a safe JS string literal. */
    private fun q(action: String): String = JSONObject.quote(action)

    private fun hitFrom(raw: String): RoseHit? {
        // evalStr's String(...) wrapper turns the JSON object answer into a
        // string, and evaluateJavascript quotes that — strip quote layers
        // until the head is '{'.
        var json = raw
        var layers = 0
        while (json.length >= 2 && json[0] == '"' && json[json.length - 1] == '"' && layers < 8) {
            json = json.substring(1, json.length - 1)
                .replace(String(charArrayOf(0x5C.toChar(), 0x22.toChar())), String(charArrayOf(0x22.toChar())))
                .replace(String(charArrayOf(0x5C.toChar(), 0x5C.toChar())), String(charArrayOf(0x5C.toChar())))
            layers++
        }
        // A remaining inner quote layer leaves \" escapes around the keys;
        // JSONObject cannot parse those — unescape once more.
        if (json.contains("\\\"")) {
            json = json.replace(String(charArrayOf(0x5C.toChar(), 0x22.toChar())), String(charArrayOf(0x22.toChar())))
        }
        if (json.isEmpty() || json[0] != '{') return null
        return try {
            val obj = JSONObject(json)
            RoseHit(
                obj.getString("action"),
                obj.getDouble("x").toFloat(),
                obj.getDouble("y").toFloat(),
                obj.getDouble("w").toFloat(),
                obj.getDouble("h").toFloat(),
                if (obj.has("tabsAction")) obj.optString("tabsAction", null) else null,
                if (obj.has("kind")) obj.getDouble("kind") else 0.0,
                if (obj.has("tabsCount")) obj.getDouble("tabsCount") else 3.0,
                if (obj.has("tabsIndex")) obj.optInt("tabsIndex", -1) else -1
            )
        } catch (e: JSONException) {
            null
        }
    }

    private fun rectFrom(json: String): RoseRect? = try {
        if (json == "null" || json.isEmpty()) null else {
            val obj = JSONObject(json)
            RoseRect(
                obj.getDouble("x").toFloat(),
                obj.getDouble("y").toFloat(),
                obj.getDouble("w").toFloat(),
                obj.getDouble("h").toFloat()
            )
        }
    } catch (e: JSONException) {
        null
    }
}

/** One engine hit-test answer: the action id and its layout box. */
data class RoseHit(
    val action: String,
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float,
    /** The parent Tabs action when the hit landed on a tab band. */
    val tabsAction: String? = null,
    /** Scene widget kind (19 = Slider). */
    val kind: Double = 0.0,
    /** Number of bands on the parent Tabs (from the authored columns). */
    val tabsCount: Double = 3.0,
    /** Real 0-based ordinal of the hit band among the Tabs children. */
    val tabsIndex: Int = -1
)

/** One engine nodeRect answer: the layout box in logical px. */
data class RoseRect(
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float
)
`;
}