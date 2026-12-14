//! Op-stream emitter for the wry webview canvas painter.
use crate::frame::Frame;

/// The live prelude: the ROSE engine bundle, its breakpoint trees and the
/// theme. Empty when no engine was handed over, and then the page paints the
/// embedded frame.
pub const ENGINE_JS: &str = r##"(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // src/roseui/contract.ts
  var ROSE_MAGIC = 1380930373;
  var ROSE_WIRE_VERSION = 1;
  var ROSE_HEADER_BYTES = 32;
  var ROSE_OP_BYTES = 40;
  var NO_STRING = 4294967295;
  var W = {
    Scaffold: 1,
    AppBar: 2,
    Surface: 3,
    Card: 4,
    Text: 5,
    Button: 6,
    Icon: 7,
    Image: 8,
    Row: 9,
    Column: 10,
    Stack: 11,
    Grid: 12,
    List: 13,
    ListItem: 14,
    Divider: 15,
    Spacer: 16,
    Input: 17,
    Switch: 18,
    Slider: 19,
    Progress: 20,
    Badge: 21,
    Avatar: 22,
    Tabs: 23,
    Dialog: 24,
    Chart: 25,
    Table: 26,
    Tooltip: 27,
    Menu: 28,
    /** NativeSlot: a rect reserved for an embedded native view. The display list
     *  emits one Native op per visible node; hosts attach/overlay native content.
     *  `id` (stable host key) and `params` (optional `key=value` lines) are
     *  interned strings. Layout uses explicit w/h or minWidth/minHeight hints. */
    Native: 29
  };
  var OP = {
    Rect: 1,
    RoundedRect: 2,
    Text: 3,
    Circle: 4,
    Line: 5,
    Image: 6,
    Shadow: 7,
    Gradient: 8,
    Clip: 9,
    Restore: 10,
    Border: 11,
    /** NativeSlot: embed a native view. node = originating scene node index;
     *  rect = node rect (viewport space; enclosing Clip scopes still clip);
     *  text = payload string `id` or `id + NATIVE_PAYLOAD_SEP + params`
     *  (NO_STRING when unset), params being newline-joined `key=value` lines;
     *  param0/param1 = 0; color = 0. No other slots. */
    Native: 12
  };
  var NATIVE_PAYLOAD_SEP = "\0";

  // src/roseui/native.ts
  function nativePayload(id, params) {
    const key = typeof id === "string" ? id : "";
    const body = typeof params === "string" ? params.replace(/\r\n?/g, "\n") : "";
    return body.length > 0 ? key + NATIVE_PAYLOAD_SEP + body : key;
  }
  function nativeParams(params) {
    if (typeof params === "string") return params.replace(/\r\n?/g, "\n");
    if (!params || typeof params !== "object" || Array.isArray(params)) return "";
    const out = [];
    for (const key of Object.keys(params).sort()) {
      const value = params[key];
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
      out.push(`${key}=${String(value).replace(/[\r\n]/g, " ")}`);
    }
    return out.join("\n");
  }
  function parseNativePayload(payload) {
    const text = typeof payload === "string" ? payload : "";
    const at = text.indexOf(NATIVE_PAYLOAD_SEP);
    const id = at < 0 ? text : text.slice(0, at);
    const params = {};
    if (at >= 0) {
      for (const line of text.slice(at + 1).split("\n")) {
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        if (key.length > 0) params[key] = line.slice(eq + 1).trim();
      }
    }
    return { id, params };
  }
  function intersect(a, b) {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.w, b.x + b.w);
    const bottom = Math.min(a.y + a.h, b.y + b.h);
    return right > x && bottom > y ? { x, y, w: right - x, h: bottom - y } : null;
  }
  function nativeSlots(dl) {
    const out = [];
    const clips = [];
    for (let i = 0; i < dl.count; i++) {
      const code = dl.op[i];
      if (code === OP.Clip) {
        clips.push({
          x: dl.rect[i * 4],
          y: dl.rect[i * 4 + 1],
          w: dl.rect[i * 4 + 2],
          h: dl.rect[i * 4 + 3]
        });
        continue;
      }
      if (code === OP.Restore) {
        if (clips.length > 0) clips.pop();
        continue;
      }
      if (code !== OP.Native) continue;
      let clip;
      for (const scope of clips) {
        clip = clip === void 0 ? scope : intersect(clip, scope) ?? void 0;
        if (clip === void 0) break;
      }
      if (clips.length > 0 && clip === void 0) continue;
      const t = dl.text[i];
      const payload = t === NO_STRING ? "" : dl.strings[t] ?? "";
      const { id, params } = parseNativePayload(payload);
      out.push({
        node: dl.node[i],
        id,
        params,
        x: dl.rect[i * 4],
        y: dl.rect[i * 4 + 1],
        w: dl.rect[i * 4 + 2],
        h: dl.rect[i * 4 + 3],
        ...clip === void 0 ? {} : { clip }
      });
    }
    return out;
  }

  // src/roseui/scene.ts
  var JUSTIFY = {
    start: 0,
    center: 1,
    end: 2,
    between: 3,
    around: 4,
    evenly: 5
  };
  var ALIGN = {
    start: 0,
    center: 1,
    end: 2,
    stretch: 3
  };
  var TEXT_ALIGN = {
    left: 0,
    center: 1,
    right: 2
  };
  var clampIndex = (i, len) => {
    if (len <= 0) return 0;
    const n = Number.isFinite(i) ? Math.trunc(i) : 0;
    return n < 0 ? 0 : n >= len ? len - 1 : n;
  };
  var finite = (v, fallback) => typeof v === "number" && Number.isFinite(v) ? v : fallback;
  var bool01 = (v) => v === true ? 1 : 0;
  function resolveStyle(kind, props, theme, intern, parentAccent = false) {
    const p = theme.palette;
    const body = theme.type.body;
    const spaceAt = (i) => theme.space[clampIndex(i, theme.space.length)] ?? 0;
    const radiusAt = (i) => theme.radius[clampIndex(i, theme.radius.length)] ?? 0;
    const st = {
      dir: 0,
      justify: 0,
      align: 0,
      gap: 0,
      wrap: 0,
      padT: 0,
      padR: 0,
      padB: 0,
      padL: 0,
      marT: 0,
      marR: 0,
      marB: 0,
      marL: 0,
      w: -1,
      h: -1,
      minW: 0,
      minH: 0,
      grow: 0,
      shrink: 0,
      bg: 0,
      fg: p.onSurface,
      radius: 0,
      borderW: 0,
      borderColor: p.outline,
      elevation: 0,
      opacity: 1,
      fontSize: body.size,
      fontWeight: body.weight,
      lineHeight: body.lineHeight,
      tracking: body.tracking,
      textAlign: 0,
      clip: 0,
      absolute: 0,
      x: 0,
      y: 0,
      value: 0.6,
      max: 1,
      active: 0,
      columns: 0,
      state: 0,
      variant: 0,
      gradientTo: 0,
      gradientAngle: 0,
      srcIdx: -1,
      textIdx: -1,
      actionIdx: -1,
      itemExtent: 0,
      overscan: 2,
      variableRows: 0
    };
    const STATE = {
      normal: 0,
      hover: 1,
      pressed: 2,
      focus: 3,
      disabled: 4
    };
    const VARIANT = {
      brand: 0,
      neutral: 1,
      danger: 2,
      success: 3,
      warning: 4,
      info: 5,
      outline: 6,
      ghost: 7
    };
    st.state = STATE[props.state ?? ""] ?? 0;
    st.variant = VARIANT[props.variant ?? ""] ?? 0;
    let padIdx = 0, gapIdx = 0, radiusIdx = 0;
    let bg = 0;
    let fontKey = "body";
    switch (kind) {
      case W.Scaffold:
        bg = p.surface;
        st.dir = 1;
        padIdx = 5;
        break;
      case W.AppBar:
        bg = p.brand;
        st.dir = 0;
        padIdx = 4;
        gapIdx = 3;
        fontKey = "title";
        break;
      case W.Surface:
        bg = p.surfaceAlt;
        st.dir = 1;
        padIdx = 4;
        radiusIdx = 2;
        break;
      case W.Card:
        bg = p.surfaceRaised;
        st.dir = 1;
        padIdx = 4;
        radiusIdx = 3;
        st.elevation = 1;
        break;
      case W.Text:
        fontKey = "body";
        break;
      case W.Button:
        bg = p.brand;
        fontKey = "label";
        radiusIdx = 2;
        padIdx = 3;
        st.h = 44;
        break;
      case W.Icon:
        fontKey = "title";
        st.w = 24;
        st.h = 24;
        break;
      case W.Image:
        radiusIdx = 2;
        st.w = 96;
        st.h = 96;
        break;
      case W.Row:
        st.dir = 0;
        gapIdx = 3;
        break;
      case W.Column:
        st.dir = 1;
        gapIdx = 3;
        break;
      case W.Stack:
        st.dir = 0;
        break;
      case W.Grid:
        st.dir = 0;
        gapIdx = 3;
        st.columns = 2;
        break;
      case W.List:
        st.dir = 1;
        gapIdx = 2;
        break;
      case W.ListItem:
        bg = p.surfaceAlt;
        st.dir = 0;
        padIdx = 3;
        gapIdx = 3;
        radiusIdx = 2;
        break;
      case W.Divider:
        bg = p.outlineSoft;
        st.h = 1;
        break;
      case W.Spacer:
        st.grow = 1;
        break;
      case W.Input:
        bg = p.surfaceAlt;
        radiusIdx = 2;
        st.borderW = 1;
        st.h = 44;
        padIdx = 3;
        fontKey = "body";
        break;
      case W.Switch:
        st.w = 52;
        st.h = 32;
        break;
      case W.Slider:
        st.h = 4;
        radiusIdx = 2;
        break;
      case W.Progress:
        st.h = 6;
        radiusIdx = 3;
        bg = p.outlineSoft;
        break;
      case W.Badge:
        bg = p.brand;
        radiusIdx = 6;
        fontKey = "caption";
        padIdx = 1;
        break;
      case W.Avatar:
        bg = p.brandSoft;
        st.w = 40;
        st.h = 40;
        radiusIdx = 6;
        break;
      case W.Tabs:
        st.dir = 0;
        gapIdx = 2;
        st.h = 48;
        break;
      case W.Dialog:
        bg = p.surfaceRaised;
        radiusIdx = 4;
        st.elevation = 4;
        padIdx = 5;
        break;
      case W.Chart:
        bg = p.surfaceAlt;
        st.h = 160;
        radiusIdx = 3;
        break;
      case W.Table:
        st.dir = 1;
        break;
      case W.Tooltip:
        bg = p.scrim;
        radiusIdx = 2;
        fontKey = "caption";
        padIdx = 2;
        break;
      case W.Menu:
        bg = p.surfaceRaised;
        st.dir = 1;
        radiusIdx = 3;
        st.elevation = 2;
        break;
      default:
        break;
    }
    switch (props.tone) {
      case "brand":
        bg = p.brand;
        break;
      case "surface":
        bg = p.surface;
        break;
      case "surfaceAlt":
        bg = p.surfaceAlt;
        break;
      case "danger":
        bg = p.danger;
        break;
      case "success":
        bg = p.success;
        break;
      case "warning":
        bg = p.warning;
        break;
      case "transparent":
        bg = 0;
        break;
      default:
        break;
    }
    if (typeof props.color === "number") bg = props.color >>> 0;
    st.bg = bg;
    const accent = bg === p.brand || bg === p.danger || bg === p.success || bg === p.warning || bg === p.scrim || bg === 0 && parentAccent;
    st.fg = typeof props.textColor === "number" ? props.textColor >>> 0 : accent ? p.onBrand : p.onSurface;
    const selfAccent = accent;
    const pad = spaceAt(finite(props.pad, padIdx));
    st.padT = st.padR = st.padB = st.padL = pad;
    st.gap = spaceAt(finite(props.gap, gapIdx));
    st.radius = radiusAt(finite(props.radius, radiusIdx));
    st.elevation = clampIndex(finite(props.elevation, st.elevation), theme.elevation.length + 1);
    if (props.elevation === void 0 && kind !== W.Card && kind !== W.Dialog && kind !== W.Menu)
      st.elevation = 0;
    st.borderW = Math.max(0, finite(props.borderWidth, st.borderW));
    if (typeof props.borderColor === "number") st.borderColor = props.borderColor >>> 0;
    if (typeof props.gradientTo === "number") st.gradientTo = props.gradientTo >>> 0;
    st.gradientAngle = finite(props.gradientAngle, 0);
    const level = theme.type[fontKey] ?? body;
    st.fontSize = level.size;
    st.fontWeight = level.weight;
    st.lineHeight = level.lineHeight;
    st.tracking = level.tracking;
    if (props.font) {
      const custom = theme.type[props.font];
      if (custom) {
        st.fontSize = custom.size;
        st.fontWeight = custom.weight;
        st.lineHeight = custom.lineHeight;
        st.tracking = custom.tracking;
      }
    }
    st.dir = props.dir === "column" ? 1 : props.dir === "row" ? 0 : st.dir;
    st.justify = JUSTIFY[props.justify ?? ""] ?? 0;
    st.align = ALIGN[props.align ?? ""] ?? 0;
    st.wrap = bool01(props.wrap);
    st.clip = bool01(props.clip);
    st.absolute = bool01(props.absolute);
    st.textAlign = TEXT_ALIGN[props.textAlign ?? ""] ?? 0;
    st.opacity = Math.max(0, Math.min(1, finite(props.opacity, 1)));
    if (typeof props.width === "number") st.w = Math.max(-1, finite(props.width, -1));
    if (typeof props.height === "number") st.h = Math.max(-1, finite(props.height, -1));
    st.minW = Math.max(0, finite(props.minWidth, 0));
    st.minH = Math.max(0, finite(props.minHeight, 0));
    st.grow = Math.max(0, finite(props.grow, st.grow));
    st.shrink = Math.max(0, finite(props.shrink, 0));
    st.x = finite(props.x, 0);
    st.y = finite(props.y, 0);
    st.value = finite(props.value, 0.6);
    st.max = Math.max(0, finite(props.max, 1));
    st.active = bool01(props.active);
    st.columns = Math.max(0, Math.trunc(finite(props.columns, st.columns)));
    st.itemExtent = Math.max(0, finite(props.itemExtent, 0));
    st.overscan = Math.max(0, Math.trunc(finite(props.overscan, st.overscan)));
    st.variableRows = bool01(props.variableRows);
    if (typeof props.text === "string" && props.text.length > 0) st.textIdx = intern(props.text);
    if (typeof props.src === "string" && props.src.length > 0) st.srcIdx = intern(props.src);
    if (typeof props.action === "string" && props.action.length > 0) st.actionIdx = intern(props.action);
    if (typeof props.key === "string" && props.key.length > 0) intern(props.key);
    if (kind === W.Native) {
      const id = typeof props.id === "string" && props.id.length > 0 ? props.id : typeof props.src === "string" ? props.src : "";
      const payload = nativePayload(id, nativeParams(props.params));
      st.srcIdx = payload.length > 0 ? intern(payload) : -1;
    }
    return st;
  }
  function buildScene(root, theme) {
    const nodes = [];
    const parents = [];
    const stack = [{ node: root, parent: -1 }];
    while (stack.length > 0) {
      const f2 = stack.pop();
      if (f2 === void 0) break;
      const index = nodes.length;
      nodes.push(f2.node);
      parents.push(f2.parent);
      for (let i = f2.node.children.length - 1; i >= 0; i--) {
        const child = f2.node.children[i];
        if (child !== void 0) stack.push({ node: child, parent: index });
      }
    }
    const count = nodes.length;
    const kind = new Uint8Array(count);
    const parent = new Int32Array(count);
    const firstChild = new Int32Array(count).fill(-1);
    const nextSibling = new Int32Array(count).fill(-1);
    const flags = new Uint8Array(count);
    const style = new Array(count);
    const accents = new Array(count).fill(false);
    const strings = [];
    const interned = /* @__PURE__ */ new Map();
    const intern = (s) => {
      const hit = interned.get(s);
      if (hit !== void 0) return hit;
      const at = strings.length;
      strings.push(s);
      interned.set(s, at);
      return at;
    };
    const lastChild = new Int32Array(count).fill(-1);
    for (let i = 0; i < count; i++) {
      const node = nodes[i];
      const p = parents[i];
      kind[i] = node.kind;
      parent[i] = p;
      if (p >= 0) {
        if (firstChild[p] === -1) firstChild[p] = i;
        else nextSibling[lastChild[p]] = i;
        lastChild[p] = i;
      }
      const hasAction = typeof node.props.action === "string" && node.props.action.length > 0;
      const scrollable = node.kind === W.List || node.kind === W.Scaffold;
      flags[i] = (hasAction ? 1 : 0) | (scrollable ? 2 : 0);
      style[i] = resolveStyle(node.kind, node.props, theme, intern, accents[parent[i]] ?? false);
      if (node.kind === W.Tabs && node.props.columns === void 0) {
        style[i].columns = node.children.length;
      }
      const bg0 = style[i].bg;
      const pal = theme.palette;
      accents[i] = bg0 === pal.brand || bg0 === pal.danger || bg0 === pal.success || bg0 === pal.warning || bg0 === pal.scrim || bg0 === 0 ? style[i].fg === pal.onBrand : false;
    }
    return {
      count,
      kind,
      parent,
      firstChild,
      nextSibling,
      flags,
      style,
      strings,
      themeName: theme.name
    };
  }

  // src/roseui/layout.ts
  var f = (v) => Number.isFinite(v) ? v : 0;
  var nonNeg = (v) => v > 0 ? v : 0;
  var pooled = null;
  function scratchFor(n) {
    if (pooled !== null && pooled.capacity >= n) return pooled;
    const capacity = Math.max(n, 64);
    pooled = {
      capacity,
      kids: new Int32Array(capacity),
      sizes: new Float64Array(capacity),
      positions: new Float64Array(capacity),
      crosses: new Float64Array(capacity),
      crossPos: new Float64Array(capacity),
      autoCross: new Uint8Array(capacity),
      intrinsicW: new Float64Array(capacity),
      intrinsicH: new Float64Array(capacity),
      lineOf: new Int32Array(capacity),
      shrunk: new Uint8Array(capacity),
      lineStart: new Int32Array(capacity + 1),
      lineFrom: new Int32Array(capacity),
      lineTo: new Int32Array(capacity),
      lineHeights: new Float64Array(capacity),
      crossBase: new Float64Array(capacity),
      skipped: new Uint8Array(capacity),
      listHint: new Uint8Array(capacity),
      listSpan: new Float64Array(capacity),
      listEnd: new Int32Array(capacity),
      listStride: new Float64Array(capacity),
      prefixOffsets: new Float64Array(capacity + 1)
    };
    return pooled;
  }
  function rowCacheFor(scene, listIndex, rows, estimate) {
    let cache = scene.rowHeights;
    if (!cache) {
      cache = { lists: /* @__PURE__ */ new Map(), measured: /* @__PURE__ */ new Map() };
      scene.rowHeights = cache;
    }
    let heights = cache.lists.get(listIndex);
    let measured = cache.measured.get(listIndex);
    if (!heights || heights.length !== rows) {
      heights = new Float64Array(rows);
      heights.fill(estimate);
      cache.lists.set(listIndex, heights);
    }
    if (!measured || measured.length !== rows) {
      measured = new Uint8Array(rows);
      cache.measured.set(listIndex, measured);
    }
    return { heights, measured };
  }
  function rowOffsets(heights, rows, offsets) {
    let at = 0;
    for (let r = 0; r < rows; r++) {
      offsets[r] = at;
      at += heights[r];
    }
    return at;
  }
  function firstRowAt(offsets, heights, rows, from) {
    let lo = 0, hi = rows;
    while (lo < hi) {
      const mid = lo + hi >>> 1;
      if (offsets[mid] + heights[mid] <= from) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(lo, Math.max(0, rows - 1));
  }
  function layoutScene(scene, viewport, measure) {
    const n = scene.count;
    const box = new Float32Array(n * 4);
    const visible = new Uint8Array(n);
    const contentW = new Float32Array(n);
    const contentH = new Float32Array(n);
    const textW = new Float32Array(n);
    if (n === 0) return { count: 0, box, visible, contentW, contentH, textW };
    const styles = scene.style;
    const kinds = scene.kind;
    const strings = scene.strings;
    const vw = Math.max(0, f(viewport.width));
    const vh = Math.max(0, f(viewport.height));
    const scrollY = Math.max(0, f(viewport.scrollY ?? 0));
    const {
      kids,
      sizes,
      positions,
      crosses,
      crossPos,
      autoCross,
      intrinsicW,
      intrinsicH,
      lineOf,
      // Per-line shrink bookkeeping: a child that reached its min size stops absorbing the
      // deficit, and the leftover moves to the children still able to give.
      shrunk,
      // Per-line wrap scratch, sized once for the whole tree (lines <= k <= n).
      lineStart,
      lineFrom,
      lineTo,
      lineHeights,
      crossBase,
      skipped,
      listHint,
      listSpan,
      listEnd,
      listStride,
      prefixOffsets
    } = scratchFor(n);
    skipped.fill(0, 0, n);
    listHint.fill(0, 0, n);
    for (let i = 0; i < n; i++) {
      const st = styles[i];
      if (kinds[i] !== W.List || !(st.itemExtent > 0)) continue;
      let rows = 0, first = -1;
      for (let c2 = scene.firstChild[i]; c2 !== -1 && c2 < n; c2 = scene.nextSibling[c2]) {
        if (rows === 0) first = c2;
        rows++;
      }
      const mainAvail = st.dir === 0 ? vw : vh;
      if (rows === 0 || rows * st.itemExtent <= mainAvail) continue;
      listHint[i] = 1;
      listSpan[i] = rows * st.itemExtent;
      listStride[i] = st.itemExtent;
      let e = scene.nextSibling[i], a = scene.parent[i];
      while (e === -1 && a >= 0) {
        e = scene.nextSibling[a];
        a = scene.parent[a];
      }
      listEnd[i] = e === -1 ? n : e;
      let c = first;
      let seen = 0;
      while (c !== -1 && c < n) {
        if (seen > 0) skipped[c] = 1;
        seen++;
        c = scene.nextSibling[c];
      }
    }
    for (let i = 0; i < n; i++) {
      const p = scene.parent[i];
      if (p >= 0 && skipped[p] !== 0) skipped[i] = 1;
    }
    for (let i = n - 1; i >= 0; i--) {
      if (skipped[i] !== 0) continue;
      const st = styles[i];
      const text = st.textIdx >= 0 ? strings[st.textIdx] : void 0;
      const leaf = scene.firstChild[i] === -1;
      let advance2 = 0, textBoxW = 0, textH = 0;
      if (text !== void 0 && text.length > 0 && (leaf || st.textAlign !== 0)) {
        const m = measure(text, st.fontSize, st.fontWeight);
        advance2 = nonNeg(m.width);
        if (leaf) {
          textBoxW = advance2 + 4;
          textH = nonNeg(m.height);
        }
      }
      textW[i] = advance2;
      const padX = f(st.padL) + f(st.padR);
      const padY = f(st.padT) + f(st.padB);
      const ownW = st.w >= 0 ? st.w : Math.max(textBoxW, st.minW);
      const ownH = st.h >= 0 ? st.h : Math.max(textH, st.minH);
      let childMain = 0, childCross = 0;
      let k = 0;
      for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
        if (styles[c].absolute === 1) continue;
        k++;
        if (st.dir === 0) {
          childMain += intrinsicW[c];
          childCross = Math.max(childCross, intrinsicH[c]);
        } else {
          childMain += intrinsicH[c];
          childCross = Math.max(childCross, intrinsicW[c]);
        }
      }
      if (k > 1) childMain += nonNeg(f(st.gap)) * (k - 1);
      if (listHint[i] === 1) childMain = listSpan[i];
      const measuredW = k === 0 ? ownW : Math.max(ownW, (st.dir === 0 ? childMain : childCross) + padX);
      const measuredH = k === 0 ? ownH : Math.max(ownH, (st.dir === 0 ? childCross : childMain) + padY);
      intrinsicW[i] = Math.max(st.minW, measuredW);
      intrinsicH[i] = Math.max(st.minH, measuredH);
    }
    const root = styles[0];
    box[0] = f(root.marL);
    box[1] = f(root.marT);
    box[2] = nonNeg(vw - f(root.marL) - f(root.marR));
    box[3] = nonNeg(vh - f(root.marT) - f(root.marB));
    visible[0] = box[2] > 0 && box[3] > 0 ? 1 : 0;
    const placeNode = (i) => {
      const st = styles[i];
      const o = i * 4;
      const x = box[o], y = box[o + 1], w = box[o + 2], h = box[o + 3];
      const selfVisible = visible[i] !== 0;
      const innerX = x + f(st.padL);
      const innerY = y + f(st.padT);
      const innerW = nonNeg(w - f(st.padL) - f(st.padR));
      const innerH = nonNeg(h - f(st.padT) - f(st.padB));
      if (kinds[i] === W.List && st.itemExtent > 0) {
        const stride = st.itemExtent;
        let rowCount = 0;
        for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
          if (styles[c].absolute === 1) continue;
          rowCount++;
        }
        const horizontalList = st.dir === 0;
        const mainInner2 = horizontalList ? innerW : innerH;
        const measureNode = (ii) => {
          const s2 = styles[ii];
          const text = s2.textIdx >= 0 ? strings[s2.textIdx] : void 0;
          const leaf = scene.firstChild[ii] === -1;
          let advance2 = 0, textBoxW = 0, textH = 0;
          if (text !== void 0 && text.length > 0 && (leaf || s2.textAlign !== 0)) {
            const m = measure(text, s2.fontSize, s2.fontWeight);
            advance2 = nonNeg(m.width);
            if (leaf) {
              textBoxW = advance2 + 4;
              textH = nonNeg(m.height);
            }
          }
          textW[ii] = advance2;
          const padX = f(s2.padL) + f(s2.padR);
          const padY = f(s2.padT) + f(s2.padB);
          const ownW = s2.w >= 0 ? s2.w : Math.max(textBoxW, s2.minW);
          const ownH = s2.h >= 0 ? s2.h : Math.max(textH, s2.minH);
          let childMain = 0, childCross = 0;
          let kk = 0;
          for (let c = scene.firstChild[ii]; c !== -1 && c < n; c = scene.nextSibling[c]) {
            if (styles[c].absolute === 1) continue;
            kk++;
            if (s2.dir === 0) {
              childMain += intrinsicW[c];
              childCross = Math.max(childCross, intrinsicH[c]);
            } else {
              childMain += intrinsicH[c];
              childCross = Math.max(childCross, intrinsicW[c]);
            }
          }
          if (kk > 1) childMain += nonNeg(f(s2.gap)) * (kk - 1);
          const measuredW = kk === 0 ? ownW : Math.max(ownW, (s2.dir === 0 ? childMain : childCross) + padX);
          const measuredH = kk === 0 ? ownH : Math.max(ownH, (s2.dir === 0 ? childCross : childMain) + padY);
          intrinsicW[ii] = Math.max(s2.minW, measuredW);
          intrinsicH[ii] = Math.max(s2.minH, measuredH);
        };
        if (st.variableRows === 1 && rowCount > 0) {
          const cache = rowCacheFor(scene, i, rowCount, stride);
          const offsets = prefixOffsets.subarray(0, rowCount + 1);
          let fullSpan2 = rowOffsets(cache.heights, rowCount, offsets);
          if (fullSpan2 <= mainInner2) {
          } else {
            const overscan = Math.max(0, st.overscan | 0);
            const localStart = 0;
            const localEnd = localStart + mainInner2;
            let first = firstRowAt(offsets, cache.heights, rowCount, localStart);
            first = Math.max(0, first - overscan);
            let node = scene.firstChild[i];
            let ord = 0;
            while (node !== -1 && node < n && ord < first) {
              if (styles[node].absolute !== 1) ord++;
              node = scene.nextSibling[node];
            }
            const measureRow = (ii) => {
              let end = scene.nextSibling[ii], a = scene.parent[ii];
              while (end === -1 && a >= 0 && a !== i) {
                end = scene.nextSibling[a];
                a = scene.parent[a];
              }
              const toExclusive = end !== -1 ? end : n;
              for (let j = toExclusive - 1; j >= ii; j--) measureNode(j);
              return horizontalList ? intrinsicW[ii] : intrinsicH[ii];
            };
            let last = first;
            let probe = node;
            let pOrd = first;
            while (probe !== -1 && probe < n && offsets[pOrd] <= localEnd + stride) {
              if (styles[probe].absolute === 1) {
                probe = scene.nextSibling[probe];
                continue;
              }
              const measured = measureRow(probe);
              if (measured > 0 && Math.abs(measured - cache.heights[pOrd]) > 0.5) {
                cache.heights[pOrd] = measured;
                cache.measured[pOrd] = 1;
                fullSpan2 = rowOffsets(cache.heights, rowCount, offsets);
              }
              last = pOrd;
              pOrd++;
              probe = scene.nextSibling[probe];
            }
            probe = scene.nextSibling[node];
            pOrd = first + 1;
            for (let extra = 0; extra < overscan && probe !== -1 && probe < n; extra++) {
              if (styles[probe].absolute === 1) {
                probe = scene.nextSibling[probe];
                continue;
              }
              const measured = measureRow(probe);
              if (measured > 0 && Math.abs(measured - cache.heights[pOrd]) > 0.5) {
                cache.heights[pOrd] = measured;
                cache.measured[pOrd] = 1;
                fullSpan2 = rowOffsets(cache.heights, rowCount, offsets);
              }
              last = Math.max(last, pOrd);
              pOrd++;
              probe = scene.nextSibling[probe];
            }
            {
              let sum = 0, count = 0;
              for (let r = 0; r < rowCount; r++) if (cache.measured[r]) {
                sum += cache.heights[r];
                count++;
              }
              if (count > 0) {
                const avg = sum / count;
                for (let r = 0; r < rowCount; r++) if (!cache.measured[r]) cache.heights[r] = avg;
              }
              fullSpan2 = rowOffsets(cache.heights, rowCount, offsets);
            }
            first = firstRowAt(offsets, cache.heights, rowCount, localStart);
            first = Math.max(0, first - overscan);
            node = scene.firstChild[i];
            ord = 0;
            while (node !== -1 && node < n && ord < first) {
              if (styles[node].absolute !== 1) ord++;
              node = scene.nextSibling[node];
            }
            const finalLast = Math.min(rowCount - 1, firstRowAt(offsets, cache.heights, rowCount, localEnd) + overscan);
            let maxRight2 = 0;
            let c2 = node;
            let ordinal = first;
            while (c2 !== -1 && c2 < n && ordinal <= finalLast) {
              if (styles[c2].absolute === 1) {
                c2 = scene.nextSibling[c2];
                continue;
              }
              const co = c2 * 4;
              const along = offsets[ordinal];
              const extent = cache.heights[ordinal];
              const rowTop = horizontalList ? innerX + along : innerY + along;
              const rowH = horizontalList ? Math.max(0, innerH) : extent;
              const rowW = horizontalList ? extent : Math.max(0, innerW);
              box[co] = rowTop;
              box[co + 1] = horizontalList ? innerY : rowTop;
              box[co + 2] = rowW;
              box[co + 3] = rowH;
              const insideClip = st.clip === 0 || innerX < x + w && innerX + rowW > x && rowTop < y + h && rowTop + rowH > y;
              const insideViewport = innerX + rowW > 0 && rowTop + rowH > 0 && innerX < vw && rowTop < vh;
              visible[c2] = selfVisible && insideClip && insideViewport && rowW > 0 && rowH > 0 ? 1 : 0;
              let end2 = scene.nextSibling[c2], up = scene.parent[c2];
              while (end2 === -1 && up >= 0 && up !== i) {
                end2 = scene.nextSibling[up];
                up = scene.parent[up];
              }
              const toExclusive2 = end2 !== -1 ? end2 : n;
              for (let j = c2; j < toExclusive2; j++) placeNode(j);
              maxRight2 = Math.max(maxRight2, rowW);
              ordinal++;
              c2 = scene.nextSibling[c2];
            }
            contentW[i] = horizontalList ? Math.max(innerW, fullSpan2) : Math.max(innerW, maxRight2);
            contentH[i] = horizontalList ? Math.max(innerH, maxRight2) : Math.max(innerH, fullSpan2);
            return;
          }
        }
        const fullSpan = rowCount * stride;
        if (rowCount > 0 && fullSpan > mainInner2) {
          const localStart = 0;
          const localEnd = horizontalList ? vw : vh;
          const overscan = Math.max(0, st.overscan | 0);
          let first = Math.floor(localStart / stride) - overscan;
          let last = Math.floor(localEnd / stride) + overscan;
          if (first < 0) first = 0;
          if (last > rowCount - 1) last = rowCount - 1;
          let ordinal = 0;
          let maxRight2 = 0;
          let c = scene.firstChild[i];
          while (c !== -1 && c < n && ordinal < first) {
            if (styles[c].absolute !== 1) ordinal++;
            c = scene.nextSibling[c];
          }
          while (c !== -1 && c < n && ordinal <= last) {
            if (styles[c].absolute === 1) {
              c = scene.nextSibling[c];
              continue;
            }
            const co = c * 4;
            let end = scene.nextSibling[c], a = scene.parent[c];
            while (end === -1 && a >= 0 && a !== i) {
              end = scene.nextSibling[a];
              a = scene.parent[a];
            }
            let toExclusive;
            if (end !== -1) toExclusive = end;
            else {
              let e = scene.nextSibling[i], p = scene.parent[i];
              while (e === -1 && p >= 0) {
                e = scene.nextSibling[p];
                p = scene.parent[p];
              }
              toExclusive = e === -1 ? n : e;
            }
            const FIT = Math.max(0, st.itemExtent - 4);
            const authoredH = styles[c].h;
            const needsInject = authoredH < 0;
            const needsCap = authoredH >= 0 && authoredH > FIT;
            if (needsInject || needsCap) {
              styles[c].h = FIT;
              for (let j = toExclusive - 1; j >= c; j--) measureNode(j);
              styles[c].h = authoredH;
              intrinsicH[c] = Math.min(intrinsicH[c], FIT);
            } else {
              for (let j = toExclusive - 1; j >= c; j--) measureNode(j);
            }
            const rowTop = horizontalList ? innerY : innerY + ordinal * stride;
            const rowH = horizontalList ? Math.max(0, innerH) : st.itemExtent;
            const rowW = horizontalList ? st.itemExtent : Math.max(0, innerW);
            box[co] = horizontalList ? innerX + ordinal * stride : innerX;
            box[co + 1] = rowTop;
            box[co + 2] = rowW;
            box[co + 3] = rowH;
            const insideClip = st.clip === 0 || innerX < x + w && innerX + rowW > x && rowTop < y + h && rowTop + rowH > y;
            const insideViewport = innerX + rowW > 0 && rowTop + rowH > 0 && innerX < vw && rowTop < vh;
            visible[c] = selfVisible && insideClip && insideViewport && rowW > 0 && rowH > 0 ? 1 : 0;
            for (let j = c; j < toExclusive; j++) placeNode(j);
            maxRight2 = Math.max(maxRight2, rowW);
            ordinal++;
            c = scene.nextSibling[c];
          }
          contentW[i] = horizontalList ? Math.max(innerW, fullSpan) : Math.max(innerW, maxRight2);
          contentH[i] = horizontalList ? Math.max(innerH, maxRight2) : Math.max(innerH, fullSpan);
          return;
        }
      }
      let k = 0;
      for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
        if (styles[c].absolute === 1) continue;
        kids[k++] = c;
      }
      const horizontal = st.dir === 0;
      const mainInner = horizontal ? innerW : innerH;
      const crossInner = horizontal ? innerH : innerW;
      const gap = nonNeg(f(st.gap));
      const scrollShift = i === 0 ? scrollY : 0;
      for (let j = 0; j < k; j++) {
        const cs = styles[kids[j]];
        const explicit = horizontal ? cs.w : cs.h;
        const crossExplicit = horizontal ? cs.h : cs.w;
        const intrinsicMain = horizontal ? intrinsicW[kids[j]] : intrinsicH[kids[j]];
        const intrinsicCross = horizontal ? intrinsicH[kids[j]] : intrinsicW[kids[j]];
        sizes[j] = explicit >= 0 ? Math.max(horizontal ? cs.minW : cs.minH, explicit) : Math.max(horizontal ? cs.minW : cs.minH, intrinsicMain);
        autoCross[j] = 0;
        if (crossExplicit >= 0) crosses[j] = crossExplicit;
        else {
          crosses[j] = Math.min(crossInner, intrinsicCross);
          autoCross[j] = 1;
        }
      }
      let maxRight = 0, maxBottom = 0;
      const isGrid = kinds[i] === W.Grid && st.columns > 0 && k > 0;
      if (isGrid) {
        const cols = Math.min(Math.max(1, st.columns | 0), k);
        const cellW = Math.max(0, (mainInner - gap * (cols - 1)) / cols);
        const rows = Math.ceil(k / cols);
        const rowH = rows > 0 ? Math.max(0, (crossInner - gap * (rows - 1)) / rows) : 0;
        for (let j = 0; j < k; j++) {
          const c = kids[j];
          const co = c * 4;
          const col = j % cols;
          const row = (j - col) / cols;
          const cx = innerX + col * (cellW + gap);
          const cy = innerY + row * (rowH + gap);
          const cw = cellW;
          const ch = rowH;
          box[co] = cx;
          box[co + 1] = cy;
          box[co + 2] = cw;
          box[co + 3] = ch;
          const insideClip = st.clip === 0 || cx < x + w && cx + cw > x && cy < y + h && cy + ch > y;
          visible[c] = selfVisible && insideClip && cw > 0 && ch > 0 ? 1 : 0;
          maxRight = Math.max(maxRight, cx + cw - innerX);
          maxBottom = Math.max(maxBottom, cy + ch - innerY);
        }
        contentW[i] = Math.max(innerW, maxRight);
        contentH[i] = Math.max(innerH, maxBottom);
        return;
      }
      const wrap = st.wrap === 1;
      let lines = 1;
      if (wrap && k > 0) {
        let lineUsed2 = 0;
        for (let j = 0; j < k; j++) {
          const need = nonNeg(sizes[j]) + (j > 0 && lineOf[kids[j - 1]] === lineOf[kids[j]] ? gap : 0);
          if (lineUsed2 > 0 && lineUsed2 + gap + nonNeg(sizes[j]) > mainInner) {
            lines++;
            lineUsed2 = nonNeg(sizes[j]);
          } else lineUsed2 += need;
        }
      }
      lineStart.fill(0, 0, lines + 1);
      let line = 0;
      let lineUsed = 0;
      lineStart[0] = 0;
      for (let j = 0; j < k; j++) {
        const want = nonNeg(sizes[j]) + (lineUsed > 0 ? gap : 0);
        if (wrap && lineUsed > 0 && lineUsed + want > mainInner) {
          lineStart[line + 1] = j;
          line++;
          lineUsed = nonNeg(sizes[j]);
        } else lineUsed += want;
        lineOf[kids[j]] = line;
      }
      lineStart[lines] = k;
      for (let ln = 0; ln < lines; ln++) {
        lineFrom[ln] = lineStart[ln];
        lineTo[ln] = lineStart[ln + 1];
      }
      for (let ln = 0; ln < lines; ln++) {
        const from = lineFrom[ln], to = lineTo[ln];
        let usedMain = 0;
        for (let j = from; j < to; j++) usedMain += nonNeg(sizes[j]);
        const gapTotal = to - from > 1 ? gap * (to - from - 1) : 0;
        const slack = mainInner - gapTotal - usedMain;
        if (slack < 0) {
          let deficit = -slack;
          for (let pass = 0; pass <= to - from && deficit > 0; pass++) {
            let shrinkSum = 0;
            for (let j = from; j < to; j++) {
              if (shrunk[j] !== 0) continue;
              shrinkSum += Math.max(0, f(styles[kids[j]].shrink));
            }
            if (shrinkSum <= 0) break;
            const perShrink = deficit / shrinkSum;
            let given = 0;
            for (let j = from; j < to; j++) {
              if (shrunk[j] !== 0) continue;
              const factor = Math.max(0, f(styles[kids[j]].shrink));
              if (factor <= 0) continue;
              const floor = horizontal ? styles[kids[j]].minW : styles[kids[j]].minH;
              const room = nonNeg(sizes[j] - nonNeg(floor));
              const take = Math.min(perShrink * factor, room);
              sizes[j] -= take;
              given += take;
              if (take >= room) shrunk[j] = 1;
            }
            if (given <= 0) break;
            deficit -= given;
          }
        } else {
          let growSum = 0;
          for (let j = from; j < to; j++) growSum += Math.max(0, f(styles[kids[j]].grow));
          const perGrow = growSum > 0 ? slack / growSum : 0;
          for (let j = from; j < to; j++) {
            sizes[j] += perGrow * Math.max(0, f(styles[kids[j]].grow));
          }
        }
        for (let j = from; j < to; j++) {
          if (autoCross[j] === 1) {
            crosses[j] = Math.min(crossInner, horizontal ? intrinsicH[kids[j]] : intrinsicW[kids[j]]);
          }
        }
      }
      for (let j = 0; j < k; j++) shrunk[j] = 0;
      for (let ln = 0; ln < lines; ln++) {
        let lineMax = 0;
        const from = lineFrom[ln], to = lineTo[ln];
        for (let j = from; j < to; j++) lineMax = Math.max(lineMax, nonNeg(crosses[j]));
        lineHeights[ln] = lineMax;
      }
      if (lines === 1) lineHeights[0] = Math.max(crossInner, lineHeights[0]);
      if (st.align === 3) {
        for (let j = 0; j < k; j++) {
          if (autoCross[j] === 0) continue;
          const target = lineHeights[lineOf[kids[j]]];
          if (target !== void 0) crosses[j] = Math.max(nonNeg(crosses[j]), target);
        }
      }
      let crossRun = 0;
      for (let ln = 0; ln < lines; ln++) {
        crossBase[ln] = crossRun;
        crossRun += lineHeights[ln];
      }
      for (let ln = 0; ln < lines; ln++) {
        const from = lineFrom[ln], to = lineTo[ln];
        let usedMain = 0;
        for (let j = from; j < to; j++) usedMain += nonNeg(sizes[j]);
        const gapTotal = to - from > 1 ? gap * (to - from - 1) : 0;
        const free = nonNeg(mainInner - gapTotal - usedMain);
        let cursor = 0;
        let spacing = gap;
        switch (st.justify) {
          case 1:
            cursor = free / 2;
            break;
          case 2:
            cursor = free;
            break;
          case 3:
            spacing = to - from > 1 ? gap + free / (to - from - 1) : gap;
            break;
          case 4:
            cursor = to > from ? free / (2 * (to - from)) : 0;
            spacing = to > from ? gap + free / (to - from) : gap;
            break;
          case 5:
            cursor = to > from ? free / (to - from + 1) : 0;
            spacing = to > from ? gap + free / (to - from + 1) : gap;
            break;
          default:
            break;
        }
        for (let j = from; j < to; j++) {
          positions[j] = cursor;
          cursor += nonNeg(sizes[j]) + spacing;
          switch (st.align) {
            case 1:
              crossPos[j] = crossBase[ln] + (lineHeights[ln] - nonNeg(crosses[j])) / 2;
              break;
            case 2:
              crossPos[j] = crossBase[ln] + lineHeights[ln] - nonNeg(crosses[j]);
              break;
            default:
              crossPos[j] = crossBase[ln];
              break;
          }
        }
      }
      for (let j = 0; j < k; j++) {
        const c = kids[j];
        const cs = styles[c];
        const co = c * 4;
        const mw = nonNeg(sizes[j]);
        const cw = nonNeg(crosses[j]);
        const cx = horizontal ? innerX + positions[j] : innerX + crossPos[j];
        const cy = (horizontal ? innerY + crossPos[j] : innerY + positions[j]) - scrollShift;
        const cWidth = horizontal ? mw : cw;
        const cHeight = horizontal ? cw : mw;
        const bx = cx + f(cs.marL);
        const by = cy + f(cs.marT);
        const bw = nonNeg(cWidth - f(cs.marL) - f(cs.marR));
        const bh = nonNeg(cHeight - f(cs.marT) - f(cs.marB));
        box[co] = bx;
        box[co + 1] = by;
        box[co + 2] = bw;
        box[co + 3] = bh;
        const insideClip = st.clip === 0 || bx < x + w && bx + bw > x && by < y + h && by + bh > y;
        const insideViewport = bx + bw > 0 && by + bh > 0 && bx < vw && by < vh;
        visible[c] = selfVisible && insideClip && insideViewport && bw > 0 && bh > 0 ? 1 : 0;
        maxRight = Math.max(maxRight, bx + bw - innerX);
        maxBottom = Math.max(maxBottom, by + bh - innerY + scrollShift);
      }
      for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
        const cs = styles[c];
        if (cs.absolute !== 1) continue;
        const co = c * 4;
        const aw = cs.w >= 0 ? cs.w : Math.min(innerW, intrinsicW[c]);
        const ah = cs.h >= 0 ? cs.h : Math.min(innerH, intrinsicH[c]);
        const bx = x + f(cs.x) + f(cs.marL);
        const by = y + f(cs.y) + f(cs.marT) - scrollShift;
        const bw = nonNeg(aw - f(cs.marL) - f(cs.marR));
        const bh = nonNeg(ah - f(cs.marT) - f(cs.marB));
        box[co] = bx;
        box[co + 1] = by;
        box[co + 2] = bw;
        box[co + 3] = bh;
        const insideClip = st.clip === 0 || bx < x + w && bx + bw > x && by < y + h && by + bh > y;
        visible[c] = selfVisible && insideClip && bw > 0 && bh > 0 ? 1 : 0;
        maxRight = Math.max(maxRight, bx + bw - innerX);
        maxBottom = Math.max(maxBottom, by + bh - innerY + scrollShift);
      }
      contentW[i] = Math.max(innerW, maxRight);
      contentH[i] = Math.max(innerH, maxBottom);
    };
    for (let i = 0; i < n; i++) {
      if (skipped[i] !== 0) continue;
      placeNode(i);
    }
    return { count: n, box, visible, contentW, contentH, textW };
  }

  // src/roseui/wire.ts
  var TE = null;
  var encoder = () => TE ??= new TextEncoder();
  function u32View(f2) {
    return new Uint32Array(f2.buffer, f2.byteOffset, f2.length);
  }
  function encodedStrings(strings) {
    const out = new Array(strings.length);
    for (let i = 0; i < strings.length; i++) out[i] = encoder().encode(strings[i]);
    return out;
  }
  function encodeDisplayList(dl) {
    if (!Number.isFinite(dl.width) || dl.width <= 0 || !Number.isFinite(dl.height) || dl.height <= 0)
      throw new Error(`ROSE frame: invalid viewport ${dl.width}x${dl.height}`);
    if (!Number.isInteger(dl.count) || dl.count < 0)
      throw new Error(`ROSE frame: invalid op count ${dl.count}`);
    const arrays = [
      ["op", dl.op.length, dl.count],
      ["node", dl.node.length, dl.count],
      ["rect", dl.rect.length, dl.count * 4],
      ["color", dl.color.length, dl.count],
      ["param0", dl.param0.length, dl.count],
      ["param1", dl.param1.length, dl.count],
      ["text", dl.text.length, dl.count]
    ];
    for (const [name, length, needed] of arrays) {
      if (length < needed)
        throw new Error(`ROSE frame: ${name} array has ${length} entries, needs ${needed}`);
    }
    const strs = encodedStrings(dl.strings);
    let table = 0;
    for (let i = 0; i < strs.length; i++) table += 4 + strs[i].length;
    const total = ROSE_HEADER_BYTES + dl.count * ROSE_OP_BYTES + table;
    const bytes = new Uint8Array(total);
    const dv = new DataView(bytes.buffer);
    dv.setUint32(0, ROSE_MAGIC, true);
    dv.setUint16(4, ROSE_WIRE_VERSION, true);
    dv.setUint16(6, (dl.strings.length > 0 ? 1 : 0) | dl.flags & 2, true);
    dv.setFloat32(8, dl.width, true);
    dv.setFloat32(12, dl.height, true);
    dv.setUint32(16, dl.count, true);
    dv.setUint32(20, dl.strings.length, true);
    dv.setUint32(24, 0, true);
    dv.setUint32(28, 0, true);
    const rectU = u32View(dl.rect);
    const p0U = u32View(dl.param0);
    const p1U = u32View(dl.param1);
    for (let o = 0; o < dl.count; o++) {
      const b = ROSE_HEADER_BYTES + o * ROSE_OP_BYTES;
      dv.setUint8(b + 0, dl.op[o]);
      dv.setUint8(b + 1, 0);
      dv.setUint16(b + 2, 0, true);
      dv.setUint32(b + 4, dl.node[o], true);
      dv.setUint32(b + 8, rectU[o * 4 + 0], true);
      dv.setUint32(b + 12, rectU[o * 4 + 1], true);
      dv.setUint32(b + 16, rectU[o * 4 + 2], true);
      dv.setUint32(b + 20, rectU[o * 4 + 3], true);
      dv.setUint32(b + 24, dl.color[o], true);
      dv.setUint32(b + 28, p0U[o], true);
      dv.setUint32(b + 32, p1U[o], true);
      dv.setUint32(b + 36, dl.text[o], true);
    }
    let off = ROSE_HEADER_BYTES + dl.count * ROSE_OP_BYTES;
    for (let i = 0; i < strs.length; i++) {
      dv.setUint32(off, strs[i].length, true);
      off += 4;
      bytes.set(strs[i], off);
      off += strs[i].length;
    }
    return bytes;
  }

  // src/roseui/paint.ts
  var withAlpha = (c, a) => {
    const t = a < 0 ? 0 : a > 1 ? 1 : a;
    return ((Math.round(t * 255) & 255) << 24 | c & 16777215) >>> 0;
  };
  var scaleAlpha = (c, factor) => {
    if (factor >= 1) return c >>> 0;
    const k = factor <= 0 ? 0 : factor;
    const a = Math.round((c >>> 24 & 255) * k) & 255;
    return (a << 24 | c & 16777215) >>> 0;
  };
  var blend = (a, b, t) => {
    const k = t < 0 ? 0 : t > 1 ? 1 : t;
    const ar = a >>> 16 & 255, ag = a >>> 8 & 255, ab = a & 255;
    const br = b >>> 16 & 255, bg = b >>> 8 & 255, bb = b & 255;
    const r = Math.round(ar + (br - ar) * k);
    const g = Math.round(ag + (bg - ag) * k);
    const bl = Math.round(ab + (bb - ab) * k);
    return ((a >>> 24 & 255) << 24 | r << 16 | g << 8 | bl) >>> 0;
  };
  function stateColors(rawBg, rawFg, state, variant, palette) {
    let bg = rawBg, fg = rawFg;
    switch (variant) {
      case 1:
        bg = palette.surfaceAlt;
        fg = palette.onSurface;
        break;
      // neutral
      case 2:
        bg = palette.danger;
        fg = palette.onBrand;
        break;
      case 3:
        bg = palette.success;
        fg = palette.onBrand;
        break;
      case 4:
        bg = palette.warning;
        fg = palette.onBrand;
        break;
      case 5:
        bg = palette.info;
        fg = palette.onBrand;
        break;
      case 6:
        bg = withAlpha(rawBg, 0);
        break;
      // outline
      case 7:
        bg = withAlpha(rawBg, 0);
        break;
      // ghost
      default:
        break;
    }
    const outlineish = variant === 6;
    let border = outlineish ? palette.outline : 0;
    let borderWidth = 0;
    switch (state) {
      case 1:
        bg = blend(bg, palette.onBrand, 0.14);
        break;
      // hover
      case 2:
        bg = blend(bg, palette.shadow, 0.26);
        break;
      // pressed
      case 3:
        border = palette.info;
        borderWidth = 2;
        break;
      // focus ring
      case 4:
        bg = withAlpha(bg, 0.42);
        fg = withAlpha(fg, 0.45);
        break;
      // disabled
      default:
        break;
    }
    if (outlineish) {
      border = blend(border, palette.brand, 0.35);
      borderWidth = Math.max(borderWidth, 1);
    }
    return { bg, fg, border: borderWidth > 0 ? border : 0 };
  }
  function paintScene(scene, layout, theme) {
    const n = Math.min(scene.count, layout.count);
    const kinds = scene.kind;
    const styles = scene.style;
    const strings = scene.strings;
    const box = layout.box;
    const visible = layout.visible;
    const advanceOf = layout.textW;
    const palette = theme.palette;
    const elev = theme.elevation;
    const strAt = (idx) => idx >= 0 && idx < strings.length ? strings[idx] : idx - strings.length < extra.length ? extra[idx - strings.length] : "";
    const extra = [];
    const internLabel = (label) => {
      extra.push(label);
      return strings.length + extra.length - 1;
    };
    const gradBits = new Uint32Array(1);
    const gradView = new Float32Array(gradBits.buffer);
    const fadeOf = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const own = styles[i].opacity;
      const parent = scene.parent[i];
      const inherited = i > 0 && parent >= 0 ? fadeOf[parent] : 1;
      fadeOf[i] = own >= 1 ? inherited : inherited * Math.max(0, own);
    }
    let activeFade = 1;
    const forEachOp = (i, emit, sizing = false) => {
      const s = styles[i];
      const kind = kinds[i];
      const x = box[i * 4], y = box[i * 4 + 1], w = box[i * 4 + 2], h = box[i * 4 + 3];
      const ti = s.textIdx;
      const resolved = stateColors(s.bg, s.fg, s.state, s.variant, palette);
      const bg = resolved.bg;
      const fg = resolved.fg;
      const stateBorder = resolved.border;
      const radius = Math.min(s.radius, Math.min(w, h) * 0.5);
      const tx = x + s.padL, ty = y + s.padT;
      const tw = Math.max(0, w - s.padL - s.padR), th = Math.max(0, h - s.padT - s.padB);
      const elevation = s.state === 4 ? 0 : s.elevation;
      if (elevation > 0) {
        const ei = elev.length ? Math.min(Math.max(elevation | 0, 0), elev.length - 1) : -1;
        const alpha = ei >= 0 ? elev[ei].alpha : 0;
        const blur = ei >= 0 ? elev[ei].blur : 0;
        const oy = ei >= 0 ? elev[ei].y : 0;
        emit(OP.Shadow, i, x, y, w, h, withAlpha(palette.shadow, alpha), blur, oy, NO_STRING);
      }
      if (s.clip === 1) emit(OP.Clip, i, x, y, w, h, 0, 0, 0, NO_STRING);
      if (s.gradientTo === 0 && (bg >>> 24 & 255) > 0) {
        if (radius > 0) emit(OP.RoundedRect, i, x, y, w, h, bg, radius, 0, NO_STRING);
        else emit(OP.Rect, i, x, y, w, h, bg, 0, 0, NO_STRING);
      }
      if (s.gradientTo !== 0) {
        gradBits[0] = s.gradientTo >>> 0;
        emit(OP.Gradient, i, x, y, w, h, bg, s.gradientAngle, gradView[0], NO_STRING);
      }
      if (kind === W.Image && s.srcIdx >= 0)
        emit(OP.Image, i, x, y, w, h, bg, radius, 0, s.srcIdx);
      if (s.borderW > 0)
        emit(OP.Border, i, x, y, w, h, s.borderColor, radius, s.borderW, NO_STRING);
      if (stateBorder > 0) {
        emit(
          OP.Shadow,
          i,
          x - 1,
          y - 1,
          w + 2,
          h + 2,
          withAlpha(stateBorder, 0.35),
          8,
          0,
          NO_STRING
        );
        emit(
          OP.Border,
          i,
          x - 1,
          y - 1,
          w + 2,
          h + 2,
          stateBorder,
          radius > 0 ? radius + 1 : 0,
          2,
          NO_STRING
        );
      }
      if (ti >= 0 && strAt(ti).length > 0 && kind !== W.Avatar && kind !== W.Icon && kind !== W.Native && tw > 0 && th > 0) {
        const chartLabel = kind === W.Chart ? Math.min(th * 0.3, s.lineHeight + 6) : th;
        const clipText = kind === W.Input;
        if (clipText) emit(OP.Clip, i, tx, ty, tw, chartLabel, 0, 0, 0, NO_STRING);
        let textX = tx;
        if (s.textAlign !== 0) {
          const slack = Math.max(0, tw - advanceOf[i]);
          textX = s.textAlign === 1 ? tx + slack * 0.5 : tx + slack;
        }
        emit(OP.Text, i, textX, ty, tw, chartLabel, fg, s.fontSize, s.fontWeight, ti);
        if (clipText) emit(OP.Restore, i, 0, 0, 0, 0, 0, 0, 0, NO_STRING);
      }
      switch (kind) {
        case W.Native:
          emit(OP.Native, i, x, y, w, h, 0, 0, 0, s.srcIdx);
          break;
        case W.Progress:
        case W.Slider: {
          const ratio = s.max > 0 ? Math.min(Math.max(s.value / s.max, 0), 1) : 0;
          const band = Math.max(3, Math.min(8, h * 0.25));
          const by = y + (h - band) * 0.5;
          const br = Math.min(band * 0.5, 4);
          emit(OP.RoundedRect, i, x, by, w, band, s.bg, br, 0, NO_STRING);
          if (ratio > 0)
            emit(OP.RoundedRect, i, x, by, w * ratio, band, fg, br, 0, NO_STRING);
          if (kind === W.Slider) {
            const knob = Math.max(10, Math.min(22, h * 0.5));
            const kx = x + w * ratio - knob * 0.5;
            emit(
              OP.Circle,
              i,
              kx,
              y + (h - knob) * 0.5,
              knob,
              knob,
              palette.surfaceRaised,
              0,
              0,
              NO_STRING
            );
            emit(
              OP.Border,
              i,
              kx,
              y + (h - knob) * 0.5,
              knob,
              knob,
              fg,
              knob * 0.5,
              2,
              NO_STRING
            );
          }
          break;
        }
        case W.Switch: {
          const trackH = Math.max(12, Math.min(h, 28));
          const ty2 = y + (h - trackH) * 0.5;
          const on = s.active === 1;
          emit(
            OP.RoundedRect,
            i,
            x,
            ty2,
            w,
            trackH,
            on ? palette.brand : palette.outlineSoft,
            trackH * 0.5,
            0,
            NO_STRING
          );
          const knob = trackH - 4;
          const kx = on ? x + w - knob - 2 : x + 2;
          emit(
            OP.Circle,
            i,
            kx,
            ty2 + 2,
            knob,
            knob,
            palette.onBrand,
            0,
            0,
            NO_STRING
          );
          break;
        }
        case W.Divider:
          emit(OP.Line, i, x, y + h * 0.5, x + w, y + h * 0.5, s.bg, s.h > 0 ? s.h : 1, 0, NO_STRING);
          break;
        case W.Avatar:
        case W.Icon:
          emit(
            OP.Text,
            i,
            x,
            y,
            w,
            h,
            fg,
            s.fontSize,
            s.fontWeight,
            ti >= 0 && strAt(ti).length > 0 ? ti : NO_STRING
          );
          break;
        case W.Chart: {
          const bars = Math.max(1, Math.min(16, s.columns > 0 ? s.columns | 0 : 4));
          const bw = w / bars;
          const labelH = ti >= 0 && strAt(ti).length > 0 ? Math.min(h * 0.3, s.lineHeight + 6) : 0;
          const plotY = y + labelH;
          const plotH = Math.max(0, h - labelH);
          const captionFs = Math.max(8, Math.min(11, s.fontSize));
          for (let b = 0; b < bars; b++) {
            const frac = 0.25 + 0.7 * ((b * 7 + 3) % 11 / 10);
            const bh = plotH * frac;
            emit(
              OP.Rect,
              i,
              x + b * bw,
              plotY + plotH - bh,
              Math.max(0, bw - 1),
              bh,
              palette.brand,
              0,
              0,
              NO_STRING
            );
            const pct = Math.round(frac * 100);
            const label = String(pct);
            emit(
              OP.Text,
              i,
              x + b * bw,
              Math.max(y, plotY + plotH - bh - captionFs - 2),
              Math.max(0, bw - 1),
              captionFs + 2,
              // The sizing pass ignores the text slot; interning there would
              // add labels that no op references and the remap drops anyway.
              palette.onSurface,
              captionFs,
              400,
              sizing ? NO_STRING : internLabel(label)
            );
          }
          break;
        }
        case W.Table: {
          const seps = Math.max(1, Math.min(15, Math.floor(h / 32) - 1));
          for (let r = 0; r < seps; r++) {
            const ly = y + (r + 1) / (seps + 1) * h;
            emit(OP.Line, i, x, ly, x + w, ly, palette.outlineSoft, 1, 0, NO_STRING);
          }
          break;
        }
        case W.Tabs: {
          const active = Math.max(0, s.value | 0);
          let band = -1;
          let ordinal = 0;
          for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
            if (ordinal === active) {
              band = c;
              break;
            }
            ordinal++;
          }
          if (band >= 0) {
            const co = band * 4;
            emit(OP.Rect, i, box[co], y + h - 3, box[co + 2], 3, palette.brand, 0, 0, NO_STRING);
          } else {
            const tabs = Math.max(1, s.columns | 0);
            const tw2 = w / tabs;
            const idx = Math.min(active, tabs - 1);
            emit(OP.Rect, i, x + idx * tw2, y + h - 3, tw2, 3, palette.brand, 0, 0, NO_STRING);
          }
          break;
        }
      }
    };
    const isVisible = (i) => i < visible.length && visible[i] !== 0;
    const subtreeEnd = new Int32Array(n);
    for (let i = 0; i < n; i++) subtreeEnd[i] = i;
    for (let i = n - 1; i >= 1; i--) {
      const p2 = scene.parent[i];
      if (p2 >= 0 && p2 < n && subtreeEnd[p2] < subtreeEnd[i]) subtreeEnd[p2] = subtreeEnd[i];
    }
    let cap = 0;
    const countSink = () => {
      cap++;
    };
    for (let i = 0; i < n; i++) if (isVisible(i)) {
      activeFade = fadeOf[i];
      forEachOp(i, countSink, true);
    }
    for (let i = 0; i < n; i++) if (isVisible(i) && styles[i].clip === 1) cap++;
    const op = new Uint8Array(cap);
    const node = new Uint32Array(cap);
    const rect = new Float32Array(cap * 4);
    const color = new Uint32Array(cap);
    const param0 = new Float32Array(cap);
    const param1 = new Float32Array(cap);
    const text = new Uint32Array(cap);
    let p = 0;
    const writeSink = (o, nd, x, y, w, h, c, q0, q1, t) => {
      op[p] = o;
      node[p] = nd;
      rect[p * 4] = x;
      rect[p * 4 + 1] = y;
      rect[p * 4 + 2] = w;
      rect[p * 4 + 3] = h;
      color[p] = activeFade >= 1 ? c : scaleAlpha(c, activeFade);
      param0[p] = q0;
      param1[p] = q1;
      text[p] = t;
      p++;
    };
    {
      const pending = [];
      const closeTop = () => {
        const top = pending.pop();
        writeSink(
          OP.Restore,
          top,
          box[top * 4],
          box[top * 4 + 1],
          box[top * 4 + 2],
          box[top * 4 + 3],
          0,
          0,
          0,
          NO_STRING
        );
      };
      for (let i = 0; i < n; i++) {
        if (!isVisible(i)) continue;
        for (let k = pending.length - 1; k >= 0; k--) {
          if (subtreeEnd[pending[k]] < i) closeTop();
          else break;
        }
        activeFade = fadeOf[i];
        forEachOp(i, writeSink);
        if (styles[i].clip === 1) {
          pending.push(i);
          if (subtreeEnd[i] === i) closeTop();
        }
      }
      while (pending.length > 0) closeTop();
    }
    if (p !== cap) throw new Error(`paintScene: op count mismatch (${p} != ${cap})`);
    const width = n > 0 ? box[2] : 0;
    const height = n > 0 ? box[3] : 0;
    const all = strings.concat(extra);
    const remap = new Uint32Array(all.length).fill(NO_STRING);
    let kept = 0;
    for (let o = 0; o < cap; o++) {
      const t = text[o];
      if (t !== NO_STRING && t < all.length && remap[t] === NO_STRING) {
        remap[t] = kept++;
      }
    }
    const lean = new Array(kept);
    for (let i = 0; i < all.length; i++) {
      const slot = remap[i];
      if (slot !== NO_STRING) lean[slot] = all[i];
    }
    for (let o = 0; o < cap; o++) {
      const t = text[o];
      if (t !== NO_STRING && t < all.length) text[o] = remap[t];
    }
    const draft = {
      count: cap,
      op,
      node,
      rect,
      color,
      param0,
      param1,
      text,
      strings: lean,
      flags: theme.name === "dark" ? 2 : 0,
      width,
      height,
      hash: ""
    };
    return draft;
  }

  // src/roseui/animation.ts
  var EASINGS = /* @__PURE__ */ new Set(["linear", "ease-in", "ease-out", "ease-in-out"]);
  var clamp01 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
  var PROPERTY_READ = {
    opacity: (s) => s.opacity,
    radius: (s) => s.radius,
    colorAlpha: (s) => (s.bg >>> 24 & 255) / 255
  };
  function ease(style, t) {
    const k = clamp01(Number.isFinite(t) ? t : 0);
    if (style === "ease-in") return k * k * k;
    if (style === "ease-out") return 1 - (1 - k) * (1 - k) * (1 - k);
    if (style === "ease-in-out") return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    return k;
  }
  var RoseTimeline = class {
    constructor(scene, clock) {
      __publicField(this, "scene");
      __publicField(this, "clock");
      __publicField(this, "tracks", []);
      /** Authored translation per node+axis; translation is not part of RoseStyle. */
      __publicField(this, "originalOffsets", /* @__PURE__ */ new Map());
      /** The authored packed color per node, so a colorAlpha chain restores hue too. */
      __publicField(this, "originalBg", /* @__PURE__ */ new Map());
      __publicField(this, "nextId", 1);
      __publicField(this, "time");
      __publicField(this, "offsets");
      /** The instant the last encoded frame was painted at, or NaN before one. */
      __publicField(this, "paintedAt", Number.NaN);
      /** The instant of the most recent landing, or NaN when none settled yet. */
      __publicField(this, "landedAt", Number.NaN);
      /** Tracks that are live right now (running, waiting or looping). */
      __publicField(this, "live", 0);
      this.scene = scene;
      this.clock = typeof clock === "function" ? () => clock() : () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : 0;
      this.time = this.clock();
      this.offsets = new Float32Array(scene.count * 2);
    }
    get currentTime() {
      return this.time;
    }
    get activeCount() {
      return this.tracks.length;
    }
    /** Record that the frame just encoded was painted at `currentTime`. */
    markFrame() {
      this.paintedAt = this.time;
    }
    /** True when the next frame differs from the cached one: a live track paints
     *  at the new instant, or a tween landed after the last painted frame and
     *  its final value must be encoded once. Afterwards the idle cache answers. */
    get frameStale() {
      return this.live > 0 || this.landedAt !== this.paintedAt;
    }
    /** Map an action id (or a scene index) to a node index; -1 when absent. */
    resolve(target) {
      if (typeof target === "number")
        return Number.isInteger(target) && target >= 0 && target < this.scene.count ? target : -1;
      for (let i = 0; i < this.scene.count; i++) {
        const s = this.scene.style[i];
        if (s.actionIdx >= 0 && this.scene.strings[s.actionIdx] === target) return i;
      }
      return -1;
    }
    /** The value painted right now for one node+property. */
    value(index, property) {
      if (property === "x") return this.offsets[index * 2] ?? 0;
      if (property === "y") return this.offsets[index * 2 + 1] ?? 0;
      return PROPERTY_READ[property](this.scene.style[index]);
    }
    /**
     * Queue an animation. Replacing a live track on the same node+property keeps
     * the replacement chain's authored value for cancel(), and starts the new
     * track from the value on screen when `from` is omitted. A new id for the
     * same node+property takes over; an id already used by another node is an
     * error, so "cancel by id" can never hit the wrong node.
     */
    animate(spec) {
      const index = this.resolve(spec.target);
      if (index < 0) throw new Error(`roseui animation: unknown target ${String(spec.target)}`);
      const authored = spec.property;
      const property = authored === "translateX" ? "x" : authored === "translateY" ? "y" : authored;
      if (!(property in PROPERTY_READ || property === "x" || property === "y"))
        throw new Error(`roseui animation: unknown property ${String(authored)}`);
      if (!(Number.isFinite(spec.to) && Number.isFinite(spec.from ?? 0) && Number.isFinite(spec.duration)))
        throw new Error("roseui animation: from, to and duration must be finite");
      if (spec.duration < 0) throw new Error("roseui animation: duration must not be negative");
      if (spec.delay !== void 0 && !(Number.isFinite(spec.delay) && spec.delay >= 0))
        throw new Error("roseui animation: delay must be a non-negative number");
      const easing = spec.easing ?? "linear";
      if (!EASINGS.has(easing)) throw new Error(`roseui animation: unknown easing ${easing}`);
      const id = typeof spec.id === "string" && spec.id.length > 0 ? spec.id : `anim-${this.nextId++}`;
      const owner = this.tracks.find((t) => t.index === index && t.property === property);
      const idOwner = this.tracks.find((t) => t.id === id);
      if (idOwner && idOwner !== owner) throw new Error(`roseui animation: id ${id} is in use`);
      const at = this.clock();
      const current = this.value(index, property);
      const offsetKey = index * 2 + (property === "y" ? 1 : 0);
      if ((property === "x" || property === "y") && !this.originalOffsets.has(offsetKey))
        this.originalOffsets.set(offsetKey, this.offsets[offsetKey] ?? 0);
      if (!this.originalBg.has(index)) this.originalBg.set(index, this.scene.style[index].bg >>> 0);
      this.tracks = this.tracks.filter((t) => t !== owner && t !== idOwner);
      const authoredBg = this.originalBg.get(index);
      const track = {
        id,
        index,
        property,
        from: Number.isFinite(spec.from) ? spec.from : current,
        to: spec.to,
        start: at + (spec.delay ?? 0),
        duration: spec.duration,
        easing,
        loop: spec.loop === true,
        originalValue: owner ? owner.originalValue : current,
        originalBg: authoredBg,
        color: owner ? owner.color : authoredBg
      };
      this.tracks.push(track);
      this.live = this.tracks.length;
      if (track.start <= at) {
        this.time = at;
        this.write(track, track.from);
      }
      return { id, cancel: () => {
        this.cancelById(id);
      } };
    }
    /** Cancel one id, or every track with no argument. Each cancelled track puts
     *  its authored value back, so the next frame is the untouched scene. */
    cancel(id) {
      if (id === void 0 || id === null) {
        const active = this.tracks.slice();
        this.tracks = [];
        for (let i = active.length - 1; i >= 0; i--) this.restoreTrack(active[i]);
      } else {
        const t = this.tracks.find((x) => x.id === id);
        if (!t) return;
        this.tracks = this.tracks.filter((x) => x !== t);
        this.restoreTrack(t);
      }
      this.live = this.tracks.length;
      this.dropSpentSnapshots();
    }
    /** Cancel exactly the track this handle owns, leaving any replacement that
     *  took over the same node+property alive. */
    cancelById(id) {
      const t = this.tracks.find((x) => x.id === id);
      if (!t) return;
      this.tracks = this.tracks.filter((x) => x !== t);
      this.restoreTrack(t);
      this.live = this.tracks.length;
      this.dropSpentSnapshots();
    }
    /** Authored snapshots are only needed while some track can still restore. */
    dropSpentSnapshots() {
      for (const key of [...this.originalOffsets.keys()]) {
        const axis = key & 1 ? "y" : "x";
        if (!this.tracks.some((t) => t.index === key >> 1 && t.property === axis))
          this.originalOffsets.delete(key);
      }
      for (const key of [...this.originalBg.keys()]) {
        if (!this.tracks.some((t) => t.index === key)) this.originalBg.delete(key);
      }
    }
    restoreTrack(t) {
      const style = this.scene.style[t.index];
      switch (t.property) {
        case "opacity":
          style.opacity = t.originalValue;
          break;
        case "radius":
          style.radius = t.originalValue;
          break;
        case "colorAlpha":
          style.bg = t.originalBg;
          break;
        case "x":
          this.offsets[t.index * 2] = this.originalOffsets.get(t.index * 2) ?? 0;
          break;
        case "y":
          this.offsets[t.index * 2 + 1] = this.originalOffsets.get(t.index * 2 + 1) ?? 0;
          break;
      }
    }
    /**
     * Move every live track to `time` (or the injected clock) and paint it.
     * Returns true while anything is still running or waiting for its delay.
     */
    advance(time) {
      const now = typeof time === "number" && Number.isFinite(time) ? time : this.clock();
      this.time = now;
      const live = [];
      let landed = false;
      for (const t of this.tracks) {
        const elapsed = now - t.start;
        if (elapsed < 0) {
          this.write(t, t.from);
          live.push(t);
          continue;
        }
        const end = t.start + t.duration;
        if (t.loop) {
          const phase = t.duration > 0 ? elapsed % t.duration / t.duration : 0;
          this.write(t, t.from + (t.to - t.from) * ease(t.easing, phase));
          live.push(t);
          continue;
        }
        if (now < end) {
          this.write(t, t.from + (t.to - t.from) * ease(t.easing, elapsed / t.duration));
          live.push(t);
          continue;
        }
        this.write(t, t.to);
        landed = true;
      }
      this.tracks = live;
      this.live = live.length;
      if (landed) this.landedAt = now;
      return live.length > 0;
    }
    /** Paint one interpolated value. Only a real change touches the scene. */
    write(t, value) {
      const style = this.scene.style[t.index];
      switch (t.property) {
        case "opacity": {
          const v = Math.max(0, Math.min(1, value));
          if (style.opacity !== v) style.opacity = v;
          return;
        }
        case "radius": {
          const v = Math.max(0, value);
          if (style.radius !== v) style.radius = v;
          return;
        }
        case "colorAlpha": {
          const alpha = Math.round(clamp01(value) * 255) & 255;
          const bg = (alpha << 24 | t.color & 16777215) >>> 0;
          if (style.bg !== bg) style.bg = bg;
          return;
        }
        case "x": {
          const o = t.index * 2;
          if (this.offsets[o] !== value) this.offsets[o] = value;
          return;
        }
        case "y": {
          const o = t.index * 2 + 1;
          if (this.offsets[o] !== value) this.offsets[o] = value;
          return;
        }
      }
    }
    /** Shift one already-emitted op rectangle by its node's paint-only
     *  translation. Layout boxes, hit regions and the windowing cull stay put. */
    translateRect(node, rect, opIndex) {
      const x = this.offsets[node * 2] ?? 0;
      const y = this.offsets[node * 2 + 1] ?? 0;
      if (x === 0 && y === 0) return;
      const o = opIndex * 4;
      rect[o] += x;
      rect[o + 1] += y;
    }
  };

  // src/roseui/host.ts
  var ASCII_ADVANCE = [
    0.28,
    // 32 space
    0.28,
    0.36,
    0.56,
    0.56,
    0.89,
    0.67,
    0.19,
    0.33,
    0.33,
    0.39,
    0.58,
    0.28,
    0.33,
    0.28,
    0.28,
    // 33..47
    0.56,
    0.56,
    0.56,
    0.56,
    0.56,
    0.56,
    0.56,
    0.56,
    0.56,
    0.56,
    // 48..57 0..9
    0.28,
    0.28,
    0.58,
    0.58,
    0.58,
    0.56,
    1.02,
    // 58..64
    0.67,
    0.67,
    0.72,
    0.72,
    0.67,
    0.61,
    0.78,
    0.72,
    0.28,
    0.5,
    0.67,
    0.56,
    // 65..76 A..L
    0.83,
    0.72,
    0.78,
    0.67,
    0.78,
    0.72,
    0.67,
    0.61,
    0.67,
    0.67,
    0.94,
    0.67,
    0.67,
    0.61,
    // 77..90 M..Z
    0.28,
    0.28,
    0.28,
    0.47,
    0.56,
    0.33,
    // 91..96
    0.56,
    0.56,
    0.5,
    0.56,
    0.56,
    0.28,
    0.56,
    0.56,
    0.22,
    0.22,
    0.5,
    0.22,
    // 97..108 a..l
    0.83,
    0.56,
    0.56,
    0.56,
    0.56,
    0.33,
    0.5,
    0.28,
    0.56,
    0.5,
    0.72,
    0.5,
    0.5,
    0.5,
    // 109..122 m..z
    0.33,
    0.26,
    0.33,
    0.58
    // 123..126
  ];
  var COMBINING = [
    [768, 879],
    [1155, 1161],
    [1425, 1469],
    [1471, 1479],
    [1552, 1562],
    [1611, 1631],
    [1648, 1648],
    [1750, 1773],
    [1809, 1809],
    [1840, 1866],
    [1958, 1968],
    [2027, 2035],
    [2070, 2093],
    [2137, 2139],
    [2304, 2307],
    [2362, 2383],
    [2385, 2391],
    [2402, 2403],
    [3633, 3633],
    [3636, 3642],
    [3655, 3662],
    [6832, 6911],
    [7616, 7679],
    [8400, 8447],
    [65024, 65039],
    [65056, 65071],
    [917760, 917999],
    [8203, 8207],
    [8234, 8238],
    [8288, 8303],
    [65279, 65279]
  ];
  var CJK = [
    [4352, 4607],
    [11904, 12351],
    [12352, 12447],
    [12448, 12543],
    [12544, 12591],
    [12592, 12687],
    [12688, 12703],
    [12736, 12783],
    [12800, 13311],
    [13312, 19903],
    [19968, 40959],
    [40960, 42191],
    [44032, 55215],
    [63744, 64255],
    [65040, 65055],
    [65072, 65103],
    [65280, 65376],
    [65504, 65510],
    [131072, 262141]
  ];
  function inRanges(cp, rs) {
    for (let i = 0; i < rs.length; i++) {
      if (cp >= rs[i][0] && cp <= rs[i][1]) return true;
    }
    return false;
  }
  function advance(cp) {
    if (cp < 32) return 0;
    if (cp <= 126) return ASCII_ADVANCE[cp - 32];
    if (inRanges(cp, COMBINING)) return 0;
    if (inRanges(cp, CJK)) return 1;
    return 0.6;
  }
  function measureText(text, fontSize, fontWeight) {
    const fs = Number.isFinite(fontSize) ? fontSize : 0;
    const w = Number.isFinite(fontWeight) ? Math.max(100, Math.min(900, fontWeight)) : 400;
    const weightFactor = 1 + (w - 400) * 2e-4;
    const lineHeight = fs * 1.25;
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let maxEm = 0;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li].replace(/\t/g, "    ");
      let em = 0;
      for (const ch of line) em += advance(ch.codePointAt(0) ?? 0);
      if (em > maxEm) maxEm = em;
    }
    return { width: maxEm * fs * weightFactor, height: lineHeight * lines.length };
  }
  var OP_NAMES = Object.entries(OP).map(([name, code]) => [code, name]).sort((a, b) => a[0] - b[0]);

  // src/roseui/tokens.ts
  var ROSE_SPACE = [0, 2, 4, 8, 12, 16, 24, 32];
  var ROSE_RADIUS = [0, 4, 8, 12, 16, 24, 999];
  var ROSE_TYPE = {
    display: { size: 48, weight: 700, lineHeight: 56, tracking: -1.5 },
    headline: { size: 34, weight: 700, lineHeight: 42, tracking: -0.75 },
    title: { size: 22, weight: 600, lineHeight: 28, tracking: -0.25 },
    body: { size: 16, weight: 400, lineHeight: 24, tracking: 0 },
    label: { size: 14, weight: 600, lineHeight: 20, tracking: 0.4 },
    caption: { size: 12, weight: 500, lineHeight: 16, tracking: 0.5 }
  };
  var ROSE_ELEVATION = [
    { blur: 0, y: 0, alpha: 0 },
    { blur: 6, y: 2, alpha: 0.16 },
    { blur: 12, y: 4, alpha: 0.2 },
    { blur: 18, y: 6, alpha: 0.22 },
    { blur: 26, y: 10, alpha: 0.26 },
    { blur: 36, y: 14, alpha: 0.28 },
    { blur: 48, y: 20, alpha: 0.3 },
    { blur: 64, y: 28, alpha: 0.34 }
  ];
  var ROSE_MOTION = {
    fast: 120,
    normal: 240,
    slow: 400,
    ease: [0.2, 0, 0, 1],
    spring: [0.34, 1.56, 0.64, 1]
  };
  var clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  function pack(r, g, b, a = 1) {
    const aa = Math.round(clamp(a, 0, 1) * 255) & 255;
    const rr = Math.round(clamp(r, 0, 255)) & 255;
    const gg = Math.round(clamp(g, 0, 255)) & 255;
    const bb = Math.round(clamp(b, 0, 255)) & 255;
    return (aa << 24 | rr << 16 | gg << 8 | bb) >>> 0;
  }

  // src/roseui/theme.ts
  var FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "HarmonyOS Sans", "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, "Noto Sans", Helvetica, Arial, sans-serif';
  var MIN_TOUCH = 48;
  var BASE = {
    space: ROSE_SPACE,
    radius: ROSE_RADIUS,
    type: ROSE_TYPE,
    elevation: ROSE_ELEVATION,
    motion: ROSE_MOTION,
    fontFamily: FONT_FAMILY,
    minTouch: MIN_TOUCH
  };
  function lightTheme() {
    const palette = {
      brand: pack(150, 39, 79),
      onBrand: pack(255, 247, 243),
      brandSoft: pack(250, 226, 235),
      surface: pack(255, 251, 246),
      surfaceAlt: pack(249, 241, 234),
      surfaceRaised: pack(255, 255, 255),
      onSurface: pack(43, 28, 34),
      onSurfaceMuted: pack(110, 91, 99),
      outline: pack(214, 194, 197),
      outlineSoft: pack(238, 227, 224),
      success: pack(35, 122, 87),
      warning: pack(166, 96, 4),
      danger: pack(190, 48, 58),
      info: pack(45, 106, 168),
      // scrim alpha keeps onSurface legible on Tooltip, whose bg is scrim.
      scrim: pack(30, 18, 24, 0.45),
      shadow: pack(58, 28, 40)
    };
    return { ...BASE, name: "light", palette };
  }
  function darkTheme() {
    const palette = {
      brand: pack(244, 121, 159),
      onBrand: pack(38, 16, 26),
      brandSoft: pack(74, 38, 52),
      surface: pack(20, 18, 22),
      surfaceAlt: pack(28, 25, 30),
      surfaceRaised: pack(37, 33, 39),
      onSurface: pack(245, 240, 242),
      onSurfaceMuted: pack(168, 158, 166),
      outline: pack(74, 68, 76),
      outlineSoft: pack(46, 42, 49),
      success: pack(102, 209, 155),
      warning: pack(240, 183, 92),
      danger: pack(244, 118, 122),
      info: pack(120, 178, 240),
      scrim: pack(6, 5, 8, 0.62),
      shadow: pack(0, 0, 0)
    };
    return { ...BASE, name: "dark", palette };
  }
  function harmonyTheme() {
    const palette = {
      brand: pack(7, 102, 156),
      onBrand: pack(248, 252, 255),
      // blush rose is the secondary accent (avatars/chips), danger echoes it.
      brandSoft: pack(251, 230, 236),
      surface: pack(247, 250, 252),
      surfaceAlt: pack(238, 244, 248),
      surfaceRaised: pack(255, 255, 255),
      onSurface: pack(20, 34, 44),
      onSurfaceMuted: pack(96, 116, 128),
      outline: pack(196, 212, 222),
      outlineSoft: pack(226, 235, 241),
      success: pack(12, 120, 100),
      warning: pack(156, 100, 12),
      danger: pack(198, 56, 88),
      info: pack(28, 116, 190),
      scrim: pack(12, 26, 36, 0.45),
      shadow: pack(18, 38, 52)
    };
    return { ...BASE, name: "harmony", palette };
  }
  function roseTheme(name) {
    if (name === "dark") return darkTheme();
    if (name === "harmony") return harmonyTheme();
    return lightTheme();
  }

  // src/roseui/browser.ts
  var monotonicNow = () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
  var VALID_KINDS = new Set(Object.values(W));
  var num = (value, fallback) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
  var numList = (value, fallback) => {
    if (!Array.isArray(value)) return fallback.slice();
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = num(value[i], 0);
    return out;
  };
  var asObject = (value) => value && typeof value === "object" ? value : {};
  function readGlobal(name) {
    const g = globalThis;
    if (g[name] !== void 0) return g[name];
    const w = g.window;
    return w?.[name];
  }
  function asTree(value) {
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch (err) {
        throw new Error(`roseui browser engine: the injected scene is not valid JSON (${err.message})`);
      }
    }
    return value;
  }
  function mutableNode(src) {
    if (!src || typeof src !== "object")
      throw new Error("roseui browser engine: a widget node is not an object");
    const kind = src.kind;
    if (typeof kind !== "number" || !VALID_KINDS.has(kind))
      throw new Error(`roseui browser engine: unknown widget kind ${String(kind)}`);
    const props = {};
    const raw = asObject(src.props);
    for (const key of Object.keys(raw)) {
      if (key === "__proto__") continue;
      const value = raw[key];
      if (key === "params" && kind === W.Native && value && typeof value === "object" && !Array.isArray(value)) {
        const table = {};
        for (const [pk, pv] of Object.entries(value)) {
          if (pk === "__proto__") continue;
          if (typeof pv === "string" || typeof pv === "number" || typeof pv === "boolean") table[pk] = pv;
        }
        props.params = table;
        continue;
      }
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
        props[key] = value;
    }
    return { kind, props, children: [] };
  }
  function rehydrateWidget(root) {
    const rootNode = mutableNode(root);
    const stack = [
      { node: rootNode, src: root }
    ];
    while (stack.length > 0) {
      const frame = stack.pop();
      const kids = Array.isArray(frame.src.children) ? frame.src.children : [];
      for (const child of kids) {
        const node = mutableNode(child);
        frame.node.children.push(node);
        stack.push({ node, src: child });
      }
    }
    return rootNode;
  }
  function normalizeTheme(input) {
    const raw = typeof input === "string" ? asObject(parseJson(input, "theme")) : asObject(input);
    const base = roseTheme("light");
    const name = raw.name === "dark" || raw.name === "harmony" ? raw.name : "light";
    const paletteRaw = asObject(raw.palette);
    const palette = { ...base.palette };
    for (const key of Object.keys(base.palette)) {
      const value = paletteRaw[key];
      if (typeof value === "number" && Number.isFinite(value)) palette[key] = value >>> 0;
    }
    const typeRaw = asObject(raw.type);
    const type = {};
    for (const key of Object.keys(base.type)) {
      const level = asObject(typeRaw[key]);
      const b = base.type[key];
      type[key] = {
        size: num(level.size, b.size),
        weight: num(level.weight, b.weight),
        lineHeight: num(level.lineHeight, b.lineHeight),
        tracking: num(level.tracking, b.tracking)
      };
    }
    const elevationRaw = Array.isArray(raw.elevation) ? raw.elevation : base.elevation;
    const elevation = elevationRaw.map((e) => {
      const level = asObject(e);
      const b = base.elevation[0];
      return {
        blur: num(level.blur, b.blur),
        y: num(level.y, b.y),
        alpha: num(level.alpha, b.alpha)
      };
    });
    const motionRaw = asObject(raw.motion);
    const motionBase = base.motion;
    const ease2 = numList(motionRaw.ease, motionBase.ease);
    const spring = numList(motionRaw.spring, motionBase.spring);
    return {
      name,
      palette,
      space: numList(raw.space, base.space),
      radius: numList(raw.radius, base.radius),
      type,
      elevation,
      motion: {
        fast: num(motionRaw.fast, motionBase.fast),
        normal: num(motionRaw.normal, motionBase.normal),
        slow: num(motionRaw.slow, motionBase.slow),
        ease: [ease2[0] ?? 0, ease2[1] ?? 0, ease2[2] ?? 0, ease2[3] ?? 1],
        spring: [spring[0] ?? 0, spring[1] ?? 0, spring[2] ?? 0, spring[3] ?? 1]
      },
      fontFamily: typeof raw.fontFamily === "string" ? raw.fontFamily : base.fontFamily,
      minTouch: num(raw.minTouch, base.minTouch)
    };
  }
  function parseJson(text, what) {
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`roseui browser engine: the injected ${what} is not valid JSON (${err.message})`);
    }
  }
  var METRIC_CACHE_LIMIT = 4096;
  function roseCanvasMeasurer(fontFamily) {
    if (typeof document === "undefined") return null;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const family = fontFamily && fontFamily.trim().length > 0 ? fontFamily : "sans-serif";
    const cache = /* @__PURE__ */ new Map();
    return (text, fontSize, fontWeight) => {
      const fs = Number.isFinite(fontSize) ? fontSize : 0;
      const weight = Number.isFinite(fontWeight) ? Math.max(100, Math.min(900, fontWeight)) : 400;
      const value = String(text ?? "");
      const key = `${family}\0${fs}\0${weight}\0${value}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const lines = value.replace(/\r\n?/g, "\n").split("\n");
      let width = 0;
      if (fs > 0) {
        ctx.font = `${weight} ${fs}px ${family}`;
        for (const line of lines) {
          const w = ctx.measureText(line).width;
          if (w > width) width = w;
        }
      }
      const metric = { width, height: fs * 1.25 * lines.length };
      if (cache.size >= METRIC_CACHE_LIMIT) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(key, metric);
      return metric;
    };
  }
  var BrowserEngine = class {
    constructor(opts = {}) {
      __publicField(this, "opts");
      __publicField(this, "density");
      __publicField(this, "trees");
      __publicField(this, "tree", null);
      __publicField(this, "activeMinWidth", -1);
      __publicField(this, "theme", null);
      __publicField(this, "scene", null);
      __publicField(this, "measure", null);
      __publicField(this, "bytes", 0);
      __publicField(this, "width", 0);
      __publicField(this, "height", 0);
      __publicField(this, "ops", 0);
      __publicField(this, "content", 0);
      __publicField(this, "pressedAction", null);
      /** The node under the pointer. Every shell writes it through setHover, so a
       *  hover looks the same whether the pointer is a DOM event, an NSEvent or an
       *  ArkUI MouseEvent. */
      __publicField(this, "hoverAction", null);
      /** The pointer position the hover was resolved from, when the shell gave
       *  one. It re-resolves on every relayout, so a scroll moves the hover with
       *  the document instead of leaving it on the row that slid away. */
      __publicField(this, "pointerX", null);
      __publicField(this, "pointerY", null);
      /** True while the hover came from setHover (an explicit action id) rather
       *  than a position, so a relayout must not overwrite it with a stale point. */
      __publicField(this, "hoverPinned", false);
      __publicField(this, "focusAction", null);
      __publicField(this, "pristineState", []);
      /** The keyboard cursor: the action id a Tab/arrow press moved to. Distinct
       *  from focusAction only in what it PAINTS - a Button carries a hover-style
       *  cursor tint, an Input additionally paints the focus ring. */
      __publicField(this, "cursorAction", null);
      /** Interaction values keyed by action id, applied to every relayout:
       *  switches { on: 0|1 }, tabs { index }. Survives structural tree swaps. */
      __publicField(this, "switches", /* @__PURE__ */ new Map());
      __publicField(this, "tabSelections", /* @__PURE__ */ new Map());
      /** Slider values keyed by action id, stored as ratios 0..1 (value = ratio*max). */
      __publicField(this, "sliders", /* @__PURE__ */ new Map());
      /** Input text keyed by action id; applied by mutating the widget tree. */
      __publicField(this, "inputs", /* @__PURE__ */ new Map());
      /** True when text changes have not been rebuilt into the scene yet. */
      __publicField(this, "setTextDirty", false);
      __publicField(this, "scrollY", 0);
      /** The action id whose text changes, kept alongside the map for the walk. */
      __publicField(this, "inputActions", []);
      __publicField(this, "lastLayout", null);
      /** Monotonic counter of every state change that can alter the encoded
       *  frame. A relayout whose viewport, scroll offset and revision all match
       *  the last encoded frame returns those bytes instead of redoing the
       *  pipeline. */
      __publicField(this, "revision", 0);
      /** The last encoded frame and the exact key it was encoded from. */
      __publicField(this, "encoded", null);
      __publicField(this, "encodedWidth", Number.NaN);
      __publicField(this, "encodedHeight", Number.NaN);
      __publicField(this, "encodedScrollY", Number.NaN);
      __publicField(this, "encodedRevision", -1);
      /** Viewport of the last relayout request, even when its frame was idle. */
      __publicField(this, "viewWidth", 0);
      __publicField(this, "viewHeight", 0);
      __publicField(this, "timeline", null);
      /** Duration of the last layout pass, surfaced to the dev DevTools panel. */
      __publicField(this, "layoutMs", 0);
      /** Native-view embedder and the slots of the last encoded frame. */
      __publicField(this, "nativeHost", null);
      __publicField(this, "slots", []);
      this.opts = opts;
      this.density = num(opts.density, 1);
      this.trees = Array.isArray(opts.trees) && opts.trees.length > 0 ? opts.trees.map((t) => ({
        minWidth: num(t.minWidth, 0),
        tree: rehydrateWidget(asTree(t.tree))
      })) : [];
    }
    init() {
      this.invalidate();
      if (this.trees.length > 0) {
        this.theme = normalizeTheme(
          this.opts.theme ?? readGlobal("ROSE_THEME")
        );
        this.measure = null;
        this.activeMinWidth = -1;
        this.selectTree(Number.NaN);
        return;
      }
      const treeInput = this.opts.tree ?? readGlobal("ROSE_SCENE");
      const themeInput = this.opts.theme ?? readGlobal("ROSE_THEME");
      if (treeInput === void 0 || treeInput === null)
        throw new Error("roseui browser engine: no scene - inject window.ROSE_SCENE (the JSON widget tree) or pass options.tree");
      if (themeInput === void 0 || themeInput === null)
        throw new Error("roseui browser engine: no theme - inject window.ROSE_THEME (the JSON theme) or pass options.theme");
      this.tree = rehydrateWidget(asTree(treeInput));
      this.theme = normalizeTheme(themeInput);
      this.scene = buildScene(this.tree, this.theme);
      this.timeline = new RoseTimeline(this.scene, this.opts.now);
      this.measure = this.resolveMeasure(this.theme);
      this.bytes = 0;
      this.width = 0;
      this.height = 0;
      this.ops = 0;
    }
    /** Measurer precedence: host-injected opts.measure > the host-native
     *  ROSE_MEASURE global (JSC hosts without a canvas) > the canvas
     *  measurer > the fixed em table. */
    resolveMeasure(theme) {
      if (this.opts.measure) return this.opts.measure;
      const g = globalThis;
      if (typeof g.ROSE_MEASURE === "function") return g.ROSE_MEASURE;
      return roseCanvasMeasurer(this.opts.fontFamily ?? theme.fontFamily) ?? measureText;
    }
    setTheme(theme) {
      this.invalidate();
      this.theme = normalizeTheme(theme);
      this.measure = this.resolveMeasure(this.theme);
      if (this.tree) {
        this.scene = buildScene(this.tree, this.theme);
        this.timeline = new RoseTimeline(this.scene, this.opts.now);
        this.bytes = 0;
        this.width = 0;
        this.height = 0;
        this.ops = 0;
        this.resetMomentary();
        this.inputActions = [...this.inputs.keys()];
        this.setTextDirty = this.inputActions.length > 0;
      }
    }
    /** Register (or clear) the native-view embedder. The previous host is told
     *  to clear its views immediately, and the next relayout reports the new
     *  frame's slots even when nothing else changed. */
    setNativeHost(host) {
      const next = host && typeof host.place === "function" ? host : null;
      if (this.nativeHost && this.nativeHost !== next) this.nativeHost.place([]);
      this.nativeHost = next;
      this.invalidate();
      if (next) next.place(this.slots);
    }
    get nativeSlots() {
      return this.slots;
    }
    get nativeHosted() {
      return this.nativeHost !== null;
    }
    /** Pick the breakpoint tree for this width; rebuild the scene on change. */
    selectTree(width) {
      let chosen = this.trees[0];
      for (const t of this.trees) {
        if (t.minWidth <= width && t.minWidth >= chosen.minWidth) chosen = t;
      }
      if (chosen.minWidth !== this.activeMinWidth || !this.scene) {
        this.invalidate();
        this.tree = chosen.tree;
        this.activeMinWidth = chosen.minWidth;
        this.scene = buildScene(this.tree, this.theme);
        this.timeline = new RoseTimeline(this.scene, this.opts.now);
        this.measure = this.resolveMeasure(this.theme);
        this.resetMomentary();
        this.inputActions = [...this.inputs.keys()];
        this.setTextDirty = this.inputActions.length > 0;
      }
    }
    /**
     * Drop the momentary gesture state before a rebuilt scene takes over.
     *
     * The new tree can reuse an action id for a DIFFERENT control, so a hover,
     * keyboard cursor, focus ring or press pinned to the old tree would paint
     * the wrong node. The pointer position goes too: relayout resolves the
     * pointer after the swap, and a remembered point would immediately re-hover
     * whatever now sits under it. User data (switch/tab/slider/input values) is
     * not momentary and is kept by the caller.
     */
    resetMomentary() {
      this.pressedAction = null;
      this.hoverAction = null;
      this.cursorAction = null;
      this.focusAction = null;
      this.hoverPinned = false;
      this.pointerX = null;
      this.pointerY = null;
      this.pristineState = [];
    }
    /** Drop the encoded frame: the next relayout must run the full pipeline.
     *  Every public method that can change what is painted calls this (or
     *  bumps the revision through setPressed), so a stale frame is never
     *  returned. */
    invalidate() {
      this.revision++;
      this.encoded = null;
    }
    /**
     * Interaction state, Flutter's setState in miniature: mark the node whose
     * action id matches as pressed (or clear it), then relayout repaints it in
     * the pressed colors. No tree rebuild - a state change is one style write.
     */
    setPressed(action) {
      this.invalidate();
      this.pressedAction = action;
      this.applyPressed();
    }
    /** The pointer moved onto (or off) a control. Same mechanism as
     *  setPressed: one style write, reverted exactly on clear. An action id is
     *  only a snapshot - setPointer is the durable form. */
    setHover(action) {
      const next = typeof action === "string" ? action : null;
      this.pointerX = null;
      this.pointerY = null;
      this.hoverPinned = true;
      if (next === this.hoverAction) return;
      this.invalidate();
      this.hoverAction = next;
      this.applyPressed();
    }
    /** Park the pointer at a viewport point. The node is resolved now and again
     *  after every layout, so scrolling under a resting cursor keeps the tint on
     *  whatever is actually beneath it. */
    setPointer(x, y) {
      const hasPoint = typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y);
      this.invalidate();
      this.pointerX = hasPoint ? x : null;
      this.pointerY = hasPoint ? y : null;
      this.hoverPinned = false;
      this.resolvePointer();
    }
    /** Re-hit-test the remembered point against the CURRENT layout. Silent when
     *  no pointer was ever reported, so an authored hover is never disturbed. */
    resolvePointer() {
      const x = this.pointerX;
      const y = this.pointerY;
      if (x === null || y === null) {
        if (this.hoverAction !== null && !this.hoverPinned) {
          this.invalidate();
          this.hoverAction = null;
          this.applyPressed();
        }
        return;
      }
      const hit = this.hitTest(x, y);
      const next = hit ? hit.action : null;
      if (next === this.hoverAction) return;
      this.invalidate();
      this.hoverAction = next;
      this.applyPressed();
    }
    /** The action id the pointer resolves to right now. */
    get hoveredAction() {
      return this.hoverAction;
    }
    /** Flip a Switch (active 0<->1) whose action id matches. Returns the new
     *  value, or null when no such switch exists. */
    toggle(action) {
      const current = this.switches.get(action);
      const scene = this.scene;
      let next;
      if (current === void 0) {
        const st = scene ? this.findStyle(scene, action) : null;
        if (!st) return null;
        next = st.active === 1 ? 0 : 1;
      } else {
        next = current === 1 ? 0 : 1;
      }
      this.invalidate();
      this.switches.set(action, next);
      return next;
    }
    /** Set a Tabs' active index (style.value) by action id. Out-of-range and
     *  disabled bands are inert: only a real enabled child can be selected. */
    select(action, index) {
      if (!Number.isFinite(index) || index < 0) return;
      const idx = Math.trunc(index);
      const scene = this.scene;
      if (scene) {
        let tabs = -1;
        for (let i = 0; i < scene.count; i++) {
          if (scene.kind[i] !== W.Tabs) continue;
          const a = scene.style[i].actionIdx;
          if (a >= 0 && scene.strings[a] === action) {
            tabs = i;
            break;
          }
        }
        if (tabs >= 0) {
          let child = scene.firstChild[tabs];
          let pos = 0;
          let target = -1;
          while (child !== -1 && child < scene.count) {
            if (pos === idx) {
              target = child;
              break;
            }
            child = scene.nextSibling[child];
            pos++;
          }
          if (target < 0 || scene.style[target].state === 4) return;
        }
      }
      this.invalidate();
      this.tabSelections.set(action, idx);
    }
    findStyle(scene, action) {
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (st.actionIdx >= 0 && scene.strings[st.actionIdx] === action) return st;
      }
      return null;
    }
    /** Focus an Input by action id. Non-Input actions never paint focus, but
     *  they DO carry the keyboard cursor, so a Tab move over a Button is
     *  visible and the next Tab continues from it. */
    setFocus(action) {
      const next = typeof action === "string" ? action : null;
      this.invalidate();
      this.focusAction = next;
      this.cursorAction = next;
      this.applyPressed();
    }
    /** The action id carrying the keyboard cursor. */
    get focusedAction() {
      return this.cursorAction;
    }
    /** Every focusable action id in preorder: a node with an action, visible,
     *  and not disabled. Preorder is the reading order the wire already uses,
     *  so the cursor walks the layout the user sees - no second sort, no
     *  geometry pass, and identical order on every shell. */
    focusables() {
      const scene = this.scene;
      const layout = this.lastLayout;
      const out = [];
      if (!scene) return out;
      const seen = /* @__PURE__ */ new Set();
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (st.actionIdx < 0) continue;
        if (st.state === 4) continue;
        if (layout && layout.visible[i] === 0) continue;
        const action = scene.strings[st.actionIdx];
        if (action && !seen.has(action)) {
          seen.add(action);
          out.push(action);
        }
      }
      return out;
    }
    /** Scene index of the node carrying this action id, or -1. The wire has no
     *  action table, so a keyboard activation (which has no pointer position to
     *  hit-test) resolves its node here. */
    nodeIndex(action) {
      const scene = this.scene;
      if (!scene) return -1;
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (st.actionIdx >= 0 && scene.strings[st.actionIdx] === action) return i;
      }
      return -1;
    }
    /** Advance the keyboard cursor to the next/previous focusable node.
     *  Wrapping is opt-in: a Tab that silently jumps from the last control to
     *  the first is how users lose their place. */
    focusNext(backwards = false, wrap = false) {
      const order = this.focusables();
      if (order.length === 0) return null;
      const at = this.cursorAction === null ? -1 : order.indexOf(this.cursorAction);
      let next;
      if (at < 0) next = backwards ? order.length - 1 : 0;
      else {
        next = at + (backwards ? -1 : 1);
        if (next < 0 || next >= order.length) {
          if (!wrap) return this.cursorAction;
          next = next < 0 ? order.length - 1 : 0;
        }
      }
      const action = order[next];
      this.setFocus(action);
      return action;
    }
    /** Set a Slider's value by action id as a ratio 0..1 of its max. */
    setValue(action, ratio) {
      if (!Number.isFinite(ratio)) return;
      this.invalidate();
      this.sliders.set(action, Math.max(0, Math.min(1, ratio)));
    }
    /** Locate a node's layout box by action id, or null. */
    nodeRect(action) {
      const scene = this.scene;
      if (!scene || !this.lastLayout) return null;
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (st.actionIdx < 0 || scene.strings[st.actionIdx] !== action) continue;
        const o = i * 4;
        return {
          x: this.lastLayout.box[o],
          y: this.lastLayout.box[o + 1],
          w: this.lastLayout.box[o + 2],
          h: this.lastLayout.box[o + 3]
        };
      }
      return null;
    }
    /** Deepest visible interactive node containing the point (the shells'
     *  hit-test). Scene indices are preorder, so a reverse scan hits the
     *  topmost node first - the same rule the frame hit-tests use. */
    hitTest(x, y) {
      const scene = this.scene;
      const layout = this.lastLayout;
      if (!scene || !layout || layout.count === 0) return null;
      if (!(x >= 0 && x < this.frameWidth && y >= 0 && y < this.frameHeight)) return null;
      for (let i = layout.count - 1; i >= 0; i--) {
        if (layout.visible[i] === 0) continue;
        const st = scene.style[i];
        if (st.actionIdx < 0) continue;
        const o = i * 4;
        const bx = layout.box[o], by = layout.box[o + 1];
        const bw = layout.box[o + 2], bh = layout.box[o + 3];
        if (!(x >= bx && x < bx + bw && y >= by && y < by + bh)) continue;
        if (st.state === 4) return null;
        let tabsAction;
        let tabsCount;
        let tabsIndex;
        for (let p = scene.parent[i]; p >= 0; p = scene.parent[p]) {
          const ps = scene.style[p];
          if (scene.kind[p] !== W.Tabs || ps.actionIdx < 0) continue;
          tabsAction = scene.strings[ps.actionIdx];
          tabsCount = Math.max(1, ps.columns | 0);
          let band = i;
          while (band >= 0 && scene.parent[band] !== p) band = scene.parent[band];
          if (band >= 0) {
            let ordinal = 0;
            for (let c = scene.firstChild[p]; c !== -1 && c < scene.count; c = scene.nextSibling[c]) {
              if (c === band) {
                tabsIndex = ordinal;
                break;
              }
              ordinal++;
            }
          }
          break;
        }
        const hit = { node: i, action: scene.strings[st.actionIdx], kind: scene.kind[i], x: bx, y: by, w: bw, h: bh };
        if (tabsAction === void 0) return hit;
        return tabsIndex === void 0 ? { ...hit, tabsAction, tabsCount } : { ...hit, tabsAction, tabsCount, tabsIndex };
      }
      return null;
    }
    /** Replace an Input's text by action id. Mutates the widget tree (the
     *  rehydrated nodes are plain objects) and marks the scene stale; the next
     *  relayout rebuilds it - one linear buildScene pass, cheaper than any
     *  layout. */
    setText(action, text) {
      const value = String(text ?? "");
      this.invalidate();
      this.inputs.set(action, value);
      if (!this.setTextDirty) this.inputActions = [action];
      else this.inputActions.push(action);
      this.setTextDirty = true;
    }
    /** Document scroll offset; clamped against the last known content height
     *  and viewport so the window never leaves the document. */
    setScroll(offset) {
      if (!Number.isFinite(offset)) return;
      if (this.content <= 0 && this.height <= 0) {
        const next2 = Math.max(0, offset);
        if (next2 !== this.scrollY) this.invalidate();
        this.scrollY = next2;
        return;
      }
      const max = Math.max(0, Math.ceil(this.content - this.height));
      const next = Math.max(0, Math.min(offset, max));
      if (next !== this.scrollY) this.invalidate();
      this.scrollY = next;
    }
    /** The current text of the node with this action id (authored, or whatever
     *  setText last wrote). Empty when absent or not an Input. */
    nodeText(action) {
      const scene = this.scene;
      if (!scene) return "";
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (scene.kind[i] !== W.Input || st.actionIdx < 0) continue;
        if (scene.strings[st.actionIdx] !== action) continue;
        const pending = this.inputs.get(action);
        if (pending !== void 0) return pending;
        return st.textIdx >= 0 ? scene.strings[st.textIdx] : "";
      }
      return "";
    }
    /** Walk the tree and write the stored texts onto the matching nodes. */
    applyTextInputs() {
      if (!this.setTextDirty || this.inputActions.length === 0) return;
      const wanted = new Set(this.inputActions);
      this.inputActions = [];
      const stack = [];
      if (this.tree) stack.push({ node: this.tree });
      while (stack.length > 0) {
        const frame = stack.pop();
        const node = frame.node;
        if (!node || typeof node !== "object") continue;
        const props = node.props;
        const action = typeof props.action === "string" ? props.action : "";
        if (action !== "" && wanted.has(action) && node.kind === W.Input) {
          props.text = this.inputs.get(action) ?? "";
          wanted.delete(action);
        }
        const kids = Array.isArray(node.children) ? node.children : [];
        for (const child of kids) stack.push({ node: child });
        if (wanted.size === 0) break;
      }
      if (this.tree) {
        this.scene = buildScene(this.tree, this.theme);
        this.timeline = new RoseTimeline(this.scene, this.opts.now);
      }
      this.setTextDirty = false;
    }
    /** Write the stored switch/tab values into the live scene. */
    applyInteraction() {
      const scene = this.scene;
      if (!scene) return;
      if (this.switches.size === 0 && this.tabSelections.size === 0 && this.sliders.size === 0) return;
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (st.actionIdx < 0) continue;
        const action = scene.strings[st.actionIdx];
        if (scene.kind[i] === W.Switch && this.switches.has(action))
          st.active = this.switches.get(action) === 1 ? 1 : 0;
        if (scene.kind[i] === W.Tabs && this.tabSelections.has(action)) {
          let count = 0;
          for (let c = scene.firstChild[i]; c !== -1 && c < scene.count; c = scene.nextSibling[c]) count++;
          st.value = count > 0 ? Math.min(Math.max(0, this.tabSelections.get(action)), count - 1) : 0;
          const palette = this.theme.palette;
          const idx = st.value;
          let child = scene.firstChild[i];
          let pos = 0;
          while (child !== -1 && child < scene.count) {
            const cs = scene.style[child];
            if (cs.state !== 4) {
              const on = pos === idx;
              cs.bg = on ? palette.brand : palette.surfaceAlt;
              cs.fg = on ? palette.onBrand : palette.onSurface;
            }
            child = scene.nextSibling[child];
            pos++;
          }
        }
        if (scene.kind[i] === W.Slider && this.sliders.has(action))
          st.value = this.sliders.get(action) * st.max;
      }
    }
    applyPressed() {
      const scene = this.scene;
      if (!scene) return;
      for (let i = 0; i < scene.count; i++) {
        const st = scene.style[i];
        if (this.pristineState[i] === void 0) this.pristineState[i] = st.state;
        const action = st.actionIdx >= 0 ? scene.strings[st.actionIdx] : "";
        const base = this.pristineState[i] ?? 0;
        if (base === 4) st.state = 4;
        else if (action !== "" && action === this.pressedAction) st.state = 2;
        else if (scene.kind[i] === W.Input && action !== "" && action === this.focusAction) st.state = 3;
        else if (action !== "" && action === this.cursorAction) st.state = 1;
        else if (action !== "" && action === this.hoverAction) st.state = 1;
        else st.state = base;
      }
    }
    relayout(width, height) {
      if (this.trees.length > 0) this.selectTree(width);
      if (!this.scene || !this.theme || !this.measure) this.init();
      const w = Math.max(0, num(width, 0));
      const h = Math.max(0, num(height, 0));
      this.viewWidth = w;
      this.viewHeight = h;
      if (this.encoded && w === this.encodedWidth && h === this.encodedHeight && this.scrollY === this.encodedScrollY && this.revision === this.encodedRevision) {
        return this.encoded;
      }
      return this.render(w, h);
    }
    render(w, h) {
      this.applyTextInputs();
      this.applyInteraction();
      const scene = this.scene;
      const theme = this.theme;
      const measure = this.opts.measure ?? this.measure;
      const viewport = {
        width: w,
        height: h,
        density: this.density,
        scrollY: this.scrollY
      };
      const layoutStarted = monotonicNow();
      let layout = layoutScene(scene, viewport, measure);
      this.content = layout.count > 0 ? layout.contentH[0] : 0;
      const maxScroll = Math.max(0, Math.ceil(this.content - viewport.height));
      if (this.scrollY > maxScroll) {
        this.scrollY = maxScroll;
        layout = layoutScene(scene, { ...viewport, scrollY: maxScroll }, measure);
        this.content = layout.count > 0 ? layout.contentH[0] : 0;
      }
      this.layoutMs = monotonicNow() - layoutStarted;
      this.lastLayout = layout;
      this.resolvePointer();
      this.applyPressed();
      this.timeline?.markFrame();
      const display = paintScene(scene, layout, theme);
      if (this.timeline) {
        for (let i = 0; i < display.count; i++)
          this.timeline.translateRect(display.node[i], display.rect, i);
      }
      this.slots = nativeSlots(display);
      this.nativeHost?.place(this.slots);
      const bytes = encodeDisplayList(display);
      this.bytes = bytes.length;
      this.width = display.width;
      this.height = display.height;
      this.ops = display.count;
      this.encoded = bytes;
      this.encodedWidth = w;
      this.encodedHeight = h;
      this.encodedScrollY = this.scrollY;
      this.encodedRevision = this.revision;
      this.reportDevtools();
      return bytes;
    }
    animate(spec) {
      if (!this.timeline) this.init();
      this.invalidate();
      const handle = this.timeline.animate(spec);
      this.reportDevtools();
      return handle;
    }
    cancelAnimation(id) {
      this.invalidate();
      this.encodedRevision = -1;
      this.timeline?.cancel(id ?? void 0);
      this.reportDevtools();
    }
    get animationTime() {
      return this.timeline?.currentTime ?? 0;
    }
    get animating() {
      return (this.timeline?.activeCount ?? 0) > 0;
    }
    /** Advance the engine clock and encode the frame at that instant. The first
     *  call after an animation settles lands exactly on its target, so the bytes
     *  equal a static frame with that final value; later calls fall back to the
     *  idle byte cache. */
    frameAt(time) {
      if (!this.timeline || !this.scene) this.init();
      const w = this.viewWidth;
      const h = this.viewHeight;
      if (!(w > 0 && h > 0))
        throw new Error("roseui browser engine: relayout before frameAt(time)");
      this.timeline.advance(time);
      if (this.timeline.frameStale) {
        this.invalidate();
        this.encodedRevision = -1;
      }
      return this.relayout(w, h);
    }
    get frameBytes() {
      return this.bytes;
    }
    get frameWidth() {
      return this.width;
    }
    get frameHeight() {
      return this.height;
    }
    get opCount() {
      return this.ops;
    }
    /** Natural content height of the scene at the last relayout width. */
    get contentHeight() {
      return this.content;
    }
    /** The clamped offset actually rendered at. */
    get currentScrollY() {
      return this.scrollY;
    }
    get nodeCount() {
      return this.scene ? this.scene.count : 0;
    }
    /** Hand the panel its numbers. The hook exists only in a dev document (the
     *  DevTools script defines it); every other host skips on the `typeof`. */
    reportDevtools() {
      const sink = globalThis.__rosetack_devtools_roseui;
      if (typeof sink !== "function") return;
      try {
        sink({
          ops: this.ops,
          layoutMs: Number(this.layoutMs.toFixed(3)),
          animating: this.animating,
          nodeCount: this.nodeCount,
          frameBytes: this.bytes
        });
      } catch {
      }
    }
  };
  function roseBrowserEngine(options = {}) {
    return new BrowserEngine(options);
  }

  // src/roseui/roseui-engine-iife.ts
  if (typeof globalThis.TextEncoder !== "function") {
    globalThis.TextEncoder = function() {
    };
    globalThis.TextEncoder.prototype.encode = function(s) {
      const bytes = [];
      for (let i = 0; i < s.length; i++) {
        const c = s.codePointAt(i);
        if (c > 65535) i++;
        if (c < 128) bytes.push(c);
        else if (c < 2048) bytes.push(192 | c >> 6, 128 | c & 63);
        else if (c < 65536) bytes.push(224 | c >> 12, 128 | c >> 6 & 63, 128 | c & 63);
        else bytes.push(240 | c >> 18, 128 | c >> 12 & 63, 128 | c >> 6 & 63, 128 | c & 63);
      }
      return new Uint8Array(bytes);
    };
  }
  if (typeof globalThis.TextDecoder !== "function") {
    globalThis.TextDecoder = function() {
    };
    globalThis.TextDecoder.prototype.decode = function(bytes) {
      let out = "";
      for (let i = 0; i < bytes.length; ) {
        const b = bytes[i];
        let c;
        if (b < 128) {
          c = b;
          i += 1;
        } else if (b < 224) {
          c = (b & 31) << 6 | bytes[i + 1] & 63;
          i += 2;
        } else if (b < 240) {
          c = (b & 15) << 12 | (bytes[i + 1] & 63) << 6 | bytes[i + 2] & 63;
          i += 3;
        } else {
          c = (b & 7) << 18 | (bytes[i + 1] & 63) << 12 | (bytes[i + 2] & 63) << 6 | bytes[i + 3] & 63;
          i += 4;
        }
        if (c > 65535) {
          c -= 65536;
          out += String.fromCharCode(55296 + (c >> 10), 56320 + (c & 1023));
        } else out += String.fromCharCode(c);
      }
      return out;
    };
  }
  (function() {
    globalThis.ROSE_AUTORUN = false;
  })();
  var SCENE_GLOBAL = "ROSE_SCENE";
  var THEME_GLOBAL = "ROSE_THEME";
  var resizeRegistered = false;
  function requiredGlobal(name) {
    const g = globalThis;
    if (g[name] !== void 0) return g[name];
    const w = g.window;
    if (w && w[name] !== void 0) return w[name];
    throw new Error(
      `roseui browser engine: window.${name} is missing - inject the JSON ${name === SCENE_GLOBAL ? "widget tree" : "theme"} before the engine module loads.`
    );
  }
  function init(options = {}) {
    const theme = options.theme ?? requiredGlobal(THEME_GLOBAL);
    const trees = options.trees ?? globalThis.ROSE_TREES ?? globalThis.window?.ROSE_TREES;
    const engineInput = Array.isArray(trees) ? { trees, theme } : { tree: options.tree ?? requiredGlobal(SCENE_GLOBAL), theme };
    const engine2 = roseBrowserEngine(engineInput);
    engine2.init();
    const g = globalThis;
    const facade = {
      init: () => engine2.init(),
      relayout: (width, height) => engine2.relayout(width, height),
      setPressed: (action) => engine2.setPressed(action),
      setHover: (action) => engine2.setHover(action),
      setPointer: (x, y) => engine2.setPointer(x, y),
      hoveredAction: () => engine2.hoveredAction,
      setFocus: (action) => engine2.setFocus(action),
      focusNext: (backwards, wrap) => engine2.focusNext(backwards, wrap),
      nodeIndex: (action) => engine2.nodeIndex(action),
      toggle: (action) => engine2.toggle(action),
      select: (action, index) => engine2.select(action, index),
      setValue: (action, ratio) => engine2.setValue(action, ratio),
      setText: (action, text) => engine2.setText(action, text),
      nodeText: (action) => engine2.nodeText(action),
      setScroll: (offset) => engine2.setScroll(offset),
      nodeRect: (action) => engine2.nodeRect(action),
      hitTest: (x, y) => engine2.hitTest(x, y),
      setTheme: (theme2) => engine2.setTheme(theme2),
      setNativeHost: (host) => engine2.setNativeHost(host),
      nativeSlots: () => engine2.nativeSlots,
      animate: (spec) => engine2.animate(spec),
      cancelAnimation: (id) => engine2.cancelAnimation(id),
      frameAt: (time) => engine2.frameAt(time),
      // Methods, not getters: the shell bridges these by name across the page.
      animationTime: () => engine2.animationTime,
      animating: () => engine2.animating,
      get nativeHosted() {
        return engine2.nativeHosted;
      },
      get frameBytes() {
        return engine2.frameBytes;
      },
      get frameWidth() {
        return engine2.frameWidth;
      },
      get frameHeight() {
        return engine2.frameHeight;
      },
      get opCount() {
        return engine2.opCount;
      },
      get contentHeight() {
        return engine2.contentHeight;
      },
      get currentScrollY() {
        return engine2.currentScrollY;
      },
      get nodeCount() {
        return engine2.nodeCount;
      },
      // A method, not a getter: every native shell reaches these through a
      // string-keyed bridge call, which cannot read a getter.
      focusedAction: () => engine2.focusedAction
    };
    g.roseui = facade;
    const listen = g.addEventListener;
    if (typeof listen === "function") {
      const onResize = () => {
        const current = g.roseui;
        if (!current) return;
        const w = globalThis;
        const width = typeof w.innerWidth === "number" ? w.innerWidth : 0;
        const height = typeof w.innerHeight === "number" ? w.innerHeight : 0;
        current.relayout(width, height);
        dispatchFrame(width, height, current);
      };
      if (!resizeRegistered) {
        listen.call(globalThis, "resize", onResize);
        resizeRegistered = true;
      }
    }
    return engine2;
  }
  function dispatchFrame(width, height, frame) {
    const g = globalThis;
    if (typeof g.dispatchEvent !== "function") return;
    const CustomEventCtor = globalThis.CustomEvent;
    if (!CustomEventCtor) return;
    g.dispatchEvent(new CustomEventCtor("roseframe", {
      detail: { width, height, opCount: frame.opCount }
    }));
  }
  var g0 = globalThis;
  var engine = null;
  if (g0.ROSE_AUTORUN !== false) {
    engine = init();
    const view = globalThis;
    const facade = globalThis.roseui;
    facade.relayout(
      typeof view.innerWidth === "number" ? view.innerWidth : 0,
      typeof view.innerHeight === "number" ? view.innerHeight : 0
    );
    void engine;
  }
  var roseui_engine_iife_default = engine;
  globalThis.roseInit = function() {
    return init();
  };
  globalThis.roseuiInit = function(treesJson, themeJson) {
    globalThis.ROSE_TREES = JSON.parse(treesJson);
    globalThis.ROSE_THEME = JSON.parse(themeJson);
    return globalThis.roseInit();
  };
  globalThis.roseuiRelayout = function(w, h) {
    return globalThis.roseui.relayout(w, h);
  };
  globalThis.roseuiSetPressed = function(action) {
    return globalThis.roseui.setPressed(action);
  };
  globalThis.roseuiSetHover = function(action) {
    return globalThis.roseui.setHover(action);
  };
  globalThis.roseuiSetPointer = function(x, y) {
    return globalThis.roseui.setPointer(x, y);
  };
  globalThis.roseuiHoveredAction = function() {
    return globalThis.roseui.hoveredAction();
  };
  globalThis.roseuiSetFocus = function(action) {
    return globalThis.roseui.setFocus(action);
  };
  globalThis.roseuiFocusNext = function(backwards, wrap) {
    return globalThis.roseui.focusNext(backwards, wrap);
  };
  globalThis.roseuiFocusedAction = function() {
    return globalThis.roseui.focusedAction;
  };
  globalThis.roseuiNodeIndex = function(action) {
    return globalThis.roseui.nodeIndex(action);
  };
  globalThis.roseuiToggle = function(action) {
    return globalThis.roseui.toggle(action);
  };
  globalThis.roseuiSelect = function(action, index) {
    return globalThis.roseui.select(action, index);
  };
  globalThis.roseuiSetValue = function(action, ratio) {
    return globalThis.roseui.setValue(action, ratio);
  };
  globalThis.roseuiSetText = function(action, text) {
    return globalThis.roseui.setText(action, text);
  };
  globalThis.roseuiNodeText = function(action) {
    return globalThis.roseui.nodeText(action);
  };
  globalThis.roseuiSetScroll = function(offset) {
    return globalThis.roseui.setScroll(offset);
  };
  globalThis.roseuiNodeRect = function(action) {
    return globalThis.roseui.nodeRect(action);
  };
  globalThis.roseuiHitTest = function(x, y) {
    return globalThis.roseui.hitTest(x, y);
  };
  globalThis.roseuiFrameWidth = function() {
    return globalThis.roseui.frameWidth;
  };
  globalThis.roseuiFrameHeight = function() {
    return globalThis.roseui.frameHeight;
  };
  globalThis.roseuiContentHeight = function() {
    return globalThis.roseui.contentHeight;
  };
  globalThis.roseuiNodeCount = function() {
    return globalThis.roseui.nodeCount;
  };
  globalThis.roseuiSetMeasure = function(fn) {
    globalThis.ROSE_MEASURE = fn;
  };
  globalThis.roseuiCurrentScrollY = function() {
    return globalThis.roseui.currentScrollY;
  };
  globalThis.roseuiSetNativeHost = function(fn) {
    return globalThis.roseui.setNativeHost(fn ? { place: fn } : null);
  };
  globalThis.roseuiNativeSlots = function() {
    return globalThis.roseui.nativeSlots();
  };
})();

;globalThis.ROSE_TREES = [{"minWidth":390,"tree":{"kind":1,"props":{"key":"showcase.root","width":390,"pad":5,"gap":3,"dir":"column","align":"start","font":"body","color":4294966262,"textColor":4281015330},"children":[{"kind":2,"props":{"key":"showcase.appbar","width":358,"height":64,"pad":3,"gap":3,"radius":2,"elevation":1,"dir":"row","align":"center","justify":"start","color":4288030543,"textColor":4294965235},"children":[{"kind":8,"props":{"key":"showcase.appbar.mark","src":"data:image/png;base64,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","width":40,"height":40,"radius":2,"color":4294965235,"textColor":4288030543},"children":[]},{"kind":5,"props":{"key":"showcase.appbar.title","text":"Rose UI","font":"title","width":128,"height":28,"textColor":4294965235},"children":[]},{"kind":16,"props":{"key":"showcase.appbar.gap","height":40,"grow":1},"children":[]},{"kind":8,"props":{"key":"showcase.appbar.user","src":"data:image/png;base64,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","width":40,"height":40,"radius":20,"color":4294965235,"textColor":4288030543},"children":[]}]},{"kind":5,"props":{"key":"showcase.intro","text":"28 widgets / 16 colors / 5 states","font":"caption","width":278,"height":16,"textColor":4285422435},"children":[]},{"kind":16,"props":{"key":"showcase.gap.0","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"typography.card","width":358,"height":274.5,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"typography.heading","text":"1 Typography","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"typography.row.0","width":334,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.display","text":"Display · 48","font":"display","width":334,"height":60,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.1","width":334,"height":42.5,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.headline","text":"Headline · 34","font":"headline","width":307,"height":42.5,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.2","width":334,"height":28,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.title","text":"Title · 22","font":"title","width":169,"height":28,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.3","width":334,"height":24,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.body","text":"Body copy · 16","font":"body","width":171,"height":24,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.4","width":334,"height":20,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.label","text":"Small label · 14","font":"label","width":171,"height":20,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.5","width":334,"height":16,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.caption","text":"Tiny caption · 12","font":"caption","width":159,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":16,"props":{"key":"showcase.gap.1","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"palette.card","width":358,"height":684,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"palette.heading","text":"2 Palette","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"palette.row.0","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.brand","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brand.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4288030543,"swatch":"brand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brand.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brand.cap","text":"brand","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brand.hex","text":"#96274f","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onBrand","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onBrand.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294965235,"swatch":"onBrand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onBrand.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onBrand.cap","text":"onBrand","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onBrand.hex","text":"#fff7f3","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.1","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.brandSoft","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brandSoft.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294632171,"swatch":"brandSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brandSoft.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brandSoft.cap","text":"brandSoft","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brandSoft.hex","text":"#fae2eb","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surface","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surface.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294966262,"swatch":"surface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surface.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surface.cap","text":"surface","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surface.hex","text":"#fffbf6","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.2","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.surfaceAlt","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceAlt.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294570474,"swatch":"surfaceAlt","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceAlt.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceAlt.cap","text":"surfaceAlt","font":"caption","width":99,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceAlt.hex","text":"#f9f1ea","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surfaceRaised","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceRaised.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294967295,"swatch":"surfaceRaised","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceRaised.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceRaised.cap","text":"surfaceRaised","font":"caption","width":121,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceRaised.hex","text":"#ffffff","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.3","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.onSurface","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurface.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281015330,"swatch":"onSurface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurface.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurface.cap","text":"onSurface","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurface.hex","text":"#2b1c22","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onSurfaceMuted","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurfaceMuted.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4285422435,"swatch":"onSurfaceMuted","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurfaceMuted.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurfaceMuted.cap","text":"onSurfaceMuted","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurfaceMuted.hex","text":"#6e5b63","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.4","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.outline","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outline.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4292264645,"swatch":"outline","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outline.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outline.cap","text":"outline","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outline.hex","text":"#d6c2c5","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.outlineSoft","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outlineSoft.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4293845984,"swatch":"outlineSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outlineSoft.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outlineSoft.cap","text":"outlineSoft","font":"caption","width":106,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outlineSoft.hex","text":"#eee3e0","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.5","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.success","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.success.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4280515159,"swatch":"success","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.success.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.success.cap","text":"success","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.success.hex","text":"#237a57","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.warning","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.warning.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4289093636,"swatch":"warning","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.warning.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.warning.cap","text":"warning","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.warning.hex","text":"#a66004","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.6","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.danger","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.danger.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4290654266,"swatch":"danger","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.danger.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.danger.cap","text":"danger","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.danger.hex","text":"#be303a","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.info","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.info.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281166504,"swatch":"info","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.info.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.info.cap","text":"info","font":"caption","width":54,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.info.hex","text":"#2d6aa8","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.7","width":334,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.scrim","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.scrim.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":1931350552,"swatch":"scrim","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.scrim.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.scrim.cap","text":"scrim","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.scrim.hex","text":"#1e1218","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.shadow","width":163,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.shadow.chip","width":163,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281998376,"swatch":"shadow","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.shadow.meta","width":163,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.shadow.cap","text":"shadow","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.shadow.hex","text":"#3a1c28","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.2","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"buttons.card","width":358,"height":1196,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.heading","text":"3 Buttons","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"buttons.row.0","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.brand","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.brand.cap","text":"brand / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.brand.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.brand.normal","action":"buttons.brand.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.hover","action":"buttons.brand.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.pressed","action":"buttons.brand.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.focus","action":"buttons.brand.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.disabled","action":"buttons.brand.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.1","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.neutral","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.neutral.cap","text":"neutral / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.neutral.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.neutral.normal","action":"buttons.neutral.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.hover","action":"buttons.neutral.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.pressed","action":"buttons.neutral.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.focus","action":"buttons.neutral.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.disabled","action":"buttons.neutral.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.2","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.danger","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.danger.cap","text":"danger / 5 states","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.danger.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.danger.normal","action":"buttons.danger.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.hover","action":"buttons.danger.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.pressed","action":"buttons.danger.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.focus","action":"buttons.danger.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.disabled","action":"buttons.danger.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.3","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.success","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.success.cap","text":"success / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.success.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.success.normal","action":"buttons.success.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.hover","action":"buttons.success.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.pressed","action":"buttons.success.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.focus","action":"buttons.success.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.disabled","action":"buttons.success.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.4","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.warning","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.warning.cap","text":"warning / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.warning.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.warning.normal","action":"buttons.warning.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.hover","action":"buttons.warning.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.pressed","action":"buttons.warning.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.focus","action":"buttons.warning.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.disabled","action":"buttons.warning.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.5","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.info","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.info.cap","text":"info / 5 states","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.info.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.info.normal","action":"buttons.info.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.hover","action":"buttons.info.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.pressed","action":"buttons.info.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.focus","action":"buttons.info.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.disabled","action":"buttons.info.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.6","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.outline","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.outline.cap","text":"outline / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.outline.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.outline.normal","action":"buttons.outline.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.hover","action":"buttons.outline.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.pressed","action":"buttons.outline.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.focus","action":"buttons.outline.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.disabled","action":"buttons.outline.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.7","width":334,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.ghost","width":334,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.ghost.cap","text":"ghost / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.ghost.states","width":326,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.ghost.normal","action":"buttons.ghost.normal","text":"normal","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.hover","action":"buttons.ghost.hover","text":"hover","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.pressed","action":"buttons.ghost.pressed","text":"pressed","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.focus","action":"buttons.ghost.focus","text":"focus","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.disabled","action":"buttons.ghost.disabled","text":"disabled","font":"caption","width":103,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.3","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"inputs.card","width":358,"height":854,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.heading","text":"4 Inputs & selection","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"inputs.row.0","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.name","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.name.cap","text":"Input / name","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.name.field","action":"inputs.name.field","text":"Avery Rose","font":"body","width":326,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4281015330},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.1","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.search","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.search.cap","text":"Input / search","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.search.field","action":"inputs.search.field","text":"Search widgets","font":"body","width":326,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4285422435},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.2","width":334,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.switchOn","width":334,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOn.cap","text":"Switch / on","font":"caption","width":114,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.on.toggle","action":"inputs.on.toggle","active":true,"width":72,"height":40,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.3","width":334,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.switchOff","width":334,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOff.cap","text":"Switch / off","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.off.toggle","action":"inputs.off.toggle","active":false,"width":72,"height":40,"radius":6,"color":4292264645,"textColor":4281015330},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.4","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider0","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider0.cap","text":"Slider / 20%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider0","action":"inputs.slider0","value":0.2,"max":1,"width":326,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.5","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider1","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider1.cap","text":"Slider / 50%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider1","action":"inputs.slider1","value":0.5,"max":1,"width":326,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.6","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider2","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider2.cap","text":"Slider / 85%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider2","action":"inputs.slider2","value":0.85,"max":1,"width":326,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.7","width":334,"height":42,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.progress0","width":334,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress0.cap","text":"Progress / 25%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress0","value":0.25,"max":1,"width":326,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.8","width":334,"height":42,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.progress1","width":334,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress1.cap","text":"Progress / 60%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress1","value":0.6,"max":1,"width":326,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.9","width":334,"height":42,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.progress2","width":334,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress2.cap","text":"Progress / 100%","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress2","value":1,"max":1,"width":326,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.10","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.tabs","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.tabs.cap","text":"Tabs / 3 items","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":23,"props":{"key":"inputs.tabs.bar","action":"inputs.tabs.bar","width":326,"height":48,"gap":2,"pad":1,"radius":2,"columns":3,"value":0,"color":4294967295,"align":"center","justify":"start"},"children":[{"kind":6,"props":{"key":"inputs.tabs.One","action":"inputs.tabs.One","text":"One","font":"label","width":104,"height":36,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235,"active":true},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Two","action":"inputs.tabs.Two","text":"Two","font":"label","width":104,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Three","action":"inputs.tabs.Three","text":"Three","font":"label","width":104,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.4","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"data.card","width":358,"height":740,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.heading","text":"5 Data display","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"data.row.0","width":334,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.chart","width":334,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.chart.cap","text":"Chart / bars","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":25,"props":{"key":"data.chart.box","text":"Weekly sessions","font":"caption","width":326,"height":92,"radius":3,"color":4294967295,"textColor":4288030543,"value":0.68,"max":1},"children":[]}]}]},{"kind":9,"props":{"key":"data.row.1","width":334,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.table","width":334,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.table.cap","text":"Table / 3 rows","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":26,"props":{"key":"data.table.box","width":326,"height":92,"columns":3,"gap":1,"radius":2,"color":4294967295,"dir":"column","align":"start"},"children":[{"kind":9,"props":{"key":"data.table.r0","width":326,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r0.c0","text":"North","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c1","text":"12.8k","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c2","text":"8.4%","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r1","width":326,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r1.c0","text":"East","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c1","text":"9.6k","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c2","text":"7.1%","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r2","width":326,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r2.c0","text":"West","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c1","text":"7.4k","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c2","text":"9.2%","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]}]}]}]}]},{"kind":9,"props":{"key":"data.row.2","width":334,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.badge","width":334,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.badge.cap","text":"Badge / shortcuts","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.badge.row","width":326,"height":28,"gap":2,"dir":"row","align":"center"},"children":[{"kind":21,"props":{"key":"data.badge.New","text":"New","font":"caption","width":47,"height":20,"pad":1,"radius":6,"color":4288030543,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Live","text":"Live","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Done","text":"Done","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4281166504,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Draft","text":"Draft","font":"caption","width":62,"height":20,"pad":1,"radius":6,"color":4289093636,"textColor":4294965235},"children":[]}]}]}]},{"kind":9,"props":{"key":"data.row.3","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.avatar","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.avatar.cap","text":"Avatar / initials","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.avatar.row","width":326,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":22,"props":{"key":"data.avatar.AR","text":"AR","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.MC","text":"MC","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.SK","text":"SK","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]}]},{"kind":9,"props":{"key":"data.row.4","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.icon","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.icon.cap","text":"Icon / glyphs","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.icon.row","width":326,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":7,"props":{"key":"data.icon.plus","action":"data.icon.plus","text":"+","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.check","action":"data.icon.check","text":"v","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.star","action":"data.icon.star","text":"*","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]}]},{"kind":9,"props":{"key":"data.row.5","width":334,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.image","width":334,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.image.cap","text":"Image / asset","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":8,"props":{"key":"data.image.box","src":"data:image/png;base64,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","width":92,"height":92,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"data.row.6","width":334,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.divider","width":334,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.divider.cap","text":"Divider & Spacer","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":15,"props":{"key":"data.divider.a","width":326,"height":2,"color":4293845984},"children":[]},{"kind":16,"props":{"key":"data.divider.gap","width":326,"height":16,"grow":0},"children":[]},{"kind":15,"props":{"key":"data.divider.b","width":326,"height":2,"color":4292264645},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.5","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"containers.card","width":358,"height":1468,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.heading","text":"6 Containers & layout","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"containers.row.0","width":334,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.row","width":334,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.row.cap","text":"Row / 3 cells","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"containers.row.box","width":326,"height":40,"gap":2,"dir":"row","align":"center","color":4294967295,"radius":2},"children":[{"kind":5,"props":{"key":"containers.row.a","text":"Left","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.b","text":"Center","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.c","text":"Right","font":"caption","width":106,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.1","width":334,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.column","width":334,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.column.cap","text":"Column / 3 lines","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":10,"props":{"key":"containers.column.box","width":326,"height":84,"gap":1,"dir":"column","align":"start","color":4294967295,"radius":2,"pad":2},"children":[{"kind":5,"props":{"key":"containers.column.a","text":"First line","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.column.b","text":"Second line","font":"caption","width":318,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"containers.column.c","text":"Third line","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.2","width":334,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.stack","width":334,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.stack.cap","text":"Stack / inline","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":11,"props":{"key":"containers.stack.box","width":326,"height":40,"gap":2,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.stack.a","width":161,"height":32,"pad":0,"radius":2,"elevation":0,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":4,"props":{"key":"containers.stack.b","width":161,"height":32,"pad":0,"radius":2,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.3","width":334,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.grid","width":334,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.grid.cap","text":"Grid / 4 cells","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":12,"props":{"key":"containers.grid.box","width":326,"height":40,"gap":2,"columns":4,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.grid.c0","width":78,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c1","width":78,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c2","width":78,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c3","width":78,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.4","width":334,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.list","width":334,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.list.cap","text":"List / ListItem","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":13,"props":{"key":"containers.list.box","width":326,"height":84,"gap":2,"dir":"column","align":"start"},"children":[{"kind":14,"props":{"key":"containers.list.item0","action":"containers.list.item0","width":326,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item0.t","text":"Inbox","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]},{"kind":14,"props":{"key":"containers.list.item1","action":"containers.list.item1","width":326,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item1.t","text":"Archive","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]}]}]}]},{"kind":9,"props":{"key":"containers.row.5","width":334,"height":92,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.surface","width":334,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.cap","text":"Surface","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":3,"props":{"key":"containers.surface.box","width":326,"height":60,"pad":2,"radius":2,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.t","text":"Surface panel","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.6","width":334,"height":92,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.card","width":334,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.cap","text":"Card","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.card.box","width":326,"height":60,"pad":2,"radius":2,"elevation":1,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.t","text":"Card panel","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.7","width":334,"height":92,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.scaffold","width":334,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.cap","text":"Scaffold","font":"caption","width":92,"height":16,"textColor":4285422435},"children":[]},{"kind":1,"props":{"key":"containers.scaffold.box","width":326,"height":60,"pad":2,"gap":1,"dir":"column","align":"start","color":4294966262,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.t","text":"Scaffold body","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.8","width":334,"height":128,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.gradient","width":334,"height":128,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.gradient.cap","text":"Gradient & clipping","font":"caption","width":174,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.gradient.box","width":326,"height":52,"pad":0,"radius":2,"color":4288030543,"gradientTo":4294632171,"gradientAngle":0,"textColor":4294965235,"clip":true},"children":[{"kind":5,"props":{"key":"containers.gradient.t","text":"Gradient fill","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]},{"kind":4,"props":{"key":"containers.clip.box","width":326,"height":44,"pad":0,"radius":2,"color":4294967295,"clip":true,"textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[{"kind":5,"props":{"key":"containers.clip.t","text":"Clipped content","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.9","width":334,"height":92,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.appbar","width":334,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.appbar.cap","text":"AppBar","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":2,"props":{"key":"containers.appbar.box","width":326,"height":60,"pad":2,"gap":2,"dir":"row","align":"center","color":4288030543,"textColor":4294965235,"radius":2},"children":[{"kind":5,"props":{"key":"containers.appbar.t","text":"App bar","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.10","width":334,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.tooltip","width":334,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.tooltip.cap","text":"Tooltip","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"containers.tooltip.box","width":326,"height":48,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.tooltip.t","text":"Inline tip","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.11","width":334,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.menu","width":334,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.menu.cap","text":"Menu","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"containers.menu.box","width":326,"height":88,"pad":2,"gap":2,"radius":2,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"containers.menu.a","action":"containers.menu.a","text":"Open","font":"label","width":318,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"containers.menu.b","action":"containers.menu.b","text":"Save","font":"label","width":318,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.12","width":334,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.dialog","width":334,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.cap","text":"Dialog","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"containers.dialog.box","width":326,"height":88,"pad":2,"gap":2,"radius":3,"elevation":3,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.t","text":"Dialog body","font":"caption","width":318,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.13","width":334,"height":88,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.native","width":334,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.native.cap","text":"NativeSlot","font":"caption","width":107,"height":16,"textColor":4285422435},"children":[]},{"kind":29,"props":{"key":"containers.native.box","id":"showcase.native","params":"mode=inline","width":326,"height":56,"minHeight":0,"action":"containers.native"},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.6","width":358,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"feedback.card","width":358,"height":444,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.heading","text":"7 Feedback & overlay","font":"title","width":334,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.row.0","width":334,"height":88,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.tooltip","width":334,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.tooltip.cap","text":"Tooltip / inline","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"feedback.tooltip.box","width":326,"height":56,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"feedback.tooltip.t","text":"Tap a control for help","font":"caption","width":220,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"feedback.row.1","width":334,"height":140,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.menu","width":334,"height":140,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.menu.cap","text":"Menu / inline","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"feedback.menu.box","width":326,"height":108,"pad":2,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"feedback.menu.Copy","action":"feedback.menu.Copy","text":"Copy","font":"label","width":318,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Share","action":"feedback.menu.Share","text":"Share","font":"label","width":318,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Delete","action":"feedback.menu.Delete","text":"Delete","font":"label","width":318,"height":28,"minHeight":0,"radius":2,"color":4290654266,"textColor":4294965235},"children":[]}]}]}]},{"kind":9,"props":{"key":"feedback.row.2","width":334,"height":144,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.dialog","width":334,"height":144,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.cap","text":"Dialog / inline","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"feedback.dialog.box","width":326,"height":112,"pad":3,"gap":2,"radius":4,"elevation":4,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.t","text":"Save this layout?","font":"caption","width":310,"height":16,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.dialog.actions","width":310,"height":36,"gap":2,"dir":"row","align":"center","justify":"end"},"children":[{"kind":6,"props":{"key":"feedback.dialog.cancel","action":"feedback.dialog.cancel","text":"Cancel","font":"label","width":153,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.dialog.save","action":"feedback.dialog.save","text":"Save","font":"label","width":153,"height":30,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235},"children":[]}]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.end","width":358,"height":24,"grow":0},"children":[]}]}},{"minWidth":768,"tree":{"kind":1,"props":{"key":"showcase.root","width":768,"pad":5,"gap":3,"dir":"column","align":"start","font":"body","color":4294966262,"textColor":4281015330},"children":[{"kind":2,"props":{"key":"showcase.appbar","width":736,"height":64,"pad":3,"gap":3,"radius":2,"elevation":1,"dir":"row","align":"center","justify":"start","color":4288030543,"textColor":4294965235},"children":[{"kind":8,"props":{"key":"showcase.appbar.mark","src":"data:image/png;base64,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","width":40,"height":40,"radius":2,"color":4294965235,"textColor":4288030543},"children":[]},{"kind":5,"props":{"key":"showcase.appbar.title","text":"Rose UI","font":"title","width":128,"height":28,"textColor":4294965235},"children":[]},{"kind":16,"props":{"key":"showcase.appbar.gap","height":40,"grow":1},"children":[]},{"kind":8,"props":{"key":"showcase.appbar.user","src":"data:image/png;base64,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","width":40,"height":40,"radius":20,"color":4294965235,"textColor":4288030543},"children":[]}]},{"kind":5,"props":{"key":"showcase.intro","text":"28 widgets / 16 colors / 5 states","font":"caption","width":278,"height":16,"textColor":4285422435},"children":[]},{"kind":16,"props":{"key":"showcase.gap.0","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"typography.card","width":736,"height":274.5,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"typography.heading","text":"1 Typography","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"typography.row.0","width":712,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.display","text":"Display · 48","font":"display","width":352,"height":60,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.1","width":712,"height":42.5,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.headline","text":"Headline · 34","font":"headline","width":307,"height":42.5,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.2","width":712,"height":28,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.title","text":"Title · 22","font":"title","width":169,"height":28,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.3","width":712,"height":24,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.body","text":"Body copy · 16","font":"body","width":171,"height":24,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.4","width":712,"height":20,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.label","text":"Small label · 14","font":"label","width":171,"height":20,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.5","width":712,"height":16,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.caption","text":"Tiny caption · 12","font":"caption","width":159,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":16,"props":{"key":"showcase.gap.1","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"palette.card","width":736,"height":372,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"palette.heading","text":"2 Palette","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"palette.row.0","width":712,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.brand","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brand.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4288030543,"swatch":"brand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brand.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brand.cap","text":"brand","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brand.hex","text":"#96274f","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onBrand","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onBrand.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294965235,"swatch":"onBrand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onBrand.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onBrand.cap","text":"onBrand","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onBrand.hex","text":"#fff7f3","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.brandSoft","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brandSoft.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294632171,"swatch":"brandSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brandSoft.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brandSoft.cap","text":"brandSoft","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brandSoft.hex","text":"#fae2eb","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surface","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surface.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294966262,"swatch":"surface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surface.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surface.cap","text":"surface","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surface.hex","text":"#fffbf6","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.1","width":712,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.surfaceAlt","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceAlt.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294570474,"swatch":"surfaceAlt","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceAlt.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceAlt.cap","text":"surfaceAlt","font":"caption","width":99,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceAlt.hex","text":"#f9f1ea","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surfaceRaised","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceRaised.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294967295,"swatch":"surfaceRaised","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceRaised.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceRaised.cap","text":"surfaceRaised","font":"caption","width":121,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceRaised.hex","text":"#ffffff","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onSurface","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurface.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281015330,"swatch":"onSurface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurface.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurface.cap","text":"onSurface","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurface.hex","text":"#2b1c22","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onSurfaceMuted","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurfaceMuted.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4285422435,"swatch":"onSurfaceMuted","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurfaceMuted.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurfaceMuted.cap","text":"onSurfaceMuted","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurfaceMuted.hex","text":"#6e5b63","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.2","width":712,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.outline","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outline.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4292264645,"swatch":"outline","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outline.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outline.cap","text":"outline","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outline.hex","text":"#d6c2c5","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.outlineSoft","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outlineSoft.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4293845984,"swatch":"outlineSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outlineSoft.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outlineSoft.cap","text":"outlineSoft","font":"caption","width":106,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outlineSoft.hex","text":"#eee3e0","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.success","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.success.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4280515159,"swatch":"success","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.success.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.success.cap","text":"success","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.success.hex","text":"#237a57","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.warning","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.warning.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4289093636,"swatch":"warning","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.warning.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.warning.cap","text":"warning","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.warning.hex","text":"#a66004","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.3","width":712,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.danger","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.danger.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4290654266,"swatch":"danger","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.danger.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.danger.cap","text":"danger","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.danger.hex","text":"#be303a","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.info","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.info.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281166504,"swatch":"info","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.info.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.info.cap","text":"info","font":"caption","width":54,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.info.hex","text":"#2d6aa8","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.scrim","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.scrim.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":1931350552,"swatch":"scrim","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.scrim.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.scrim.cap","text":"scrim","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.scrim.hex","text":"#1e1218","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.shadow","width":172,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.shadow.chip","width":172,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281998376,"swatch":"shadow","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.shadow.meta","width":172,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.shadow.cap","text":"shadow","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.shadow.hex","text":"#3a1c28","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.2","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"buttons.card","width":736,"height":628,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.heading","text":"3 Buttons","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"buttons.row.0","width":712,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.brand","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.brand.cap","text":"brand / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.brand.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.brand.normal","action":"buttons.brand.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.hover","action":"buttons.brand.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.pressed","action":"buttons.brand.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.focus","action":"buttons.brand.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.disabled","action":"buttons.brand.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.neutral","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.neutral.cap","text":"neutral / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.neutral.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.neutral.normal","action":"buttons.neutral.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.hover","action":"buttons.neutral.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.pressed","action":"buttons.neutral.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.focus","action":"buttons.neutral.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.disabled","action":"buttons.neutral.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.1","width":712,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.danger","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.danger.cap","text":"danger / 5 states","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.danger.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.danger.normal","action":"buttons.danger.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.hover","action":"buttons.danger.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.pressed","action":"buttons.danger.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.focus","action":"buttons.danger.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.disabled","action":"buttons.danger.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.success","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.success.cap","text":"success / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.success.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.success.normal","action":"buttons.success.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.hover","action":"buttons.success.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.pressed","action":"buttons.success.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.focus","action":"buttons.success.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.disabled","action":"buttons.success.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.2","width":712,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.warning","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.warning.cap","text":"warning / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.warning.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.warning.normal","action":"buttons.warning.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.hover","action":"buttons.warning.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.pressed","action":"buttons.warning.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.focus","action":"buttons.warning.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.disabled","action":"buttons.warning.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.info","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.info.cap","text":"info / 5 states","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.info.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.info.normal","action":"buttons.info.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.hover","action":"buttons.info.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.pressed","action":"buttons.info.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.focus","action":"buttons.info.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.disabled","action":"buttons.info.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.3","width":712,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.outline","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.outline.cap","text":"outline / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.outline.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.outline.normal","action":"buttons.outline.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.hover","action":"buttons.outline.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.pressed","action":"buttons.outline.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.focus","action":"buttons.outline.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.disabled","action":"buttons.outline.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.ghost","width":352,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.ghost.cap","text":"ghost / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.ghost.states","width":344,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.ghost.normal","action":"buttons.ghost.normal","text":"normal","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.hover","action":"buttons.ghost.hover","text":"hover","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.pressed","action":"buttons.ghost.pressed","text":"pressed","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.focus","action":"buttons.ghost.focus","text":"focus","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.disabled","action":"buttons.ghost.disabled","text":"disabled","font":"caption","width":109,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.3","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"inputs.card","width":736,"height":518,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.heading","text":"4 Inputs & selection","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"inputs.row.0","width":712,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.name","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.name.cap","text":"Input / name","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.name.field","action":"inputs.name.field","text":"Avery Rose","font":"body","width":344,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4281015330},"children":[]}]},{"kind":10,"props":{"key":"inputs.search","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.search.cap","text":"Input / search","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.search.field","action":"inputs.search.field","text":"Search widgets","font":"body","width":344,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4285422435},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.1","width":712,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.switchOn","width":352,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOn.cap","text":"Switch / on","font":"caption","width":114,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.on.toggle","action":"inputs.on.toggle","active":true,"width":72,"height":40,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]}]},{"kind":10,"props":{"key":"inputs.switchOff","width":352,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOff.cap","text":"Switch / off","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.off.toggle","action":"inputs.off.toggle","active":false,"width":72,"height":40,"radius":6,"color":4292264645,"textColor":4281015330},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.2","width":712,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider0","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider0.cap","text":"Slider / 20%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider0","action":"inputs.slider0","value":0.2,"max":1,"width":344,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.slider1","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider1.cap","text":"Slider / 50%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider1","action":"inputs.slider1","value":0.5,"max":1,"width":344,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.3","width":712,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider2","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider2.cap","text":"Slider / 85%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider2","action":"inputs.slider2","value":0.85,"max":1,"width":344,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.progress0","width":352,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress0.cap","text":"Progress / 25%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress0","value":0.25,"max":1,"width":344,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.4","width":712,"height":42,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.progress1","width":352,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress1.cap","text":"Progress / 60%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress1","value":0.6,"max":1,"width":344,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.progress2","width":352,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress2.cap","text":"Progress / 100%","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress2","value":1,"max":1,"width":344,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.5","width":712,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.tabs","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.tabs.cap","text":"Tabs / 3 items","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":23,"props":{"key":"inputs.tabs.bar","action":"inputs.tabs.bar","width":344,"height":48,"gap":2,"pad":1,"radius":2,"columns":3,"value":0,"color":4294967295,"align":"center","justify":"start"},"children":[{"kind":6,"props":{"key":"inputs.tabs.One","action":"inputs.tabs.One","text":"One","font":"label","width":110,"height":36,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235,"active":true},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Two","action":"inputs.tabs.Two","text":"Two","font":"label","width":110,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Three","action":"inputs.tabs.Three","text":"Three","font":"label","width":110,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.4","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"data.card","width":736,"height":464,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.heading","text":"5 Data display","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"data.row.0","width":712,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.chart","width":352,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.chart.cap","text":"Chart / bars","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":25,"props":{"key":"data.chart.box","text":"Weekly sessions","font":"caption","width":344,"height":92,"radius":3,"color":4294967295,"textColor":4288030543,"value":0.68,"max":1},"children":[]}]},{"kind":10,"props":{"key":"data.table","width":352,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.table.cap","text":"Table / 3 rows","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":26,"props":{"key":"data.table.box","width":344,"height":92,"columns":3,"gap":1,"radius":2,"color":4294967295,"dir":"column","align":"start"},"children":[{"kind":9,"props":{"key":"data.table.r0","width":344,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r0.c0","text":"North","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c1","text":"12.8k","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c2","text":"8.4%","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r1","width":344,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r1.c0","text":"East","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c1","text":"9.6k","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c2","text":"7.1%","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r2","width":344,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r2.c0","text":"West","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c1","text":"7.4k","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c2","text":"9.2%","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]}]}]}]}]},{"kind":9,"props":{"key":"data.row.1","width":712,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.badge","width":352,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.badge.cap","text":"Badge / shortcuts","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.badge.row","width":344,"height":28,"gap":2,"dir":"row","align":"center"},"children":[{"kind":21,"props":{"key":"data.badge.New","text":"New","font":"caption","width":47,"height":20,"pad":1,"radius":6,"color":4288030543,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Live","text":"Live","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Done","text":"Done","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4281166504,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Draft","text":"Draft","font":"caption","width":62,"height":20,"pad":1,"radius":6,"color":4289093636,"textColor":4294965235},"children":[]}]}]},{"kind":10,"props":{"key":"data.avatar","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.avatar.cap","text":"Avatar / initials","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.avatar.row","width":344,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":22,"props":{"key":"data.avatar.AR","text":"AR","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.MC","text":"MC","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.SK","text":"SK","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]}]},{"kind":9,"props":{"key":"data.row.2","width":712,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.icon","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.icon.cap","text":"Icon / glyphs","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.icon.row","width":344,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":7,"props":{"key":"data.icon.plus","action":"data.icon.plus","text":"+","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.check","action":"data.icon.check","text":"v","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.star","action":"data.icon.star","text":"*","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":10,"props":{"key":"data.image","width":352,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.image.cap","text":"Image / asset","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":8,"props":{"key":"data.image.box","src":"data:image/png;base64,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","width":92,"height":92,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"data.row.3","width":712,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.divider","width":352,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.divider.cap","text":"Divider & Spacer","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":15,"props":{"key":"data.divider.a","width":344,"height":2,"color":4293845984},"children":[]},{"kind":16,"props":{"key":"data.divider.gap","width":344,"height":16,"grow":0},"children":[]},{"kind":15,"props":{"key":"data.divider.b","width":344,"height":2,"color":4292264645},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.5","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"containers.card","width":736,"height":852,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.heading","text":"6 Containers & layout","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"containers.row.0","width":712,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.row","width":352,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.row.cap","text":"Row / 3 cells","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"containers.row.box","width":344,"height":40,"gap":2,"dir":"row","align":"center","color":4294967295,"radius":2},"children":[{"kind":5,"props":{"key":"containers.row.a","text":"Left","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.b","text":"Center","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.c","text":"Right","font":"caption","width":112,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.column","width":352,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.column.cap","text":"Column / 3 lines","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":10,"props":{"key":"containers.column.box","width":344,"height":84,"gap":1,"dir":"column","align":"start","color":4294967295,"radius":2,"pad":2},"children":[{"kind":5,"props":{"key":"containers.column.a","text":"First line","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.column.b","text":"Second line","font":"caption","width":336,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"containers.column.c","text":"Third line","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.1","width":712,"height":72,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.stack","width":352,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.stack.cap","text":"Stack / inline","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":11,"props":{"key":"containers.stack.box","width":344,"height":40,"gap":2,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.stack.a","width":170,"height":32,"pad":0,"radius":2,"elevation":0,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":4,"props":{"key":"containers.stack.b","width":170,"height":32,"pad":0,"radius":2,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.grid","width":352,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.grid.cap","text":"Grid / 4 cells","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":12,"props":{"key":"containers.grid.box","width":344,"height":40,"gap":2,"columns":4,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.grid.c0","width":83,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c1","width":83,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c2","width":83,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c3","width":83,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.2","width":712,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.list","width":352,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.list.cap","text":"List / ListItem","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":13,"props":{"key":"containers.list.box","width":344,"height":84,"gap":2,"dir":"column","align":"start"},"children":[{"kind":14,"props":{"key":"containers.list.item0","action":"containers.list.item0","width":344,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item0.t","text":"Inbox","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]},{"kind":14,"props":{"key":"containers.list.item1","action":"containers.list.item1","width":344,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item1.t","text":"Archive","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":10,"props":{"key":"containers.surface","width":352,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.cap","text":"Surface","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":3,"props":{"key":"containers.surface.box","width":344,"height":60,"pad":2,"radius":2,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.t","text":"Surface panel","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.3","width":712,"height":92,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.card","width":352,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.cap","text":"Card","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.card.box","width":344,"height":60,"pad":2,"radius":2,"elevation":1,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.t","text":"Card panel","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.scaffold","width":352,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.cap","text":"Scaffold","font":"caption","width":92,"height":16,"textColor":4285422435},"children":[]},{"kind":1,"props":{"key":"containers.scaffold.box","width":344,"height":60,"pad":2,"gap":1,"dir":"column","align":"start","color":4294966262,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.t","text":"Scaffold body","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.4","width":712,"height":128,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.gradient","width":352,"height":128,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.gradient.cap","text":"Gradient & clipping","font":"caption","width":174,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.gradient.box","width":344,"height":52,"pad":0,"radius":2,"color":4288030543,"gradientTo":4294632171,"gradientAngle":0,"textColor":4294965235,"clip":true},"children":[{"kind":5,"props":{"key":"containers.gradient.t","text":"Gradient fill","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]},{"kind":4,"props":{"key":"containers.clip.box","width":344,"height":44,"pad":0,"radius":2,"color":4294967295,"clip":true,"textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[{"kind":5,"props":{"key":"containers.clip.t","text":"Clipped content","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.appbar","width":352,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.appbar.cap","text":"AppBar","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":2,"props":{"key":"containers.appbar.box","width":344,"height":60,"pad":2,"gap":2,"dir":"row","align":"center","color":4288030543,"textColor":4294965235,"radius":2},"children":[{"kind":5,"props":{"key":"containers.appbar.t","text":"App bar","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.5","width":712,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.tooltip","width":352,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.tooltip.cap","text":"Tooltip","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"containers.tooltip.box","width":344,"height":48,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.tooltip.t","text":"Inline tip","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.menu","width":352,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.menu.cap","text":"Menu","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"containers.menu.box","width":344,"height":88,"pad":2,"gap":2,"radius":2,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"containers.menu.a","action":"containers.menu.a","text":"Open","font":"label","width":336,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"containers.menu.b","action":"containers.menu.b","text":"Save","font":"label","width":336,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.6","width":712,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.dialog","width":352,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.cap","text":"Dialog","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"containers.dialog.box","width":344,"height":88,"pad":2,"gap":2,"radius":3,"elevation":3,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.t","text":"Dialog body","font":"caption","width":336,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.native","width":352,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.native.cap","text":"NativeSlot","font":"caption","width":107,"height":16,"textColor":4285422435},"children":[]},{"kind":29,"props":{"key":"containers.native.box","id":"showcase.native","params":"mode=inline","width":344,"height":56,"minHeight":0,"action":"containers.native"},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.6","width":736,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"feedback.card","width":736,"height":352,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.heading","text":"7 Feedback & overlay","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.row.0","width":712,"height":140,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.tooltip","width":352,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.tooltip.cap","text":"Tooltip / inline","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"feedback.tooltip.box","width":344,"height":56,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"feedback.tooltip.t","text":"Tap a control for help","font":"caption","width":220,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"feedback.menu","width":352,"height":140,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.menu.cap","text":"Menu / inline","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"feedback.menu.box","width":344,"height":108,"pad":2,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"feedback.menu.Copy","action":"feedback.menu.Copy","text":"Copy","font":"label","width":336,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Share","action":"feedback.menu.Share","text":"Share","font":"label","width":336,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Delete","action":"feedback.menu.Delete","text":"Delete","font":"label","width":336,"height":28,"minHeight":0,"radius":2,"color":4290654266,"textColor":4294965235},"children":[]}]}]}]},{"kind":9,"props":{"key":"feedback.row.1","width":712,"height":144,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.dialog","width":352,"height":144,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.cap","text":"Dialog / inline","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"feedback.dialog.box","width":344,"height":112,"pad":3,"gap":2,"radius":4,"elevation":4,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.t","text":"Save this layout?","font":"caption","width":328,"height":16,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.dialog.actions","width":328,"height":36,"gap":2,"dir":"row","align":"center","justify":"end"},"children":[{"kind":6,"props":{"key":"feedback.dialog.cancel","action":"feedback.dialog.cancel","text":"Cancel","font":"label","width":162,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.dialog.save","action":"feedback.dialog.save","text":"Save","font":"label","width":162,"height":30,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235},"children":[]}]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.end","width":736,"height":24,"grow":0},"children":[]}]}},{"minWidth":1280,"tree":{"kind":1,"props":{"key":"showcase.root","width":1280,"pad":5,"gap":3,"dir":"column","align":"start","font":"body","color":4294966262,"textColor":4281015330},"children":[{"kind":2,"props":{"key":"showcase.appbar","width":1248,"height":64,"pad":3,"gap":3,"radius":2,"elevation":1,"dir":"row","align":"center","justify":"start","color":4288030543,"textColor":4294965235},"children":[{"kind":8,"props":{"key":"showcase.appbar.mark","src":"data:image/png;base64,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","width":40,"height":40,"radius":2,"color":4294965235,"textColor":4288030543},"children":[]},{"kind":5,"props":{"key":"showcase.appbar.title","text":"Rose UI","font":"title","width":128,"height":28,"textColor":4294965235},"children":[]},{"kind":16,"props":{"key":"showcase.appbar.gap","height":40,"grow":1},"children":[]},{"kind":8,"props":{"key":"showcase.appbar.user","src":"data:image/png;base64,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","width":40,"height":40,"radius":20,"color":4294965235,"textColor":4288030543},"children":[]}]},{"kind":5,"props":{"key":"showcase.intro","text":"28 widgets / 16 colors / 5 states","font":"caption","width":278,"height":16,"textColor":4285422435},"children":[]},{"kind":16,"props":{"key":"showcase.gap.0","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"typography.card","width":1248,"height":274.5,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"typography.heading","text":"1 Typography","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"typography.row.0","width":1224,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.display","text":"Display · 48","font":"display","width":390,"height":60,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.1","width":1224,"height":42.5,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.headline","text":"Headline · 34","font":"headline","width":307,"height":42.5,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.2","width":1224,"height":28,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.title","text":"Title · 22","font":"title","width":169,"height":28,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.3","width":1224,"height":24,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.body","text":"Body copy · 16","font":"body","width":171,"height":24,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.4","width":1224,"height":20,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.label","text":"Small label · 14","font":"label","width":171,"height":20,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.5","width":1224,"height":16,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.caption","text":"Tiny caption · 12","font":"caption","width":159,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":16,"props":{"key":"showcase.gap.1","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"palette.card","width":1248,"height":294,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"palette.heading","text":"2 Palette","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"palette.row.0","width":1224,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.brand","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brand.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4288030543,"swatch":"brand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brand.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brand.cap","text":"brand","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brand.hex","text":"#96274f","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onBrand","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onBrand.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294965235,"swatch":"onBrand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onBrand.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onBrand.cap","text":"onBrand","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onBrand.hex","text":"#fff7f3","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.brandSoft","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brandSoft.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294632171,"swatch":"brandSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brandSoft.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brandSoft.cap","text":"brandSoft","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brandSoft.hex","text":"#fae2eb","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surface","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surface.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294966262,"swatch":"surface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surface.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surface.cap","text":"surface","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surface.hex","text":"#fffbf6","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surfaceAlt","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceAlt.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294570474,"swatch":"surfaceAlt","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceAlt.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceAlt.cap","text":"surfaceAlt","font":"caption","width":99,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceAlt.hex","text":"#f9f1ea","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surfaceRaised","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceRaised.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294967295,"swatch":"surfaceRaised","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceRaised.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceRaised.cap","text":"surfaceRaised","font":"caption","width":121,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceRaised.hex","text":"#ffffff","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.1","width":1224,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.onSurface","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurface.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281015330,"swatch":"onSurface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurface.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurface.cap","text":"onSurface","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurface.hex","text":"#2b1c22","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onSurfaceMuted","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurfaceMuted.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4285422435,"swatch":"onSurfaceMuted","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurfaceMuted.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurfaceMuted.cap","text":"onSurfaceMuted","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurfaceMuted.hex","text":"#6e5b63","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.outline","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outline.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4292264645,"swatch":"outline","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outline.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outline.cap","text":"outline","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outline.hex","text":"#d6c2c5","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.outlineSoft","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outlineSoft.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4293845984,"swatch":"outlineSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outlineSoft.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outlineSoft.cap","text":"outlineSoft","font":"caption","width":106,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outlineSoft.hex","text":"#eee3e0","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.success","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.success.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4280515159,"swatch":"success","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.success.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.success.cap","text":"success","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.success.hex","text":"#237a57","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.warning","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.warning.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4289093636,"swatch":"warning","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.warning.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.warning.cap","text":"warning","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.warning.hex","text":"#a66004","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.2","width":1224,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.danger","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.danger.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4290654266,"swatch":"danger","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.danger.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.danger.cap","text":"danger","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.danger.hex","text":"#be303a","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.info","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.info.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281166504,"swatch":"info","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.info.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.info.cap","text":"info","font":"caption","width":54,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.info.hex","text":"#2d6aa8","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.scrim","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.scrim.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":1931350552,"swatch":"scrim","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.scrim.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.scrim.cap","text":"scrim","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.scrim.hex","text":"#1e1218","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.shadow","width":197,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.shadow.chip","width":197,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281998376,"swatch":"shadow","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.shadow.meta","width":197,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.shadow.cap","text":"shadow","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.shadow.hex","text":"#3a1c28","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.2","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"buttons.card","width":1248,"height":486,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.heading","text":"3 Buttons","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"buttons.row.0","width":1224,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.brand","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.brand.cap","text":"brand / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.brand.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.brand.normal","action":"buttons.brand.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.hover","action":"buttons.brand.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.pressed","action":"buttons.brand.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.focus","action":"buttons.brand.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.disabled","action":"buttons.brand.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.neutral","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.neutral.cap","text":"neutral / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.neutral.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.neutral.normal","action":"buttons.neutral.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.hover","action":"buttons.neutral.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.pressed","action":"buttons.neutral.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.focus","action":"buttons.neutral.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.disabled","action":"buttons.neutral.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.danger","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.danger.cap","text":"danger / 5 states","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.danger.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.danger.normal","action":"buttons.danger.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.hover","action":"buttons.danger.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.pressed","action":"buttons.danger.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.focus","action":"buttons.danger.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.disabled","action":"buttons.danger.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.1","width":1224,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.success","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.success.cap","text":"success / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.success.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.success.normal","action":"buttons.success.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.hover","action":"buttons.success.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.pressed","action":"buttons.success.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.focus","action":"buttons.success.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.disabled","action":"buttons.success.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.warning","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.warning.cap","text":"warning / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.warning.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.warning.normal","action":"buttons.warning.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.hover","action":"buttons.warning.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.pressed","action":"buttons.warning.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.focus","action":"buttons.warning.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.disabled","action":"buttons.warning.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.info","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.info.cap","text":"info / 5 states","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.info.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.info.normal","action":"buttons.info.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.hover","action":"buttons.info.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.pressed","action":"buttons.info.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.focus","action":"buttons.info.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.disabled","action":"buttons.info.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.2","width":1224,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.outline","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.outline.cap","text":"outline / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.outline.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.outline.normal","action":"buttons.outline.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.hover","action":"buttons.outline.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.pressed","action":"buttons.outline.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.focus","action":"buttons.outline.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.disabled","action":"buttons.outline.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.ghost","width":402,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.ghost.cap","text":"ghost / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.ghost.states","width":394,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.ghost.normal","action":"buttons.ghost.normal","text":"normal","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.hover","action":"buttons.ghost.hover","text":"hover","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.pressed","action":"buttons.ghost.pressed","text":"pressed","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.focus","action":"buttons.ghost.focus","text":"focus","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.disabled","action":"buttons.ghost.disabled","text":"disabled","font":"caption","width":125,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.3","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"inputs.card","width":1248,"height":396,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.heading","text":"4 Inputs & selection","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"inputs.row.0","width":1224,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.name","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.name.cap","text":"Input / name","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.name.field","action":"inputs.name.field","text":"Avery Rose","font":"body","width":394,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4281015330},"children":[]}]},{"kind":10,"props":{"key":"inputs.search","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.search.cap","text":"Input / search","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.search.field","action":"inputs.search.field","text":"Search widgets","font":"body","width":394,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4285422435},"children":[]}]},{"kind":10,"props":{"key":"inputs.switchOn","width":402,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOn.cap","text":"Switch / on","font":"caption","width":114,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.on.toggle","action":"inputs.on.toggle","active":true,"width":72,"height":40,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.1","width":1224,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.switchOff","width":402,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOff.cap","text":"Switch / off","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.off.toggle","action":"inputs.off.toggle","active":false,"width":72,"height":40,"radius":6,"color":4292264645,"textColor":4281015330},"children":[]}]},{"kind":10,"props":{"key":"inputs.slider0","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider0.cap","text":"Slider / 20%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider0","action":"inputs.slider0","value":0.2,"max":1,"width":394,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.slider1","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider1.cap","text":"Slider / 50%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider1","action":"inputs.slider1","value":0.5,"max":1,"width":394,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.2","width":1224,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider2","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider2.cap","text":"Slider / 85%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider2","action":"inputs.slider2","value":0.85,"max":1,"width":394,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.progress0","width":402,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress0.cap","text":"Progress / 25%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress0","value":0.25,"max":1,"width":394,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.progress1","width":402,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress1.cap","text":"Progress / 60%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress1","value":0.6,"max":1,"width":394,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.3","width":1224,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.progress2","width":402,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress2.cap","text":"Progress / 100%","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress2","value":1,"max":1,"width":394,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.tabs","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.tabs.cap","text":"Tabs / 3 items","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":23,"props":{"key":"inputs.tabs.bar","action":"inputs.tabs.bar","width":394,"height":48,"gap":2,"pad":1,"radius":2,"columns":3,"value":0,"color":4294967295,"align":"center","justify":"start"},"children":[{"kind":6,"props":{"key":"inputs.tabs.One","action":"inputs.tabs.One","text":"One","font":"label","width":127,"height":36,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235,"active":true},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Two","action":"inputs.tabs.Two","text":"Two","font":"label","width":127,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Three","action":"inputs.tabs.Three","text":"Three","font":"label","width":127,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.4","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"data.card","width":1248,"height":380,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.heading","text":"5 Data display","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"data.row.0","width":1224,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.chart","width":402,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.chart.cap","text":"Chart / bars","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":25,"props":{"key":"data.chart.box","text":"Weekly sessions","font":"caption","width":394,"height":92,"radius":3,"color":4294967295,"textColor":4288030543,"value":0.68,"max":1},"children":[]}]},{"kind":10,"props":{"key":"data.table","width":402,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.table.cap","text":"Table / 3 rows","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":26,"props":{"key":"data.table.box","width":394,"height":92,"columns":3,"gap":1,"radius":2,"color":4294967295,"dir":"column","align":"start"},"children":[{"kind":9,"props":{"key":"data.table.r0","width":394,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r0.c0","text":"North","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c1","text":"12.8k","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c2","text":"8.4%","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r1","width":394,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r1.c0","text":"East","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c1","text":"9.6k","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c2","text":"7.1%","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r2","width":394,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r2.c0","text":"West","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c1","text":"7.4k","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c2","text":"9.2%","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":10,"props":{"key":"data.badge","width":402,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.badge.cap","text":"Badge / shortcuts","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.badge.row","width":394,"height":28,"gap":2,"dir":"row","align":"center"},"children":[{"kind":21,"props":{"key":"data.badge.New","text":"New","font":"caption","width":47,"height":20,"pad":1,"radius":6,"color":4288030543,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Live","text":"Live","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Done","text":"Done","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4281166504,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Draft","text":"Draft","font":"caption","width":62,"height":20,"pad":1,"radius":6,"color":4289093636,"textColor":4294965235},"children":[]}]}]}]},{"kind":9,"props":{"key":"data.row.1","width":1224,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.avatar","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.avatar.cap","text":"Avatar / initials","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.avatar.row","width":394,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":22,"props":{"key":"data.avatar.AR","text":"AR","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.MC","text":"MC","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.SK","text":"SK","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":10,"props":{"key":"data.icon","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.icon.cap","text":"Icon / glyphs","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.icon.row","width":394,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":7,"props":{"key":"data.icon.plus","action":"data.icon.plus","text":"+","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.check","action":"data.icon.check","text":"v","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.star","action":"data.icon.star","text":"*","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":10,"props":{"key":"data.image","width":402,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.image.cap","text":"Image / asset","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":8,"props":{"key":"data.image.box","src":"data:image/png;base64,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","width":92,"height":92,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"data.row.2","width":1224,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.divider","width":402,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.divider.cap","text":"Divider & Spacer","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":15,"props":{"key":"data.divider.a","width":394,"height":2,"color":4293845984},"children":[]},{"kind":16,"props":{"key":"data.divider.gap","width":394,"height":16,"grow":0},"children":[]},{"kind":15,"props":{"key":"data.divider.b","width":394,"height":2,"color":4292264645},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.5","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"containers.card","width":1248,"height":680,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.heading","text":"6 Containers & layout","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"containers.row.0","width":1224,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.row","width":402,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.row.cap","text":"Row / 3 cells","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"containers.row.box","width":394,"height":40,"gap":2,"dir":"row","align":"center","color":4294967295,"radius":2},"children":[{"kind":5,"props":{"key":"containers.row.a","text":"Left","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.b","text":"Center","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.c","text":"Right","font":"caption","width":128,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.column","width":402,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.column.cap","text":"Column / 3 lines","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":10,"props":{"key":"containers.column.box","width":394,"height":84,"gap":1,"dir":"column","align":"start","color":4294967295,"radius":2,"pad":2},"children":[{"kind":5,"props":{"key":"containers.column.a","text":"First line","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.column.b","text":"Second line","font":"caption","width":386,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"containers.column.c","text":"Third line","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.stack","width":402,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.stack.cap","text":"Stack / inline","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":11,"props":{"key":"containers.stack.box","width":394,"height":40,"gap":2,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.stack.a","width":195,"height":32,"pad":0,"radius":2,"elevation":0,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":4,"props":{"key":"containers.stack.b","width":195,"height":32,"pad":0,"radius":2,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.1","width":1224,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.grid","width":402,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.grid.cap","text":"Grid / 4 cells","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":12,"props":{"key":"containers.grid.box","width":394,"height":40,"gap":2,"columns":4,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.grid.c0","width":95,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c1","width":95,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c2","width":95,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c3","width":95,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.list","width":402,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.list.cap","text":"List / ListItem","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":13,"props":{"key":"containers.list.box","width":394,"height":84,"gap":2,"dir":"column","align":"start"},"children":[{"kind":14,"props":{"key":"containers.list.item0","action":"containers.list.item0","width":394,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item0.t","text":"Inbox","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]},{"kind":14,"props":{"key":"containers.list.item1","action":"containers.list.item1","width":394,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item1.t","text":"Archive","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":10,"props":{"key":"containers.surface","width":402,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.cap","text":"Surface","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":3,"props":{"key":"containers.surface.box","width":394,"height":60,"pad":2,"radius":2,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.t","text":"Surface panel","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.2","width":1224,"height":128,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.card","width":402,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.cap","text":"Card","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.card.box","width":394,"height":60,"pad":2,"radius":2,"elevation":1,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.t","text":"Card panel","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.scaffold","width":402,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.cap","text":"Scaffold","font":"caption","width":92,"height":16,"textColor":4285422435},"children":[]},{"kind":1,"props":{"key":"containers.scaffold.box","width":394,"height":60,"pad":2,"gap":1,"dir":"column","align":"start","color":4294966262,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.t","text":"Scaffold body","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.gradient","width":402,"height":128,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.gradient.cap","text":"Gradient & clipping","font":"caption","width":174,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.gradient.box","width":394,"height":52,"pad":0,"radius":2,"color":4288030543,"gradientTo":4294632171,"gradientAngle":0,"textColor":4294965235,"clip":true},"children":[{"kind":5,"props":{"key":"containers.gradient.t","text":"Gradient fill","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]},{"kind":4,"props":{"key":"containers.clip.box","width":394,"height":44,"pad":0,"radius":2,"color":4294967295,"clip":true,"textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[{"kind":5,"props":{"key":"containers.clip.t","text":"Clipped content","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.3","width":1224,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.appbar","width":402,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.appbar.cap","text":"AppBar","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":2,"props":{"key":"containers.appbar.box","width":394,"height":60,"pad":2,"gap":2,"dir":"row","align":"center","color":4288030543,"textColor":4294965235,"radius":2},"children":[{"kind":5,"props":{"key":"containers.appbar.t","text":"App bar","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]}]},{"kind":10,"props":{"key":"containers.tooltip","width":402,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.tooltip.cap","text":"Tooltip","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"containers.tooltip.box","width":394,"height":48,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.tooltip.t","text":"Inline tip","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.menu","width":402,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.menu.cap","text":"Menu","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"containers.menu.box","width":394,"height":88,"pad":2,"gap":2,"radius":2,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"containers.menu.a","action":"containers.menu.a","text":"Open","font":"label","width":386,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"containers.menu.b","action":"containers.menu.b","text":"Save","font":"label","width":386,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.4","width":1224,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.dialog","width":402,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.cap","text":"Dialog","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"containers.dialog.box","width":394,"height":88,"pad":2,"gap":2,"radius":3,"elevation":3,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.t","text":"Dialog body","font":"caption","width":386,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.native","width":402,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.native.cap","text":"NativeSlot","font":"caption","width":107,"height":16,"textColor":4285422435},"children":[]},{"kind":29,"props":{"key":"containers.native.box","id":"showcase.native","params":"mode=inline","width":394,"height":56,"minHeight":0,"action":"containers.native"},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.6","width":1248,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"feedback.card","width":1248,"height":208,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.heading","text":"7 Feedback & overlay","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.row.0","width":1224,"height":144,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.tooltip","width":402,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.tooltip.cap","text":"Tooltip / inline","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"feedback.tooltip.box","width":394,"height":56,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"feedback.tooltip.t","text":"Tap a control for help","font":"caption","width":220,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"feedback.menu","width":402,"height":140,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.menu.cap","text":"Menu / inline","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"feedback.menu.box","width":394,"height":108,"pad":2,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"feedback.menu.Copy","action":"feedback.menu.Copy","text":"Copy","font":"label","width":386,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Share","action":"feedback.menu.Share","text":"Share","font":"label","width":386,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Delete","action":"feedback.menu.Delete","text":"Delete","font":"label","width":386,"height":28,"minHeight":0,"radius":2,"color":4290654266,"textColor":4294965235},"children":[]}]}]},{"kind":10,"props":{"key":"feedback.dialog","width":402,"height":144,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.cap","text":"Dialog / inline","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"feedback.dialog.box","width":394,"height":112,"pad":3,"gap":2,"radius":4,"elevation":4,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.t","text":"Save this layout?","font":"caption","width":378,"height":16,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.dialog.actions","width":378,"height":36,"gap":2,"dir":"row","align":"center","justify":"end"},"children":[{"kind":6,"props":{"key":"feedback.dialog.cancel","action":"feedback.dialog.cancel","text":"Cancel","font":"label","width":187,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.dialog.save","action":"feedback.dialog.save","text":"Save","font":"label","width":187,"height":30,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235},"children":[]}]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.end","width":1248,"height":24,"grow":0},"children":[]}]}},{"minWidth":1920,"tree":{"kind":1,"props":{"key":"showcase.root","width":1920,"pad":5,"gap":3,"dir":"column","align":"start","font":"body","color":4294966262,"textColor":4281015330},"children":[{"kind":2,"props":{"key":"showcase.appbar","width":1888,"height":64,"pad":3,"gap":3,"radius":2,"elevation":1,"dir":"row","align":"center","justify":"start","color":4288030543,"textColor":4294965235},"children":[{"kind":8,"props":{"key":"showcase.appbar.mark","src":"data:image/png;base64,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","width":40,"height":40,"radius":2,"color":4294965235,"textColor":4288030543},"children":[]},{"kind":5,"props":{"key":"showcase.appbar.title","text":"Rose UI","font":"title","width":128,"height":28,"textColor":4294965235},"children":[]},{"kind":16,"props":{"key":"showcase.appbar.gap","height":40,"grow":1},"children":[]},{"kind":8,"props":{"key":"showcase.appbar.user","src":"data:image/png;base64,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","width":40,"height":40,"radius":20,"color":4294965235,"textColor":4288030543},"children":[]}]},{"kind":5,"props":{"key":"showcase.intro","text":"28 widgets / 16 colors / 5 states","font":"caption","width":278,"height":16,"textColor":4285422435},"children":[]},{"kind":16,"props":{"key":"showcase.gap.0","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"typography.card","width":1888,"height":274.5,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"typography.heading","text":"1 Typography","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"typography.row.0","width":1864,"height":60,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.display","text":"Display · 48","font":"display","width":390,"height":60,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.1","width":1864,"height":42.5,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.headline","text":"Headline · 34","font":"headline","width":307,"height":42.5,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.2","width":1864,"height":28,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.title","text":"Title · 22","font":"title","width":169,"height":28,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.3","width":1864,"height":24,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.body","text":"Body copy · 16","font":"body","width":171,"height":24,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.4","width":1864,"height":20,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.label","text":"Small label · 14","font":"label","width":171,"height":20,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"typography.row.5","width":1864,"height":16,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":5,"props":{"key":"type.caption","text":"Tiny caption · 12","font":"caption","width":159,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":16,"props":{"key":"showcase.gap.1","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"palette.card","width":1888,"height":216,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"palette.heading","text":"2 Palette","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"palette.row.0","width":1864,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.brand","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brand.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4288030543,"swatch":"brand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brand.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brand.cap","text":"brand","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brand.hex","text":"#96274f","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onBrand","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onBrand.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294965235,"swatch":"onBrand","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onBrand.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onBrand.cap","text":"onBrand","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onBrand.hex","text":"#fff7f3","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.brandSoft","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.brandSoft.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294632171,"swatch":"brandSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.brandSoft.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.brandSoft.cap","text":"brandSoft","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.brandSoft.hex","text":"#fae2eb","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surface","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surface.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294966262,"swatch":"surface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surface.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surface.cap","text":"surface","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surface.hex","text":"#fffbf6","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surfaceAlt","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceAlt.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294570474,"swatch":"surfaceAlt","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceAlt.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceAlt.cap","text":"surfaceAlt","font":"caption","width":99,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceAlt.hex","text":"#f9f1ea","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.surfaceRaised","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.surfaceRaised.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4294967295,"swatch":"surfaceRaised","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.surfaceRaised.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.surfaceRaised.cap","text":"surfaceRaised","font":"caption","width":121,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.surfaceRaised.hex","text":"#ffffff","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onSurface","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurface.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281015330,"swatch":"onSurface","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurface.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurface.cap","text":"onSurface","font":"caption","width":91,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurface.hex","text":"#2b1c22","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.onSurfaceMuted","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.onSurfaceMuted.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4285422435,"swatch":"onSurfaceMuted","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.onSurfaceMuted.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.onSurfaceMuted.cap","text":"onSurfaceMuted","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.onSurfaceMuted.hex","text":"#6e5b63","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]},{"kind":9,"props":{"key":"palette.row.1","width":1864,"height":74,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"palette.outline","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outline.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4292264645,"swatch":"outline","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outline.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outline.cap","text":"outline","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outline.hex","text":"#d6c2c5","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.outlineSoft","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.outlineSoft.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4293845984,"swatch":"outlineSoft","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.outlineSoft.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.outlineSoft.cap","text":"outlineSoft","font":"caption","width":106,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.outlineSoft.hex","text":"#eee3e0","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.success","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.success.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4280515159,"swatch":"success","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.success.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.success.cap","text":"success","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.success.hex","text":"#237a57","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.warning","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.warning.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4289093636,"swatch":"warning","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.warning.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.warning.cap","text":"warning","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.warning.hex","text":"#a66004","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.danger","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.danger.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4290654266,"swatch":"danger","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.danger.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.danger.cap","text":"danger","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.danger.hex","text":"#be303a","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.info","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.info.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281166504,"swatch":"info","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.info.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.info.cap","text":"info","font":"caption","width":54,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.info.hex","text":"#2d6aa8","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.scrim","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.scrim.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":1931350552,"swatch":"scrim","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.scrim.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.scrim.cap","text":"scrim","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.scrim.hex","text":"#1e1218","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]},{"kind":10,"props":{"key":"palette.shadow","width":226,"height":74,"gap":1,"dir":"column","align":"start"},"children":[{"kind":4,"props":{"key":"palette.shadow.chip","width":226,"height":40,"pad":0,"radius":2,"elevation":0,"color":4281998376,"swatch":"shadow","textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[]},{"kind":10,"props":{"key":"palette.shadow.meta","width":226,"gap":0,"dir":"column","align":"start"},"children":[{"kind":5,"props":{"key":"palette.shadow.cap","text":"shadow","font":"caption","width":69,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"palette.shadow.hex","text":"#3a1c28","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.2","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"buttons.card","width":1888,"height":344,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.heading","text":"3 Buttons","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"buttons.row.0","width":1864,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.brand","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.brand.cap","text":"brand / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.brand.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.brand.normal","action":"buttons.brand.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.hover","action":"buttons.brand.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.pressed","action":"buttons.brand.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.focus","action":"buttons.brand.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.brand.disabled","action":"buttons.brand.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4288030543,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.neutral","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.neutral.cap","text":"neutral / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.neutral.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.neutral.normal","action":"buttons.neutral.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.hover","action":"buttons.neutral.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.pressed","action":"buttons.neutral.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.focus","action":"buttons.neutral.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.neutral.disabled","action":"buttons.neutral.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294967295,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.danger","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.danger.cap","text":"danger / 5 states","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.danger.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.danger.normal","action":"buttons.danger.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.hover","action":"buttons.danger.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.pressed","action":"buttons.danger.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.focus","action":"buttons.danger.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.danger.disabled","action":"buttons.danger.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4290654266,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.success","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.success.cap","text":"success / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.success.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.success.normal","action":"buttons.success.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.hover","action":"buttons.success.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.pressed","action":"buttons.success.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.focus","action":"buttons.success.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.success.disabled","action":"buttons.success.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4280515159,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]},{"kind":9,"props":{"key":"buttons.row.1","width":1864,"height":138,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"buttons.warning","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.warning.cap","text":"warning / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.warning.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.warning.normal","action":"buttons.warning.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.hover","action":"buttons.warning.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.pressed","action":"buttons.warning.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.focus","action":"buttons.warning.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.warning.disabled","action":"buttons.warning.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4289093636,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.info","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.info.cap","text":"info / 5 states","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.info.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.info.normal","action":"buttons.info.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.hover","action":"buttons.info.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.pressed","action":"buttons.info.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.focus","action":"buttons.info.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.info.disabled","action":"buttons.info.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4281166504,"textColor":4294965235,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.outline","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.outline.cap","text":"outline / 5 states","font":"caption","width":166,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.outline.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.outline.normal","action":"buttons.outline.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.hover","action":"buttons.outline.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.pressed","action":"buttons.outline.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.focus","action":"buttons.outline.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.outline.disabled","action":"buttons.outline.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4288030543,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]},{"kind":10,"props":{"key":"buttons.ghost","width":460,"height":138,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"buttons.ghost.cap","text":"ghost / 5 states","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"buttons.ghost.states","width":452,"height":106,"gap":2,"dir":"row","align":"center","justify":"start","pad":2,"wrap":true},"children":[{"kind":6,"props":{"key":"buttons.ghost.normal","action":"buttons.ghost.normal","text":"normal","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"normal","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.hover","action":"buttons.ghost.hover","text":"hover","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"hover","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.pressed","action":"buttons.ghost.pressed","text":"pressed","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"pressed","opacity":1,"elevation":0,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.focus","action":"buttons.ghost.focus","text":"focus","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"focus","opacity":1,"elevation":2,"marginStart":0},"children":[]},{"kind":6,"props":{"key":"buttons.ghost.disabled","action":"buttons.ghost.disabled","text":"disabled","font":"caption","width":145,"height":48,"minHeight":48,"radius":24,"color":4294632171,"textColor":4281015330,"state":"disabled","opacity":1,"elevation":0,"marginStart":0},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.3","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"inputs.card","width":1888,"height":312,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.heading","text":"4 Inputs & selection","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"inputs.row.0","width":1864,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.name","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.name.cap","text":"Input / name","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.name.field","action":"inputs.name.field","text":"Avery Rose","font":"body","width":452,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4281015330},"children":[]}]},{"kind":10,"props":{"key":"inputs.search","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.search.cap","text":"Input / search","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":17,"props":{"key":"inputs.search.field","action":"inputs.search.field","text":"Search widgets","font":"body","width":452,"height":48,"minHeight":48,"pad":3,"radius":2,"color":4294967295,"textColor":4285422435},"children":[]}]},{"kind":10,"props":{"key":"inputs.switchOn","width":460,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOn.cap","text":"Switch / on","font":"caption","width":114,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.on.toggle","action":"inputs.on.toggle","active":true,"width":72,"height":40,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]}]},{"kind":10,"props":{"key":"inputs.switchOff","width":460,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.switchOff.cap","text":"Switch / off","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":18,"props":{"key":"inputs.off.toggle","action":"inputs.off.toggle","active":false,"width":72,"height":40,"radius":6,"color":4292264645,"textColor":4281015330},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.1","width":1864,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.slider0","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider0.cap","text":"Slider / 20%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider0","action":"inputs.slider0","value":0.2,"max":1,"width":452,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.slider1","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider1.cap","text":"Slider / 50%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider1","action":"inputs.slider1","value":0.5,"max":1,"width":452,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.slider2","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.slider2.cap","text":"Slider / 85%","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":19,"props":{"key":"inputs.slider2","action":"inputs.slider2","value":0.85,"max":1,"width":452,"height":4,"minHeight":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.progress0","width":460,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress0.cap","text":"Progress / 25%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress0","value":0.25,"max":1,"width":452,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]}]},{"kind":9,"props":{"key":"inputs.row.2","width":1864,"height":80,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"inputs.progress1","width":460,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress1.cap","text":"Progress / 60%","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress1","value":0.6,"max":1,"width":452,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.progress2","width":460,"height":42,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.progress2.cap","text":"Progress / 100%","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":20,"props":{"key":"inputs.progress2","value":1,"max":1,"width":452,"height":10,"radius":6,"color":4293845984,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"inputs.tabs","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"inputs.tabs.cap","text":"Tabs / 3 items","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":23,"props":{"key":"inputs.tabs.bar","action":"inputs.tabs.bar","width":452,"height":48,"gap":2,"pad":1,"radius":2,"columns":3,"value":0,"color":4294967295,"align":"center","justify":"start"},"children":[{"kind":6,"props":{"key":"inputs.tabs.One","action":"inputs.tabs.One","text":"One","font":"label","width":146,"height":36,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235,"active":true},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Two","action":"inputs.tabs.Two","text":"Two","font":"label","width":146,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]},{"kind":6,"props":{"key":"inputs.tabs.Three","action":"inputs.tabs.Three","text":"Three","font":"label","width":146,"height":36,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330,"active":false},"children":[]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.4","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"data.card","width":1888,"height":316,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.heading","text":"5 Data display","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"data.row.0","width":1864,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.chart","width":460,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.chart.cap","text":"Chart / bars","font":"caption","width":122,"height":16,"textColor":4285422435},"children":[]},{"kind":25,"props":{"key":"data.chart.box","text":"Weekly sessions","font":"caption","width":452,"height":92,"radius":3,"color":4294967295,"textColor":4288030543,"value":0.68,"max":1},"children":[]}]},{"kind":10,"props":{"key":"data.table","width":460,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.table.cap","text":"Table / 3 rows","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":26,"props":{"key":"data.table.box","width":452,"height":92,"columns":3,"gap":1,"radius":2,"color":4294967295,"dir":"column","align":"start"},"children":[{"kind":9,"props":{"key":"data.table.r0","width":452,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r0.c0","text":"North","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c1","text":"12.8k","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r0.c2","text":"8.4%","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r1","width":452,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r1.c0","text":"East","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c1","text":"9.6k","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r1.c2","text":"7.1%","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]}]},{"kind":9,"props":{"key":"data.table.r2","width":452,"height":26,"gap":2,"dir":"row","align":"center"},"children":[{"kind":5,"props":{"key":"data.table.r2.c0","text":"West","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c1","text":"7.4k","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"data.table.r2.c2","text":"9.2%","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":10,"props":{"key":"data.badge","width":460,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.badge.cap","text":"Badge / shortcuts","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.badge.row","width":452,"height":28,"gap":2,"dir":"row","align":"center"},"children":[{"kind":21,"props":{"key":"data.badge.New","text":"New","font":"caption","width":47,"height":20,"pad":1,"radius":6,"color":4288030543,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Live","text":"Live","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4280515159,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Done","text":"Done","font":"caption","width":54,"height":20,"pad":1,"radius":6,"color":4281166504,"textColor":4294965235},"children":[]},{"kind":21,"props":{"key":"data.badge.Draft","text":"Draft","font":"caption","width":62,"height":20,"pad":1,"radius":6,"color":4289093636,"textColor":4294965235},"children":[]}]}]},{"kind":10,"props":{"key":"data.avatar","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.avatar.cap","text":"Avatar / initials","font":"caption","width":159,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.avatar.row","width":452,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":22,"props":{"key":"data.avatar.AR","text":"AR","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.MC","text":"MC","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":22,"props":{"key":"data.avatar.SK","text":"SK","font":"label","width":48,"height":48,"radius":6,"color":4294632171,"textColor":4288030543},"children":[]}]}]}]},{"kind":9,"props":{"key":"data.row.1","width":1864,"height":124,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"data.icon","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.icon.cap","text":"Icon / glyphs","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"data.icon.row","width":452,"height":48,"gap":2,"dir":"row","align":"center"},"children":[{"kind":7,"props":{"key":"data.icon.plus","action":"data.icon.plus","text":"+","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.check","action":"data.icon.check","text":"v","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":7,"props":{"key":"data.icon.star","action":"data.icon.star","text":"*","font":"title","width":48,"height":48,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]}]},{"kind":10,"props":{"key":"data.image","width":460,"height":124,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.image.cap","text":"Image / asset","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":8,"props":{"key":"data.image.box","src":"data:image/png;base64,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","width":92,"height":92,"radius":2,"color":4294632171,"textColor":4288030543},"children":[]}]},{"kind":10,"props":{"key":"data.divider","width":460,"height":60,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"data.divider.cap","text":"Divider & Spacer","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":15,"props":{"key":"data.divider.a","width":452,"height":2,"color":4293845984},"children":[]},{"kind":16,"props":{"key":"data.divider.gap","width":452,"height":16,"grow":0},"children":[]},{"kind":15,"props":{"key":"data.divider.b","width":452,"height":2,"color":4292264645},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.5","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"containers.card","width":1888,"height":556,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.heading","text":"6 Containers & layout","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"containers.row.0","width":1864,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.row","width":460,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.row.cap","text":"Row / 3 cells","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":9,"props":{"key":"containers.row.box","width":452,"height":40,"gap":2,"dir":"row","align":"center","color":4294967295,"radius":2},"children":[{"kind":5,"props":{"key":"containers.row.a","text":"Left","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.b","text":"Center","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.row.c","text":"Right","font":"caption","width":148,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.column","width":460,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.column.cap","text":"Column / 3 lines","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":10,"props":{"key":"containers.column.box","width":452,"height":84,"gap":1,"dir":"column","align":"start","color":4294967295,"radius":2,"pad":2},"children":[{"kind":5,"props":{"key":"containers.column.a","text":"First line","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]},{"kind":5,"props":{"key":"containers.column.b","text":"Second line","font":"caption","width":444,"height":16,"textColor":4285422435},"children":[]},{"kind":5,"props":{"key":"containers.column.c","text":"Third line","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.stack","width":460,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.stack.cap","text":"Stack / inline","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":11,"props":{"key":"containers.stack.box","width":452,"height":40,"gap":2,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.stack.a","width":224,"height":32,"pad":0,"radius":2,"elevation":0,"color":4294632171,"textColor":4288030543},"children":[]},{"kind":4,"props":{"key":"containers.stack.b","width":224,"height":32,"pad":0,"radius":2,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.grid","width":460,"height":72,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.grid.cap","text":"Grid / 4 cells","font":"caption","width":137,"height":16,"textColor":4285422435},"children":[]},{"kind":12,"props":{"key":"containers.grid.box","width":452,"height":40,"gap":2,"columns":4,"dir":"row","align":"center"},"children":[{"kind":4,"props":{"key":"containers.grid.c0","width":110,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c1","width":110,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c2","width":110,"height":32,"pad":0,"radius":1,"elevation":0,"color":4294632171,"textColor":4281015330},"children":[]},{"kind":4,"props":{"key":"containers.grid.c3","width":110,"height":32,"pad":0,"radius":1,"elevation":0,"color":4293845984,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.1","width":1864,"height":116,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.list","width":460,"height":116,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.list.cap","text":"List / ListItem","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":13,"props":{"key":"containers.list.box","width":452,"height":84,"gap":2,"dir":"column","align":"start"},"children":[{"kind":14,"props":{"key":"containers.list.item0","action":"containers.list.item0","width":452,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item0.t","text":"Inbox","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]},{"kind":14,"props":{"key":"containers.list.item1","action":"containers.list.item1","width":452,"height":36,"pad":2,"gap":2,"radius":2,"color":4294967295,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.list.item1.t","text":"Archive","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":10,"props":{"key":"containers.surface","width":460,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.cap","text":"Surface","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":3,"props":{"key":"containers.surface.box","width":452,"height":60,"pad":2,"radius":2,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.surface.t","text":"Surface panel","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.card","width":460,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.cap","text":"Card","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.card.box","width":452,"height":60,"pad":2,"radius":2,"elevation":1,"dir":"column","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.card.t","text":"Card panel","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.scaffold","width":460,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.cap","text":"Scaffold","font":"caption","width":92,"height":16,"textColor":4285422435},"children":[]},{"kind":1,"props":{"key":"containers.scaffold.box","width":452,"height":60,"pad":2,"gap":1,"dir":"column","align":"start","color":4294966262,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.scaffold.t","text":"Scaffold body","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.2","width":1864,"height":128,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.gradient","width":460,"height":128,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.gradient.cap","text":"Gradient & clipping","font":"caption","width":174,"height":16,"textColor":4285422435},"children":[]},{"kind":4,"props":{"key":"containers.gradient.box","width":452,"height":52,"pad":0,"radius":2,"color":4288030543,"gradientTo":4294632171,"gradientAngle":0,"textColor":4294965235,"clip":true},"children":[{"kind":5,"props":{"key":"containers.gradient.t","text":"Gradient fill","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]},{"kind":4,"props":{"key":"containers.clip.box","width":452,"height":44,"pad":0,"radius":2,"color":4294967295,"clip":true,"textColor":4281015330,"borderWidth":1,"borderColor":4292264645},"children":[{"kind":5,"props":{"key":"containers.clip.t","text":"Clipped content","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.appbar","width":460,"height":92,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.appbar.cap","text":"AppBar","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":2,"props":{"key":"containers.appbar.box","width":452,"height":60,"pad":2,"gap":2,"dir":"row","align":"center","color":4288030543,"textColor":4294965235,"radius":2},"children":[{"kind":5,"props":{"key":"containers.appbar.t","text":"App bar","font":"caption","width":160,"height":16,"textColor":4294965235},"children":[]}]}]},{"kind":10,"props":{"key":"containers.tooltip","width":460,"height":80,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.tooltip.cap","text":"Tooltip","font":"caption","width":85,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"containers.tooltip.box","width":452,"height":48,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"containers.tooltip.t","text":"Inline tip","font":"caption","width":160,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.menu","width":460,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.menu.cap","text":"Menu","font":"caption","width":62,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"containers.menu.box","width":452,"height":88,"pad":2,"gap":2,"radius":2,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"containers.menu.a","action":"containers.menu.a","text":"Open","font":"label","width":444,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"containers.menu.b","action":"containers.menu.b","text":"Save","font":"label","width":444,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]}]}]}]},{"kind":9,"props":{"key":"containers.row.3","width":1864,"height":120,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"containers.dialog","width":460,"height":120,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.cap","text":"Dialog","font":"caption","width":77,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"containers.dialog.box","width":452,"height":88,"pad":2,"gap":2,"radius":3,"elevation":3,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.dialog.t","text":"Dialog body","font":"caption","width":444,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"containers.native","width":460,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"containers.native.cap","text":"NativeSlot","font":"caption","width":107,"height":16,"textColor":4285422435},"children":[]},{"kind":29,"props":{"key":"containers.native.box","id":"showcase.native","params":"mode=inline","width":452,"height":56,"minHeight":0,"action":"containers.native"},"children":[]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.6","width":1888,"height":24,"grow":0},"children":[]},{"kind":4,"props":{"key":"feedback.card","width":1888,"height":208,"pad":4,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.heading","text":"7 Feedback & overlay","font":"title","width":420,"height":28,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.row.0","width":1864,"height":144,"gap":3,"dir":"row","align":"start","justify":"start","wrap":false},"children":[{"kind":10,"props":{"key":"feedback.tooltip","width":460,"height":88,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.tooltip.cap","text":"Tooltip / inline","font":"caption","width":152,"height":16,"textColor":4285422435},"children":[]},{"kind":27,"props":{"key":"feedback.tooltip.box","width":452,"height":56,"pad":2,"radius":2,"font":"caption","color":1931350552,"textColor":4281015330,"align":"center"},"children":[{"kind":5,"props":{"key":"feedback.tooltip.t","text":"Tap a control for help","font":"caption","width":220,"height":16,"textColor":4281015330},"children":[]}]}]},{"kind":10,"props":{"key":"feedback.menu","width":460,"height":140,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.menu.cap","text":"Menu / inline","font":"caption","width":129,"height":16,"textColor":4285422435},"children":[]},{"kind":28,"props":{"key":"feedback.menu.box","width":452,"height":108,"pad":2,"gap":2,"radius":3,"elevation":2,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":6,"props":{"key":"feedback.menu.Copy","action":"feedback.menu.Copy","text":"Copy","font":"label","width":444,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Share","action":"feedback.menu.Share","text":"Share","font":"label","width":444,"height":28,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.menu.Delete","action":"feedback.menu.Delete","text":"Delete","font":"label","width":444,"height":28,"minHeight":0,"radius":2,"color":4290654266,"textColor":4294965235},"children":[]}]}]},{"kind":10,"props":{"key":"feedback.dialog","width":460,"height":144,"pad":2,"gap":2,"radius":2,"dir":"column","align":"start","color":4294570474,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.cap","text":"Dialog / inline","font":"caption","width":144,"height":16,"textColor":4285422435},"children":[]},{"kind":24,"props":{"key":"feedback.dialog.box","width":452,"height":112,"pad":3,"gap":2,"radius":4,"elevation":4,"dir":"column","align":"start","color":4294967295,"textColor":4281015330},"children":[{"kind":5,"props":{"key":"feedback.dialog.t","text":"Save this layout?","font":"caption","width":436,"height":16,"textColor":4281015330},"children":[]},{"kind":9,"props":{"key":"feedback.dialog.actions","width":436,"height":36,"gap":2,"dir":"row","align":"center","justify":"end"},"children":[{"kind":6,"props":{"key":"feedback.dialog.cancel","action":"feedback.dialog.cancel","text":"Cancel","font":"label","width":216,"height":30,"minHeight":0,"radius":2,"color":4294570474,"textColor":4281015330},"children":[]},{"kind":6,"props":{"key":"feedback.dialog.save","action":"feedback.dialog.save","text":"Save","font":"label","width":216,"height":30,"minHeight":0,"radius":2,"color":4288030543,"textColor":4294965235},"children":[]}]}]}]}]}]},{"kind":16,"props":{"key":"showcase.gap.end","width":1888,"height":24,"grow":0},"children":[]}]}}];
;globalThis.ROSE_THEME = {"space":[0,2,4,8,12,16,24,32],"radius":[0,4,8,12,16,24,999],"type":{"display":{"size":48,"weight":700,"lineHeight":56,"tracking":-1.5},"headline":{"size":34,"weight":700,"lineHeight":42,"tracking":-0.75},"title":{"size":22,"weight":600,"lineHeight":28,"tracking":-0.25},"body":{"size":16,"weight":400,"lineHeight":24,"tracking":0},"label":{"size":14,"weight":600,"lineHeight":20,"tracking":0.4},"caption":{"size":12,"weight":500,"lineHeight":16,"tracking":0.5}},"elevation":[{"blur":0,"y":0,"alpha":0},{"blur":6,"y":2,"alpha":0.16},{"blur":12,"y":4,"alpha":0.2},{"blur":18,"y":6,"alpha":0.22},{"blur":26,"y":10,"alpha":0.26},{"blur":36,"y":14,"alpha":0.28},{"blur":48,"y":20,"alpha":0.3},{"blur":64,"y":28,"alpha":0.34}],"motion":{"fast":120,"normal":240,"slow":400,"ease":[0.2,0,0,1],"spring":[0.34,1.56,0.64,1]},"fontFamily":"-apple-system, BlinkMacSystemFont, \"HarmonyOS Sans\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", Roboto, \"Noto Sans\", Helvetica, Arial, sans-serif","minTouch":48,"name":"light","palette":{"brand":4288030543,"onBrand":4294965235,"brandSoft":4294632171,"surface":4294966262,"surfaceAlt":4294570474,"surfaceRaised":4294967295,"onSurface":4281015330,"onSurfaceMuted":4285422435,"outline":4292264645,"outlineSoft":4293845984,"success":4280515159,"warning":4289093636,"danger":4290654266,"info":4281166504,"scrim":1931350552,"shadow":4281998376}};
"##;

fn num(v: f32) -> String {
    if v.is_finite() {
        format!("{}", v)
    } else {
        "0".to_string()
    }
}

pub fn js_quote(s: &str) -> String {
    let mut out = String::from("'");
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '<' => out.push_str("\\u003C"),
            '>' => out.push_str("\\u003E"),
            '&' => out.push_str("\\u0026"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// Emit every op as a compact numeric record. The webview script decodes these
/// records back into ops and paints them; no DOM/CSS layout is involved.
pub fn to_js(frame: &Frame) -> String {
    let mut out = String::new();
    // let, not const: the live engine replaces the whole frame at runtime.
    out.push_str("let ROSE_W = ");
    out.push_str(&num(frame.width));
    out.push_str(";\nlet ROSE_H = ");
    out.push_str(&num(frame.height));
    out.push_str(";\nlet ROSE_DARK = ");
    out.push_str(if (frame.flags & 2) != 0 { "true" } else { "false" });
    out.push_str(";\nlet ROSE_STRINGS = [");
    for (i, s) in frame.strings.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&js_quote(s));
    }
    out.push_str("];\nlet ROSE_OPS = [\n");
    for (i, op) in frame.ops.iter().enumerate() {
        if i > 0 {
            out.push_str(",\n");
        }
        out.push_str(&format!(
            "[{},{},{},{},{},{},{},{},{},{},{},{}]",
            op.op, op.flags, op.node,
            num(op.x), num(op.y), num(op.w), num(op.h),
            op.color, num(op.p0), num(op.p1), op.end_color, op.text,
        ));
    }
    out.push_str("\n];\n");
    out
}

pub fn document(ops_js: &str, engine_js: &str) -> String {
    let template = r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>roseui desktop frame</title>
<style>
  html, body { margin: 0; width: 100%; min-height: 100%; overflow-x: hidden; }
  body { overflow-y: auto; }
  canvas { display: block; }
</style>
</head>
<body>
<canvas id="rose" tabindex="0"></canvas>
<script>
__ROSE_ENGINE__
</script>
<script>
__ROSE_OPS__

// The live engine (when one was embedded) is the same pipeline the web and mac
// shells run: it lays the scene out at the exact content size and owns the
// pointer. Without it the embedded frame is the whole application.
const live = typeof globalThis.roseuiRelayout === 'function';

function decodeOps(records, strings) {
  return records.map(function (r) {
    // Fixed 40-byte records: keep unknown (future) codes, paintOp skips them.
    if (r[0] < 1) { throw new Error('ROSE: unknown op ' + r[0]); }
    var idx = r[11];
    return {
      op: r[0], flags: r[1], node: r[2],
      x: r[3], y: r[4], w: r[5], h: r[6],
      color: r[7], p0: r[8], p1: r[9], endColor: r[10],
      text: idx, str: idx !== 0xffffffff && idx < strings.length ? strings[idx] : ''
    };
  });
}

/** Decode ROSE FRAME v1 bytes the engine just encoded, in the same shape the
 *  embedded records already use. Rejects malformed frames loudly rather than
 *  painting half a window. */
function decodeBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 32) { throw new Error('ROSE: header shorter than 32 bytes'); }
  if (view.getUint32(0, true) !== 0x524f5345) { throw new Error('ROSE: bad magic'); }
  if (view.getUint16(4, true) !== 1) { throw new Error('ROSE: unsupported wire version'); }
  const flags = view.getUint16(6, true);
  const width = view.getFloat32(8, true);
  const height = view.getFloat32(12, true);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error('ROSE: invalid viewport');
  }
  const opCount = view.getUint32(16, true);
  const stringCount = view.getUint32(20, true);
  const records = [];
  for (let i = 0; i < opCount; i++) {
    const base = 32 + i * 40;
    records.push([
      view.getUint8(base), view.getUint8(base + 1), view.getUint32(base + 4, true),
      view.getFloat32(base + 8, true), view.getFloat32(base + 12, true),
      view.getFloat32(base + 16, true), view.getFloat32(base + 20, true),
      view.getUint32(base + 24, true), view.getFloat32(base + 28, true),
      view.getFloat32(base + 32, true), view.getUint32(base + 32, true),
      view.getUint32(base + 36, true)
    ]);
  }
  const strings = [];
  const decoder = new TextDecoder('utf-8');
  let pos = 32 + opCount * 40;
  for (let i = 0; i < stringCount; i++) {
    const n = view.getUint32(pos, true);
    pos += 4;
    strings.push(decoder.decode(bytes.subarray(pos, pos + n)));
    pos += n;
  }
  return { width: width, height: height, flags: flags, strings: strings,
    records: records };
}

let OPS = decodeOps(ROSE_OPS, ROSE_STRINGS);
const canvas = document.getElementById('rose');
const ctx = canvas.getContext('2d');
let dpr = 1, cssW = Math.max(1, ROSE_W), cssH = Math.max(1, ROSE_H);
// Clip scopes nest within one op stream; the counters reset per pass.
let clipDepth = 0;
const imageCache = new Map();

function color(c) {
  const a = (c >>> 24) & 255, r = (c >>> 16) & 255, g = (c >>> 8) & 255, b = c & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}
function roundPath(x, y, w, h, radius) {
  const rr = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

/** Paint one op at this scale. The embedded frame and the live frame go
 *  through the same code, so the two cannot disagree about an opcode. */
function paintOp(op, sx, sy) {
  const x = op.x * sx, y = op.y * sy, w = op.w * sx, h = op.h * sy;
  switch (op.op) {
    case 1:
      ctx.fillStyle = color(op.color); ctx.fillRect(x, y, w, h); break;
    case 2:
      roundPath(x, y, w, h, op.p0 * sx); ctx.fillStyle = color(op.color); ctx.fill(); break;
    case 3: {
      const size = Math.max(1, op.p0 * sy);
      ctx.font = Math.round(op.p1) + ' ' + size.toFixed(2) + 'px sans-serif';
      ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
      ctx.fillStyle = color(op.color);
      ctx.fillText(op.str, x, y + (h + size * 0.72) / 2);
      break;
    }
    case 4:
      ctx.beginPath();
      ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
      ctx.fillStyle = color(op.color); ctx.fill(); break;
    case 5:
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(op.w * sx, op.h * sy);
      ctx.lineWidth = Math.max(1, op.p0 * sx);
      ctx.strokeStyle = color(op.color); ctx.stroke(); break;
    case 6: {
      const img = imageCache.get(op.str);
      if (img) {
        ctx.save(); roundPath(x, y, w, h, 0); ctx.clip();
        ctx.drawImage(img, x, y, w, h); ctx.restore();
      } else {
        // Placeholder until the asset lands; the load repaints the frame.
        ctx.fillStyle = 'rgba(0,0,0,0.06)'; ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = color(op.color); ctx.lineWidth = 1; ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = color(op.color); ctx.font = '12px sans-serif';
        ctx.fillText(op.str.slice(0, 28), x + 4, y + 16);
        if (op.str && !imageCache.has(op.str)) {
          imageCache.set(op.str, null);
          const image = new Image();
          image.onload = function () { imageCache.set(op.str, image); draw(); };
          image.src = op.str;
        }
      }
      break;
    }
    case 7:
      ctx.shadowBlur = Math.max(0, op.p0 * sx);
      ctx.shadowOffsetY = op.p1 * sy;
      ctx.shadowColor = color(op.color); break;
    case 8: {
      const rad = op.p0 * Math.PI / 180;
      const grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
      grad.addColorStop(0, color(op.color));
      grad.addColorStop(1, color(op.endColor));
      ctx.fillStyle = grad; ctx.fillRect(x, y, w, h); break;
    }
    case 9:
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip(); clipDepth++; break;
    case 10:
      if (clipDepth > 0) { ctx.restore(); clipDepth--; }
      ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; break;
    case 11:
      ctx.strokeStyle = color(op.color);
      ctx.lineWidth = Math.max(1, op.p1 * sx);
      if (op.p0 > 0) { roundPath(x, y, w, h, op.p0 * sx); ctx.stroke(); }
      else { ctx.strokeRect(x, y, w, h); }
      break;
    case 12:
      // NativeSlot: EXTENSION POINT - the host composites a native child
      // window at this rect. Until one registers, frame the slot.
      ctx.strokeStyle = 'rgba(128,128,128,0.85)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
      break;
    default: break;
  }
}

function sizeCanvas() {
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
}

function resize(w, h) {
  if (live) {
    // Viewport mode: the engine paints the WINDOW at the exact content width,
    // and the document offset is the engine's own (setScroll), not the DOM's.
    cssW = Math.max(1, w);
    cssH = Math.max(1, h);
    sizeCanvas();
    relayoutLive(cssW, cssH);
    return;
  }
  // Fit the authored WIDTH and scroll vertically. Scaling both axes to the
  // window compressed a 3730px document into 900px and made every glyph tiny.
  cssW = Math.max(1, w);
  cssH = Math.max(1, ROSE_H * (cssW / ROSE_W));
  sizeCanvas();
  draw();
}
function __roseResize(w, h) { resize(w, h); }
function __roseDpr(d) { dpr = d > 0 ? d : 1; resize(cssW, cssH); }

function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = ROSE_DARK ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, cssW, cssH);
  // The live engine already painted at this exact size; the embedded frame is
  // scaled to the window width and scrolled by the document.
  const sx = live ? 1 : cssW / ROSE_W;
  const sy = live ? 1 : cssH / ROSE_H;
  clipDepth = 0;
  ctx.save();
  for (let i = 0; i < OPS.length; i++) { paintOp(OPS[i], sx, sy); }
  while (clipDepth > 0) { ctx.restore(); clipDepth--; }
  ctx.restore();
}

/** Ask the engine for a frame at this exact size, adopt it, and paint. A
 *  failed relayout keeps the last good frame: the static path is the floor. */
function relayoutLive(w, h) {
  if (typeof globalThis.roseuiRelayout !== 'function') { draw(); return; }
  let bytes = null;
  try {
    bytes = globalThis.roseuiRelayout(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
  } catch (error) {
    console.error('roseui: live relayout failed, keeping the last frame', error);
    draw();
    return;
  }
  try {
    if (!bytes || bytes.length < 32) { throw new Error('ROSE: empty relayout answer'); }
    const decoded = decodeBytes(bytes);
    ROSE_W = decoded.width;
    ROSE_H = decoded.height;
    ROSE_DARK = (decoded.flags & 2) !== 0;
    ROSE_STRINGS = decoded.strings;
    OPS = decodeOps(decoded.records, decoded.strings);
  } catch (error) {
    console.error('roseui: undecodable live frame', error);
  }
  draw();
}

function hitTest(px, py) {
  const sx = cssW / ROSE_W, sy = cssH / ROSE_H;
  const x = px / sx, y = py / sy;
  for (let i = OPS.length - 1; i >= 0; i--) {
    const op = OPS[i];
    if (op.op === 7 || op.op === 9 || op.op === 10) { continue; }
    if (op.op === 5) {
      const pad = Math.max(1, op.p0);
      if (x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
          y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad) {
        return { node: op.node, action: 'node:' + op.node };
      }
    } else if (x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h) {
      const isContent = op.op === 3 || op.op === 6;
      return { node: op.node, action: isContent || !op.str ? 'node:' + op.node : op.str };
    }
  }
  return null;
}

function dispatch(hit) {
  if (!hit) { return; }
  canvas.dispatchEvent(new CustomEvent('roseaction', { detail: hit }));
  console.info('roseui action ' + hit.action + ' node=' + hit.node);
}

// The pointer POSITION, as this page last reported it. The engine resolves the
// point after every layout, so a scroll that slides a new row under a resting
// cursor carries the tint with the document instead of pinning it to the row
// that left. A shell-side hit test is the stale-highlight bug with extra steps.
function reportPointer(px, py) {
  if (typeof globalThis.roseuiSetPointer !== 'function') { return; }
  const before = typeof globalThis.roseuiHoveredAction === 'function'
    ? globalThis.roseuiHoveredAction() : null;
  globalThis.roseuiSetPointer(px, py);
  const after = typeof globalThis.roseuiHoveredAction === 'function'
    ? globalThis.roseuiHoveredAction() : null;
  canvas.title = after === null ? '' : after;
  // A move that stays on one control is not a state change: repainting every
  // pixel is what makes a hover feel like a press.
  if (after === before) { return; }
  if (live) { relayoutLive(cssW, cssH); } else { draw(); }
}

if (live) {
  try {
    globalThis.roseuiInit(JSON.stringify(ROSE_TREES), JSON.stringify(ROSE_THEME));
  } catch (error) {
    // The embedded frame stays on screen: the engine is an upgrade, not a
    // requirement.
    console.error('roseui: live engine unavailable', error);
  }
}

canvas.addEventListener('pointerdown', function (e) {
  if (live && typeof globalThis.roseuiHitTest === 'function') {
    const hit = globalThis.roseuiHitTest(e.offsetX, e.offsetY);
    dispatch(hit ? { node: hit.node, action: hit.action } : null);
    return;
  }
  dispatch(hitTest(e.offsetX, e.offsetY));
});
canvas.addEventListener('mousedown', function (e) {
  // Pointer Events already dispatched the press; only the fallback needs this.
  if (!live) { dispatch(hitTest(e.offsetX, e.offsetY)); }
});
canvas.addEventListener('pointermove', function (e) { reportPointer(e.offsetX, e.offsetY); });
canvas.addEventListener('pointerleave', function () { reportPointer(null, null); });
window.addEventListener('wheel', function (event) {
  if (!live || typeof globalThis.roseuiSetScroll !== 'function') { return; }
  event.preventDefault();
  // Base the next offset on the engine's ACTUAL clamped value: over-scroll at
  // the document end desyncs a local accumulator, and users cannot return to
  // the top.
  const current = typeof globalThis.roseuiCurrentScrollY === 'function'
    ? globalThis.roseuiCurrentScrollY() : 0;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, cssH) : 1;
  globalThis.roseuiSetScroll(current + event.deltaY * unit);
  relayoutLive(cssW, cssH);
}, { passive: false });
window.addEventListener('keydown', function (e) {
  if (e.key >= '1' && e.key <= '9') { dispatch({ node: Number(e.key), action: 'node:' + e.key }); }
  else if (e.key === 'r') { live ? relayoutLive(cssW, cssH) : draw(); }
});
window.addEventListener('resize', function () { resize(window.innerWidth, window.innerHeight); });
resize(window.innerWidth, window.innerHeight);
</script>
</body>
</html>
"##;
    template
        .replace("__ROSE_ENGINE__", engine_js)
        .replace("__ROSE_OPS__", ops_js)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_js_strings() {
        assert_eq!(js_quote("a'b"), "'a\\'b'");
        assert_eq!(js_quote("</script>"), "'\\u003C/script\\u003E'");
    }
}
