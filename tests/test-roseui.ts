/**
 * test-roseui.ts - the display-list engine's contract, end to end.
 *
 * These assertions are the point of the whole design: ONE authored scene must
 * produce ONE byte-identical frame, and every platform shell must receive that
 * same frame. If any target diverges, the UI is no longer unified.
 */
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ROSE_MAGIC, ROSE_WIRE_VERSION, ROSE_HEADER_BYTES, ROSE_OP_BYTES,
  NO_STRING, W, OP, roseTheme, lightTheme, darkTheme, harmonyTheme,
  pack, mix, withAlpha, unpack,
  WIDGET_NAMES, widgetName, walk,
  galleryScene, galleryVariants,
  showcaseScene, showcaseBreakpoints, SHOWCASE_CATEGORIES,
  buildScene, sceneNodeCount, sceneDepth,
  layoutScene, hitTest, unionBox,
  paintScene, displayListStats,
  encodeDisplayList, decodeDisplayList, decodeFrame, frameHash, frameBytes, opName,
  diffWidgets, applyPatch, patchRatio,
  renderSvg, svgHash, opCounts, measureText,
  renderPng, renderPpm,
  ROSETACK_TARGETS, emitShell, capabilitiesOf,
  buildFrame, benchFrame, nativeSlots, parseNativePayload,
  type RoseViewport, type RoseDisplayList, type RoseShellOptions,
  type RoseAdaptiveFrame, type RoseNativeSlot,
} from '../src/roseui/index.js';
import { roseButton, roseCard, roseColumn, roseInput, roseList, roseListItem, roseNative, roseRow, roseScaffold, roseSpacer, roseSwitch, roseTabs, roseText } from '../src/roseui/widgets.js';
import { buildTarget } from '../src/roseui/nativeBuild.js';
import { roseBrowserEngine, roseCanvasMeasurer } from '../src/roseui/browser.js';
import { RoseTimeline, ease } from '../src/roseui/animation.js';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const narrowHashes = new Map<number, string>();
const ok = (label: string, fn: () => void): void => {
  fn();
  checks++;
  console.log(`ok - ${label}`);
};

const viewport: RoseViewport = { width: 1280, height: 800, density: 2 };
const theme = roseTheme('light');

// -------------------------------------------------------------- tokens/theme
ok('three distinct themes share one scale system', () => {
  const all = [lightTheme(), darkTheme(), harmonyTheme()];
  assert.deepEqual(new Set(all.map((t) => t.name)).size, 3);
  assert.ok(all.every((t) => t.space.length === 8 && t.radius.length === 7));
  assert.ok(all.every((t) => t.minTouch >= 44));
  const keys = Object.keys(all[0].palette).sort();
  assert.ok(all.every((t) => JSON.stringify(Object.keys(t.palette).sort()) === JSON.stringify(keys)));
  assert.equal(keys.length, 16);
  assert.notDeepEqual(all[0].palette.surface, all[1].palette.surface);
  assert.notDeepEqual(all[0].palette.brand, all[2].palette.brand);
});

ok('color helpers round-trip and clamp', () => {
  assert.equal(pack(255, 0, 0, 1) >>> 0, 0xffff0000 >>> 0);
  const c = pack(12, 34, 56, 0.5);
  const u = unpack(c);
  assert.equal(u.r, 12); assert.equal(u.g, 34); assert.equal(u.b, 56);
  assert.ok(Math.abs(u.a - 0.5) < 0.01);
  assert.equal(pack(u.r, u.g, u.b, u.a) >>> 0, c >>> 0);
  assert.equal(mix(0xff000000, 0xff0000ff, 0) >>> 0, 0xff000000 >>> 0);
  assert.equal(mix(0xff000000, 0xff0000ff, 1) >>> 0, 0xff0000ff >>> 0);
  assert.equal((withAlpha(0xffffffff, 0) >>> 24) & 0xff, 0);
});

ok('widget registry covers the closed set exactly', () => {
  const kinds = Object.values(W);
  assert.equal(kinds.length, 29);
  assert.equal(new Set(kinds).size, 29);
  for (const k of kinds) assert.equal(typeof WIDGET_NAMES[k], 'string');
  assert.equal(widgetName(W.Button), 'Button');
  assert.equal(widgetName(9999), 'Unknown');
});

// ------------------------------------------------------------------- gallery
const scene = galleryScene(theme);
const variants = galleryVariants(theme);

ok('gallery is a real, deep, immutable tree', () => {
  assert.equal(scene.kind, W.Scaffold);
  const count = walk(scene, () => {});
  assert.ok(count > 40, `gallery too small: ${count}`);
  assert.ok(Object.isFrozen(scene) && Object.isFrozen(scene.children));
  assert.ok(Object.keys(variants).length >= 3);
  for (const v of Object.values(variants)) assert.ok(walk(v, () => {}) > 10);
  assert.notDeepEqual(variants.dashboard, variants.settings);
});

ok('text metrics are deterministic and platform-free', () => {
  const a = measureText('Hello roseui', 16, 400);
  const b = measureText('Hello roseui', 16, 400);
  assert.deepEqual(a, b);
  assert.ok(a.width > 0 && a.height > 0);
  assert.equal(measureText('', 16, 400).width, 0);
  assert.ok(measureText('WWWW', 16, 400).width > measureText('iiii', 16, 400).width);
});

// ----------------------------------------------------------------- pipeline
const frame = buildFrame(scene, theme, viewport);

ok('buildScene flattens into a consistent SoA tree', () => {
  const s = frame.scene;
  assert.equal(s.count, sceneNodeCount(s));
  assert.ok(s.count > 40 && sceneDepth(s) >= 3);
  assert.equal(s.parent[0], -1);
  assert.equal(s.kind.length, s.count);
  assert.equal(s.style.length, s.count);
  for (let i = 0; i < s.count; i++) {
    assert.ok(s.parent[i] < i || s.parent[i] === -1);
    assert.ok(s.firstChild[i] === -1 || s.firstChild[i] > i);
    assert.ok(s.nextSibling[i] === -1 || s.nextSibling[i] > i);
    const st = s.style[i];
    for (const [k, v] of Object.entries(st)) {
      assert.ok(typeof v === 'number' && Number.isFinite(v), `style ${i}.${k} = ${v}`);
    }
    for (const idx of [st.textIdx, st.srcIdx, st.actionIdx]) {
      assert.ok(idx === -1 || idx < s.strings.length);
    }
  }
});

ok('hitTest rejects points outside the viewport', () => {
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 1280))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1280, 800);
  // Row heights follow their content, so the button's offset is measured, not
  // assumed: park at the top, read it, then scroll past its first 40px.
  let rect = e.nodeRect('buttons.brand.normal');
  assert.ok(rect, 'probe: button not laid out');
  e.setScroll(Math.max(0, rect.y + 40));
  e.relayout(1280, 800);
  rect = e.nodeRect('buttons.brand.normal');
  assert.ok(rect && rect.y < 0 && rect.y + rect.h > 2, 'probe: button left no visible slice');
  assert.equal(e.hitTest(rect.x + 2, -10), null, 'negative y hit a clipped node');
  assert.equal(e.hitTest(1280, 100), null, 'x outside viewport hit a node');
  const visible = e.hitTest(rect.x + 2, 4);
  assert.equal(visible?.action, 'buttons.brand.normal', 'visible slice stopped being hittable');
});

ok('a disabled control paints but never hit-tests', () => {
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 1280))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1280, 8000);
  const disabled = e.nodeRect('buttons.brand.disabled');
  const normal = e.nodeRect('buttons.brand.normal');
  assert.ok(disabled && normal, 'probe: showcase lost its button states');
  assert.equal(e.hitTest(disabled.x + disabled.w / 2, disabled.y + disabled.h / 2), null,
    'disabled control answered a hit');
  assert.equal(e.hitTest(normal.x + normal.w / 2, normal.y + normal.h / 2)?.action,
    'buttons.brand.normal', 'enabled sibling stopped being hittable');
});

ok('a long typed value is clipped to its field', () => {
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 1280))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1280, 8000);
  const typed = 'a value far longer than the field is wide '.repeat(3);
  e.setText('inputs.name.field', typed);
  const dl = decodeDisplayList(e.relayout(1280, 8000));
  let textAt = -1;
  for (let i = 0; i < dl.count; i++) {
    if (opName(dl.op[i]!) === 'Text' && dl.strings[dl.text[i]!] === typed) { textAt = i; break; }
  }
  assert.ok(textAt > 0, 'probe: typed value was not painted');
  const node = dl.node[textAt]!;
  // The glyphs are scissored to the content box; the border and focus ring
  // stay outside the scissors.
  assert.equal(opName(dl.op[textAt - 1]!), 'Clip', 'typed text is not clipped');
  assert.equal(dl.node[textAt - 1]!, node, 'clip belongs to another node');
  assert.equal(opName(dl.op[textAt + 1]!), 'Restore', 'clip is never closed');
  assert.ok(dl.rect[(textAt - 1) * 4 + 2]! > 0, 'clip box is empty');
});

ok('a hit reports the authored Tabs band count', () => {
  const tree = JSON.parse(JSON.stringify(showcaseScene(theme, 1280)));
  const findTabs = (w: { props: { action?: string }; children?: unknown[] }): { props: { columns?: number } } | null => {
    if (w.props.action === 'inputs.tabs.bar') return w as { props: { columns?: number } };
    for (const c of (w.children ?? []) as typeof w[]) {
      const f = findTabs(c);
      if (f) return f;
    }
    return null;
  };
  const tabs = findTabs(tree);
  assert.ok(tabs, 'probe: showcase lost its Tabs');
  tabs.props.columns = 2;
  const e = roseBrowserEngine({
    tree,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1280, 8000);
  e.setScroll(1900);
  e.relayout(1280, 8000);
  const band = e.nodeRect('inputs.tabs.Two');
  assert.ok(band, 'probe: no second band');
  const hit = e.hitTest(band.x + 4, band.y + 4);
  assert.ok(hit, 'probe: band did not hit');
  assert.equal(hit.tabsAction, 'inputs.tabs.bar', 'hit lost the parent action');
  assert.equal(hit.tabsCount, 2, 'hit kept the showcase default instead of the authored count');
});

ok('Tabs without columns derive bands from their children', () => {
  const tree = JSON.parse(JSON.stringify(showcaseScene(theme, 1280)));
  const findTabs = (w: { props: { action?: string; columns?: number }; children?: unknown[] }): typeof w | null => {
    if (w.props.action === 'inputs.tabs.bar') return w;
    for (const c of (w.children ?? []) as typeof w[]) {
      const f = findTabs(c);
      if (f) return f;
    }
    return null;
  };
  const tabs = findTabs(tree);
  assert.ok(tabs, 'probe: showcase lost its Tabs');
  delete tabs.props.columns;
  const sc = buildScene(tree, theme);
  let idx = -1;
  for (let i = 0; i < sc.count; i++) {
    const a = sc.style[i].actionIdx;
    if (a >= 0 && sc.strings[a] === 'inputs.tabs.bar') idx = i;
  }
  assert.ok(idx >= 0, 'probe: no Tabs node in the scene');
  assert.equal(sc.style[idx]!.columns, tabs.children!.length,
    'omitted columns did not fall back to the authored children');
  const l = layoutScene(sc, { ...viewport, height: 8000 }, measureText);
  const dl = paintScene(sc, l, theme);
  let indicator = 0;
  for (let i = 0; i < dl.count; i++) {
    if (dl.node[i] !== idx || dl.op[i] !== OP.Rect || dl.rect[i * 4 + 3]! > 4) continue;
    indicator = dl.rect[i * 4 + 2]!;
  }
  const firstBand = sc.firstChild[idx];
  assert.ok(firstBand >= 0, 'Tabs has no child bands');
  assert.ok(Math.abs(indicator - l.box[firstBand * 4 + 2]!) < 1,
    'painted band width does not follow the active child box');
});

ok('uneven Tabs bands hit their real ordinal and paint their own box', () => {
  const band = (action: string, width: number, state?: string): ReturnType<typeof roseButton> =>
    roseButton({ action, text: action, width, height: 36, state });
  const tabs = (value: number): ReturnType<typeof roseTabs> => roseTabs({
    action: 'tabs', width: 300, height: 48, gap: 10, pad: 5,
    columns: 3, value,
  }, band('one', 40), band('two', 100), band('three', 80));
  const root = roseColumn({}, tabs(1));

  const e = roseBrowserEngine({
    tree: root,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1280, 800);
  const mid = e.nodeRect('two');
  assert.ok(mid, 'probe: no second band');
  const hit = e.hitTest(mid.x + mid.w / 2, mid.y + mid.h / 2);
  assert.ok(hit, 'probe: second band did not hit');
  assert.equal(hit.tabsAction, 'tabs', 'hit lost the parent Tabs action');
  assert.equal(hit.tabsIndex, 1, 'hit guessed the band from the parent width');

  const sc = buildScene(root, theme);
  const l = layoutScene(sc, viewport, measureText);
  const dl = paintScene(sc, l, theme);
  let tabsNode = -1, secondBand = -1;
  for (let i = 0; i < sc.count; i++) {
    const a = sc.style[i].actionIdx;
    if (a < 0) continue;
    const id = sc.strings[a]!;
    if (id === 'tabs') tabsNode = i;
    if (id === 'two') secondBand = i;
  }
  assert.ok(tabsNode >= 0 && secondBand >= 0, 'probe: lost Tabs or band');
  let underlineX = -1, underlineW = -1;
  for (let i = 0; i < dl.count; i++) {
    if (dl.node[i] === tabsNode && dl.op[i] === OP.Rect && dl.rect[i * 4 + 3]! <= 4) {
      underlineX = dl.rect[i * 4]!;
      underlineW = dl.rect[i * 4 + 2]!;
    }
  }
  assert.ok(Math.abs(underlineX - l.box[secondBand * 4]!) < 1,
    'underline x does not follow the active child box');
  assert.ok(Math.abs(underlineW - l.box[secondBand * 4 + 2]!) < 1,
    'underline width does not follow the active child box');

  const disabledTree = roseColumn({}, roseTabs({
    action: 'tabs', width: 300, height: 48, columns: 3, value: 0,
  }, band('one', 40), band('two', 100, 'disabled'), band('three', 80)));
  const blocked = roseBrowserEngine({
    tree: disabledTree,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  blocked.init();
  blocked.relayout(1280, 800);
  const disabledBox = blocked.nodeRect('two');
  assert.ok(disabledBox, 'probe: disabled band missing');
  assert.equal(blocked.hitTest(disabledBox.x + disabledBox.w / 2, disabledBox.y + disabledBox.h / 2), null,
    'disabled band fell through to the parent Tabs');
  const disabledScene = buildScene(disabledTree, theme);
  const disabledLayout = layoutScene(disabledScene, viewport, measureText);
  assert.equal(hitTest(disabledLayout, disabledScene,
    disabledBox.x + disabledBox.w / 2, disabledBox.y + disabledBox.h / 2), -1,
    'core hit fell through a disabled band to the parent Tabs');

  const before = frameHash(blocked.relayout(1280, 800));
  blocked.select('tabs', 9);
  assert.equal(frameHash(blocked.relayout(1280, 800)), before,
    'out-of-range tab index changed the scene');
  blocked.select('tabs', 1);
  assert.equal(frameHash(blocked.relayout(1280, 800)), before,
    'disabled tab was selected');
  blocked.select('tabs', 2);
  assert.notEqual(frameHash(blocked.relayout(1280, 800)), before,
    'enabled tab could not be selected');
});

ok('core and browser hit-tests agree that disabled is inert', () => {
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 1280))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1280, 8000);
  const tree = JSON.parse(JSON.stringify(showcaseScene(theme, 1280)));
  const sc = buildScene(tree, theme);
  const lay = layoutScene(sc, { width: 1280, height: 8000, density: 1 }, measureText);
  let disabled = -1, enabled = -1;
  for (let i = 0; i < sc.count; i++) {
    const a = sc.style[i].actionIdx;
    if (a < 0) continue;
    const id = sc.strings[a]!;
    if (id === 'buttons.brand.disabled') disabled = i;
    if (id === 'buttons.brand.normal') enabled = i;
  }
  assert.ok(disabled >= 0 && enabled >= 0, 'probe: lost the button states');
  const at = (i: number) => ({
    x: lay.box[i * 4]! + lay.box[i * 4 + 2]! / 2,
    y: lay.box[i * 4 + 1]! + lay.box[i * 4 + 3]! / 2,
  });
  const off = at(disabled), on = at(enabled);
  assert.equal(hitTest(lay, sc, off.x, off.y), -1, 'core hit a disabled node');
  assert.equal(e.hitTest(off.x, off.y), null, 'browser hit a disabled node');
  assert.equal(hitTest(lay, sc, on.x, on.y), enabled, 'core lost an enabled node');
  assert.equal(e.hitTest(on.x, on.y)?.action, 'buttons.brand.normal', 'browser lost an enabled node');

  // A disabled child inside an actionable card must not leak the card's hit.
  const cardTree = roseColumn({}, roseCard(
    { action: 'card', width: 200, height: 100, pad: 10 },
    roseButton({ action: 'card.btn', text: 'x', width: 80, height: 40, state: 'disabled' }),
  ));
  const cardEngine = roseBrowserEngine({
    tree: cardTree,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  cardEngine.init();
  cardEngine.relayout(1280, 400);
  const btnBox = cardEngine.nodeRect('card.btn');
  assert.ok(btnBox, 'probe: lost the disabled card button');
  assert.equal(cardEngine.hitTest(btnBox.x + btnBox.w / 2, btnBox.y + btnBox.h / 2), null,
    'browser leaked an actionable card behind a disabled child');
  const cardScene = buildScene(cardTree, theme);
  const cardLayout = layoutScene(cardScene, viewport, measureText);
  assert.equal(hitTest(cardLayout, cardScene,
    btnBox.x + btnBox.w / 2, btnBox.y + btnBox.h / 2), -1,
    'core leaked an actionable card behind a disabled child');
});

ok('gallery reflows to the frame instead of being clipped', () => {
  // The dashboard used to take no width argument: its card stayed 640px wide in every
  // frame, so the 390 breakpoint the CLI compiles was clipped, not reflowed …
  const variants = ['dashboard', 'settings', 'empty'] as const;
  for (const w of [390, 768, 1280, 1920]) {
    const scenes: Array<[string, RoseWidget]> = [
      ['gallery', galleryScene(theme, w)],
      ...variants.map((name) => [name, galleryVariants(theme, w)[name]!] as [string, RoseWidget]),
    ];
    for (const [name, root] of scenes) {
      const sc = buildScene(root, theme);
      const l = layoutScene(sc, { width: w, height: 20000, density: 1 }, measureText);
      for (let i = 1; i < sc.count; i++) {
        if (l.visible[i] === 0 || sc.style[i]!.absolute === 1) continue;
        const left = l.box[i * 4]!;
        const right = left + l.box[i * 4 + 2]!;
        assert.ok(right <= w + 0.5,
          `${name}@${w}: node ${i} overflows right (${right.toFixed(1)} > ${w})`);
        assert.ok(left >= -0.5,
          `${name}@${w}: node ${i} overflows left (${left.toFixed(1)})`);
      }
    }
  }

  // The narrow composition is a different tree, not the same tree squeezed: the desktop app
  // bar carries an avatar and an overflow menu the narrow one cannot fit …
  const keysOf = (root: RoseWidget): Set<string> => {
    const seen = new Set<string>();
    walk(root, (node) => {
      const key = node.props.key;
      if (typeof key === 'string') seen.add(key);
    });
    return seen;
  };
  const wide = keysOf(galleryScene(theme, 1280));
  const narrow = keysOf(galleryScene(theme, 390));
  assert.ok(wide.has('scene.appbar.avatar'), 'probe: the desktop app bar lost its avatar');
  assert.ok(!narrow.has('scene.appbar.avatar'), 'the narrow app bar kept an affordance it cannot fit');
  assert.ok(narrow.has('scene.header.export'), 'the narrow header dropped its primary action');
  assert.ok(narrow.has('scene.header.titles'), 'the narrow header dropped its titles');

  // A wider frame must still produce a wider card, or the argument is ignored.
  const widest = (w: number): number => {
    const sc = buildScene(galleryScene(theme, w), theme);
    const l = layoutScene(sc, { width: w, height: 20000, density: 1 }, measureText);
    let max = 0;
    for (let i = 1; i < sc.count; i++) {
      if (l.visible[i] === 0 || sc.style[i]!.absolute === 1) continue;
      max = Math.max(max, l.box[i * 4 + 2]!);
    }
    return max;
  };
  assert.ok(widest(390) < widest(1280), 'the gallery ignored the width it was given');
});

ok('no clipped container cuts off a child it authored room for', () => {
  // A `clip: true` container is a promise: its children fit the box it advertises. The hero
  // card stacked a head row, a chart, an action row …
  for (const w of [390, 768, 1280, 1920]) {
    const sc = buildScene(galleryScene(theme, w), theme);
    const l = layoutScene(sc, { width: w, height: 20000, density: 1 }, measureText);
    for (let i = 0; i < sc.count; i++) {
      const st = sc.style[i]!;
      if (st.clip !== 1) continue;
      const bottom = l.box[i * 4 + 1]! + l.box[i * 4 + 3]! - st.padB;
      for (let c = sc.firstChild[i]; c !== -1; c = sc.nextSibling[c]) {
        if (sc.style[c]!.absolute === 1) continue;
        const childBottom = l.box[c * 4 + 1]! + l.box[c * 4 + 3]!;
        assert.ok(childBottom <= bottom + 1,
          `@${w}: clipped node ${i} cuts child ${c} by ${(childBottom - bottom).toFixed(0)}px`);
      }
    }
  }
});

ok('gallery labels fit their painted boxes at every breakpoint', () => {
  for (const w of [390, 768, 1280, 1920]) {
    const sc = buildScene(galleryScene(theme), theme);
    const l = layoutScene(sc, { width: w, height: 20000, density: 1 }, measureText);
    const dl = paintScene(sc, l, theme);
    for (let i = 0; i < dl.count; i++) {
      if (dl.op[i] !== OP.Text) continue;
      const label = dl.strings[dl.text[i]!];
      if (!label) continue;
      const width = measureText(label, dl.param0[i]!, dl.param1[i]!).width;
      assert.ok(width <= dl.rect[i * 4 + 2]! + 0.5,
        `gallery@${w}: "${label}" overflows its box (${width.toFixed(1)} > ${dl.rect[i * 4 + 2]!.toFixed(1)})`);
    }
  }
});

ok('layout is a finite single pass with the viewport as root', () => {
  const l = frame.layout;
  assert.equal(l.count, frame.scene.count);
  assert.equal(l.box.length, l.count * 4);
  assert.equal(l.box[0], 0); assert.equal(l.box[1], 0);
  assert.equal(l.box[2], viewport.width); assert.equal(l.box[3], viewport.height);
  for (let i = 0; i < l.box.length; i++) assert.ok(Number.isFinite(l.box[i]), `box[${i}]`);
  for (let i = 0; i < l.count; i++) {
    assert.ok(l.box[i * 4 + 2] >= 0 && l.box[i * 4 + 3] >= 0);
    assert.ok(Number.isFinite(l.contentW[i]) && Number.isFinite(l.contentH[i]));
  }
  assert.equal(hitTest(l, frame.scene, -100, -100), -1);
  assert.equal(hitTest(l, frame.scene, viewport.width + 1, 10), -1);
  assert.equal(hitTest(l, frame.scene, 10, viewport.height + 1), -1);
  assert.deepEqual(Array.from(unionBox(l, new Uint32Array(0))), [0, 0, 0, 0]);
});

ok('column cross axis uses intrinsic width, not intrinsic height', () => {
  const label = 'Hello roseui world';
  const text = () => roseText({ key: 't', text: label, font: 'body' });
  const col = buildScene(roseColumn({ key: 'c', dir: 'column' }, text()) as never, theme);
  const row = buildScene(roseRow({ key: 'r', dir: 'row' }, text()) as never, theme);
  const cl = layoutScene(col, { width: 1000, height: 1000, density: 2 }, measureText);
  const rl = layoutScene(row, { width: 1000, height: 1000, density: 2 }, measureText);
  const cw = cl.box[6], rw = rl.box[6];
  assert.ok(cw >= measureText(label, 16, 400).width, `column squeezed text to ${cw}`);
  assert.ok(Math.abs(cw - rw) < 0.01, `column ${cw} != row ${rw}`);
});

ok('scroll offset does not shorten the document content height', () => {
  const s = buildScene(showcaseScene(theme, 1280) as never, theme);
  const vp = { width: 1280, height: 800, density: 2 };
  const base = layoutScene(s, vp, measureText).contentH[0];
  assert.ok(base > vp.height);
  for (const scrollY of [200, 400, 1200]) {
    const l = layoutScene(s, { ...vp, scrollY }, measureText);
    assert.equal(l.contentH[0], base, `scrollY ${scrollY} changed content height`);
  }
});

ok('paint emits valid ops in painter order', () => {
  const d = frame.display;
  // A pure layout container has no paint of its own, so ops < nodes is both
  // legal and cheaper; what matters is a real, varied display list.
  assert.ok(d.count > 30, `display list too small: ${d.count}`);
  assert.ok(d.count < frame.scene.count * 12, `display list implausibly large: ${d.count}`);
  assert.equal(d.rect.length, d.count * 4);
  assert.equal(d.op.length, d.count);
  const stats = displayListStats(d);
  assert.equal(stats.ops, d.count);
  assert.equal(Object.values(stats.byOp).reduce((a, b) => a + b, 0), d.count);
  assert.ok((stats.byOp.Text ?? 0) > 0, 'no text ops were emitted');
  assert.ok((stats.byOp.RoundedRect ?? 0) + (stats.byOp.Rect ?? 0) > 0, 'no fills were emitted');
  assert.equal(Object.keys(opCounts(d)).length, Object.values(opCounts(d)).length);
  for (let i = 0; i < d.count; i++) {
    assert.ok(d.op[i] >= OP.Rect && d.op[i] <= OP.Native, `bad op ${d.op[i]}`);
    assert.ok(d.node[i] < frame.scene.count, `bad node ${d.node[i]}`);
    assert.ok(d.text[i] === NO_STRING || d.text[i] < d.strings.length);
    assert.ok(Number.isFinite(d.rect[i * 4]));
    assert.equal(typeof opName(d.op[i]), 'string');
  }
});

// ---------------------------------------------------------------------- wire
ok('wire header and op records match the frozen layout', () => {
  const b = frame.bytes;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  assert.equal(dv.getUint32(0, true) >>> 0, ROSE_MAGIC >>> 0);
  assert.equal(dv.getUint16(4, true), ROSE_WIRE_VERSION);
  assert.equal(dv.getFloat32(8, true), viewport.width);
  assert.equal(dv.getFloat32(12, true), viewport.height);
  assert.equal(dv.getUint32(16, true), frame.display.count);
  assert.equal(frameBytes(frame.display), b.length);
  assert.ok(b.length >= ROSE_HEADER_BYTES + frame.display.count * ROSE_OP_BYTES);
  assert.equal(frame.hash, frameHash(b));
  assert.equal(createHash('sha256').update(b).digest('hex'), frame.hash);
});

ok('wire round-trips every field, byte for byte', () => {
  const b = encodeDisplayList(frame.display);
  const d = decodeFrame(b);
  assert.equal(d.count, frame.display.count);
  assert.equal(d.width, frame.display.width);
  assert.equal(d.height, frame.display.height);
  assert.equal(d.hash, frame.hash);
  assert.deepEqual(Array.from(d.op), Array.from(frame.display.op));
  assert.deepEqual(Array.from(d.node), Array.from(frame.display.node));
  assert.deepEqual(Array.from(d.rect), Array.from(frame.display.rect));
  assert.deepEqual(Array.from(d.color), Array.from(frame.display.color));
  assert.deepEqual(Array.from(d.param0), Array.from(frame.display.param0));
  assert.deepEqual(Array.from(d.param1), Array.from(frame.display.param1));
  assert.deepEqual(Array.from(d.text), Array.from(frame.display.text));
  assert.deepEqual(d.strings, frame.display.strings);
  assert.deepEqual(Array.from(encodeDisplayList(d)), Array.from(b));
});

ok('NativeSlot lays out its authored rect and emits one fixed op', () => {
  const root = roseColumn({ width: 320, height: 240, pad: 0, gap: 0 },
    roseNative({ id: 'map', params: 'zoom=3\nmode=inline', width: 200, height: 120, action: 'native.map' }),
    roseNative({ id: 'camera', minWidth: 64, minHeight: 48 }));
  const sc = buildScene(root, theme);
  const l = layoutScene(sc, { width: 320, height: 240, density: 1 }, measureText);
  // Explicit width/height wins; minWidth/minHeight is the measurement hint.
  assert.deepEqual(Array.from(l.box.subarray(4, 8)), [0, 0, 200, 120]);
  assert.deepEqual(Array.from(l.box.subarray(8, 12)), [0, 120, 64, 48]);
  const dl = paintScene(sc, l, theme);
  const natives: number[] = [];
  for (let i = 0; i < dl.count; i++) if (dl.op[i] === OP.Native) natives.push(i);
  assert.equal(natives.length, 2, 'one op per visible NativeSlot');
  assert.equal(dl.node[natives[0]!], 1);
  assert.deepEqual(Array.from(dl.rect.subarray(natives[0]! * 4, natives[0]! * 4 + 4)), [0, 0, 200, 120]);
  assert.equal(dl.color[natives[0]!], 0, 'a Native op paints no color');
  assert.equal(dl.param0[natives[0]!], 0);
  const payload = dl.strings[dl.text[natives[0]!]!]!;
  assert.deepEqual(parseNativePayload(payload), {
    id: 'map', params: { zoom: '3', mode: 'inline' },
  });
});

ok('the Native op survives the wire byte-for-byte', () => {
  const sc = buildScene(roseColumn({ width: 320, height: 240 },
    roseNative({ id: 'map', params: 'zoom=3', width: 200, height: 120 })), theme);
  const l = layoutScene(sc, { width: 320, height: 240, density: 1 }, measureText);
  const dl = paintScene(sc, l, theme);
  const bytes = encodeDisplayList(dl);
  // A new opcode must not move the wire version or the fixed record width.
  assert.equal(bytes[4]! | (bytes[5]! << 8), ROSE_WIRE_VERSION);
  assert.equal(bytes.length, ROSE_HEADER_BYTES + dl.count * ROSE_OP_BYTES
    + dl.strings.reduce((sum, s) => sum + 4 + Buffer.byteLength(s, 'utf8'), 0));
  const back = decodeDisplayList(bytes);
  assert.deepEqual(Array.from(back.op), Array.from(dl.op));
  assert.deepEqual(Array.from(back.rect), Array.from(dl.rect));
  assert.deepEqual(back.strings, dl.strings);
  const slots = nativeSlots(back);
  assert.equal(slots.length, 1);
  assert.equal(slots[0]!.id, 'map');
  assert.equal(slots[0]!.params.zoom, '3');
  assert.deepEqual(
    [slots[0]!.x, slots[0]!.y, slots[0]!.w, slots[0]!.h],
    [l.box[4], l.box[5], l.box[6], l.box[7]],
  );
  assert.deepEqual(Array.from(encodeDisplayList(back)), Array.from(bytes));
});

ok('a pre-Native decoder skips the new op by its fixed record width', () => {
  const sc = buildScene(roseColumn({ width: 200, height: 160 },
    roseNative({ id: 'legacy', width: 80, height: 40 }), roseText({ text: 'after' })), theme);
  const l = layoutScene(sc, { width: 200, height: 160, density: 1 }, measureText);
  const dl = paintScene(sc, l, theme);
  const bytes = encodeDisplayList(dl);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const opCount = dv.getUint32(16, true);
  const stringCount = dv.getUint32(20, true);
  // The old decoder knows ops 1..11 only; every record is still exactly 40
  // bytes, so it advances over an unknown code instead of failing.
  const known: number[] = [];
  let skipped = 0;
  for (let i = 0; i < opCount; i++) {
    const code = dv.getUint8(ROSE_HEADER_BYTES + i * ROSE_OP_BYTES);
    if (code >= OP.Rect && code <= OP.Border) known.push(code);
    else skipped++;
  }
  assert.ok(skipped >= 1, 'the legacy decoder saw no new op');
  assert.equal(known.length, opCount - skipped);
  // The string table is still exactly where the header says: skipping by the
  // fixed record length consumed the op table correctly.
  let off = ROSE_HEADER_BYTES + opCount * ROSE_OP_BYTES;
  const td = new TextDecoder();
  const strings: string[] = [];
  for (let i = 0; i < stringCount; i++) {
    const len = dv.getUint32(off, true);
    off += 4;
    strings.push(td.decode(bytes.subarray(off, off + len)));
    off += len;
  }
  assert.equal(off, bytes.byteLength, 'legacy decode did not consume the frame exactly');
  assert.deepEqual(strings, dl.strings);
});

ok('the web native host gets viewport rects that follow scroll and culling', () => {
  const tree = roseColumn({ width: 300, height: 400 },
    roseNative({ id: 'webview', width: 200, height: 100, action: 'native.webview' }),
    roseColumn({ width: 300, height: 800 }));
  const placed: RoseNativeSlot[][] = [];
  const e = roseBrowserEngine({
    tree, theme: JSON.parse(JSON.stringify(theme)), measure: measureText,
  });
  e.init();
  e.setNativeHost({ place: (slots) => placed.push(slots.map((s) => ({ ...s }))) });
  e.relayout(300, 400);
  const rect = e.nodeRect('native.webview');
  assert.ok(rect, 'probe: the NativeSlot was not laid out');
  let last = placed[placed.length - 1]!;
  assert.equal(last.length, 1);
  assert.deepEqual(
    [last[0]!.x, last[0]!.y, last[0]!.w, last[0]!.h],
    [rect.x, rect.y, rect.w, rect.h],
  );
  e.setScroll(40);
  e.relayout(300, 400);
  last = placed[placed.length - 1]!;
  assert.equal(last.length, 1);
  assert.equal(last[0]!.y, rect.y - 40, 'the host rect did not follow the scroll');
  e.setScroll(400);
  e.relayout(300, 400);
  last = placed[placed.length - 1]!;
  assert.equal(last.length, 0, 'a culled NativeSlot was still reported');
  assert.equal(e.nativeHosted, true);
  e.setNativeHost(null);
  assert.equal(e.nativeHosted, false);
});

ok('a NativeSlot carries the clip scope it sits in', () => {
  const sc = buildScene(roseColumn({ width: 240, height: 200 },
    roseCard({ width: 100, height: 100, clip: true },
      roseNative({ id: 'clipped', width: 160, height: 80 }))), theme);
  const l = layoutScene(sc, { width: 240, height: 200, density: 1 }, measureText);
  const dl = paintScene(sc, l, theme);
  const slots = nativeSlots(dl);
  assert.equal(slots.length, 1, 'probe: the clipped NativeSlot was culled');
  const card = 1; // preorder: root, card, native
  const clip = slots[0]!.clip;
  assert.ok(clip, 'the slot lost its enclosing clip');
  assert.deepEqual(
    [clip.x, clip.y, clip.w, clip.h],
    [l.box[card * 4], l.box[card * 4 + 1], l.box[card * 4 + 2], l.box[card * 4 + 3]],
  );
  // The slot's own rect is inside the card's padding box, not moved by the clip.
  assert.equal(slots[0]!.x, l.box[2 * 4]);
});

ok('an animated NativeSlot reaches the host with the timeline translation', () => {
  const tree = roseColumn({ width: 300, height: 400 },
    roseNative({ id: 'anim', width: 100, height: 50, action: 'native.anim' }));
  const placed: RoseNativeSlot[][] = [];
  const e = roseBrowserEngine({
    tree, theme: JSON.parse(JSON.stringify(theme)), measure: measureText, now: () => 0,
  });
  e.init();
  e.setNativeHost({ place: (slots) => placed.push(slots.map((s) => ({ ...s }))) });
  e.relayout(300, 400);
  const base = e.nodeRect('native.anim');
  assert.ok(base);
  e.animate({ target: 'native.anim', property: 'translateY', to: 12, duration: 0 });
  e.frameAt(0);
  const last = placed[placed.length - 1]!;
  assert.equal(last.length, 1);
  assert.equal(last[0]!.y, base.y + 12, 'the host rect ignored the animation translation');
  assert.equal(last[0]!.x, base.x);
});

ok('determinism: same inputs always give the same bytes', () => {
  const a = buildFrame(scene, theme, viewport);
  const c = buildFrame(scene, theme, viewport);
  assert.deepEqual(Array.from(a.bytes), Array.from(frame.bytes));
  assert.deepEqual(Array.from(c.bytes), Array.from(a.bytes));
  assert.equal(a.hash, c.hash);
  const svgA = renderSvg(a.display, theme);
  const svgB = renderSvg(c.display, theme);
  assert.equal(svgA, svgB);
  assert.equal(svgHash(svgA), svgHash(svgB));
});

ok('authored opacity reaches the wire as per-op alpha', () => {
  const tree = (rootProps: Record<string, unknown>, childProps: Record<string, unknown>) =>
    roseColumn(rootProps, roseCard({}, roseText({ text: 'faded', ...childProps })));
  const solid = buildFrame(tree({}, {}), theme, viewport);
  const faded = buildFrame(tree({ opacity: 0.5 }, {}), theme, viewport);
  // The bug this guards: opacity was resolved into the scene and then dropped,
  // so a 50% tree and a fully opaque tree compiled to identical bytes.
  assert.notEqual(faded.hash, solid.hash, 'authored opacity did not change the frame');

  const alphaOf = (f: typeof solid, node: number): number[] => {
    const out: number[] = [];
    for (let i = 0; i < f.display.count; i++)
      if (f.display.node[i] === node) out.push((f.display.color[i]! >>> 24) & 0xff);
    return out;
  };
  // Every op of the faded subtree carries the fade, so a shell that honors the
  // ARGB alpha byte paints it with no target-specific code.
  for (const a of alphaOf(faded, 2)) assert.ok(a > 0 && a < 255, `text op not faded: ${a}`);
  assert.ok(alphaOf(faded, 2).every((a) => a === 128), 'a half-opaque text must paint at alpha 128');
  assert.ok(alphaOf(faded, 1).some((a) => a < 255), 'the card fill inside a faded subtree must fade too');
  assert.ok(alphaOf(solid, 2).every((a) => a === 255), 'an opaque tree must not be faded');

  // Nested opacity composes, the way a group opacity does.
  const nested = buildFrame(tree({ opacity: 0.5 }, { opacity: 0.5 }), theme, viewport);
  assert.ok(alphaOf(nested, 2).every((a) => a === 64), 'nested opacity must multiply, not replace');
  // Zero is honoured rather than skipped: the ops stay for hit-testing and the
  // diff, but nothing is drawn.
  const none = buildFrame(tree({ opacity: 0 }, {}), theme, viewport);
  assert.ok(alphaOf(none, 2).length > 0, 'a fully transparent node must still emit ops');
  assert.ok(alphaOf(none, 2).every((a) => a === 0), 'a fully transparent node must draw nothing');

  // Out-of-range input is clamped, not propagated into the wire.
  const over = buildFrame(tree({ opacity: 7 }, {}), theme, viewport);
  assert.equal(over.hash, solid.hash, 'opacity above 1 must clamp to opaque');
  const under = buildFrame(tree({ opacity: -3 }, {}), theme, viewport);
  assert.equal(under.hash, none.hash, 'opacity below 0 must clamp to transparent');
});

ok('textAlign places a text run inside its own content box', () => {
  // `RoseProps.textAlign` is resolved into `RoseStyle.textAlign` by scene.ts. The paint
  // step must honour it: a centred run starts half the leftover width into the content box …
  const boxW = 200;
  const run = buildFrame(
    roseColumn({ width: boxW, height: 120 }, roseText({
      text: 'Hi', width: boxW, textAlign: 'center',
    })),
    theme, { width: boxW, height: 120, density: 2 });
  const left = buildFrame(
    roseColumn({ width: boxW, height: 120 }, roseText({ text: 'Hi', width: boxW })),
    theme, { width: boxW, height: 120, density: 2 });

  const textOpX = (f: typeof run): number => {
    for (let i = 0; i < f.display.count; i++)
      if (f.display.op[i] === OP.Text) return f.display.rect[i * 4]!;
    throw new Error('no Text op painted');
  };
  const inherent = measureText('Hi', theme.type.body.size, theme.type.body.weight).width;
  const centred = textOpX(run);
  assert.ok(centred > textOpX(left) + 1, 'textAlign=center did not move the run');
  assert.ok(Math.abs(centred - (boxW - inherent) / 2) <= 1.5,
    `centred run starts at ${centred}, expected ~${(boxW - inherent) / 2}`);

  const rightFrame = buildFrame(
    roseColumn({ width: boxW, height: 120 }, roseText({
      text: 'Hi', width: boxW, textAlign: 'right',
    })),
    theme, { width: boxW, height: 120, density: 2 });
  const rightX = textOpX(rightFrame);
  assert.ok(rightX > centred, 'textAlign=right did not move further than center');
  assert.ok(Math.abs(rightX + inherent - boxW) <= 1.5,
    `right run ends at ${rightX + inherent}, expected ~${boxW}`);

  // An unknown or absent value stays left-aligned rather than throwing.
  assert.equal(textOpX(left), 0, 'the default alignment must remain left');
});

ok('textAlign stays inside the content box at both extremes', () => {
  // Two ways alignment can go wrong that the basic assertion cannot see: an offset measured
  // from the BORDER box ignores padding …
  const padIdx = 4;
  const padPx = theme.space[padIdx]!;
  const boxW = 200;
  const padded = (align?: 'left' | 'center' | 'right') => buildFrame(
    roseColumn({ width: boxW, height: 160 }, roseText({
      text: 'Hi', width: boxW, height: 160, pad: padIdx,
      ...(align ? { textAlign: align } : {}),
    })),
    theme, { width: boxW, height: 160, density: 2 });
  const textOp = (f: ReturnType<typeof padded>) => {
    for (let i = 0; i < f.display.count; i++)
      if (f.display.op[i] === OP.Text)
        return { x: f.display.rect[i * 4]!, y: f.display.rect[i * 4 + 1]!,
          w: f.display.rect[i * 4 + 2]!, h: f.display.rect[i * 4 + 3]! };
    throw new Error('no Text op painted');
  };
  const inherent = measureText('Hi', theme.type.body.size, theme.type.body.weight).width;
  const contentW = boxW - padPx * 2;
  assert.ok(padPx > 0, 'the padding scale index used here must resolve to real padding');

  const left = textOp(padded());
  assert.equal(left.x, padPx, 'an aligned run must start from the CONTENT box edge');
  const centre = textOp(padded('center'));
  assert.ok(Math.abs(centre.x - padPx - (contentW - inherent) / 2) <= 1.5,
    `padded centred run starts at ${centre.x}, expected ~${padPx + (contentW - inherent) / 2}`);
  const right = textOp(padded('right'));
  assert.ok(Math.abs(right.x + inherent - (padPx + contentW)) <= 1.5,
    `padded right run ends at ${right.x + inherent}, expected ~${padPx + contentW}`);
  // Alignment moves the origin only: the box a shell clips and hit-tests with
  // keeps its geometry, so an aligned run is not a smaller target.
  for (const op of [centre, right])
    assert.deepEqual([op.y, op.w, op.h], [left.y, left.w, left.h],
      'alignment changed the emitted text box geometry');

  // A run wider than its content box has no slack; every alignment then starts
  // at the same edge instead of jumping to a negative offset.
  const tight = (align?: 'left' | 'center' | 'right') => textOp(buildFrame(
    roseColumn({ width: 40, height: 120 }, roseText({
      text: 'a very wide run indeed', width: 40, height: 120,
      ...(align ? { textAlign: align } : {}),
    })),
    theme, { width: 40, height: 120, density: 2 })).x;
  const tightLeft = tight();
  assert.equal(tight('center'), tightLeft, 'an overflow run must not centre out of its box');
  assert.equal(tight('right'), tightLeft, 'an overflow run must not right-align out of its box');
  assert.ok(tightLeft >= 0, 'an overflow run started before its content box');
});

ok('a shrink child gives back its overflow on the main axis', () => {
  // `RoseStyle.shrink` is resolved from props but no pass reads it, so an overflowing row
  // used to paint its children straight past the parent's edge.
  const rowW = 200;
  const childW = 150;
  // A Row resolves `gap` from the spacing scale (index 3 = 8px). The gap takes main space
  // but never gives it back, so the children must fit inside rowW - gap, not rowW.
  const lineGap = 8;
  const fits = rowW - lineGap;
  const row = (propsFor: (i: number) => Record<string, unknown>) => {
    const sc = buildScene(roseRow({ width: rowW, height: 60 },
      roseText({ text: 'A', width: childW, height: 30, ...propsFor(0) }),
      roseText({ text: 'B', width: childW, height: 30, ...propsFor(1) })), theme);
    return layoutScene(sc, { width: rowW, height: 60, density: 1 }, measureText);
  };
  const widths = (l: ReturnType<typeof row>): [number, number] =>
    [l.box[1 * 4 + 2]!, l.box[2 * 4 + 2]!];

  // Baseline: no shrink authored, so the overflow is preserved verbatim. This
  // is the behaviour every existing frame depends on.
  const overflow = widths(row(() => ({})));
  assert.deepEqual(overflow, [childW, childW], 'an unshrunk row must keep its authored widths');

  // Both children shrink equally: the 100px excess is split 50/50.
  const even = widths(row(() => ({ shrink: 1 })));
  assert.ok(even[0] < childW && even[1] < childW, 'shrink did not reduce either child');
  assert.ok(Math.abs(even[0] - even[1]) <= 1,
    `equal shrink factors must shrink equally (${even[0]} vs ${even[1]})`);
  assert.ok(Math.abs(even[0] + even[1] - fits) <= 2,
    `a shrunk row must fit its content box (${even[0] + even[1]} != ${fits})`);

  // Weighted: the child that asked twice as hard gives back twice as much.
  const weighted = widths(row((i) => ({ shrink: i === 0 ? 2 : 1 })));
  assert.ok(weighted[0] < weighted[1], 'a larger shrink factor must yield less width');
  assert.ok(Math.abs(weighted[0] + weighted[1] - fits) <= 2,
    `a weighted shrink must still fit the box (${weighted[0] + weighted[1]} != ${fits})`);

  // Only the child that asked shrinks; the other keeps its authored width.
  const partial = widths(row((i) => (i === 1 ? { shrink: 1 } : {})));
  assert.equal(partial[0], childW, 'a child without shrink must not be reduced');
  assert.ok(Math.abs(partial[1] - (fits - childW)) <= 2,
    `the shrinking child must absorb the whole excess (${partial[1]})`);

  // A floor wins over the weight: minWidth is never violated.
  const floored = widths(row((i) => ({ shrink: 1, minWidth: i === 0 ? 120 : 0 })));
  assert.ok(floored[0] >= 120, `shrink went below minWidth (${floored[0]})`);
  assert.ok(Math.abs(floored[0] + floored[1] - fits) <= 2,
    `a floored child hands its leftover deficit to its sibling (${floored[0] + floored[1]} != ${fits})`);

  // The main axis is direction-dependent: a Column shrinks on height and is
  // floored by minHeight, with the same weights and the same gap arithmetic.
  const heights = (propsFor: (i: number) => Record<string, unknown>) => {
    const sc = buildScene(roseColumn({ width: 80, height: 100 },
      roseText({ text: 'A', width: 60, height: 90, ...propsFor(0) }),
      roseText({ text: 'B', width: 60, height: 90, ...propsFor(1) })), theme);
    const l = layoutScene(sc, { width: 80, height: 100, density: 1 }, measureText);
    return [l.box[1 * 4 + 3]!, l.box[2 * 4 + 3]!] as [number, number];
  };
  assert.deepEqual(heights(() => ({})), [90, 90], 'an unshrunk column must keep its authored heights');
  const colEven = heights(() => ({ shrink: 1 }));
  assert.ok(colEven[0] + colEven[1] <= 100 - 8 + 2,
    `a shrunk column must fit its content box (${colEven[0] + colEven[1]})`);
  assert.ok(Math.abs(colEven[0] - colEven[1]) <= 1,
    `equal shrink factors must shrink a column equally (${colEven[0]} vs ${colEven[1]})`);
  const colFloor = heights((i) => ({ shrink: 1, minHeight: i === 0 ? 60 : 0 }));
  assert.ok(colFloor[0] >= 60, `column shrink went below minHeight (${colFloor[0]})`);
});

ok('align stretch fills the cross axis for auto-sized children', () => {
  // `RoseAlign` has authored `stretch` since the contract was frozen, and the gallery
  // authors it on six containers …
  const row = (align: 'start' | 'stretch') => buildScene(roseRow({ width: 300, height: 120, align },
    roseText({ text: 'auto', width: 60 }),
    roseText({ text: 'fixed', width: 60, height: 30 }),
  ), theme);
  const rowCross = (align: 'start' | 'stretch') => {
    const l = layoutScene(row(align), { width: 300, height: 120, density: 1 }, measureText);
    return [l.box[1 * 4 + 3]!, l.box[2 * 4 + 3]!] as [number, number];
  };
  const plain = rowCross('start');
  assert.ok(plain[0] < 120, 'an auto child must not fill the cross axis without stretch');
  const stretched = rowCross('stretch');
  assert.equal(stretched[0], 120, 'stretch did not fill the auto child to the content box');
  assert.equal(stretched[1], 30, 'stretch must not override an authored cross size');

  // A Column stretches widths, symmetrically: same rule, swapped axes.
  const columnCross = (align: 'start' | 'stretch') => {
    const sc = buildScene(roseColumn({ width: 200, height: 200, align },
      roseText({ text: 'auto', height: 24 }),
      roseText({ text: 'fixed', width: 90, height: 24 }),
    ), theme);
    const l = layoutScene(sc, { width: 200, height: 200, density: 1 }, measureText);
    return [l.box[1 * 4 + 2]!, l.box[2 * 4 + 2]!] as [number, number];
  };
  assert.ok(columnCross('start')[0] < 200, 'an auto child must not fill a column width without stretch');
  const colStretched = columnCross('stretch');
  assert.equal(colStretched[0], 200, 'stretch did not fill the auto child across a column');
  assert.equal(colStretched[1], 90, 'stretch must not override an authored width in a column');

  // A stretched line is as tall as the tallest child, so a wrapped row stretches
  // against ITS OWN line, not against the container.
  const wrapped = (align: 'start' | 'stretch') => {
    const sc = buildScene(roseRow({ width: 100, height: 200, gap: 0, wrap: true, align },
      roseText({ text: 'a', width: 60, height: 20 }),
      roseText({ text: 'b', width: 60, height: 40 }),
    ), theme);
    const l = layoutScene(sc, { width: 100, height: 200, density: 1 }, measureText);
    return [l.box[1 * 4 + 3]!, l.box[2 * 4 + 3]!] as [number, number];
  };
  assert.deepEqual(wrapped('start'), [20, 40], 'an unstretched wrapped row keeps intrinsic heights');
  const wrapStretched = wrapped('stretch');
  assert.equal(wrapStretched[0], 20, 'a wrapped line must stretch against its own line, not the container');
  assert.equal(wrapStretched[1], 40, 'a wrapped line keeps the authored cross size of its tallest child');
});

ok('stretch fills the content box, not the padded box', () => {
  // A stretched child fills what the container OFFERS, which is the content box after
  // padding.
  const sc = buildScene(roseRow({ width: 300, height: 160, pad: 4, align: 'stretch' },
    roseText({ text: 'auto', width: 80 }),
  ), theme);
  const l = layoutScene(sc, { width: 300, height: 160, density: 1 }, measureText);
  const parentH = l.box[3]!;
  const parentY = l.box[1]!;
  const childY = l.box[1 * 4 + 1]!;
  const childH = l.box[1 * 4 + 3]!;
  assert.ok(parentH > 0, 'probe: the container collapsed');
  assert.ok(childH < parentH, `stretch painted over the container padding (${childH} vs ${parentH})`);
  assert.equal(childY, parentY + theme.space[4]!, 'stretch must start at the content box top');
});

ok('stretch leaves a child that authored its own cross size alone', () => {
  // An authored height is a promise the layout must keep. The stretch switch only moves the
  // auto case - a fixed child keeps its box to the pixel …
  const sc = buildScene(roseRow({ width: 300, height: 160, align: 'stretch' },
    roseText({ text: 'fixed', width: 60, height: 24 }),
    roseText({ text: 'auto', width: 60 }),
    roseText({ text: 'floored', width: 60, minHeight: 32 }),
  ), theme);
  const l = layoutScene(sc, { width: 300, height: 160, density: 1 }, measureText);
  assert.equal(l.box[1 * 4 + 3], 24, 'stretch overrode an authored height');
  assert.equal(l.box[3 * 4 + 3], 160, 'stretch did not fill an auto child');
});

ok('stretch measures against the tallest sibling, never past it', () => {
  // A single line is as tall as its tallest child when that child overflows the container,
  // so a short auto sibling stretches to the tall one and not past it.
  const sc = buildScene(roseRow({ width: 300, height: 40, align: 'stretch' },
    roseText({ text: 'tail', width: 60, height: 120 }),
    roseText({ text: 'short', width: 60 }),
  ), theme);
  const l = layoutScene(sc, { width: 300, height: 40, density: 1 }, measureText);
  assert.equal(l.box[1 * 4 + 3], 120, 'the authored tall child must keep its height');
  assert.equal(l.box[2 * 4 + 3], 120, 'the auto sibling must stretch to the tallest child, not the container');
});

ok('stretch keeps cross-axis alignment intact for the children it grows', () => {
  // Growing a box must not move it: start, center and end still decide where the (now
  // full-size) child sits …
  const top = (align: 'start' | 'center' | 'end' | 'stretch') => {
    const sc = buildScene(roseRow({ width: 300, height: 120, align },
      roseText({ text: 'auto', width: 60 }),
    ), theme);
    const l = layoutScene(sc, { width: 300, height: 120, density: 1 }, measureText);
    return [l.box[1 * 4 + 1]!, l.box[1 * 4 + 3]!] as [number, number];
  };
  assert.equal(top('start')[1], 20, 'a start row must keep the intrinsic cross size');
  assert.equal(top('center')[0], 50, 'center must place the intrinsic box at the middle');
  assert.equal(top('end')[0], 100, 'end must place the intrinsic box at the far edge');
  for (const align of ['start', 'center', 'end', 'stretch'] as const) {
    const [, h] = top(align);
    assert.ok(h > 0, `probe: ${align} collapsed the child`);
  }
  const stretched = top('stretch');
  assert.deepEqual(stretched, [0, 120], 'a stretched child must start at the content-box origin');
});

ok('stretch nests without oscillating', () => {
  // Two stretched levels. The row stretches its column child on the height axis; the column
  // stretches its text child on the width axis.
  const build = () => buildScene(roseRow({ width: 400, height: 200, pad: 2, align: 'stretch' },
    roseColumn({ width: 120, pad: 3, align: 'stretch' },
      roseText({ text: 'deep' }),
    ),
  ), theme);
  const l = layoutScene(build(), { width: 400, height: 200, density: 1 }, measureText);
  const outerH = l.box[1 * 4 + 3]!;
  assert.equal(outerH, 200 - theme.space[2]! * 2, 'the outer stretch did not reach the content box');
  assert.equal(l.box[2 * 4 + 2], 120 - theme.space[3]! * 2,
    'the nested stretch did not reach the inner content box across a column');
  const again = layoutScene(build(), { width: 400, height: 200, density: 1 }, measureText);
  assert.deepEqual(Array.from(again.box), Array.from(l.box), 'stretch is not deterministic');
});

ok('a stretched child answers a hit across the box it now owns', () => {
  // The visible frame and the hit map come from the same boxes; a stretched
  // child that paints full height but hit-tests at intrinsic height would be a
  // dead band at the bottom of every list row. Both must agree.
  const sc = buildScene(roseRow({ width: 300, height: 160, align: 'stretch' },
    roseText({ text: 'row', width: 60, action: 'row.tap' }),
  ), theme);
  const l = layoutScene(sc, { width: 300, height: 160, density: 1 }, measureText);
  assert.equal(l.box[1 * 4 + 3], 160, 'probe: the actionable child did not stretch');
  assert.equal(hitTest(l, sc, 20, 150), 1, 'the stretched part of the box is not hittable');
  assert.equal(hitTest(l, sc, 20, 170), -1, 'a hit outside the container must still miss');
});

ok('a different theme changes the frame, deterministically', () => {
  const dark = buildFrame(scene, darkTheme(), viewport);
  const dark2 = buildFrame(scene, darkTheme(), viewport);
  assert.notEqual(dark.hash, frame.hash);
  assert.equal(dark.hash, dark2.hash);
  const harmony = buildFrame(scene, harmonyTheme(), viewport);
  assert.notEqual(harmony.hash, dark.hash);
  assert.notEqual(harmony.hash, frame.hash);
});

ok('malformed frames are refused loudly', () => {
  const bad = Uint8Array.from(frame.bytes);
  bad[0] = 0;
  assert.throws(() => decodeDisplayList(bad), /magic|ROSE/i);
  assert.throws(() => decodeDisplayList(frame.bytes.subarray(0, 20)), /short|length|bounds|header/i);
  const badVer = Uint8Array.from(frame.bytes);
  badVer[4] = 99;
  assert.throws(() => decodeDisplayList(badVer), /version/i);

  const badOp = Uint8Array.from(frame.bytes);
  badOp[ROSE_HEADER_BYTES] = 0;
  assert.throws(() => decodeDisplayList(badOp), /opcode|op /i);

  // Forward compatibility: a fixed-width record this decoder does not know is
  // preserved (painters ignore it) instead of rejecting the whole frame.
  const futureOp = Uint8Array.from(frame.bytes);
  futureOp[ROSE_HEADER_BYTES] = 0xfe;
  const future = decodeDisplayList(futureOp);
  assert.equal(future.op[0], 0xfe);
  assert.equal(future.count, frame.display.count);
  assert.deepEqual(future.strings, frame.display.strings);

  // Hostile uint32 counts must be rejected before any sized allocation: a
  // multiplication-based bound check can wrap and let them through.
  const hugeOpCount = Uint8Array.from(frame.bytes);
  new DataView(hugeOpCount.buffer).setUint32(16, 0xffffffff, true);
  assert.throws(() => decodeDisplayList(hugeOpCount), /ops overrun/i);
  const pastEndOpCount = Uint8Array.from(frame.bytes);
  new DataView(pastEndOpCount.buffer).setUint32(
    16, Math.floor((pastEndOpCount.byteLength - ROSE_HEADER_BYTES) / ROSE_OP_BYTES) + 1, true,
  );
  assert.throws(() => decodeDisplayList(pastEndOpCount), /ops overrun/i);
  const hugeStringCount = Uint8Array.from(frame.bytes);
  new DataView(hugeStringCount.buffer).setUint32(20, 0xffffffff, true);
  assert.throws(() => decodeDisplayList(hugeStringCount), /strings overrun/i);
  const pastEndStringCount = Uint8Array.from(frame.bytes);
  const stringRoom = (pastEndStringCount.byteLength - ROSE_HEADER_BYTES
    - frame.display.count * ROSE_OP_BYTES) / 4;
  new DataView(pastEndStringCount.buffer).setUint32(20, stringRoom + 1, true);
  assert.throws(() => decodeDisplayList(pastEndStringCount), /strings overrun/i);

  const badText = Uint8Array.from(frame.bytes);
  const textAt = ROSE_HEADER_BYTES + 36;
  new DataView(badText.buffer).setUint32(textAt, frame.display.strings.length, true);
  assert.throws(() => decodeDisplayList(badText), /string index|out of range/i);

  const noString = Uint8Array.from(frame.bytes);
  new DataView(noString.buffer).setUint32(textAt, NO_STRING, true);
  assert.equal(decodeDisplayList(noString).text[0], NO_STRING);

  const badFlags = Uint8Array.from(frame.bytes);
  new DataView(badFlags.buffer).setUint16(6, 0xffff, true);
  assert.throws(() => decodeDisplayList(badFlags), /header flags/i);

  ok('every shipped string is painted by an op', () => {
    const d = frame.display;
    const used = new Set<number>();
    for (let i = 0; i < d.count; i++) {
      if (d.text[i] !== NO_STRING) used.add(d.text[i]!);
    }
    // The scene interns widget keys and action ids too; a frame must not ship
    // strings no op draws (they were 73% of the table / 22% of the bytes).
    assert.equal(used.size, d.strings.length,
      'display list ships strings no op references');
    for (const idx of used) assert.ok(idx < d.strings.length);
  });

  const badReserved = Uint8Array.from(frame.bytes);
  new DataView(badReserved.buffer).setUint32(24, 7, true);
  assert.throws(() => decodeDisplayList(badReserved), /reserved header/i);

  const badOpReserved = Uint8Array.from(frame.bytes);
  new DataView(badOpReserved.buffer).setUint16(ROSE_HEADER_BYTES + 2, 7, true);
  assert.throws(() => decodeDisplayList(badOpReserved), /op reserved/i);

  for (const badViewport of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const b = Uint8Array.from(frame.bytes);
    new DataView(b.buffer).setFloat32(8, badViewport, true);
    assert.throws(() => decodeDisplayList(b), /invalid viewport/i);
  }

  const badUtf8 = Uint8Array.from(frame.bytes);
  const firstString = ROSE_HEADER_BYTES + frame.display.count * ROSE_OP_BYTES;
  new DataView(badUtf8.buffer).setUint32(firstString, 1, true);
  badUtf8[firstString + 4] = 0xff;
  assert.throws(() => decodeDisplayList(badUtf8), /UTF-8/i);
});

ok('encode refuses display lists with truncated arrays', () => {
  const dl = frame.display;
  assert.throws(() => encodeDisplayList({ ...dl, count: dl.count + 1 }), /array has/i);
  assert.throws(() => encodeDisplayList({ ...dl, rect: dl.rect.subarray(0, -1) }), /rect array/i);
  assert.throws(() => encodeDisplayList({ ...dl, width: Number.POSITIVE_INFINITY }), /invalid viewport/i);
});

// ------------------------------------------------------------------- rendering
ok('SVG is complete, escaped and deterministic', () => {
  const svg = renderSvg(frame.display, theme);
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('</svg>'));
  assert.ok(svg.includes('<text'));
  assert.ok(svg.includes('xmlns'));
  assert.equal(svgHash(svg).length, 64);
  assert.ok(!svg.includes('NaN') && !svg.includes('Infinity'));
});

ok('PNG is a real, inflated image with the right dimensions', () => {
  const png = renderPng(frame.display, theme);
  assert.deepEqual(Array.from(png.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assert.equal(dv.getUint32(16, false), Math.ceil(frame.display.width));
  assert.equal(dv.getUint32(20, false), Math.ceil(frame.display.height));
  assert.equal(dv.getUint8(24), 8);   // bit depth
  assert.equal(dv.getUint8(25), 6);   // RGBA
  // collect IDAT and inflate it
  let at = 8;
  const idat: Buffer[] = [];
  while (at < png.length) {
    const len = dv.getUint32(at, false);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === 'IDAT') idat.push(Buffer.from(png.subarray(at + 8, at + 8 + len)));
    at += 12 + len;
    if (type === 'IEND') break;
  }
  assert.ok(idat.length > 0);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const w = Math.ceil(frame.display.width);
  assert.equal(raw.length, (w * 4 + 1) * Math.ceil(frame.display.height));
  assert.equal(raw[0], 0); // filter byte 0
  const ppm = renderPpm(frame.display, theme);
  assert.equal(Buffer.from(ppm.subarray(0, 2)).toString('ascii'), 'P6');
});

ok('PNG line geometry matches the SVG absolute end point', () => {
  const dl = {
    count: 1, op: new Uint8Array([OP.Line]), node: new Uint32Array([0]),
    rect: new Float32Array([10, 10, 40, 10]), color: new Uint32Array([0xff000000]),
    param0: new Float32Array([1]), param1: new Float32Array([0]),
    text: new Uint32Array([NO_STRING]), strings: [], width: 64, height: 32, hash: '',
  } as unknown as RoseDisplayList;
  const svg = renderSvg(dl, theme);
  assert.ok(svg.includes('x1="10" y1="10" x2="40" y2="10"'), 'SVG line lost its absolute end point');
  const png = renderPng(dl, theme);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const idat: Buffer[] = [];
  let at = 8;
  while (at < png.length) {
    const len = dv.getUint32(at, false);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === 'IDAT') idat.push(Buffer.from(png.subarray(at + 8, at + 8 + len)));
    at += 12 + len;
    if (type === 'IEND') break;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const w = 64, stride = w * 4 + 1;
  let min = Infinity, max = -1;
  for (let y = 0; y < 32; y++) for (let x = 0; x < w; x++) {
    if (raw[y * stride + 1 + x * 4] < 128) { min = Math.min(min, x); max = Math.max(max, x); }
  }
  assert.ok(min >= 9 && min <= 11, `PNG line start drifted to x=${min}`);
  assert.ok(max <= 40, `PNG line used rect.w as a delta (ends at ${max})`);
});

// ------------------------------------------------------------------------ diff
ok('diff finds real changes and skips untouched nodes', () => {
  const names = Object.keys(variants).sort();
  const a = variants[names[0]];
  const b = variants[names[names.length - 1]];
  const same = diffWidgets(a, a);
  assert.equal(same.dirty.length, 0);
  assert.equal(same.unchanged, walk(a, () => {}));
  assert.equal(same.structural, false);
  const bScene = buildScene(b, theme);
  const bLayout = layoutScene(bScene, viewport, measureText);
  const changed = diffWidgets(a, b, bLayout);
  assert.ok(changed.dirty.length > 0);
  assert.ok(changed.unchanged > 0);
  assert.ok(changed.added + changed.removed >= 0);
  assert.equal(changed.dirtyRect.length, 4);
  const report = applyPatch(changed, bLayout);
  assert.ok(report.repaintNodes <= report.fullRepaintNodes);
  assert.ok(patchRatio(changed, walk(a, () => {})) >= 0);
});

ok('diff dirtyRect follows next-tree indices after sibling insertion', () => {
  const prev = roseColumn({ key: 'root', dir: 'column' },
    roseColumn({ key: 'A' }, roseText({ key: 'x', text: 'x', font: 'body' })),
    roseColumn({ key: 'B' }, roseText({ key: 'y', text: 'y', font: 'body' })));
  const next = roseColumn({ key: 'root', dir: 'column' },
    roseColumn({ key: 'A' },
      roseText({ key: 'n', text: 'n', font: 'body' }),
      roseText({ key: 'x', text: 'x', font: 'body' })),
    roseColumn({ key: 'B' }, roseText({ key: 'y', text: 'changed', font: 'body' })));
  const scene = buildScene(next, theme);
  const layout = layoutScene(scene, viewport, measureText);
  const patch = diffWidgets(prev, next, layout);
  let target = -1;
  for (let i = 0; i < scene.count; i++) {
    if (scene.strings[scene.style[i].textIdx] === 'changed') target = i;
  }
  assert.ok(target >= 0);
  const box = layout.box.subarray(target * 4, target * 4 + 4);
  const r = patch.dirtyRect;
  assert.ok(box[0] >= r[0] - 0.5 && box[1] >= r[1] - 0.5 &&
    box[0] + box[2] <= r[0] + r[2] + 0.5 && box[1] + box[3] <= r[1] + r[3] + 0.5,
    'changed sibling sits outside dirtyRect');
  let expected = 0;
  for (let i = 0; i < layout.count; i++) {
    const o = i * 4;
    const x = layout.box[o]!, y = layout.box[o + 1]!;
    const w = layout.box[o + 2]!, h = layout.box[o + 3]!;
    if (w > 0 && h > 0 && x < r[0]! + r[2]! && x + w > r[0]! &&
        y < r[1]! + r[3]! && y + h > r[1]!) expected++;
  }
  assert.equal(applyPatch(patch, layout).repaintNodes, expected);
});

// ---------------------------------------------------------------------- shells
const shellOpts: Omit<RoseShellOptions, 'target'> = {
  appId: 'dev.rosetack.gallery', appName: 'RoseTack', version: '0.1.0',
  frame: frame.bytes, viewport,
};

const ALL_TARGETS = [
  'android', 'ios', 'harmony', 'harmony-pc', 'desktop',
  'mac', 'linux', 'win', 'weapp', 'alipay', 'qq', 'web', 'host',
] as const;

ok('the CI workflow runs every suite the repo actually has', () => {
  // A green check means "the tests passed", and that is only true if the check runs the
  // tests.
  const gh = fs.readFileSync(
    path.join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8');
  const runner = fs.readFileSync(
    path.join(process.cwd(), 'tests', 'test-all.mjs'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(
    path.join(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };

  // The runner is the source of truth, so it must know every suite.
  const listed = [...runner.matchAll(/^\s*\['([^']+)',/gm)].map((m) => m[1]!);
  assert.ok(listed.length >= 15, `test-all lists only ${listed.length} suites`);

  for (const event of ['push:', 'pull_request:']) {
    assert.ok(gh.includes(event), `the CI workflow has no ${event} trigger`);
  }
  // One gate per ref: cancel a superseded PR run instead of billing every commit twice.
  assert.ok(/cancel-in-progress:\s*true/.test(gh),
    'the CI workflow does not cancel superseded runs');

  // The workflow delegates to the runner, so it inherits the whole list by
  // construction - no second copy to drift.
  const delegates = gh.includes('node tests/test-all.mjs');
  assert.ok(delegates, 'the CI workflow never invokes the suite runner');
  const unrun: string[] = [];
  for (const [name, cmd] of Object.entries(pkg.scripts)) {
    if (!name.startsWith('test')) continue;
    if (name === 'test' || name === 'test:all') continue;
    if (delegates) continue;
    if (!gh.includes('npm run ' + name) && !gh.includes(cmd)) unrun.push(name);
  }
  assert.deepEqual(unrun, [], `the GitHub matrix never runs ${unrun.join(', ')}`);
  for (const suite of ['test:roseui', 'test:roseui:runtime', 'test:e2e']) {
    // The runner names suites in prose, so match the spec file it invokes.
    const file = /(tests\/[\w.-]+)/.exec(pkg.scripts[suite] ?? '')?.[1] ?? '';
    const covered = gh.includes('npm run ' + suite)
      || (delegates && file !== '' && runner.includes(file));
    assert.ok(covered, `the matrix never runs ${suite}`);
  }
});

ok('every one-stop target is registered and emits real files', () => {
  for (const t of ALL_TARGETS) assert.ok(ROSETACK_TARGETS.includes(t as never), `missing target ${t}`);
  assert.equal(ROSETACK_TARGETS.length, ALL_TARGETS.length);
  assert.ok(capabilitiesOf('harmony-pc').length > 0);
  assert.ok(capabilitiesOf('mac').some((c) => c.includes('adaptive')));
  assert.throws(() => emitShell('nope' as never, shellOpts), /unknown|unsupported|target/i);
});

ok('a dark theme sets the wire flag for shell backgrounds', () => {
  const lightTree = roseColumn({ key: 'root', dir: 'column' },
    roseText({ key: 't', text: 'Hello', font: 'body' }));
  const dark = buildFrame(lightTree, darkTheme(), viewport);
  const light = buildFrame(lightTree, theme, viewport);
  const darkFlags = new DataView(dark.bytes.buffer, dark.bytes.byteOffset, dark.bytes.byteLength)
    .getUint16(6, true);
  const lightFlags = new DataView(light.bytes.buffer, light.bytes.byteOffset, light.bytes.byteLength)
    .getUint16(6, true);
  assert.equal(darkFlags & 2, 2, 'dark theme did not set wire bit1');
  assert.equal(lightFlags & 2, 0, 'light theme set wire bit1');
  assert.equal(decodeDisplayList(dark.bytes).flags & 2, 2, 'decoded frame lost dark flag');
});

ok('native shells select tabs by the parent Tabs action', () => {
  const mac = Object.values(emitShell('mac', shellOpts).files).join('\n');
  assert.ok(mac.includes('tabsAction'), 'mac shell lost the parent Tabs action');
  assert.ok(/select\(tabsAction/.test(mac), 'mac shell selects tabs by the child action');
  const ios = Object.values(emitShell('ios', shellOpts).files).join('\n');
  assert.ok(ios.includes('tabsAction'), 'iOS shell lost the parent Tabs action');
  assert.ok(/select\(tabsAction/.test(ios), 'iOS shell selects tabs by the child action');
  const android = Object.values(emitShell('android', {
    ...shellOpts,
    engineIife: 'globalThis.rosetackEngine = {};',
    sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
    theme,
  }).files).join('\n');
  assert.ok(android.includes('tabsAction'), 'Android shell lost the parent Tabs action');
  assert.ok(/select\(tabs/.test(android), 'Android shell never selects a tab');

  const harmony = Object.values(emitShell('harmony', {
    ...shellOpts,
    engineIife: 'globalThis.rosetackEngine = {};',
    sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
    theme,
  }).files).join('\n');
  assert.ok(harmony.includes('tabsAction'), 'HarmonyOS shell lost the parent Tabs action');
  assert.ok(/roseuiSelect\(tabsAction/.test(harmony), 'HarmonyOS shell selects tabs by the child action');
});

ok('shells route widget types by kind, not action text', () => {
  const liveShells = ['web', 'mac', 'ios', 'android', 'harmony', 'weapp', 'qq', 'alipay'];
  for (const name of liveShells) {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src', 'roseui', 'targets', `${name}.ts`), 'utf8');
    assert.ok(!/indexOf\(['"]slider['"]\)|contains\(["']slider["']\)/.test(src),
      `${name}: slider type guessed from action text`);
    assert.ok(/kind/.test(src), `${name}: no widget-kind routing at all`);
  }
  const android = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'android.ts'), 'utf8');
  assert.ok(!/pendingTapAction!!\.contains\("tabs"\)/.test(android),
    'android: tab drag still selects by the child action');
});

ok('pointer hover lights a control without a press', () => {
  // State 1 ("hover") is resolvable by the painter and authored by the showcase, but
  // nothing ever SET it: the shells relay clicks, drags and keys …
  const tree = roseColumn({ pad: 2, gap: 2 },
    roseButton({ action: 'hv.one', text: 'one', width: 120, height: 36 }),
    roseButton({ action: 'hv.two', text: 'two', width: 120, height: 36 }),
  );
  const e = roseBrowserEngine({
    tree, theme: JSON.parse(JSON.stringify(theme)), measure: measureText,
  });
  e.init();
  const base = frameHash(e.relayout(1280, 800));
  const engine = e as unknown as { setHover(action: string | null): void };
  assert.equal(typeof engine.setHover, 'function',
    'the engine has no setHover entry, so no shell can paint a hover');
  engine.setHover('hv.one');
  const hovered = frameHash(e.relayout(1280, 800));
  assert.notEqual(hovered, base, 'hovering a Button changed no pixels');
  // Only the hovered node may change: a hover that repaints the whole frame
  // is indistinguishable from a press and defeats the point.
  engine.setHover('hv.two');
  const moved = frameHash(e.relayout(1280, 800));
  assert.notEqual(moved, hovered, 'moving the hover to another node changed nothing');
  // Hover is momentary: clearing it restores the pristine frame exactly, the
  // way setPressed(null) does.
  engine.setHover(null);
  assert.equal(frameHash(e.relayout(1280, 800)), base, 'clearing hover did not revert the frame');
  // Disabled wins over hover, and a press wins over hover: the momentary
  // states must not fight for the same slot.
  engine.setHover('hv.one');
  e.setPressed('hv.one');
  const pressed = frameHash(e.relayout(1280, 800));
  engine.setHover(null);
  e.setPressed(null);
  assert.notEqual(pressed, hovered, 'a press over a hover painted the hover state');
  assert.equal(frameHash(e.relayout(1280, 800)), base, 'releasing both states did not revert');
});

ok('hover follows the document when it scrolls under the pointer', () => {
  // The pointer did not move; the DOCUMENT did. A wheel tick slides a different row under a
  // resting cursor, and the tint has to go with it …
  const tree = roseColumn({ pad: 0, gap: 0 },
    roseButton({ action: 'fp.a', text: 'a', width: 300, height: 100 }),
    roseButton({ action: 'fp.b', text: 'b', width: 300, height: 100 }),
    roseButton({ action: 'fp.c', text: 'c', width: 300, height: 100 }),
  );
  const e = roseBrowserEngine({
    tree, theme: JSON.parse(JSON.stringify(theme)), measure: measureText,
  });
  e.init();
  const engine = e as unknown as {
    setPointer(x: number | null, y: number | null): void;
    readonly hoveredAction: string | null;
  };
  assert.equal(typeof engine.setPointer, 'function',
    'the engine cannot be told where the pointer is, so a scroll leaves the hover behind');
  const pristine = frameHash(e.relayout(1280, 200));
  // Point at the second row.
  engine.setPointer(10, 150);
  assert.equal(engine.hoveredAction, 'fp.b', 'the pointer did not resolve to the row under it');
  const overB = frameHash(e.relayout(1280, 200));
  assert.notEqual(overB, pristine, 'the pointer resolved to the right row but painted nothing');
  // One wheel tick: the third row is under the same resting point now. The resolution rides
  // the layout pass - the shell relayouts after setScroll …
  e.setScroll(100);
  const overC = frameHash(e.relayout(1280, 200));
  assert.equal(engine.hoveredAction, 'fp.c',
    'the hover stuck to the row that scrolled away from the pointer');
  assert.notEqual(overC, overB, 'the hover moved in the engine but not on screen');
  // Scrolling back puts the old row under the pointer again, exactly.
  e.setScroll(0);
  const backToB = frameHash(e.relayout(1280, 200));
  assert.equal(engine.hoveredAction, 'fp.b', 'scrolling back lost the hover');
  assert.equal(backToB, overB, 'scrolling back did not restore the frame byte-for-byte');
  // A pointer on no control at all clears it, and the frame reverts exactly.
  engine.setPointer(null, null);
  assert.equal(engine.hoveredAction, null, 'the pointer left but the hover stayed');
  assert.equal(frameHash(e.relayout(1280, 200)), pristine,
    'clearing the pointer did not revert the frame');
});

ok('the three desktop pointer shells can report a pointer too', () => {
  // The web shell, macOS and HarmonyOS PC now report a point. Windows, Linux and the wry
  // desktop shell still cannot: they have no live engine at all …
  const live = {
    appId: 'dev.rosetack.desktop', appName: 'RoseTack', version: '0.1.0',
    frame: frame.bytes, viewport,
    frames: [],
    engineIife: 'globalThis.rosetackEngine = {};',
    sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
    theme,
  };
  for (const target of ['win', 'linux', 'desktop'] as const) {
    const shell = emitShell(target, live);
    const all = Object.values(shell.files).join('\n');
    assert.ok(all.includes('roseuiSetPointer'),
      `${target}: the shell never reports a pointer position to the engine`);
    assert.ok(all.includes('roseuiHoveredAction'),
      `${target}: the shell cannot read back which node the pointer resolved to`);
  }
});

ok('animation stays engine state: no wire or bridge surface', () => {
  // The display list is a per-frame snapshot; an animation is not a message.
  const wire = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'wire.ts'), 'utf8');
  for (const word of ['animation', 'animate', 'timeline', 'easing']) {
    assert.ok(!wire.toLowerCase().includes(word), `wire.ts mentions "${word}"`);
  }
  // The web shell drives frames through the engine's clock, never its own.
  const web = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'web.ts'), 'utf8');
  assert.ok(web.includes('roseui.frameAt('), 'the web shell never asks for an animated frame');
  assert.ok(web.includes("requestAnimationFrame(animateFrame)"),
    'the web shell never schedules the next animated frame');
  assert.ok(web.includes('window.roseAnimate = '), 'the page cannot start an animation');
  assert.ok(web.includes('window.roseAnimateStop = '), 'the page cannot stop an animation');
  // The face the page sees exposes exactly the animation entry points.
  const entry = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'browserEntry.ts'), 'utf8');
  for (const entryPoint of ['animate:', 'cancelAnimation:', 'frameAt:', 'animationTime:', 'animating:']) {
    assert.ok(entry.includes(entryPoint), `the browser entry lost ${entryPoint}`);
  }
});

ok('every pointer shell reports a position, not a highlight', () => {
  // Same rule as the hover entry itself: the shell hands the engine the point and lets the
  // one precedence table decide.
  const web = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'web.ts'), 'utf8');
  assert.ok(web.includes('roseui.setPointer('),
    'web shell still resolves the hover action itself');
  const mac = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'mac.ts'), 'utf8');
  assert.ok(mac.includes('engine.setPointer('), 'mac shell never reports the pointer');
  const pc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'harmony-pc.ts'), 'utf8');
  assert.ok(pc.includes('roseuiSetPointer'), 'HarmonyOS PC page never reports the pointer');
  const iife = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'browserIife.ts'), 'utf8');
  assert.ok(iife.includes('globalThis.roseuiSetPointer'),
    'the IIFE bridge has no pointer entry, so no native shell can report one');
});

ok('every pointer shell routes hover through the one engine entry', () => {
  // Hover is a STATE the painter already resolves (state 1), so a shell must not draw a
  // highlight of its own: one entry point, one precedence table …
  const web = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'web.ts'), 'utf8');
  assert.ok(web.includes('roseui.setPointer('), 'web shell never calls the engine hover');
  assert.ok(web.includes("'pointerleave'"), 'web shell never clears the hover');
  assert.ok(web.includes('if (after !== before) resize();'),
    'web shell writes the hover without repainting it');
  const mac = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'mac.ts'), 'utf8');
  assert.ok(mac.includes('engine.setPointer('), 'mac shell never reaches the engine hover');
  assert.ok(mac.includes('func setPointer('), 'mac bridge has no pointer entry');
  assert.ok(mac.includes('mouseExited'), 'mac shell never clears the hover');
  assert.ok(mac.includes('.mouseEnteredAndExited'),
    'mac tracking area cannot deliver mouseExited without the exit mask');
  // The HarmonyOS PC painter used to draw its own orange outline; that scan is
  // gone, and the page reports the pointer to the engine instead.
  const harmony = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'harmony.ts'), 'utf8');
  assert.ok(!harmony.includes('hovered: number'),
    'the shared painter still takes a hovered node (second highlight)');
  assert.ok(!harmony.includes('roseHoverNode'),
    'the bespoke hover scan survived');
  assert.ok(harmony.includes('roseuiSetPointer('), 'the engine host exposes no pointer bridge');
  const pc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'harmony-pc.ts'), 'utf8');
  assert.ok(pc.includes('roseuiSetPointer'), 'HarmonyOS PC page never reports the pointer');
  assert.ok(!pc.includes('roseHoverNode(this.frame'),
    'HarmonyOS PC still hit-tests its own highlight');
});

ok('every live shell wires keyboard traversal to the engine', () => {
  // The IIFE bridge is the only surface the native engines can reach, so the
  // traversal entry has to exist there or no native shell can call it.
  const iife = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'browserIife.ts'), 'utf8');
  for (const entry of ['roseuiFocusNext', 'roseuiFocusedAction', 'roseuiNodeIndex']) {
    assert.ok(iife.includes('globalThis.' + entry), `IIFE bridge lost ${entry}`);
  }
  // The web shell: Tab is the traversal key and must be consumed, or the
  // browser moves DOM focus off the canvas.
  const web = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'web.ts'), 'utf8');
  assert.ok(web.includes("key === 'Tab'"), 'web shell has no Tab traversal');
  assert.ok(/event\.preventDefault\(\)/.test(web), 'web shell does not consume Tab');
  assert.ok(web.includes('focusNext'), 'web shell never calls the engine traversal');
  // Swift shells: keyDown / UIKeyCommand reach the same engine entry.
  for (const name of ['mac', 'ios']) {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src', 'roseui', 'targets', `${name}.ts`), 'utf8');
    assert.ok(src.includes('focusNext(backwards, false)') || src.includes('focusNext(_ backwards: Bool, _ wrap: Bool)'),
      `${name}: shell has no traversal bridge`);
    assert.ok(src.includes('engine.focusNext('), `${name}: shell never moves the cursor`);
    assert.ok(src.includes('engine.focusedAction()'), `${name}: shell cannot read the cursor`);
    assert.ok(src.includes('engine.nodeIndex('), `${name}: keyboard activation cannot resolve a node`);
  }
});

ok('android live state writes are sequenced before repaint', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'android.ts'), 'utf8');
  assert.equal((src.match(/private var relayoutPending/g) || []).length, 1,
    'android relayoutPending declared more than once');
  assert.ok(src.includes('host.toggle(tap) { relayoutLive() }'),
    'android toggle repaints before the engine writes the new state');
  assert.ok(src.includes('host.setScroll(offset.toInt()) { relayoutLive() }'),
    'android scroll repaints before the engine writes the new offset');
  assert.ok(src.includes('host.setValue(action, ratio) { relayoutLive() }'),
    'android slider repaints before the engine writes the new value');
  assert.ok(src.includes('if (relayoutPending) {'),
    'android drops relayouts requested during an in-flight frame');
});

ok('mini shells repaint after non-tab live interactions', () => {
  for (const name of ['weapp', 'qq', 'alipay']) {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src', 'roseui', 'targets', `${name}.ts`), 'utf8');
    assert.ok(!src.includes('if (!tabsAction) { return; }'),
      `${name}: non-tab toggle returns before repaint`);
    assert.ok(src.includes('this.applyWidth(this.currentWidth());'),
      `${name}: live interaction lost its repaint`);
  }
});

ok('harmony pc fits width inside a scroll container', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'harmony-pc.ts'), 'utf8');
  assert.ok(src.includes('Scroll()'), 'Harmony PC has no vertical scroll container');
  assert.ok(src.includes('this.scaleY = this.scaleX'),
    'Harmony PC still squashes the frame vertically');
  assert.ok(src.includes('.height(this.canvasH)'),
    'Harmony PC canvas does not reserve the document height');
});

ok('winui canvas fits width inside a scroll viewer', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'win.ts'), 'utf8');
  assert.ok(src.includes('VerticalScrollBarVisibility="Auto"'), 'WinUI has no vertical scroll viewer');
  assert.ok(src.includes('protected override Size MeasureOverride'), 'WinUI canvas measures to window height');
  assert.ok(src.includes('frame.Height * scale'), 'WinUI canvas does not reserve full document height');
});

ok('linux native renderer fits width and scrolls', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'linux.ts'), 'utf8');
  assert.ok(src.includes('scroll: f32'), 'linux render lost its scroll offset');
  assert.ok(src.includes('let sy = width as f32 / frame.width.max(1.0)'),
    'linux still scales height into the window');
  assert.ok(!src.includes('let sy = height as f32 / frame.height.max(1.0)'),
    'linux still squashes the whole frame vertically');
  assert.ok(src.includes('MouseScrollDelta::LineDelta'), 'linux has no wheel scrolling');
  assert.ok(src.includes('KeyCode::PageDown'), 'linux has no keyboard scrolling');
});

ok('desktop canvas fits width and scrolls instead of squashing the frame', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'desktop.ts'), 'utf8');
  assert.ok(src.includes('body { overflow-y: auto; }'), 'desktop document cannot scroll vertically');
  assert.ok(src.includes('ROSE_H * (cssW / ROSE_W)'),
    'desktop canvas still scales the full frame into the window height');
});

ok('native engines route text focus through setFocus', () => {
  const read = (name: string): string => fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', `${name}.ts`), 'utf8');
  const harmony = read('targets/harmony');
  assert.ok(harmony.includes('TextInput({ text: this.fieldValue })'),
    'Harmony lost its keyboard-capturing field overlay');
  assert.ok(harmony.includes('roseuiSetFocus('),
    'Harmony field focus never reaches the engine');
  assert.ok(read('browserIife').includes('globalThis.roseuiSetFocus'),
    'IIFE bridge lost the native setFocus entry');
  for (const name of ['targets/mac', 'targets/ios']) {
    const src = read(name);
    assert.ok(src.includes('func setFocus(_ action: String?)'),
      `${name}: Swift engine has no setFocus bridge`);
    assert.ok(src.includes('engine.setFocus(action)'),
      `${name}: tapping an Input does not set engine focus`);
    assert.ok(src.includes('engine.setFocus(nil)'),
      `${name}: focusing another control does not clear engine focus`);
  }
});

ok('native painters follow circle and shadow contracts', () => {
  const read = (name: string): string => fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', `${name}.ts`), 'utf8');
  const mac = read('mac');
  assert.ok(mac.includes('let r = min(w, h) / 2'), 'mac still paints circles as ellipses');
  assert.ok(mac.includes('ovalIn: disc'), 'mac circle lost its centered disc');
  const ios = read('ios');
  assert.ok(ios.includes('Shadow is persistent state'), 'iOS shadow lost its state model');
  assert.ok(!ios.includes('x: op.x, y: op.y + CGFloat(op.param1)'),
    'iOS shadow still paints a doubled-offset rectangle');
  assert.ok(ios.includes('ctx.setShadow(offset: .zero, blur: 0, color: nil)'),
    'iOS shadow does not clear on Restore');
  assert.ok(ios.includes('final class RoseImageCache'), 'iOS image loading was removed');
  assert.ok(ios.includes('image.draw(in: r)'), 'iOS decodes images but never paints them');
});

ok('mac paints text from the ink top, not a phantom baseline', () => {
  const files = emitShell('mac', {
    ...shellOpts,
    engineIife: 'globalThis.rosetackEngine = {};',
    sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
    theme,
  }).files;
  const swift = Object.values(files).join('\n');
  assert.ok(swift.includes('let textTop = y + (h - fontSize * 0.927) / 2'),
    'mac text placement lost the centered ink top');
  assert.ok(!swift.includes('blockTop + fontSize * 0.927'),
    'mac text is shifted down by a baseline offset again');
});

ok('every live shell selects Tabs by the real child ordinal', () => {
  for (const name of ['web', 'mac', 'ios', 'android', 'harmony', 'harmony-pc', 'weapp', 'qq', 'alipay']) {
    const src = Object.values(emitShell(name as never, {
      ...shellOpts,
      engineIife: 'globalThis.rosetackEngine = {};',
      sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
      theme,
    }).files).join('\n');
    assert.ok(/tabsIndex/.test(src), `${name}: live shell lost the real tab ordinal`);
    assert.ok(/select\([^\n]*tabsIndex/i.test(src),
      `${name}: live shell does not select by the real tab ordinal`);
  }
  const android = fs.readFileSync(
    path.join(process.cwd(), 'src', 'roseui', 'targets', 'android.ts'), 'utf8');
  assert.ok(!/private var pendingTabsCount: Float/.test(android),
    'android: tabsCount is still a Float');
});

ok('Harmony reaches the engine only through a JSON bridge', () => {
  for (const name of ['harmony', 'harmony-pc'] as const) {
    const files = emitShell(name, {
      ...shellOpts,
      engineIife: 'globalThis.rosetackEngine = {};',
      sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
      theme,
    }).files;
    const host = Object.entries(files).find(([p]) => p.endsWith('RoseEngineHost.ets'))?.[1] ?? '';
    assert.ok(host.includes('runJavaScript('), `${name}: host has no WebView bridge`);
    assert.ok(host.includes('JSON.stringify('), `${name}: bridge answer is not JSON`);
    const app = Object.entries(files).filter(([p]) => p.endsWith('.ets') && !p.includes('RoseEngineHost'))
      .map(([, v]) => v).join('\n');
    assert.ok(!/globalThis\.roseui(?:Select|Toggle|HitTest|NodeRect|Relayout)\(/.test(app),
      `${name}: ArkTS calls WebView globals directly`);
  }
});

ok('every shell honors the dark-theme frame flag', () => {
  const darkChecks: Partial<Record<(typeof ALL_TARGETS)[number], string>> = {
    web: 'frame.flags & 2',
    weapp: 'frame.flags & 2',
    qq: 'frame.flags & 2',
    alipay: 'frame.flags & 2',
    harmony: 'frame.flags & 2',
    'harmony-pc': 'frame.flags & 2',
    desktop: 'frame.flags & 2',
    linux: 'frame.flags & 2',
    mac: 'frame.flags & 2',
    win: 'frame.Flags & 2',
    ios: 'roseFrame.flags & 2',
    android: 'frame.flags and 2',
  };
  for (const [target, check] of Object.entries(darkChecks)) {
    const src = Object.values(emitShell(target as never, shellOpts).files).join('\n');
    assert.ok(src.includes(check!), `${target}: dark-theme flag is not consumed`);
  }
});

ok('every shell painter honors the per-op alpha byte', () => {
  // Opacity travels as the ARGB alpha byte of each op, so a shell only has to paint the
  // color it was handed.
  const alphaChecks: Partial<Record<(typeof ALL_TARGETS)[number], string>> = {
    web: '(c >>> 24) & 255',
    weapp: '(c >>> 24) & 255',
    qq: '(c >>> 24) & 255',
    alipay: '(c >>> 24) & 255',
    harmony: '(c >>> 24) & 0xff',
    'harmony-pc': '(c >>> 24) & 0xff',
    desktop: '(c >>> 24) & 255',
    mac: '(argb >> 24) & 0xff',
    ios: '(argb >> 24) & 0xFF',
    linux: '(color >> 24) & 0xff',
  };
  for (const [target, check] of Object.entries(alphaChecks)) {
    const src = Object.values(emitShell(target as never, shellOpts).files).join('\n');
    assert.ok(src.includes(check!),
      `${target}: painter ignores the ARGB alpha byte, so authored opacity cannot fade`);
  }
});

ok('every frame decoder rejects a non-finite viewport', () => {
  const finiteChecks: Partial<Record<(typeof ALL_TARGETS)[number], string>> = {
    web: 'Number.isFinite(width)',
    weapp: 'Number.isFinite(width)',
    qq: 'Number.isFinite(width)',
    alipay: 'Number.isFinite(width)',
    harmony: 'Number.isFinite(width)',
    desktop: 'width.is_finite()',
    linux: 'width.is_finite()',
    mac: 'width.isFinite',
    ios: 'width.isFinite',
    win: 'float.IsInfinity(width)',
    android: 'width.isFinite()',
  };
  for (const [target, check] of Object.entries(finiteChecks)) {
    const src = Object.values(emitShell(target as never, shellOpts).files).join('\n');
    assert.ok(src.includes(check!), `${target}: finite viewport check missing`);
  }
});

ok('adaptive shells start at the narrowest authored breakpoint', () => {
  const widths = [...showcaseBreakpoints()];
  const frames = widths.map((minWidth) => ({
    minWidth,
    width: minWidth,
    height: viewport.height,
    frame: frame.bytes,
  }));
  const adaptiveOpts = { ...shellOpts, frames };
  for (const target of ['weapp', 'qq', 'alipay', 'mac', 'linux', 'win'] as const) {
    const src = Object.values(emitShell(target, adaptiveOpts).files).join('\n');
    assert.ok(!src.includes('minWidth: 0'), `${target}: minWidth 0 base frame regressed`);
    assert.ok(src.includes(String(widths[0])), `${target}: narrowest breakpoint missing`);
  }
  const linux = Object.values(emitShell('linux', adaptiveOpts).files).join('\n');
  assert.ok(linux.includes(`const BASE_W: f64 = ${widths[0]}.0;`), 'linux base frame size is not the narrowest frame');
  const web = Object.values(emitShell('web', adaptiveOpts).files).join('\n');
  assert.ok(web.includes(`"minWidth":${widths[0]}`), 'web adaptive table lost the narrowest frame');
  // The engine module's DEFAULT export is the live instance; the namespace
  // only carries factories, so binding it directly disables live relayout.
  assert.ok(web.includes('roseuiModule.default'), 'web shell does not bind the live engine');
});

const b64 = Buffer.from(frame.bytes).toString('base64');
for (const target of ALL_TARGETS.filter((t) => t !== 'host')) {
  ok(`${target} shell decodes the IDENTICAL frame`, () => {
    const shell = emitShell(target, shellOpts);
    const files = Object.entries(shell.files);
    assert.ok(files.length >= 3, `${target} emitted only ${files.length} files`);
    for (const [name, body] of files) {
      assert.ok(name.length > 0 && !name.includes('..'), `bad path ${name}`);
      assert.ok(typeof body === 'string' && body.length > 20, `${name} is empty`);
      assert.ok(!body.includes('TODO') && !body.includes('placeholder implementation'));
    }
    assert.ok(shell.entry.length > 0);
    assert.ok(shell.capabilities.length > 0);
    // The frame itself must be present somewhere in the generated tree.
    const joined = files.map(([, v]) => v).join('\n');
    assert.ok(joined.includes(b64) || joined.includes('frame.bin'), `${target} has no frame`);
  });
}

ok('HarmonyOS PC is a distinct PC-class target, not a rename', () => {
  const phone = emitShell('harmony', shellOpts);
  const pc = emitShell('harmony-pc', shellOpts);
  const phoneMod = Object.entries(phone.files).find(([n]) => n.endsWith('module.json5'));
  const pcMod = Object.entries(pc.files).find(([n]) => n.endsWith('module.json5'));
  assert.ok(phoneMod && pcMod);
  assert.notEqual(phoneMod[1], pcMod[1]);
  assert.ok(pcMod[1].includes('2in1') || pcMod[1].includes('pc'));
  const pcAll = Object.values(pc.files).join('\n').toLowerCase();
  for (const feature of ['window', 'hover', 'key']) {
    assert.ok(pcAll.includes(feature), `PC shell missing ${feature}`);
  }
  assert.ok(capabilitiesOf('harmony-pc').some((c) => c.includes('window')));

  const android = emitShell('android', shellOpts);
  const androidSrc = Object.values(android.files).join('\n');
  assert.ok(androidSrc.includes('OP_NATIVE'), 'Android decoder lost the Native op');
  assert.ok(androidSrc.includes('opcode < 1'), 'Android decoder must still reject opcode 0');
  assert.ok(androidSrc.includes('ROSE: string index out of bounds'), 'Android decoder must reject invalid string indices');

  const ios = emitShell('ios', shellOpts);
  const iosSrc = Object.values(ios.files).join('\n');
  assert.ok(iosSrc.includes('guard opcode >= 1'), 'iOS decoder must still reject opcode 0');
  assert.ok(iosSrc.includes('string index out of bounds'), 'iOS decoder must reject invalid string indices');

  const live = emitShell('harmony-pc', {
    ...shellOpts,
    engineIife: 'globalThis.rosetackEngine = {};',
    sceneTrees: [{ minWidth: 390, tree: showcaseScene(theme, 390) }],
    theme,
  });
  const index = live.files['entry/src/main/ets/pages/Index.ets'] ?? '';
  assert.ok(live.files['entry/src/main/ets/rosetack/RoseEngineHost.ets'], 'live PC shell needs the engine host');
  assert.ok(index.includes("import { RoseEngineHost } from '../rosetack/RoseEngineHost';"), 'live PC entry imports the engine host');
  assert.ok(index.includes('private host: RoseEngineHost = new RoseEngineHost();'), 'live PC entry declares the engine host');
  assert.ok(index.includes('this.host.relayout('), 'live PC entry uses the declared host');
});

// ------------------------------------------------------------- showcase demo
ok('showcase covers all 29 widgets, 5 states and 16 palette slots', () => {
  const widths = showcaseBreakpoints();
  assert.ok(widths.length >= 3);
  assert.ok(SHOWCASE_CATEGORIES.length >= 6);
  for (const w of widths) {
    const root = showcaseScene(theme, w);
    const scene2 = buildScene(root, theme);
    const kinds = new Set(Array.from(scene2.kind));
    assert.equal(kinds.size, 29, `width ${w} covers ${kinds.size} widget kinds`);
    assert.ok(scene2.count > 150 && scene2.count < 500, `width ${w} has ${scene2.count} nodes`);
    const nodes: Array<{ key: string; text: string; font: string }> = [];
    walk(root, (node) => nodes.push({
      key: String(node.props.key ?? ''),
      text: String(node.props.text ?? ''),
      font: String(node.props.font ?? ''),
    }));
    const layout = layoutScene(scene2, { width: w, height: 4000, density: 2 }, measureText);
    for (const v of layout.box) assert.ok(Number.isFinite(v));
    assert.ok(layout.contentH[0] > 1000, 'catalog has no scrollable content');
    const dl = paintScene(scene2, layout, theme);
    assert.ok(dl.count > 100);
    // Button state capsules wrap to two rows inside their panel; every child
    // must stay inside that row (the old one-row height clipped 16 of 40).
    for (let i = 0; i < scene2.count; i++) {
      if (scene2.kind[i] !== W.Button) continue;
      const action = scene2.strings[scene2.style[i].actionIdx] ?? '';
      if (!action.startsWith('buttons.')) continue;
      const parent = scene2.parent[i];
      assert.ok(parent >= 0);
      const cb = layout.box.subarray(i * 4, i * 4 + 4);
      const pb = layout.box.subarray(parent * 4, parent * 4 + 4);
      assert.ok(cb[1] >= pb[1] - 0.5 && cb[1] + cb[3] <= pb[1] + pb[3] + 0.5,
        `width ${w}: ${action} escapes its state row`);
    }
    for (let i = 0; i < scene2.count; i++) {
      const node = nodes[i]!;
      if (node.key.startsWith('palette.') && node.key.endsWith('.meta')) {
        const parent = scene2.parent[i];
        const cb = layout.box.subarray(i * 4, i * 4 + 4);
        const pb = layout.box.subarray(parent * 4, parent * 4 + 4);
        assert.ok(cb[1] + cb[3] <= pb[1] + pb[3] + 0.5,
          `width ${w}: ${node.key} overflows its swatch`);
      }
      if (node.key === 'type.display' || node.key === 'type.headline') {
        const size = theme.type[node.font as keyof typeof theme.type].size;
        assert.ok(layout.box[i * 4 + 3] >= size * 1.25 - 0.01,
          `width ${w}: ${node.key} box shorter than measured text`);
      }
    }
    // Adaptive: a narrower width really produces a different frame.
    const bytes = encodeDisplayList(dl);
    assert.ok(bytes.length > 1000);
    narrowHashes.set(w, frameHash(bytes));
  }
  assert.equal(new Set(narrowHashes.values()).size, widths.length,
    'every breakpoint must compile to a distinct frame');
});

ok('structural swaps clear focus instead of carrying a stale action id', () => {
  const tree = (w: number): ReturnType<typeof roseColumn> => roseColumn({}, roseInput({
    action: 'name', text: 'Avery', width: w, height: 36,
  }));
  const e = roseBrowserEngine({
    trees: [
      { minWidth: 0, tree: tree(200) },
      { minWidth: 900, tree: tree(400) },
    ],
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  const base = frameHash(e.relayout(1000, 800));
  e.setFocus('name');
  const focused = frameHash(e.relayout(1000, 800));
  assert.notEqual(focused, base, 'focus did not paint a distinct Input state');

  // The rebuilt scene can reuse 'name' for another control, so a theme swap
  // must drop the focus rather than let it paint the wrong node.
  e.setTheme(JSON.parse(JSON.stringify(theme)));
  assert.equal(e.focusedAction, null, 'theme swap kept the focused action');
  assert.equal(frameHash(e.relayout(1000, 800)), base, 'theme swap kept the focus ring');

  // Same rule across a breakpoint tree swap.
  e.setFocus('name');
  assert.equal(e.focusedAction, 'name');
  e.relayout(600, 800);
  assert.equal(e.focusedAction, null, 'breakpoint tree change kept the focused action');
  const freshPlain = roseBrowserEngine({
    tree: tree(200),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  freshPlain.init();
  assert.equal(frameHash(e.relayout(600, 800)), frameHash(freshPlain.relayout(600, 800)),
    'breakpoint tree change kept the focus ring');
});

ok('keyboard cursor walks the authored action order', () => {
  // Preorder is the reading order the wire already uses, so the cursor must
  // follow the tree: header button, field, tabs band, slider, footer button.
  const tree = roseColumn({ pad: 2, gap: 2 },
    roseRow({ gap: 2 },
      roseButton({ action: 'kb.first', text: 'one', width: 80, height: 36 }),
      roseButton({ action: 'kb.second', text: 'two', width: 80, height: 36 }),
    ),
    roseInput({ action: 'kb.field', text: 'Avery', height: 36 }),
    roseButton({ action: 'kb.third', text: 'three', width: 80, height: 36 }),
    roseButton({ action: 'kb.off', text: 'off', width: 80, height: 36, state: 'disabled' }),
    roseButton({ action: 'kb.last', text: 'last', width: 80, height: 36 }),
  );
  const e = roseBrowserEngine({
    tree, theme: JSON.parse(JSON.stringify(theme)), measure: measureText,
  });
  e.init();
  e.relayout(1280, 800);

  assert.equal(e.focusedAction, null, 'a fresh engine starts with no cursor');
  assert.equal(e.focusNext(), 'kb.first', 'the first Tab lands on the first action');
  assert.equal(e.focusedAction, 'kb.first', 'the cursor is reported back');
  const order: string[] = [];
  for (let i = 0; i < 8; i++) {
    const a = e.focusNext();
    if (a === null) break;
    if (order[order.length - 1] === a) break;
    order.push(a);
  }
  assert.deepEqual(order, ['kb.second', 'kb.field', 'kb.third', 'kb.last'],
    'the cursor skipped the disabled control and stopped at the end');
  assert.equal(e.focusedAction, 'kb.last', 'a Tab past the last control keeps the cursor put');

  // Wrap is opt-in, so the same key can be a bounded walk or a cycle. Shift+Tab from the
  // last control is the backward case; forward wrap is the only way back past the end …
  assert.equal(e.focusNext(true), 'kb.third', 'Shift+Tab walks backwards');
  assert.equal(e.focusNext(false), 'kb.last', 'a forward Tab returns to the end of the order');
  assert.equal(e.focusNext(false, true), 'kb.first', 'forward wrap from the last control cycles to the first');
  assert.equal(e.focusedAction, 'kb.first', 'the wrapped cursor is the reported one');
  assert.equal(e.focusNext(true), 'kb.first', 'a backwards Tab at the first control keeps the cursor put');
  assert.equal(e.focusNext(true, true), 'kb.last', 'backwards wrap from the first control lands on the last');

  // Every focusable control shows the cursor, not just Inputs: a Tab that
  // changes nothing on screen reads as a dropped keystroke.
  const clean = roseBrowserEngine({
    tree: roseColumn({ pad: 2, gap: 2 },
      roseButton({ action: 'kb.only', text: 'only', width: 120, height: 36 }),
    ),
    theme: JSON.parse(JSON.stringify(theme)), measure: measureText,
  });
  clean.init();
  const plain = frameHash(clean.relayout(1280, 800));
  clean.setFocus('kb.only');
  assert.notEqual(frameHash(clean.relayout(1280, 800)), plain,
    'a focused Button painted no visible cursor');

  // A structural swap drops the cursor with the rest of the momentary state:
  // the rebuilt scene can reuse the action id on a different control.
  const wide = roseColumn({}, roseButton({ action: 'kb.keep', text: 'k', width: 200, height: 40 }));
  const narrow = roseColumn({}, roseButton({ action: 'kb.keep', text: 'k', width: 80, height: 40 }));
  const b = roseBrowserEngine({
    trees: [{ minWidth: 0, tree: narrow }, { minWidth: 900, tree: wide }],
    theme: JSON.parse(JSON.stringify(theme)), measure: measureText,
  });
  b.init();
  b.relayout(1000, 800);
  b.setFocus('kb.keep');
  assert.equal(b.focusedAction, 'kb.keep');
  b.setTheme(JSON.parse(JSON.stringify(theme)));
  assert.equal(b.focusedAction, null, 'theme swap kept the keyboard cursor');
  b.relayout(1000, 800);
  assert.equal(b.focusedAction, null, 'relayout restored the stale keyboard cursor');
  b.setFocus('kb.keep');
  b.relayout(400, 800);
  assert.equal(b.focusedAction, null, 'breakpoint swap kept the keyboard cursor');

  // A keyboard activation has no pointer to hit-test, so the engine has to
  // resolve the node from the action id.
  assert.ok(e.nodeIndex('kb.field') > 0, 'nodeIndex cannot locate an authored action');
  assert.equal(e.nodeIndex('kb.missing'), -1, 'an unknown action resolved to a node');
});

ok('focus edges: disabled controls, windowed scroll and repeated init', () => {
  const row = (i: number): ReturnType<typeof roseButton> => roseButton({
    action: `edge.${i}`, text: `b${i}`, width: 120, height: 40,
    state: i === 2 ? 'disabled' : 'normal',
  });
  const e = roseBrowserEngine({
    tree: roseColumn({ pad: 2, gap: 2 }, row(0), row(1), row(2), row(3), row(4), row(5)),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  // A repeated init rebuilds the scene; the walk must stay exactly the
  // authored order: no duplicated entries and no disabled control.
  e.init();
  e.init();
  e.relayout(1280, 8000);
  const walk: string[] = [];
  for (let i = 0; i < 10; i++) {
    const a = e.focusNext();
    if (a === null || walk[walk.length - 1] === a) break;
    walk.push(a);
  }
  assert.deepEqual(walk, ['edge.0', 'edge.1', 'edge.3', 'edge.4', 'edge.5'],
    'repeated init duplicated the order or focused a disabled control');

  // Windowed scrolling: the short viewport culls rows outside the window,
  // but the cursor is traversal state, not layout. Scrolling must keep it,
  // and it must still resolve when the row scrolls back into view.
  e.setFocus('edge.4');
  e.relayout(1280, 120);
  e.setScroll(120);
  e.relayout(1280, 120);
  assert.equal(e.focusedAction, 'edge.4', 'windowed scrolling dropped the cursor');
  assert.ok(e.nodeIndex('edge.4') >= 0, 'the focused action no longer resolves');
  e.setScroll(0);
  e.relayout(1280, 120);
  assert.equal(e.focusedAction, 'edge.4', 'scrolling back lost the cursor');
});

ok('tab selection clamps across breakpoints', () => {
  const band = (n: string): ReturnType<typeof roseButton> =>
    roseButton({ action: `nav.${n}`, text: n, width: 40, height: 36 });
  const wideTree = roseColumn({}, roseTabs(
    { action: 'nav', width: 300, height: 48, columns: 5, value: 0 },
    band('one'), band('two'), band('three'), band('four'), band('five'),
  ));
  const narrowTree = roseColumn({}, roseTabs(
    { action: 'nav', width: 300, height: 48, columns: 3, value: 0 },
    band('one'), band('two'), band('three'),
  ));
  const e = roseBrowserEngine({
    trees: [
      { minWidth: 0, tree: narrowTree },
      { minWidth: 900, tree: wideTree },
    ],
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1000, 800);
  e.select('nav', 4);
  e.relayout(1000, 800);
  e.relayout(600, 800);
  const r3 = e.nodeRect('nav.three');
  assert.ok(r3, 'probe: third band missing after the narrow relayout');
  const frame = decodeFrame(e.relayout(600, 800));
  let underlined = false;
  for (let i = 0; i < frame.count; i++) {
    if (frame.op[i] !== OP.Rect || frame.rect[i * 4 + 3]! > 4) continue;
    if (Math.abs(frame.rect[i * 4]! - r3.x) < 1 &&
        Math.abs(frame.rect[i * 4 + 2]! - r3.w) < 1) underlined = true;
  }
  assert.ok(underlined, 'narrow relayout did not clamp the tab selection');
});

ok('input text and scroll survive pending and early calls', () => {
  const tree = roseColumn({}, roseInput({ action: 'name', text: 'Authored', width: 200, height: 36 }));
  const e = roseBrowserEngine({
    tree,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(800, 400);
  e.setText('name', 'abc');
  assert.equal(e.nodeText('name'), 'abc', 'nodeText ignored a pending setText');

  const tall = roseColumn({}, roseText({ text: 'tall', height: 2000 }));
  const s = roseBrowserEngine({
    tree: tall,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  s.init();
  s.setScroll(500);
  s.relayout(800, 400);
  assert.ok(s.currentScrollY >= 500, 'setScroll before the first layout was dropped');
});

ok('narrow showcase rows fit their children instead of reserving empty bands', () => {
  const root = showcaseScene(theme, 390);
  const rows: Array<{ height: number; childHeight: number }> = [];
  walk(root, (node) => {
    const key = String(node.props.key ?? '');
    if (!key.startsWith('typography.row.')) return;
    const child = node.children[0];
    if (!child || typeof child.props.height !== 'number') return;
    rows.push({ height: Number(node.props.height), childHeight: child.props.height });
  });
  assert.ok(rows.length >= 6, 'probe: narrow typography rows missing');
  for (const row of rows) {
    assert.equal(row.height, row.childHeight,
      'single-column row reserved space beyond its child');
  }
});

ok('state and variant produce distinct pixels', () => {
  const probe = (state: number, variant: number): number => {
    const s = buildScene(showcaseScene(theme, 1280), theme);
    // Same tree, one node's state/variant overridden: compare that node's ops.
    const target = 5;
    s.style[target].state = state;
    s.style[target].variant = variant;
    const l = layoutScene(s, { width: 1280, height: 3600, density: 2 }, measureText);
    const d = paintScene(s, l, theme);
    let acc = 0;
    for (let i = 0; i < d.count; i++) if (d.node[i] === target) acc = (acc * 31 + d.color[i]) >>> 0;
    return acc;
  };
  const base = probe(0, 0);
  assert.notEqual(probe(4, 0), base, 'disabled state must change color');
  assert.notEqual(probe(0, 2), base, 'danger variant must change color');
  assert.notEqual(probe(3, 0), base, 'focus state must add a ring');
});

ok('adaptive frame sets are shipped to every shell', () => {
  const frames: RoseAdaptiveFrame[] = showcaseBreakpoints().map((w) => {
    const f = buildFrame(showcaseScene(theme, w), theme,
      { width: w, height: 3600, density: 2 });
    return { minWidth: w, width: w, height: 3600, frame: f.bytes };
  });
  for (const target of ['web', 'mac', 'linux', 'win', 'weapp', 'alipay', 'qq'] as const) {
    const shell = emitShell(target, { ...shellOpts, frames });
    const joined = Object.values(shell.files).join('\n');
    for (const a of frames) {
      const b = Buffer.from(a.frame).toString('base64');
      assert.ok(joined.includes(b), `${target} missing adaptive frame at ${a.minWidth}px`);
    }
  }
  const web = emitShell('web', { ...shellOpts, frames });
  assert.ok(web.files['index.html'].includes('<title>RoseTack</title>'));
  assert.ok(web.files['rosetack.js'].includes('ROSE_ADAPTIVE_FRAMES'));
});

ok('border props make light swatches visible', () => {
  const s = buildScene(showcaseScene(theme, 1280), theme);
  let bordered = 0;
  for (let i = 0; i < s.count; i++) {
    if (s.style[i].borderW > 0) bordered++;
  }
  assert.ok(bordered >= 16, `only ${bordered} bordered nodes; 16 palette swatches need outlines`);
  const f = buildFrame(showcaseScene(theme, 1280), theme,
    { width: 1280, height: 3600, density: 2 });
  const borders = opCounts(f.display).Border ?? 0;
  assert.ok(borders >= 16, `only ${borders} border ops`);
});

ok('chart caption reserves a band above the bars', () => {
  const root = showcaseScene(theme, 1280);
  const s = buildScene(root, theme);
  const l = layoutScene(s, { width: 1280, height: 3600, density: 2 }, measureText);
  const d = paintScene(s, l, theme);
  for (let i = 0; i < s.count; i++) {
    if (s.kind[i] !== W.Chart) continue;
    const boxH = l.box[i * 4 + 3];
    let textH = -1, minBarY = Infinity, barCount = 0;
    for (let j = 0; j < d.count; j++) {
      if (d.node[j] !== i) continue;
      if (d.op[j] === OP.Text) textH = d.rect[j * 4 + 3];
      if (d.op[j] === OP.Rect) { minBarY = Math.min(minBarY, d.rect[j * 4 + 1]); barCount++; }
    }
    assert.ok(barCount >= 2, 'chart drew no bars');
    assert.ok(textH > 0 && textH < boxH * 0.35, `caption box ${textH} not a top band of ${boxH}`);
    assert.ok(minBarY >= l.box[i * 4 + 1] + textH - 1, 'a bar overlaps the caption band');
  }
});

ok('clip scopes are balanced and contain their own children', () => {
  const s = buildScene(showcaseScene(theme, 1280), theme);
  const l = layoutScene(s, { width: 1280, height: 3720, density: 2 }, measureText);
  const d = paintScene(s, l, theme);
  let depth = 0;
  const openAt = new Map<number, number>();
  for (let i = 0; i < d.count; i++) {
    if (d.op[i] === OP.Clip) {
      openAt.set(i, depth);
      depth++;
    } else if (d.op[i] === OP.Restore) {
      depth--;
      assert.ok(depth >= 0, 'a Restore ran before its Clip');
    }
  }
  assert.equal(depth, 0, 'unbalanced clip scopes');
  // A clipped node's own text must be painted INSIDE its scope, so the clip
  // actually bounds it.
  for (let i = 0; i < s.count; i++) {
    if (s.style[i].clip !== 1) continue;
    const clipIdx = d.node.indexOf(i);
    let clipPos = -1;
    for (let k = 0; k < d.count; k++) if (d.op[k] === OP.Clip && d.node[k] === i) { clipPos = k; break; }
    if (clipPos < 0) continue;
    let restorePos = -1;
    for (let k = clipPos + 1; k < d.count; k++)
      if (d.op[k] === OP.Restore && d.node[k] === i) { restorePos = k; break; }
    assert.ok(restorePos > clipPos, 'clip without a later restore');
    if (s.style[i].textIdx >= 0) {
      let textPos = -1;
      for (let k = clipPos + 1; k < restorePos; k++)
        if (d.op[k] === OP.Text && d.node[k] === i) { textPos = k; break; }
      assert.ok(textPos > 0, 'clipped node painted its text outside the scope');
    }
  }
});

ok('the showcase exercises every opcode', () => {
  const s = buildScene(showcaseScene(theme, 1280), theme);
  const l = layoutScene(s, { width: 1280, height: 3720, density: 2 }, measureText);
  const d = paintScene(s, l, theme);
  const seen = new Set<number>();
  for (let i = 0; i < d.count; i++) seen.add(d.op[i]);
  for (const code of Object.values(OP)) {
    assert.ok(seen.has(code), `opcode ${code} (${opName(code)}) never emitted`);
  }
});

ok('grid derives cell width from its container, so it reflows', () => {
  const widths = [390, 768, 1280, 1920];
  const cellWidths: number[] = [];
  for (const w of widths) {
    const s = buildScene(showcaseScene(theme, w), theme);
    const l = layoutScene(s, { width: w, height: 4000, density: 2 }, measureText);
    let found = 0;
    for (let i = 0; i < s.count; i++) {
      if (s.kind[i] !== W.Grid) continue;
      found++;
      const cells: number[] = [];
      for (let c = s.firstChild[i]; c !== -1; c = s.nextSibling[c]) {
        cells.push(l.box[c * 4 + 2]);
        // A grid cell must sit inside the grid's own box.
        assert.ok(l.box[c * 4] >= l.box[i * 4] - 0.5);
        assert.ok(l.box[c * 4] + l.box[c * 4 + 2] <= l.box[i * 4] + l.box[i * 4 + 2] + 0.5,
          'grid cell overflows its container');
      }
      assert.ok(cells.length >= 2, 'grid has no cells');
      // Cells share the row evenly (a grid, not a flow).
      for (const cw of cells) assert.ok(Math.abs(cw - cells[0]!) < 0.01, 'grid cells differ in width');
      cellWidths.push(cells[0]!);
    }
    assert.ok(found > 0, `no grid node at width ${w}`);
  }
  // Different container widths must produce different cell widths.
  assert.ok(new Set(cellWidths).size > 1, 'grid cells never changed width');
});

ok('scroll and interaction roundtrips are byte-exact', () => {
  // Scroll away and back restores the top frame; toggle/untoggle restores it too. A stale
  // interaction value or a lost scroll offset would break one of these.
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 1280))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  const enc = (h: number) => Buffer.from(e.relayout(1280, h)).toString('base64');
  const top = enc(800);
  e.setScroll(800); e.relayout(1280, 800);
  const scrolled = enc(800);
  assert.notEqual(scrolled, top, 'scroll must repaint');
  e.setScroll(0); e.relayout(1280, 800);
  assert.equal(enc(800), top, 'scroll back did not restore the top frame');
  // The toggle assertions need the switch on screen: relayout the full
  // catalog height first (a culled control repaints nothing).
  const fullTop = enc(4200);
  e.toggle('inputs.on.toggle'); e.relayout(1280, 4200);
  const flipped = enc(4200);
  assert.notEqual(flipped, fullTop, 'toggle must repaint');
  e.toggle('inputs.on.toggle'); e.relayout(1280, 4200);
  assert.equal(enc(4200), fullTop, 'toggle roundtrip did not restore the frame');
  // And the 800-window frame is unaffected by the culled toggles.
  assert.equal(enc(800), top, 'culled interaction leaked into the window frame');
});

ok('an idle relayout returns the last encoded frame', () => {
  let calls = 0;
  const counting = (text: string, size: number, weight: number) => {
    calls++;
    return measureText(text, size, weight);
  };
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 1280))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: counting,
  });
  e.init();
  const first = e.relayout(1280, 800);
  const measured = calls;
  assert.ok(measured > 0, 'probe: the first frame measured nothing');
  // Nothing changed: the same bytes come back, and no text is measured again.
  assert.equal(e.relayout(1280, 800), first, 'an idle relayout re-encoded instead of reusing');
  assert.equal(calls, measured, 'an idle relayout re-ran the pipeline');
  // The viewport is part of the key: a resize is never idle.
  const resized = e.relayout(1280, 600);
  assert.notEqual(resized, first, 'a resize reused the old frame');
  assert.ok(calls > measured, 'a resize did not re-layout');
});

ok('a state change re-renders instead of returning a stale frame', () => {
  const tree = () => roseColumn({ pad: 2, gap: 2 },
    roseButton({ action: 'fast.one', text: 'one', width: 120, height: 36 }),
    roseButton({ action: 'fast.two', text: 'two', width: 120, height: 36 }),
    roseInput({ action: 'fast.field', text: 'typed', height: 36 }),
    roseSpacer({ height: 1200 }),
  );
  const build = (themeInput: unknown) => {
    const e = roseBrowserEngine({
      tree: tree(), theme: JSON.parse(JSON.stringify(themeInput)), measure: measureText,
    });
    e.init();
    return e;
  };
  // Replay the same steps on a fresh engine and hash its final frame.
  const fresh = (themeInput: unknown, steps: (e: ReturnType<typeof build>) => void): string => {
    const e = build(themeInput);
    e.relayout(1280, 800);
    steps(e);
    return frameHash(e.relayout(1280, 800));
  };
  const e = build(theme);
  const base = e.relayout(1280, 800);
  const baseHash = frameHash(base);
  assert.equal(e.relayout(1280, 800), base, 'probe: the idle path is off');

  // Interaction.
  e.setPressed('fast.one');
  const pressed = frameHash(e.relayout(1280, 800));
  assert.notEqual(pressed, baseHash, 'a press reused the stale frame');
  assert.equal(pressed, fresh(theme, (f) => f.setPressed('fast.one')),
    'the pressed frame diverged from a fresh engine');
  e.setPressed(null);
  assert.equal(frameHash(e.relayout(1280, 800)), baseHash, 'releasing the press did not revert');

  // Hover.
  e.setHover('fast.two');
  const hovered = frameHash(e.relayout(1280, 800));
  assert.notEqual(hovered, baseHash, 'a hover reused the stale frame');
  assert.equal(hovered, fresh(theme, (f) => f.setHover('fast.two')),
    'the hovered frame diverged from a fresh engine');
  e.setHover(null);

  // Scroll.
  e.setScroll(400);
  const scrolled = frameHash(e.relayout(1280, 800));
  assert.notEqual(scrolled, baseHash, 'a scroll reused the stale frame');
  assert.equal(scrolled, fresh(theme, (f) => f.setScroll(400)),
    'the scrolled frame diverged from a fresh engine');
  e.setScroll(0);
  assert.equal(frameHash(e.relayout(1280, 800)), baseHash, 'scrolling back did not restore the frame');

  // Text.
  e.setText('fast.field', 'edited');
  const edited = frameHash(e.relayout(1280, 800));
  assert.notEqual(edited, baseHash, 'a text edit reused the stale frame');
  assert.equal(edited, fresh(theme, (f) => f.setText('fast.field', 'edited')),
    'the edited frame diverged from a fresh engine');

  // Theme.
  e.setTheme(JSON.parse(JSON.stringify(darkTheme())));
  const themed = frameHash(e.relayout(1280, 800));
  assert.notEqual(themed, baseHash, 'a theme swap reused the stale frame');
  assert.notEqual(themed, edited, 'a theme swap reused the light frame');
  assert.equal(themed, fresh(darkTheme(), (f) => f.setText('fast.field', 'edited')),
    'the themed frame diverged from a fresh engine');
});

// ----------------------------------------------------------------- animation
/** A controlled clock: the engine never reads the wall clock in these tests. */
const fakeClock = (): { now: number; clock: () => number } => {
  const clock = { now: 0, clock: (): number => clock.now };
  return clock;
};

const animTree = () => ({
  kind: W.Scaffold,
  props: { action: 'anim.root' },
  children: [
    { kind: W.Card, props: { action: 'anim.card', radius: 4, color: 0xff2b1c22 }, children: [
      { kind: W.Text, props: { action: 'anim.title', text: 'title' } },
      { kind: W.Button, props: { action: 'anim.button', text: 'go' } },
    ] },
    { kind: W.Text, props: { action: 'anim.footer', text: 'footer' } },
  ],
});

const animEngine = (clock: { clock: () => number }) => {
  const e = roseBrowserEngine({
    tree: animTree() as never,
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
    now: clock.clock,
  });
  e.init();
  return e;
};

/** Every op's alpha, in display-list order. */
const opAlphas = (bytes: Uint8Array): number[] =>
  Array.from(decodeDisplayList(bytes).color, (c) => (c >>> 24) & 0xff);



const opRectX = (bytes: Uint8Array, opIndex: number): number =>
  decodeDisplayList(bytes).rect[opIndex * 4]!;

const textOpIndex = (bytes: Uint8Array, label: string): number => {
  const dl = decodeDisplayList(bytes);
  for (let i = 0; i < dl.count; i++) {
    if (dl.op[i] === OP.Text && dl.strings[dl.text[i]!] === label) return i;
  }
  return -1;
};

ok('a fake clock interpolates opacity exactly (from, half, to, delayed)', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const baseBytes = Buffer.from(e.relayout(800, 600));
  const card = e.nodeIndex('anim.card');
  assert.ok(card >= 0, 'probe: no card node');
  const cardAlpha = (bytes: Uint8Array): number => {
    const dl = decodeDisplayList(bytes);
    let alpha = -1;
    for (let i = 0; i < dl.count; i++) if (dl.node[i] === card) alpha = (dl.color[i]! >>> 24) & 0xff;
    return alpha;
  };
  const staticAlphas = Array.from(decodeDisplayList(baseBytes).color, (c) => c.toString(16));
  assert.equal(cardAlpha(baseBytes), 255, `probe: the static card is not opaque (${staticAlphas.join(',')})`);
  e.animate({ target: 'anim.card', property: 'opacity', from: 1, to: 0, duration: 100 });
  // The queue itself changes nothing on screen: with no clock movement the
  // cached static frame is still exact.
  assert.equal(Buffer.compare(Buffer.from(e.relayout(800, 600)), baseBytes), 0,
    'queueing an animation repainted an unchanged frame');
  assert.equal(e.animationTime, 0);
  const zero = e.frameAt(0);
  assert.equal(cardAlpha(zero), 255, 'opacity at t=0 is not `from`');
  clock.now = 50;
  const midFrame = e.frameAt();
  assert.equal(e.animationTime, 50, 'the injected clock did not advance the engine');
  assert.equal(cardAlpha(midFrame), 128, 'linear half-way opacity is not 0.5');
  assert.ok(e.animating, 'a half-done animation stopped asking for frames');
  clock.now = 99;
  assert.equal(cardAlpha(e.frameAt()), 3, 'the tween is not live just before its end');
  // The instant before the end still asks for a frame …
  assert.ok(e.animating, 'the tween stopped one frame early');
  clock.now = 100;
  // Exactly at the end it paints `to` and lands: nothing is left to animate.
  assert.equal(cardAlpha(e.frameAt()), 0, 'opacity at t=duration is not `to`');
  assert.ok(!e.animating, 'a landed animation still requests frames');

  // Delay: nothing moves before the delay ends, then the tween runs.
  const d = animEngine(clock);
  d.relayout(800, 600);
  const dCard = d.nodeIndex('anim.card');
  const dAlpha = (bytes: Uint8Array): number => {
    const dl = decodeDisplayList(bytes);
    let alpha = -1;
    for (let i = 0; i < dl.count; i++) if (dl.node[i] === dCard) alpha = (dl.color[i]! >>> 24) & 0xff;
    return alpha;
  };
  clock.now = 0;
  d.animate({ target: 'anim.card', property: 'opacity', from: 1, to: 0, duration: 100, delay: 50 });
  assert.equal(dAlpha(d.frameAt(25)), 255, 'a delayed animation painted early');
  assert.equal(dAlpha(d.frameAt(50)), 255, 'the delay end is not the tween start');
  assert.equal(dAlpha(d.frameAt(100)), 128, 'the tween did not start at the delay end');
  assert.equal(dAlpha(d.frameAt(150)), 0, 'the delayed tween did not land');
});

ok('easing curves hit both exact endpoints', () => {
  const names = ['linear', 'ease-in', 'ease-out', 'ease-in-out'] as const;
  const samples: Record<string, number[]> = {};
  for (const name of names) {
    assert.equal(ease(name, 0), 0, `${name}(0) is not 0`);
    assert.equal(ease(name, 1), 1, `${name}(1) is not 1`);
    // Out-of-range clocks clamp to the endpoints.
    assert.equal(ease(name, -2), 0, `${name} clamped a negative clock`);
    assert.equal(ease(name, 7), 1, `${name} clamped a large clock`);
    const mid = ease(name, 0.5);
    assert.ok(mid > 0 && mid < 1, `${name}(0.5) left 0..1`);
    samples[name] = [0.125, 0.25, 0.75, 0.875].map((t) => ease(name, t));
  }
  // Monotone curves in the same order.
  for (const name of names) {
    const s = samples[name]!;
    for (let i = 1; i < s.length; i++) assert.ok(s[i]! > s[i - 1]!, `${name} is not monotone`);
  }
  // Shape: ease-in starts slow, ease-out starts fast, ease-in-out is symmetric.
  assert.ok(ease('ease-in', 0.25) < ease('linear', 0.25), 'ease-in does not start slowly');
  assert.ok(ease('ease-out', 0.25) > ease('linear', 0.25), 'ease-out does not start quickly');
  for (const t of [0.1, 0.25, 0.4]) {
    assert.ok(Math.abs(ease('ease-in-out', t) + ease('ease-in-out', 1 - t) - 1) < 1e-12,
      'ease-in-out is not symmetric');
  }
});

ok('a finished animation encodes the byte-identical static frame', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const staticFrame = e.relayout(800, 600);
  const staticBytes = Buffer.from(staticFrame);
  const authoredX = opRectX(staticFrame, textOpIndex(staticFrame, 'title'));
  const target = { target: 'anim.title', property: 'x', from: 0, to: 24, duration: 100 };
  clock.now = 0;
  e.animate(target);
  clock.now = 50;
  const mid = e.frameAt();
  const midX = opRectX(mid, textOpIndex(mid, 'title'));
  assert.ok(Math.abs(midX - (authoredX + 12)) < 0.01, `translation mid-point is ${midX}`);
  assert.equal(decodeDisplayList(mid).count, decodeDisplayList(staticFrame).count,
    'an animated frame changed the op count');
  clock.now = 100;
  e.frameAt();
  assert.ok(!e.animating, 'the tween still runs at its final instant');
  clock.now = 1000;
  e.frameAt();
  // The settled frame is the static frame with the property at its target:
  // same ops, same colors, every box translated by exactly `to`.
  const settled = decodeDisplayList(e.frameAt());
  const still = decodeDisplayList(staticFrame);
  assert.equal(settled.count, still.count, 'the settled frame changed the op count');
  assert.deepEqual(Array.from(settled.op), Array.from(still.op), 'the settled frame changed its ops');
  assert.deepEqual(Array.from(settled.color), Array.from(still.color), 'the settled frame changed its colors');
  assert.deepEqual(Array.from(settled.strings), Array.from(still.strings), 'the settled frame changed its strings');
  const titleNode = e.nodeIndex('anim.title');
  let shifted = 0;
  for (let i = 0; i < settled.count; i++) {
    if (settled.node[i] !== titleNode) {
      assert.equal(settled.rect[i * 4], still.rect[i * 4], `op ${i} of another node moved`);
      continue;
    }
    shifted++;
    assert.ok(Math.abs(settled.rect[i * 4]! - (still.rect[i * 4]! + 24)) < 0.01,
      `op ${i} of the title is not 24px right of the static frame`);
  }
  assert.ok(shifted > 0, 'probe: the title painted nothing');
  // An idle engine is back on the cache: a later instant returns those bytes.
  assert.equal(Buffer.compare(Buffer.from(e.frameAt(2000)), Buffer.from(e.frameAt(3000))), 0,
    'an idle frameAt changed the frame');
  assert.equal(e.frameAt(3000), e.frameAt(4000), 'idle frameAt re-encoded instead of reusing');
});

ok('multiple concurrent animations stay independent', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const decodeStatic = e.relayout(800, 600);
  /** The last alpha painted by the node with this action id. */
  const alphaOf = (bytes: Uint8Array, action: string): number => {
    const dl = decodeDisplayList(bytes);
    const node = e.nodeIndex(action);
    let alpha = -1;
    for (let i = 0; i < dl.count; i++) if (dl.node[i] === node) alpha = (dl.color[i]! >>> 24) & 0xff;
    return alpha;
  };
  e.animate({ target: 'anim.button', property: 'opacity', from: 1, to: 0, duration: 100 });
  e.animate({ target: 'anim.footer', property: 'y', from: 0, to: -40, duration: 200, easing: 'ease-in-out' });
  assert.ok(e.animating, 'two queued animations are not live');
  clock.now = 50;
  const mid = e.frameAt();
  assert.equal(alphaOf(mid, 'anim.button'), 128,
    'the opacity tween did not reach 0.5 while another runs');
  const footerOp = textOpIndex(mid, 'footer');
  const staticFooter = textOpIndex(decodeStatic, 'footer');
  assert.ok(footerOp >= 0 && staticFooter >= 0, 'probe: the footer painted nothing');
  const midRect = decodeDisplayList(mid);
  const staticRect = decodeDisplayList(decodeStatic);
  const moved = midRect.rect[footerOp * 4 + 1]! - staticRect.rect[staticFooter * 4 + 1]!;
  const expected = -40 * ease('ease-in-out', 0.25);
  assert.ok(Math.abs(moved - expected) < 0.01, `the second tween moved ${moved}, expected ${expected}`);
  clock.now = 100;
  e.frameAt();
  assert.ok(e.animating, 'the shorter animation ended the whole timeline');
  clock.now = 199;
  e.frameAt();
  assert.ok(e.animating, 'the longer tween ended too early');
  clock.now = 200;
  e.frameAt();
  assert.ok(!e.animating, 'the timeline never emptied');
  const landed = e.frameAt();
  assert.equal(alphaOf(landed, 'anim.button'), 0, 'the landed opacity was lost');
  const footerEnd = textOpIndex(landed, 'footer');
  const landedRect = decodeDisplayList(landed);
  assert.ok(Math.abs(landedRect.rect[footerEnd * 4 + 1]! - (staticRect.rect[staticFooter * 4 + 1]! - 40)) < 0.01,
    'the second tween did not land on its target');
});

ok('replacing a live tween continues from the value on screen', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  e.relayout(800, 600);
  const card = e.nodeIndex('anim.card');
  /** The alpha the card's fill carries (the last op of that node). */
  const alpha = (bytes: Uint8Array): number => {
    const dl = decodeDisplayList(bytes);
    let a = -1;
    for (let i = 0; i < dl.count; i++) if (dl.node[i] === card) a = (dl.color[i]! >>> 24) & 0xff;
    return a;
  };
  clock.now = 0;
  e.animate({ target: 'anim.card', property: 'opacity', from: 1, to: 0, duration: 100, id: 'fade' });
  clock.now = 50;
  assert.equal(alpha(e.frameAt()), 128);
  // Replace at t=50 from the current 0.5 to full, with no explicit `from`.
  e.animate({ target: 'anim.card', property: 'opacity', to: 1, duration: 50, id: 'fade' });
  clock.now = 75;
  // Half-way from the painted 0.5 to 1 is 0.75, within one 8-bit step.
  assert.ok(Math.abs(alpha(e.frameAt()) - 191.25) <= 1, 'a replacement snapped instead of continuing');
  clock.now = 100;
  assert.equal(alpha(e.frameAt()), 255, 'the replacement did not land');
  // A new id on the same node+property takes over the old track as well.
  clock.now = 100;
  e.animate({ target: 'anim.card', property: 'opacity', from: 1, to: 0, duration: 100, id: 'old' });
  clock.now = 150;
  assert.equal(alpha(e.frameAt()), 128);
  clock.now = 150;
  e.animate({ target: 'anim.card', property: 'opacity', from: 0.5, to: 0.25, duration: 100, id: 'new' });
  clock.now = 200;
  assert.equal(alpha(e.frameAt()), Math.round(0.375 * 255));
});

ok('cancelling an animation restores the authored frame', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const base = Buffer.from(e.relayout(800, 600));
  clock.now = 0;
  const handle = e.animate({ target: 'anim.card', property: 'radius', from: 0, to: 24, duration: 100 });
  clock.now = 40;
  const mid = decodeDisplayList(e.frameAt());
  assert.equal(mid.count, decodeDisplayList(base).count, 'probe: the tween changed the op count');
  handle.cancel();
  assert.ok(!e.animating, 'cancel left the timeline running');
  const restored = decodeDisplayList(e.frameAt());
  assert.deepEqual(Array.from(restored.color), Array.from(decodeDisplayList(base).color),
    'a cancelled animation did not restore the authored frame');
  // Cancelling a cancelled handle is harmless, and cancel-all covers the rest.
  handle.cancel();
  clock.now = 0;
  e.animate({ target: 'anim.card', property: 'opacity', from: 1, to: 0, duration: 100 });
  e.animate({ target: 'anim.title', property: 'x', from: 0, to: 10, duration: 100 });
  clock.now = 20;
  e.frameAt();
  e.cancelAnimation();
  assert.ok(!e.animating, 'cancelAnimation() left tracks behind');
  assert.equal(Buffer.compare(Buffer.from(e.frameAt()), base), 0,
    'cancel-all did not restore the authored frame');
  // An unknown id or target is reported, never silently ignored.
  assert.throws(() => e.animate({ target: 'missing', property: 'opacity', to: 0, duration: 10 }));
  assert.throws(() => e.animate({ target: 'anim.card', property: 'width', to: 0, duration: 10 } as never));
  assert.throws(() => e.animate({ target: 'anim.card', property: 'opacity', to: 0, duration: -1 }));
});

ok('a looping animation wraps and never lands', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const base = Buffer.from(e.relayout(800, 600));
  clock.now = 0;
  e.animate({ target: 'anim.card', property: 'opacity', from: 0, to: 1, duration: 100, loop: true });
  const cardNode = e.nodeIndex('anim.card');
  const cardAlpha = (bytes: Uint8Array): number => {
    const dl = decodeDisplayList(bytes);
    let alpha = -1;
    for (let i = 0; i < dl.count; i++) if (dl.node[i] === cardNode) alpha = (dl.color[i]! >>> 24) & 0xff;
    return alpha;
  };
  const samples = [0, 50, 100, 150, 250, 225, 125].map((t) => {
    clock.now = t;
    return cardAlpha(e.frameAt());
  });
  // phase = (t % 100) / 100: 0, .5, 0, .5, .5, .25, .25
  assert.deepEqual(samples, [0, 128, 0, 128, 128, 64, 64],
    `unexpected loop samples ${samples.join(',')}`);
  assert.ok(e.animating, 'a looping animation ended');
  e.cancelAnimation();
  assert.ok(!e.animating, 'cancelling the loop left it running');
  clock.now = 5000;
  assert.equal(Buffer.compare(Buffer.from(e.frameAt()), base), 0,
    'a cancelled loop did not restore the authored frame');
});

ok('a numeric style property (radius, color alpha) interpolates', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const base = decodeDisplayList(e.relayout(800, 600));
  const cardNode = e.nodeIndex('anim.card');
  /** The fill op of the card and its painted corner radius. */
  const fillRadius = (dl: RoseDisplayList): number => {
    for (let i = 0; i < dl.count; i++) {
      if (dl.node[i] !== cardNode) continue;
      if (dl.op[i] !== OP.RoundedRect && dl.op[i] !== OP.Rect) continue;
      return dl.param0[i]!;
    }
    return Number.NaN;
  };
  const authoredRadius = fillRadius(base);
  assert.ok(Number.isFinite(authoredRadius) && authoredRadius > 0, 'probe: the card has no radius');
  // The authored radius sits on the painter's cap (half the shorter side), so
  // only a radius SMALLER than it shows the tween's own value uncapped.
  const shrunk = Math.max(0, Math.floor(authoredRadius / 2));
  clock.now = 0;
  e.animate({ target: 'anim.card', property: 'radius', from: authoredRadius, to: shrunk, duration: 100 });
  const radiusAt = (t: number): number => {
    clock.now = t;
    return fillRadius(decodeDisplayList(e.frameAt()));
  };
  const start = radiusAt(0);
  const midRadius = radiusAt(50);
  const endRadius = radiusAt(100);
  assert.equal(start, authoredRadius, 'the radius tween did not start at `from`');
  const wanted = (authoredRadius + shrunk) / 2;
  assert.ok(Math.abs(midRadius - wanted) < 0.01,
    `radius did not interpolate (${midRadius}, wanted ${wanted})`);
  assert.ok(Math.abs(endRadius - shrunk) < 0.01, 'the radius tween did not land on `to`');
  // The painted radius never exceeds half the shorter side of its box.
  e.cancelAnimation();

  clock.now = 0;
  e.animate({ target: 'anim.card', property: 'colorAlpha', from: 0, to: 1, duration: 100 });
  clock.now = 50;
  const faded = decodeDisplayList(e.frameAt());
  // The card's fill is its RoundedRect op; its ops run from darker state tints
  // to the fill, so read the fill itself.
  let cardAlpha: number | undefined;
  for (let i = 0; i < faded.count; i++) {
    if (faded.node[i] === e.nodeIndex('anim.card') && faded.op[i] === OP.RoundedRect) cardAlpha = faded.color[i];
  }
  assert.ok(cardAlpha !== undefined, 'probe: the card lost its color');
  assert.equal((cardAlpha >>> 24) & 0xff, 128, 'color alpha did not interpolate');
  assert.equal(cardAlpha & 0x00ffffff, 0x2b1c22, 'color alpha changed the RGB bytes');
});

ok('animating never changes the wire format', () => {
  const clock = fakeClock();
  const e = animEngine(clock);
  const base = decodeDisplayList(e.relayout(800, 600));
  clock.now = 0;
  e.animate({ target: 'anim.footer', property: 'x', from: 0, to: 12, duration: 100 });
  clock.now = 50;
  const dl = decodeDisplayList(e.frameAt());
  assert.equal(dl.count, base.count, 'an animated frame changed the op count');
  assert.equal(dl.strings.length, base.strings.length, 'an animated frame changed the string table');
  // The frame header reserves no animation bits: the bytes stay ROSE FRAME v1.
  const header = Buffer.from(e.frameAt());
  assert.equal(header.readUInt32LE(0), ROSE_MAGIC);
  assert.equal(header.readUInt16LE(4), ROSE_WIRE_VERSION);
  assert.equal(header.readUInt16LE(6) & ~3, 0, 'the header grew animation flags');
  assert.equal(header.readUInt32LE(24), 0);
  assert.equal(header.readUInt32LE(28), 0);
});

ok('animation frames keep the op count steady (benchmark)', () => {
  const iterations = 60;
  const e = animEngine({ clock: () => 0 });
  const staticFrame = e.relayout(1280, 800);
  const staticOps = e.opCount;
  const card = e.nodeIndex('anim.card');
  const started = process.hrtime.bigint();
  let maxOps = 0;
  let minBytes = Number.POSITIVE_INFINITY;
  let maxBytes = 0;
  for (let i = 0; i < iterations; i++) {
    if (i % 3 === 0) e.animate({ target: card, property: 'x', from: 0, to: 40, duration: 1000 });
    if (i % 5 === 0) e.animate({ target: 'anim.footer', property: 'opacity', from: 1, to: 0.2, duration: 1000 });
    if (i % 7 === 0) e.animate({ target: 'anim.title', property: 'radius', from: 0, to: 12, duration: 1000 });
    const bytes = e.frameAt(i * (1000 / 60));
    maxOps = Math.max(maxOps, e.opCount);
    minBytes = Math.min(minBytes, bytes.length);
    maxBytes = Math.max(maxBytes, bytes.length);
  }
  const msPerFrame = Number(process.hrtime.bigint() - started) / 1e6 / iterations;
  assert.equal(maxOps, staticOps, 'an animated frame emitted more ops than the static frame');
  assert.ok(staticFrame.length > 0, 'probe: the static frame is empty');
  assert.ok(minBytes > 0 && maxBytes >= minBytes, 'animated frames encoded empty');
  assert.ok(msPerFrame < 1000, `animated frames are far too slow (${msPerFrame} ms)`);
  console.log(`    ${iterations} animated frames, ${msPerFrame.toFixed(3)} ms/frame, `
    + `${maxOps} ops (static ${staticOps}), ${minBytes}..${maxBytes} bytes`);
});

ok('typed input survives a structural breakpoint swap', () => {
  const inputTree = (text: string) => roseColumn({ key: 'root', dir: 'column' },
    roseInput({ key: 'name', action: 'name', text, font: 'body' }));
  const e = roseBrowserEngine({
    trees: [
      { minWidth: 390, tree: JSON.parse(JSON.stringify(inputTree('authored'))) },
      { minWidth: 768, tree: JSON.parse(JSON.stringify(inputTree('authored'))) },
    ],
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(390, 800);
  e.setText('name', 'typed value');
  e.relayout(390, 800);
  assert.equal(e.nodeText('name'), 'typed value');
  e.relayout(768, 800);
  assert.equal(e.nodeText('name'), 'typed value', 'breakpoint swap lost typed input');
});

ok('repeated init keeps breakpoint measurer alive', () => {
  const tree = JSON.parse(JSON.stringify(roseColumn({ key: 'root', dir: 'column' },
    roseText({ key: 't', text: 'hello', font: 'body' }))));
  const e = roseBrowserEngine({
    trees: [{ minWidth: 0, tree }],
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  const first = Buffer.from(e.relayout(390, 800)).toString('base64');
  e.init();
  const second = Buffer.from(e.relayout(390, 800)).toString('base64');
  assert.equal(second, first, 'second init lost the measurer or changed the frame');
});

ok('pending input survives a theme swap', () => {
  const tree = roseColumn({ key: 'root', dir: 'column' },
    roseInput({ key: 'name', action: 'name', text: 'authored', font: 'body' }));
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(tree)),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(390, 800);
  e.setText('name', 'typed value');
  e.setTheme(JSON.parse(JSON.stringify(darkTheme())));
  e.relayout(390, 800);
  assert.equal(e.nodeText('name'), 'typed value', 'theme swap cleared pending input');
});

ok('structural swaps clear transient highlights but keep user data', () => {
  const tree = (w: number): ReturnType<typeof roseColumn> => roseColumn({ key: 'root', dir: 'column' },
    roseButton({ key: 'b', action: 'swap.keep', text: 'keep', width: w, height: 36 }),
    roseInput({ key: 'i', action: 'swap.name', text: 'authored', width: w, height: 36 }),
    roseSwitch({ key: 's', action: 'swap.sw', active: true, width: w }),
  );
  const e = roseBrowserEngine({
    trees: [
      { minWidth: 0, tree: tree(180) },
      { minWidth: 900, tree: tree(360) },
    ],
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(1000, 800);

  // A pinned hover is momentary: the rebuilt scene may reuse the action id on
  // another control, so a theme swap must drop it.
  e.setHover('swap.keep');
  assert.equal(e.hoveredAction, 'swap.keep');
  e.setTheme(JSON.parse(JSON.stringify(darkTheme())));
  assert.equal(e.hoveredAction, null, 'theme swap kept the hover action');
  e.relayout(1000, 800);
  assert.equal(e.hoveredAction, null, 'relayout restored the stale hover');

  // A pointer position is dropped too: resolvePointer runs at the end of every
  // relayout and would otherwise re-hover whatever now sits under the point.
  const rect = e.nodeRect('swap.keep');
  assert.ok(rect, 'probe: button not laid out');
  e.setPointer(rect.x + 2, rect.y + 2);
  assert.equal(e.hoveredAction, 'swap.keep', 'probe: pointer did not resolve');
  e.setTheme(JSON.parse(JSON.stringify(theme)));
  assert.equal(e.hoveredAction, null, 'theme swap kept the resolved hover');
  e.relayout(1000, 800);
  assert.equal(e.hoveredAction, null, 'relayout re-resolved a stale pointer');

  // Focus and hover on the wide tree are dropped when the breakpoint swaps the
  // tree, while the user's input and switch values are replayed.
  e.setFocus('swap.keep');
  e.setHover('swap.keep');
  e.setText('swap.name', 'typed');
  e.relayout(1000, 800);
  assert.equal(e.toggle('swap.sw'), 0, 'probe: the authored switch was not on');
  e.relayout(1000, 800);
  assert.equal(e.focusedAction, 'swap.keep');
  assert.equal(e.hoveredAction, 'swap.keep');

  e.relayout(400, 800);
  assert.equal(e.focusedAction, null, 'breakpoint swap kept the focus action');
  assert.equal(e.hoveredAction, null, 'breakpoint swap kept the hover action');
  assert.equal(e.nodeText('swap.name'), 'typed', 'breakpoint swap lost typed input');
  assert.equal(e.toggle('swap.sw'), 1, 'breakpoint swap lost the switch value');
});

ok('theme swap re-resolves the canvas text measurer', () => {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  g.document = {
    createElement: () => ({
      getContext: () => ({
        set font(v: string) { this.fontValue = v; },
        measureText(s: string) {
          return { width: String(s).length * (String((this as { fontValue?: string }).fontValue).includes('Wide') ? 10 : 2) };
        },
      }),
    }),
  };
  try {
    const tree = JSON.parse(JSON.stringify(roseColumn({ key: 'root', dir: 'column' },
      roseText({ key: 't', text: 'Hello', font: 'body' }))));
    const base = JSON.parse(JSON.stringify(theme));
    const wide = { ...base, fontFamily: 'FamilyWide' };
    const narrow = { ...base, fontFamily: 'FamilyNarrow' };
    const e = roseBrowserEngine({ tree: JSON.parse(JSON.stringify(tree)), theme: wide });
    e.init();
    e.relayout(300, 200);
    e.setTheme(narrow);
    const swapped = Buffer.from(e.relayout(300, 200)).toString('base64');
    const fresh = roseBrowserEngine({ tree, theme: narrow });
    fresh.init();
    assert.equal(swapped, Buffer.from(fresh.relayout(300, 200)).toString('base64'),
      'theme swap measured text with the old font family');
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

ok('the canvas measurer caches by font, size, weight and text', () => {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  let calls = 0;
  const ctx = {
    font: '',
    measureText(s: string) {
      calls++;
      // Width depends on the font string so a stale cache entry would be visible.
      const size = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 0);
      const weight = Number(/^(\d+)/.exec(this.font)?.[1] ?? 400);
      return { width: String(s).length * size * (weight / 400) };
    },
  };
  g.document = { createElement: () => ({ getContext: () => ctx }) };
  try {
    const measure = roseCanvasMeasurer('CacheFamily');
    assert.ok(measure, 'probe: no canvas measurer');
    const first = measure('Hello', 16, 400);
    const afterFirst = calls;
    assert.ok(afterFirst > 0, 'probe: the measurer never asked the canvas');
    // Same input: served from the cache, the canvas is not asked again.
    assert.deepEqual(measure('Hello', 16, 400), first);
    assert.equal(calls, afterFirst, 'a repeated measurement missed the cache');
    // A different size, weight or text is a different key: no cross-talk.
    const bigger = measure('Hello', 24, 400);
    assert.notEqual(bigger.width, first.width, 'a larger font size reused the cached width');
    assert.notEqual(bigger.height, first.height, 'a larger font size reused the cached height');
    const bold = measure('Hello', 16, 700);
    assert.notEqual(bold.width, first.width, 'a heavier weight reused the cached width');
    const other = measure('World!', 16, 400);
    assert.notEqual(other.width, first.width, 'different text reused the cached width');
    assert.equal(measure('Hello', 16, 400), first, 'the original entry was overwritten');
    // Multiline height is cached too, and distinct from the single line.
    const multi = measure('a\nb', 16, 400);
    assert.equal(multi.height, first.height * 2);
    assert.equal(measure('a\nb', 16, 400).height, multi.height);
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

ok('the canvas measurer cache is bounded and evicts the oldest entry', () => {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  let calls = 0;
  const ctx = {
    font: '',
    measureText(s: string) { calls++; return { width: String(s).length }; },
  };
  g.document = { createElement: () => ({ getContext: () => ctx }) };
  try {
    const measure = roseCanvasMeasurer('BoundedFamily');
    assert.ok(measure, 'probe: no canvas measurer');
    // Fill the cache to its 4096-entry cap with distinct keys.
    const CAP = 4096;
    for (let i = 0; i < CAP; i++) measure(`t${i}`, 16, 400);
    assert.equal(calls, CAP);
    // One more entry evicts the oldest (t0).
    measure('t4096', 16, 400);
    // The second-oldest entry is still cached: eviction is oldest-first, not a flush.
    calls = 0;
    measure('t1', 16, 400);
    assert.equal(calls, 0, 'a cached entry was dropped by the eviction');
    // The evicted entry is recomputed, and the cache stays at the cap.
    calls = 0;
    measure('t0', 16, 400);
    assert.equal(calls, 1, 'the oldest entry was not evicted at the cap');
    // A hit does not grow the cache: the next insert still evicts exactly one.
    for (let i = 0; i < 10; i++) measure('t0', 16, 400);
    calls = 0;
    measure('t4', 16, 400);
    assert.equal(calls, 0, 'a live entry was evicted while the cache was at its cap');
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

ok('the host measurer overrides the built-in fallback', () => {
  // A JSC host (the mac shell) has no canvas: it injects ROSE_MEASURE. Auto-sized text (no
  // authored width/height) sizes from the measurer …
  const g = globalThis as Record<string, unknown>;
  const tall = (text: string, fontSize: number, fontWeight: number) => {
    const base = measureText(text, fontSize, fontWeight);
    return { width: base.width, height: base.height * 4 };
  };
  g.ROSE_MEASURE = tall;
  const root = roseColumn({ key: 'r', dir: 'column' },
    roseText({ key: 't', text: 'auto sized', font: 'body' }));
  const e = roseBrowserEngine({
    trees: [{ minWidth: 390, tree: root }],
    theme: JSON.parse(JSON.stringify(theme)),
    density: 1,
  });
  e.init();
  e.relayout(393, 40);
  const withHost = e.contentHeight;
  delete g.ROSE_MEASURE;
  const e2 = roseBrowserEngine({
    trees: [{ minWidth: 390, tree: root }],
    theme: JSON.parse(JSON.stringify(theme)),
    density: 1,
  });
  e2.init();
  e2.relayout(393, 40);
  assert.ok(withHost > e2.contentHeight,
    'host measurer must change the layout (with=' + withHost + ' without=' + e2.contentHeight + ')');
});


ok('scrolled frames decode with a valid string table', () => {
  // The Android shell froze at the top because scrolled frames silently failed
  // RoseTackFrame.decode.
  const e = roseBrowserEngine({
    tree: JSON.parse(JSON.stringify(showcaseScene(theme, 540))),
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(540, 1069);
  e.setScroll(858);
  const frame = e.relayout(540, 1069);
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const HEADER = 32, OP = 40;
  assert.equal(dv.getInt32(0, true), 0x524f5345, 'magic');
  const opCount = dv.getUint32(16, true);
  const strCount = dv.getUint32(20, true);
  assert.ok(HEADER + opCount * OP <= frame.length, 'op table in bounds');
  let p = HEADER + opCount * OP;
  let decoded = 0;
  for (let s2 = 0; s2 < strCount; s2++) {
    if (p + 4 > frame.length) throw new Error('truncated string length');
    const len = dv.getInt32(p, true);
    p += 4;
    if (len < 0 || len > frame.length - p) throw new Error('truncated string');
    new TextDecoder().decode(frame.subarray(p, p + len));
    p += len;
    decoded++;
  }
  assert.equal(decoded, strCount, 'string table parses');
});

ok('a shorter breakpoint reclamps the scroll and repaints', () => {
  const shortTree = () => roseColumn({ key: 'root', dir: 'column' },
    roseText({ key: 'label', text: 'short', font: 'body' }));
  const tallTree = () => roseColumn({ key: 'root', dir: 'column' },
    roseText({ key: 'label', text: 'short', font: 'body' }),
    roseSpacer({ key: 'gap', height: 1200 }));
  const e = roseBrowserEngine({
    trees: [
      { minWidth: 0, tree: JSON.parse(JSON.stringify(shortTree())) },
      { minWidth: 600, tree: JSON.parse(JSON.stringify(tallTree())) },
    ],
    theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText,
  });
  e.init();
  e.relayout(800, 400);
  e.setScroll(1000);
  e.relayout(800, 400);
  assert.ok(e.currentScrollY > 0, 'tall tree never scrolled');
  e.relayout(300, 400);
  assert.equal(e.currentScrollY, 0, 'short tree kept a stale scroll offset');
  assert.ok(e.opCount > 0, 'reclamped frame is blank');
});

ok('native build reports a real web artifact and skips absent SDKs', () => {  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'roseui-build-'));
  try {
    const webDir = path.join(out, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(webDir, 'frame.bin.embed.js'), 'export const ROSE_FRAME_B64="";');
    const web = buildTarget('web', out, 'RoseTack');
    assert.equal(web.status, 'built');
    assert.ok(web.artifact.endsWith('index.html'));
    const missing = buildTarget('ios', out, 'RoseTack');
    assert.equal(missing.status, 'skipped');
    const desktop = emitShell('desktop', shellOpts);
  const desktopSrc = Object.values(desktop.files).join('\n');
  assert.ok(desktopSrc.includes('WebViewBuilder::new()'), 'desktop shell uses the old wry builder API');
  assert.ok(desktopSrc.includes('.with_url(url.as_str()).build(&window)'), 'desktop shell must attach wry to the window');

  const noTree = buildTarget('linux', path.join(out, 'none'), 'RoseTack');
    assert.equal(noTree.status, 'skipped');
    // A wrapper is the normal local Android toolchain. On Windows the
    // extensionless Unix script cannot be spawned, so gradlew.bat must win.
    const androidDir = path.join(out, 'android');
    const marker = path.join(androidDir, 'built.marker');
    fs.mkdirSync(androidDir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(androidDir, 'gradlew.bat'), '@echo off\r\necho built > "%~dp0built.marker"\r\n');
    } else {
      fs.writeFileSync(path.join(androidDir, 'gradlew'), '#!/bin/sh\necho built > "$(dirname "$0")/built.marker"\n');
      fs.chmodSync(path.join(androidDir, 'gradlew'), 0o755);
    }
    const android = buildTarget('android', out, 'RoseTack');
    assert.equal(android.status, 'built', `the local gradle wrapper builds (${android.detail})`);
    assert.ok(fs.existsSync(marker), 'the gradle wrapper actually ran');
  } finally {
    cleanupTmp(out, 'roseui-build');
  }
});

// ------------------------------------------------------------------ benchmark
ok('benchmark measures a real pipeline and reports a repaint saving', () => {
  const b = benchFrame(scene, theme, viewport, 12);
  assert.equal(b.iterations, 12);
  assert.ok(b.framesPerSecond > 0 && Number.isFinite(b.msPerFrame));
  assert.ok(b.nodes > 40 && b.ops > 40 && b.bytes > 1000);
  assert.ok(b.fullRepaintNodes >= b.repaintNodes);
  assert.ok(b.savedPercent >= 0 && b.savedPercent <= 100);
  console.log(`    ${b.framesPerSecond} frames/s, ${b.msPerFrame} ms/frame, ${b.nodes} nodes, ${b.ops} ops, ${b.bytes} bytes, ${b.savedPercent}% repaint saved`);
});

// ---------------------------------------------------------- list windowing
ok('windowed long lists emit one screen of ops and keep index semantics', () => {
  const itemExtent = 50;
  const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => roseListItem(
    { key: `row${i}`, action: `row${i}` },
    roseText({ text: `Row ${i}`, font: 'body' }),
  ));
  const longList = (n: number) => roseScaffold({}, roseList(
    { key: 'list', height: 800, width: 400, itemExtent, overscan: 2 }, ...rowsOf(n),
  ) as never);
  const vp: RoseViewport = { width: 400, height: 800, density: 1 };

  const scene = buildScene(longList(10000), theme);
  const listIdx = 1;
  assert.equal(scene.style[listIdx]!.itemExtent, itemExtent);

  // Ten thousand rows produce layout+ops for roughly one screen (+overscan),
  // not ten thousand rows. The total content height still spans every row.
  const top = layoutScene(scene, vp, measureText);
  assert.equal(top.contentH[listIdx], 10000 * itemExtent);
  const paintedTop = paintScene(scene, top, theme);
  assert.ok(paintedTop.count < 120, `top frame emitted ${paintedTop.count} ops`);

  // A mid-list scroll shows the correct rows and the same op budget.
  const scrollY = 400;
  const mid = layoutScene(scene, { ...vp, scrollY }, measureText);
  assert.equal(mid.contentH[listIdx], 10000 * itemExtent);
  const firstNode = scene.firstChild[listIdx]!;
  // Find the first row fully inside the viewport after the scroll. The window
  // starts one row earlier (overscan), so assert the visible row is the one
  // whose fixed-offset box actually landed on screen.
  let row = firstNode;
  let ordinal = 0;
  let firstVisible = -1;
  let visibleRow = -1;
  while (row !== -1 && ordinal < 200) {
    if (mid.visible[row] !== 0 && mid.box[row * 4 + 1]! >= 0) {
      firstVisible = ordinal;
      visibleRow = row;
      break;
    }
    ordinal++;
    row = scene.nextSibling[row];
  }
  assert.ok(firstVisible > 0 && visibleRow > 0, `no rows visible after scroll (scrollY=${scrollY})`);
  assert.ok(mid.box[visibleRow * 4 + 1]! >= 0, 'first visible row starts above the viewport');
  const paintedMid = paintScene(scene, mid, theme);
  assert.ok(paintedMid.count < 120, `mid frame emitted ${paintedMid.count} ops`);

  // The painted text for the visible row is that row's label, and a pointer
  // hit at its box maps back to exactly that index and action id.
  const target = `Row ${firstVisible}`;
  assert.ok(paintedMid.strings.includes(target), 'scrolled row text missing from the frame');
  const hit = hitTest(mid, scene, 20, mid.box[visibleRow * 4 + 1]! + 5);
  assert.ok(hit > 0, 'hitTest missed the scrolled row');
  assert.equal(scene.strings[scene.style[hit]!.actionIdx] ?? '', `row${firstVisible}`);

  // A HORIZONTAL List (dir 0) windows on the main axis too: before this the
  // pre-pass compared every list against the viewport HEIGHT, so a 5000-cell
  // strip laid out and painted all 5000 cells in one frame.
  {
    const cells = Array.from({ length: 5000 }, (_, i) => roseListItem(
      { key: `c${i}`, action: `c${i}` },
      roseText({ text: `Cell ${i}`, font: 'body' }),
    ));
    const strip = buildScene(roseScaffold({}, roseList(
      { key: 'strip', dir: 'row', width: 400, height: 120, itemExtent: 50, overscan: 2 }, ...cells,
    ) as never), theme);
    const stripLayout = layoutScene(strip, { width: 400, height: 800, density: 1 }, measureText);
    let laid = 0;
    for (let i = 0; i < strip.count; i++) if (stripLayout.box[i * 4 + 2]! > 0) laid++;
    assert.ok(laid < 40, `a horizontal strip lays out one screen of cells (${laid} of ${strip.count})`);
    const stripDl = paintScene(strip, stripLayout, theme);
    assert.ok(stripDl.count < 40, `a horizontal strip paints one screen (${stripDl.count} ops)`);
    const stripList = strip.style.findIndex((x) => x && x.itemExtent === 50);
    assert.equal(stripLayout.contentW[stripList], 5000 * 50, 'the horizontal strip still reports its full width');
    // A strip that fits its width is untouched.
    const shortStrip = buildScene(roseScaffold({}, roseList(
      { key: 's2', dir: 'row', width: 400, height: 120 }, ...cells.slice(0, 4),
    ) as never), theme);
    const shortLayout = layoutScene(shortStrip, { width: 400, height: 800, density: 1 }, measureText);
    let shortVisible = 0;
    for (let i = 0; i < shortStrip.count; i++) if (shortLayout.visible[i]) shortVisible++;
    assert.equal(shortVisible, shortStrip.count, 'a short strip keeps every cell');
  }

  // Small lists (fewer rows than the viewport) keep the previous behaviour.
  const smallScene = buildScene(roseScaffold({}, roseList(
    { key: 'list', height: 800 }, ...rowsOf(10),
  ) as never), theme);
  const smallLayout = layoutScene(smallScene, vp, measureText);
  let smallVisible = 0;
  for (let i = 0; i < smallScene.count; i++) if (smallLayout.visible[i]) smallVisible++;
  assert.equal(smallVisible, smallScene.count, 'small list lost rows');
  const smallDl = paintScene(smallScene, smallLayout, theme);
  assert.ok(smallDl.count > 10, 'small list lost its ops');

  // Variable-height rows use the same window, but the row pitch is a cached
  // measurement instead of a constant. A 10k feed must not measure all rows.
  ok('windowed variable-height lists measure a window and cache stable heights', () => {
    const variableRowsOf = (n: number) => Array.from({ length: n }, (_, i) => roseListItem(
      { key: `v${i}`, action: `v${i}`, ...(i % 7 === 0 ? { height: 90 } : {}) },
      roseText({ text: i % 5 === 0 ? `Variable row ${i} with a much longer wrapping label` : `Variable ${i}`, font: 'body' }),
    ));
    const scene = buildScene(roseScaffold({}, roseList(
      { key: 'variable', width: 400, height: 800, itemExtent: 50, overscan: 2, variableRows: true } as never,
      ...variableRowsOf(10000),
    ) as never), theme);
    const listIdx = 1;
    const listVp: RoseViewport = { width: 400, height: 800, density: 1 };
    const measureCount = (lay: typeof top): number => {
      let laid = 0;
      for (let i = scene.firstChild[listIdx]!; i !== -1; i = scene.nextSibling[i]) {
        if (lay.box[i * 4 + 3]! > 0) laid++;
      }
      return laid;
    };

    const first = layoutScene(scene, listVp, measureText);
    const firstLaid = measureCount(first);
    // One screen is 800/50 = 16 rows; two overscan sides add at most 4 rows.
    assert.ok(firstLaid <= 20, `first frame measured ${firstLaid} of 10000 rows`);
    assert.ok(first.contentH[listIdx]! > 10000 * 20, 'content height still spans all rows');
    const cache = scene.rowHeights!;
    const heights = cache.lists.get(listIdx)!;
    const measured = cache.measured.get(listIdx)!;
    let measuredCount = 0;
    for (let i = 0; i < heights.length; i++) if (measured[i]) measuredCount++;
    assert.ok(measuredCount <= 20 && measuredCount < heights.length, `only a window is measured (${measuredCount})`);

    // Every row measured in the first frame keeps exactly the same box height
    // on later frames, including a scrolled frame.
    const before = Uint8Array.from(measured);
    const beforeHeights = Float64Array.from(heights);
    const firstRow = scene.firstChild[listIdx]!;
    // Record by node index, without rebuilding the row list twice.
    const beforeBoxes = new Map<number, number>();
    let row = firstRow;
    let ordinal = 0;
    while (row !== -1 && ordinal < heights.length) {
      if (before[ordinal]) beforeBoxes.set(row, first.box[row * 4 + 3]!);
      ordinal++;
      row = scene.nextSibling[row];
    }
    // The engine applies document scroll at the root; the variable-list
    // window itself is selected in list-local coordinates, so a root scroll
    // reuses the same rows while testing that their cached heights survive.
    const scrolled = layoutScene(scene, { ...listVp, scrollY: 400 }, measureText);
    let added = 0;
    for (let i = 0; i < heights.length; i++) if (measured[i] && !before[i]) added++;
    assert.ok(added <= 20, `scroll added ${added} measured rows`);
    row = firstRow;
    ordinal = 0;
    while (row !== -1 && ordinal < heights.length) {
      if (beforeBoxes.has(row)) {
        assert.equal(
          scrolled.box[row * 4 + 3], beforeBoxes.get(row),
          `measured row ${ordinal} changed height after scroll`,
        );
        assert.equal(heights[ordinal], beforeHeights[ordinal], `measured row ${ordinal} cache changed`);
      }
      ordinal++;
      row = scene.nextSibling[row];
    }
    assert.ok(measureCount(scrolled) <= 20, 'the scrolled frame still lays out only a window');
    assert.ok(scrolled.contentH[listIdx]! > 10000 * 20, 'scrolled content height still spans all rows');
    const scrolledOps = paintScene(scene, scrolled, theme);
    assert.ok(scrolledOps.count < 120, `variable scroll frame emitted ${scrolledOps.count} ops`);
  });

  // Malicious or truncated frames are still refused by the decoder.
  const bad = encodeDisplayList(paintedMid).slice();
  new DataView(bad.buffer, bad.byteOffset, bad.byteLength).setUint32(16, 0xffffffff, true);
  assert.throws(() => decodeDisplayList(bad), /ops overrun/i);
  const bad2 = encodeDisplayList(paintedMid).slice();
  new DataView(bad2.buffer, bad2.byteOffset, bad2.byteLength).setUint32(8, 0x7f800000, true);
  assert.throws(() => decodeDisplayList(bad2), /invalid viewport/i);

  // Read-only benchmark: ops are decoupled from total row count.
  const sizes = [1000, 10000];
  const counts = sizes.map((count) => {
    const s = buildScene(longList(count), theme);
    const l = layoutScene(s, vp, measureText);
    return paintScene(s, l, theme).count;
  });
  assert.ok(Math.abs(counts[0]! - counts[1]!) <= 4,
    `ops grew from ${counts[0]} to ${counts[1]} when N grew 10x`);
  console.log(`    N=1000 ops=${counts[0]}, N=10000 ops=${counts[1]} (scrollY=${scrollY} ops=${paintedMid.count})`);
});

console.log(`\nAll roseui checks passed - ${checks} assertions.`);
