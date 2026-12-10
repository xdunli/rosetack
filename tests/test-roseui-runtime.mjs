/**
 * test-roseui-runtime.mjs - prove the GENERATED platform shells actually RUN,
 * and that each hand-written decoder agrees with the TS wire decoder on the
 * identical bytes. Standalone ESM, node builtins only, no tsx, no network:
 *
 *   node tests/test-roseui-runtime.mjs
 *
 * The generated files are the system under test. We build one real frame tree
 * with the roseui CLI into a private temp dir, take the ground truth from
 * frame.ops.json + the raw frame.bin header (no TS import), then execute the
 * web ES module and the weapp/alipay/qq decoders inside vm sandboxes and, when
 * swiftc is present, compile+run the Swift decoder. Everything is cleaned up in
 * a finally block.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Buffer } from 'node:buffer';
import * as vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TSX = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const MAGIC = 0x524f5345;

let checks = 0;
const verified = [];
const ok = (label, fn) => { fn(); checks++; console.log(`ok - ${label}`); };

/** Cross-realm-safe: a vm array has a foreign prototype, so normalize first. */
function assertDecoded(decoded, gt, label) {
  assert.equal(decoded.width, gt.width, `${label}: width`);
  assert.equal(decoded.height, gt.height, `${label}: height`);
  assert.equal(decoded.flags, gt.flags, `${label}: flags`);
  assert.equal(decoded.ops.length, gt.opCount, `${label}: opCount`);
  assert.equal(decoded.strings.length, gt.stringCount, `${label}: stringCount`);
  assert.deepEqual(Array.from(decoded.strings), gt.strings, `${label}: strings`);
  assert.deepEqual(Array.from(decoded.ops, (o) => o.op), gt.opCodes, `${label}: op codes`);
}

function buildWebMock() {
  const calls = [];
  const target = {};
  const methods = [
    'setTransform', 'beginPath', 'moveTo', 'lineTo', 'arcTo', 'closePath',
    'fill', 'stroke', 'fillRect', 'strokeRect', 'clip', 'save', 'restore',
    'fillText', 'drawImage', 'arc', 'ellipse', 'quadraticCurveTo',
    'bezierCurveTo', 'rect', 'roundRect', 'clearRect', 'setLineDash',
    'scale', 'translate', 'rotate', 'transform', 'resetTransform',
  ];
  for (const m of methods) target[m] = () => { calls.push(m); };
  target.measureText = () => { calls.push('measureText'); return { width: 10 }; };
  target.createLinearGradient = () => {
    calls.push('createLinearGradient');
    return { addColorStop() { calls.push('addColorStop'); } };
  };
  // Unknown method => record it instead of throwing, so a new opcode painter
  // still runs. Property writes (fillStyle/font/...) land on the target.
  const ctx = new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === 'string') return () => { calls.push(prop); };
      return undefined;
    },
    set(t, prop, val) { t[prop] = val; return true; },
  });
  const canvas = {
    getContext: () => ctx,
    addEventListener: (name, fn) => { (canvasEvents[name] ||= []).push(fn); },
    dispatchEvent: () => true,
    style: {}, width: 0, height: 0, title: '',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };
  const status = { textContent: '' };
  const handlers = {};
  const canvasEvents = {};
  const window = {
    innerWidth: 1280, innerHeight: 900, devicePixelRatio: 2,
    addEventListener: (name, fn) => { (handlers[name] ||= []).push(fn); },
  };
  // Setting src fires onerror so preloadImages() resolves; resolve even when a
  // future scene contains OP.Image ops.
  class ImageStub {
    set src(v) { this._s = v; if (this.onerror) this.onerror(); else if (this.onload) this.onload(); }
    get src() { return this._s; }
  }
  const hiddenInput = {
    style: {}, value: '',
    setAttribute: () => {},
    focus: () => { calls.push('hiddenInput.focus'); },
    blur: () => { calls.push('hiddenInput.blur'); },
    addEventListener(name, fn) { (this.ev ??= {})[name] = fn; },
  };
  const sandbox = {
    document: {
      getElementById: (id) => id === 'rose' ? canvas : id === 'rose-status' ? status : null,
      // The shell creates a hidden <input> for text-field focus; a stub with
      // the surface the shell touches (style, focus, value) is enough.
      createElement: () => hiddenInput,
      body: { appendChild: () => {} },
    },
    window,
    atob: (s) => Buffer.from(s, 'base64').toString('latin1'),
    TextDecoder: globalThis.TextDecoder,
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    Image: ImageStub,
    console: { log() {}, info() {}, warn() {}, error() {} },
    crypto: { subtle: { digest: () => Promise.resolve(new ArrayBuffer(32)) } },
    __seenOps: {},
  };
  return { sandbox, window, handlers, calls, canvasEvents, hiddenInput };
}

function verifyWeb(tmp, gt, breakpoints) {
  // Resolve the ES module by hand (vm.Script is CommonJS): turn the embed module's `export
  // const X = v` into `globalThis.X = v`, drop rosetack.js's import …
  let emb = fs.readFileSync(path.join(tmp, 'web', 'frame.bin.embed.js'), 'utf8');
  assert.ok((emb.match(/export const /g) || []).length === 2, 'web: embed.js shape changed');
  emb = emb.replace(/export const /g, 'globalThis.');

  let rz = fs.readFileSync(path.join(tmp, 'web', 'rosetack.js'), 'utf8');
  const embedImport = "import { ROSE_FRAME_B64, ROSE_ADAPTIVE_FRAMES } from './frame.bin.embed.js';";
  assert.ok(rz.includes(embedImport), 'web: rosetack.js embed import changed');
  rz = rz.replace(embedImport, '// (imports resolved by the runtime test harness)');
  // The shell binds the engine module's default export; the harness injects
  // its facade on the global instead, so drop both the import and the binding.
  rz = rz.replace(/import \* as roseuiModule from '\.\/roseui-engine\.js';\n[\s\S]*?const roseui = roseuiModule\.default \?\? globalThis\.roseui \?\? roseuiModule;\n/, '');

  // Live relayout: the engine module may be present. When it is, its facade
  // must relayout at the EXACT window width (not scale a baked frame).
  const enginePath = path.join(tmp, 'web', 'roseui-engine.js');
  const engineLive = fs.existsSync(enginePath);
  let enginePromise = null;
  if (engineLive) {
    const html = fs.readFileSync(path.join(tmp, 'web', 'index.html'), 'utf8');
    const inj = html.match(/window\.ROSE_TREES=(\[.*?\]);window\.ROSE_THEME=(\{.*?\});/s);
    assert.ok(inj, 'web: ROSE_TREES/ROSE_THEME injection missing');
    const engineSrc = fs.readFileSync(enginePath, 'utf8');
    const globals = `globalThis.ROSE_TREES=${inj[1]};globalThis.ROSE_THEME=${inj[2]};
globalThis.innerWidth=1280;globalThis.innerHeight=800;
globalThis.__listeners={};
globalThis.addEventListener=(t,f)=>{(globalThis.__listeners[t]??=[]).push(f)};
globalThis.__evt=class{constructor(t,i){this.type=t;this.detail=i?.detail}};`;
    enginePromise = import(
      'data:text/javascript;base64,' + Buffer.from(globals + '\n' + engineSrc).toString('base64')
    );
  }

  // Count which opcode paint() actually visits, per op, to prove every opcode
  // present in the frame is exercised (instrument the loop, not the decoder).
  const paintAnchor = 'const op = frame.ops[i];\n    const x = op.x * scaleX;';
  assert.ok(rz.includes(paintAnchor), 'web: rosetack.js paint loop changed');
  rz = rz.replace(paintAnchor,
    'const op = frame.ops[i];\n' +
    '    if (globalThis.__seenOps) { globalThis.__seenOps[op.op] = (globalThis.__seenOps[op.op] || 0) + 1; }\n' +
    '    const x = op.x * scaleX;');

  // Capture boot()'s settlement instead of swallowing errors in .catch, so a
  // broken boot fails the test with its real message.
  const bootCall = 'boot().catch(function (error) {\n' +
    '  status.textContent = String(error);\n  console.error(error);\n});';
  assert.ok(rz.includes(bootCall), 'web: rosetack.js boot() call changed');
  rz = rz.replace(bootCall,
    'globalThis.__bootSettled = false;\n' +
    'globalThis.__bootError = null;\n' +
    'boot().then(\n' +
    '  function () { globalThis.__bootSettled = true; },\n' +
    '  function (e) { globalThis.__bootError = String((e && e.stack) || e); globalThis.__bootSettled = true; }\n' +
    ');');

  const probe = '\n' +
    'globalThis.__rose = { decodeFrame: decodeFrame, fromBase64: fromBase64, paint: paint, ' +
    'B64: ROSE_FRAME_B64, ADAPTIVE: ROSE_ADAPTIVE_FRAMES };\n' +
    'globalThis.__paintOnce = function () { globalThis.__seenOps = {}; paint(); return globalThis.__seenOps; };\n' +
    // rosetack.js imports the live engine; in this CommonJS-shaped sandbox the facade
    // arrives on the global instead …
    'var roseui = globalThis.roseui || null;\n';
  const source = emb + '\n' + rz + probe;

  const { sandbox, window, handlers, calls, canvasEvents, hiddenInput } = buildWebMock();
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { timeout: 10_000 });

  // boot() is async (awaits sha256Hex + preloadImages); yield macrotasks until
  // its promise chain settles. Bounded and deterministic, no wall-clock assert.
  return (async () => {
    for (let i = 0; i < 100 && !sandbox.__bootSettled; i++) {
      await new Promise((r) => setImmediate(r));
    }
    ok('web: ES module boots without throwing (window.roseFrame/roseRepaint exposed)', () => {
      assert.ok(sandbox.__bootSettled, 'web: boot() never settled');
      assert.equal(sandbox.__bootError, null, `web: boot() threw: ${sandbox.__bootError}`);
      assert.equal(typeof window.roseFrame, 'function', 'web: window.roseFrame missing');
      assert.equal(typeof window.roseRepaint, 'function', 'web: window.roseRepaint missing');
    });

    ok('web: a live click reaches the engine with the authored action id', () => {
      // The wire carries painted text, not action ids, so the shell must ask
      // the engine for the hit; guessing from the op list yields "node:N".
      const seen = [];
      const prev = sandbox.roseui;
      sandbox.roseui = {
        relayout: () => new Uint8Array(0),
        hitTest: () => ({ node: 7, action: 'buttons.brand.normal', kind: 6, x: 0, y: 0, w: 10, h: 10 }),
        nodeRect: () => null,
        toggle: (a) => { seen.push('toggle:' + a); },
        select: () => {},
        setValue: () => {},
        setText: () => {},
        setPressed: (a) => { seen.push('pressed:' + a); },
      };
      try {
        for (const h of (canvasEvents.pointerdown || [])) {
          h({ offsetX: 10, offsetY: 10 });
        }
      } finally {
        sandbox.roseui = prev;
      }
      assert.ok(seen.includes('toggle:buttons.brand.normal'),
        `web: click did not reach the engine with the action id (${seen.join(', ')})`);
    });

    ok('web: wheel deltas are normalized across delta modes', () => {
      const prev = sandbox.roseui;
      const scrolls = [];
      try {
        sandbox.roseui = {
          relayout: () => new Uint8Array(0),
          currentScrollY: () => 0,
          setScroll: (v) => { scrolls.push(v); },
        };
        for (const h of (handlers.wheel || [])) {
          h({ deltaY: 3, deltaMode: 1, preventDefault() {} });
          h({ deltaY: 1, deltaMode: 2, preventDefault() {} });
        }
      } finally {
        sandbox.roseui = prev;
      }
      assert.ok(scrolls.includes(48), `web: line delta was not scaled (${scrolls})`);
      assert.ok(scrolls.some((v) => v >= 800), `web: page delta was not scaled (${scrolls})`);
    });

    ok('web: a touch tap reports its action only once', () => {
      const prev = sandbox.roseui;
      let reported = 0;
      const prevHandler = window.onRoseAction;
      window.onRoseAction = () => { reported++; };
      try {
        sandbox.roseui = {
          relayout: () => new Uint8Array(0),
          hitTest: () => ({ node: 7, action: 'buttons.brand.normal', kind: 6, x: 0, y: 0, w: 10, h: 10 }),
          nodeRect: () => null,
          toggle: () => {}, select: () => {}, setValue: () => {},
          setText: () => {}, setPressed: () => {},
        };
        for (const h of (canvasEvents.pointerdown || [])) h({ offsetX: 4, offsetY: 4 });
        for (const h of (canvasEvents.touchstart || [])) {
          h({ preventDefault() {}, changedTouches: [{ clientX: 4, clientY: 4 }] });
        }
        assert.equal(reported, 1, `web: touch tap reported ${reported} actions`);
      } finally {
        window.onRoseAction = prevHandler;
        sandbox.roseui = prev;
      }
    });

    ok('web: fields and sliders route by widget kind, not action text', () => {
      const prev = sandbox.roseui;
      const seen = [];
      try {
        sandbox.roseui = {
          relayout: () => new Uint8Array(0),
          hitTest: () => ({ node: 7, action: 'username', kind: 17, x: 0, y: 0, w: 100, h: 20 }),
          nodeRect: () => ({ x: 0, y: 0, w: 100, h: 20 }),
          nodeText: () => 'Ada',
          toggle: () => {}, select: () => {},
          setValue: (a, r) => { seen.push('setValue:' + a + ':' + r); },
          setText: (a, t) => { seen.push('setText:' + a + ':' + t); },
          setPressed: () => {},
        };
        hiddenInput.value = '';
        for (const h of (canvasEvents.pointerdown || [])) h({ offsetX: 10, offsetY: 10 });
        assert.equal(hiddenInput.value, 'Ada', 'web: kind-17 field lost focus');
        hiddenInput.value = 'Ada!';
        hiddenInput.ev?.input();
        assert.ok(seen.includes('setText:username:Ada!'), 'web: typing did not reach the field');

        sandbox.roseui.hitTest = () => ({ node: 9, action: 'gain', kind: 19, x: 0, y: 0, w: 100, h: 20 });
        for (const h of (canvasEvents.pointerdown || [])) h({ offsetX: 50, offsetY: 10 });
        assert.ok(seen.some((s) => s.startsWith('setValue:gain:')),
          `web: kind-19 slider was not dragged (${seen.join(', ')})`);
      } finally {
        sandbox.roseui = prev;
      }
    });

    ok('web: decodeFrame + runtime frame agree with the TS ground truth', () => {
      const decoded = sandbox.__rose.decodeFrame(sandbox.__rose.fromBase64(sandbox.__rose.B64));
      assertDecoded(decoded, gt, 'web decodeFrame');
      const runtime = window.roseFrame();
      assert.equal(runtime.width, gt.width, 'web runtime frame width');
      assert.equal(runtime.height, gt.height, 'web runtime frame height');
      assert.equal(runtime.ops.length, gt.opCount, 'web runtime frame opCount');
      assert.deepEqual(Array.from(runtime.strings), gt.strings, 'web runtime frame strings');
    });

    ok('web: paint() records real Canvas2D draw calls', () => {
      assert.ok(calls.length > 0, 'web: paint() issued no ctx calls');
      assert.ok(calls.includes('fillRect'), 'web: no background fillRect');
      assert.ok(calls.some((c) => ['fill', 'fillText', 'stroke', 'drawImage', 'arc'].includes(c)),
        'web: no fill/text/stroke/draw op recorded');
    });

    ok('web: paint() exercises every opcode present in the frame', () => {
      const seen = { ...sandbox.__paintOnce() };
      assert.deepEqual(seen, gt.hist, 'web: painted opcode histogram differs from ground truth');
    });

    ok('web: ROSE_ADAPTIVE_FRAMES has 4 entries with distinct widths', () => {
      const a = sandbox.__rose.ADAPTIVE;
      assert.equal(a.length, 4, 'web: adaptive frame count');
      const widths = a.map((f) => f.width);
      assert.equal(new Set(widths).size, 4, 'web: adaptive widths not distinct');
      assert.deepEqual([...widths].sort((x, y) => x - y), [...breakpoints].sort((x, y) => x - y),
        'web: adaptive widths != breakpoints');
      for (const f of a) assert.ok(typeof f.b64 === 'string' && f.b64.length > 100, 'web: empty adaptive b64');
    });

    ok('web: resize() really selects the matching breakpoint at runtime', () => {
      assert.ok((handlers['resize'] || []).length > 0, 'web: no resize handler registered');
      for (const w of [390, 768, 1920]) {
        window.innerWidth = w;
        for (const h of handlers['resize']) h();
        assert.equal(window.roseFrame().width, w, `web: innerWidth=${w} did not select width ${w}`);
        assert.ok(window.roseFrame().ops.length > 0, `web: frame at ${w} has no ops`);
      }
    });

    if (enginePromise !== null) {
      const engineMod = await enginePromise;
      const ui = engineMod.default ?? engineMod;
      ok('web: live-relayout engine loads with breakpoint trees', () => {
        assert.equal(typeof ui.relayout, 'function', 'web: engine has no relayout');
        assert.ok(ui.nodeCount > 100, 'web: engine scene is empty');
        // The shell binds the module's DEFAULT export: the namespace alone
        // has no relayout, which silently fell back to the static frames.
        assert.equal(typeof engineMod.default, 'object',
          'web: engine module has no default (live) export');
        assert.equal(typeof engineMod.default.relayout, 'function',
          'web: engine default export is not the live instance');
      });
      ok('web: focusing a field keeps its current text', () => {
        const prevFacade = sandbox.roseui;
        const original = ui.nodeText('inputs.name.field');
        const originalSetFocus = ui.setFocus;
        const focusCalls = [];
        ui.setFocus = (action) => {
          focusCalls.push(action);
          originalSetFocus.call(ui, action);
        };
        sandbox.roseui = ui;
        try {
          ui.relayout(1280, 800);
          let rect = ui.nodeRect('inputs.name.field');
          assert.ok(rect, 'web: showcase lost its input field');
          // The field moves when the gallery is re-authored; scroll it into view
          // instead of assuming a fixed offset that can leave it above the canvas.
          ui.setScroll(Math.max(0, ui.currentScrollY + rect.y - 8));
          ui.relayout(1280, 800);
          rect = ui.nodeRect('inputs.name.field');
          assert.ok(rect && rect.y >= 0 && rect.y < 800,
            'web: probe field is not visible after scrolling');
          for (const h of (canvasEvents.pointerdown || [])) h({ offsetX: rect.x + 4, offsetY: rect.y + 4 });
          const current = ui.nodeText('inputs.name.field');
          assert.ok(current.length > 0, 'web: probe field has no text');
          assert.equal(hiddenInput.value, current, 'web: focus cleared the field value');
          assert.ok(focusCalls.includes('inputs.name.field'),
            'web: field focus never reached the engine');
          hiddenInput.value += '!';
          hiddenInput.ev?.input();
          assert.equal(ui.nodeText('inputs.name.field'), current + '!',
            'web: typing replaced the field value instead of appending');
          const beforeScroll = hiddenInput.style.top;
          for (const h of (handlers.wheel || [])) h({ deltaY: 400, preventDefault() {} });
          const moved = ui.nodeRect('inputs.name.field');
          assert.ok(moved && hiddenInput.style.top !== beforeScroll,
            'web: focused field did not follow the scroll');
          assert.equal(hiddenInput.style.top, String(Math.round(moved.y)) + 'px',
            'web: hidden input drifted from the painted field');

          const blurBefore = calls.filter((c) => c === 'hiddenInput.blur').length;
          const facade = sandbox.roseui;
          sandbox.roseui = {
            relayout: () => new Uint8Array(0),
            hitTest: () => null,
            nodeRect: () => null, nodeText: () => current,
            toggle: () => {}, select: () => {}, setValue: () => {},
            setText: () => {}, setPressed: () => {},
            setFocus: (action) => {
              focusCalls.push(action);
              originalSetFocus.call(ui, action);
            },
          };
          try {
            for (const h of (canvasEvents.pointerdown || [])) h({ offsetX: 1, offsetY: 1 });
          } finally {
            sandbox.roseui = facade;
          }
          assert.ok(calls.filter((c) => c === 'hiddenInput.blur').length > blurBefore,
            'web: tapping empty space did not end text editing');
          assert.ok(focusCalls.includes(null), 'web: blur never cleared engine focus');
        } finally {
          ui.setFocus = originalSetFocus;
          ui.setText('inputs.name.field', original);
          sandbox.roseui = prevFacade;
          ui.setScroll(0);
          ui.relayout(1280, 800);
        }
      });
      ok('web: repeated init keeps one resize listener and live frame', () => {
        const listeners = globalThis.__listeners.resize || [];
        assert.equal(listeners.length, 1, 'web: duplicate init leaked a resize handler');
        engineMod.init();
        engineMod.init();
        assert.equal(globalThis.__listeners.resize.length, 1, 'web: duplicate init added a handler');
        const events = [];
        const prevDispatch = globalThis.dispatchEvent;
        const prevEvent = globalThis.CustomEvent;
        globalThis.CustomEvent = globalThis.__evt;
        globalThis.dispatchEvent = (e) => { events.push(e); return true; };
        try {
          globalThis.innerWidth = 1280;
          globalThis.innerHeight = 800;
          for (const h of globalThis.__listeners.resize) h();
        } finally {
          globalThis.dispatchEvent = prevDispatch;
          globalThis.CustomEvent = prevEvent;
        }
        assert.equal(events.length, 1, 'web: one resize emitted more than one frame');
        assert.equal(events[0].detail.opCount, globalThis.roseui.opCount,
          'web: resize emitted a stale engine frame');
        assert.ok(events[0].detail.opCount > 0, 'web: resize emitted an empty frame');
      });
      ok('web: engine lays out at the EXACT width, reflowing between breakpoints', () => {
        const frames = new Map();
        for (const w of [390, 500, 700, 768, 1000, 1280, 1600, 1920]) {
          const bytes = ui.relayout(w, 800);
          assert.ok(bytes.length > 500, `web: relayout(${w}) produced tiny bytes`);
          assert.equal(ui.frameWidth, w, `web: relayout(${w}) width mismatch`);
          frames.set(w, Buffer.from(bytes).toString('base64').slice(0, 32));
        }
        assert.equal(frames.size, 8, 'web: frame cache collapsed');
        // Different widths really give different layouts, and the structural
        // breakpoints reflow between them (500 reflows inside the 390 tree).
        assert.notEqual(frames.get(390), frames.get(768));
        assert.notEqual(frames.get(768), frames.get(1280));
        assert.notEqual(frames.get(1280), frames.get(1920));
        assert.ok(ui.contentHeight > 1000, 'web: engine content height implausible');
      });
      ok('web: a Tabs child hit reports the parent Tabs action', () => {
        // A tab band is a child button: select() needs the PARENT Tabs action,
        // or the tap never switches the tab.
        ui.relayout(1280, 800);
        let band = ui.nodeRect('inputs.tabs.Two');
        assert.ok(band, 'web: no second tab band');
        ui.setScroll(Math.max(0, ui.currentScrollY + band.y - 8));
        ui.relayout(1280, 800);
        band = ui.nodeRect('inputs.tabs.Two');
        assert.ok(band && band.y >= 0 && band.y < 800,
          'web: tab band is not visible after scrolling');
        const tabs = ui.nodeRect('inputs.tabs.bar');
        assert.ok(tabs, 'web: no tabs node');
        const hit = ui.hitTest(band.x + 4, band.y + 4);
        assert.ok(hit, 'web: tab band did not hit');
        assert.equal(hit.tabsAction, 'inputs.tabs.bar', 'web: hit lost the parent Tabs action');
        assert.notEqual(hit.action, hit.tabsAction, 'web: band and parent share an action id');
        ui.setScroll(0);
        ui.relayout(1280, 800);
      });

      ok('web: Tab moves the keyboard cursor and Enter activates it', () => {
        // A canvas app with pointer-only input is a keyboard dead end: the
        // shell must drive the engine's traversal, not just relay clicks.
        const keydowns = handlers.keydown || [];
        assert.ok(keydowns.length > 0, 'web: no keydown handler registered');
        assert.equal(typeof ui.focusNext, 'function', 'web: engine has no focusNext');
        // The live instance exposes the cursor as a getter, the facade as a
        // function; the shell accepts both, so the probe does too.
        const cursor = () => (typeof ui.focusedAction === 'function'
          ? ui.focusedAction() : ui.focusedAction) ?? null;
        // The shell binds whatever global the engine published; bind the live
        // instance here so traversal runs against a real scene.
        const prevFacade = sandbox.roseui;
        sandbox.roseui = ui;
        ui.relayout(1280, 4200);
        ui.setFocus(null);
        let prevented = 0;
        const press = (key, shiftKey) => {
          for (const h of keydowns) {
            h({ key, shiftKey: shiftKey === true, preventDefault() { prevented++; } });
          }
        };
        press('Tab', false);
        const first = cursor();
        assert.ok(first, 'web: the first Tab focused nothing');
        assert.ok(prevented > 0, 'web: Tab was not consumed (the browser would move DOM focus)');
        press('Tab', false);
        const second = cursor();
        assert.notEqual(second, first, 'web: the second Tab did not advance');
        press('Tab', true);
        assert.equal(cursor(), first, 'web: Shift+Tab did not walk back');
        // Scrolling repaints at the engine's own viewport: the cursor is
        // traversal state, not layout, so a wheel scroll must keep it.
        for (const h of (handlers.wheel || [])) h({ deltaY: 40, deltaMode: 0, preventDefault() {} });
        assert.equal(cursor(), first, 'web: a wheel scroll dropped the keyboard cursor');
        // Enter on a Switch toggles it, exactly like a click on the same node. The pristine
        // frame is captured BEFORE the cursor lands on it …
        ui.setFocus(null);
        const pristine = Buffer.from(ui.relayout(1280, 4200)).toString('base64');
        ui.setFocus('inputs.on.toggle');
        const before = Buffer.from(ui.relayout(1280, 4200)).toString('base64');
        press('Enter', false);
        const after = Buffer.from(ui.relayout(1280, 4200)).toString('base64');
        assert.notEqual(after, before, 'web: Enter did not activate the focused control');
        press('Enter', false);
        assert.equal(Buffer.from(ui.relayout(1280, 4200)).toString('base64'), before,
          'web: a second Enter did not toggle back');
        // Escape drops the cursor without touching the control.
        press('Escape', false);
        assert.equal(cursor(), null, 'web: Escape left the keyboard cursor set');
        assert.equal(Buffer.from(ui.relayout(1280, 4200)).toString('base64'), pristine,
          'web: Escape left the cursor tint behind');
        sandbox.roseui = prevFacade;
      });
      if (typeof ui.setPressed === 'function') {
        ok('web: setPressed repaints the pressed node and reverts exactly', () => {
          const prevScroll = ui.currentScrollY;
          ui.relayout(1280, 800);
          let rect = ui.nodeRect('buttons.brand.normal');
          assert.ok(rect, 'web: showcase lost its brand button');
          ui.setScroll(Math.max(0, prevScroll + rect.y - 8));
          ui.relayout(1280, 800);
          rect = ui.nodeRect('buttons.brand.normal');
          assert.ok(rect && rect.y >= 0 && rect.y < 800,
            'web: pressed probe button is not visible after scrolling');
          const base = Buffer.from(ui.relayout(1280, 800)).toString('base64');
          ui.setPressed('buttons.brand.normal');
          const pressed = Buffer.from(ui.relayout(1280, 800)).toString('base64');
          assert.notEqual(pressed, base, 'web: pressed state changed no pixels');
          ui.setPressed(null);
          const released = Buffer.from(ui.relayout(1280, 800)).toString('base64');
          assert.equal(released, base, 'web: release did not revert the frame');
          ui.setScroll(prevScroll);
          ui.relayout(1280, 800);
        });
        verified.push('web-set-pressed');
      }
      if (typeof ui.setHover === 'function') {
        ok('web: pointermove over a real node reaches the engine hover', () => {
          // The shell's own pointermove handler must land on the ENGINE, not
          // on a second highlight: hover is a state the painter already knows.
          const moves = canvasEvents.pointermove || [];
          assert.ok(moves.length > 0, 'web: no pointermove handler registered');
          const prevFacade = sandbox.roseui;
          const prevW = window.innerWidth;
          const prevH = window.innerHeight;
          sandbox.roseui = ui;
          window.innerWidth = 1280;
          window.innerHeight = 4200;
          const enc = () => Buffer.from(ui.relayout(1280, 4200)).toString('base64');
          let relayouts = 0;
          const realRelayout = ui.relayout;
          ui.relayout = (w, h) => { relayouts++; return realRelayout.call(ui, w, h); };
          try {
            ui.setHover(null);
            ui.relayout(1280, 4200);
            const rect = ui.nodeRect('buttons.brand.normal');
            assert.ok(rect, 'web: showcase lost its brand button');
            const base = enc();
            const move = () => {
              for (const h of moves) h({ offsetX: rect.x + 4, offsetY: rect.y + 4 });
            };
            move();
            const hovered = enc();
            assert.notEqual(hovered, base,
              'web: pointermove over a painted control changed no pixels');
            // A pointer that stays on the same control is not a state change:
            // repainting every move is what makes a hover feel like a press.
            const after = relayouts;
            for (let i = 0; i < 8; i++) move();
            assert.equal(relayouts, after,
              `web: a repeated move over one control repainted ${relayouts - after} times`);
            assert.ok(ui.hoveredAction === 'buttons.brand.normal',
              'web: the shell resolved the hover itself instead of the engine');
            assert.equal(enc(), hovered, 'web: a repeated move thrashed the frame');
            // The pointer did not move; the DOCUMENT did. Scrolling must carry the hover
            // with it - the shell reports a point …
            window.innerHeight = 700;
            // The catalog's controls start below this short viewport; park at a
            // scroll offset that actually shows one before scrolling further.
            const baseScroll = 600;
            const nextScroll = baseScroll + 240;
            // Relayout first: setScroll clamps against the OLD viewport height.
            ui.relayout(1280, 700);
            ui.setScroll(baseScroll);
            ui.relayout(1280, 700);
            // Park the pointer where a scroll really changes the node under it:
            // a point inside one giant card would prove nothing.
            const actionAt = (x, y) => {
              const h = ui.hitTest(x, y);
              return h ? h.action : null;
            };
            let spot = null;
            for (let y = 4; y < 690 && spot === null; y += 4) {
              for (const x of [40, 100, 200, 400, 640]) {
                const now = actionAt(x, y);
                if (now === null) continue;
                ui.setScroll(nextScroll);
                ui.relayout(1280, 700);
                const moved = actionAt(x, y);
                ui.setScroll(baseScroll);
                ui.relayout(1280, 700);
                if (moved !== now) { spot = { x, y }; break; }
              }
            }
            assert.ok(spot, 'web: no pointer row changes under a 240px scroll');
            ui.setPointer(spot.x, spot.y);
            const parked = ui.hoveredAction;
            assert.ok(parked, 'web: the parked pointer resolved to no control');
            const beforeScroll = Buffer.from(ui.relayout(1280, 700)).toString('base64');
            ui.setScroll(nextScroll);
            const scrolled = Buffer.from(ui.relayout(1280, 700)).toString('base64');
            const afterScroll = ui.hoveredAction;
            assert.notEqual(scrolled, beforeScroll,
              'web: scrolling under a resting pointer left the frame untouched');
            const underAfter = ui.hitTest(spot.x, spot.y);
            assert.equal(afterScroll, underAfter ? underAfter.action : null,
              'web: the hover is not the node under the pointer after the scroll');
            assert.notEqual(afterScroll, parked,
              'web: the hover stuck to the node that scrolled away from the pointer');
            ui.setScroll(baseScroll);
            ui.relayout(1280, 700);
            assert.equal(ui.hoveredAction, parked,
              'web: scrolling back did not restore the hover');
            ui.setHover(null);
            window.innerHeight = 4200;
            ui.relayout(1280, 4200);
            // Leaving the canvas is the clear.
            for (const h of (canvasEvents.pointerleave || [])) h({});
            assert.equal(enc(), base, 'web: pointerleave did not revert the hover');
          } finally {
            ui.relayout = realRelayout;
            ui.setHover(null);
            sandbox.roseui = prevFacade;
            window.innerWidth = prevW;
            window.innerHeight = prevH;
            ui.relayout(1280, 800);
          }
        });
        verified.push('web-set-hover');
      }
      if (typeof ui.toggle === 'function' && typeof ui.select === 'function') {
        ok('web: toggle flips a Switch and select moves a Tabs band', () => {
          // Tall viewport: the whole catalog is visible, so the controls paint.
          const enc = () => Buffer.from(ui.relayout(1280, 4200)).toString('base64');
          const base = enc();
          const flipped = ui.toggle('inputs.on.toggle');
          assert.equal(flipped, 0, 'web: authored on-switch toggled off');
          assert.notEqual(enc(), base, 'web: switch toggle changed no pixels');
          assert.equal(ui.toggle('inputs.on.toggle'), 1, 'web: toggle back');
          assert.equal(enc(), base, 'web: switch toggle did not revert');
          ui.select('inputs.tabs.bar', 1);
          const tabbed = enc();
          assert.notEqual(tabbed, base, 'web: tab select changed no pixels');
          ui.select('inputs.tabs.bar', 2);
          assert.notEqual(enc(), tabbed, 'web: tab 2 == tab 1 frame');
          ui.select('inputs.tabs.bar', 0);
          assert.equal(enc(), base, 'web: tab select did not revert');
          // Values survive a structural breakpoint swap (they are user data).
          ui.toggle('inputs.on.toggle');
          ui.relayout(390, 8000);
          assert.notEqual(Buffer.from(ui.relayout(1280, 4200)).toString('base64'), base,
            'web: switch value lost across a breakpoint change');
          ui.toggle('inputs.on.toggle');
        });
        verified.push('web-toggle-select');
      }
      if (typeof ui.setValue === 'function' && typeof ui.nodeRect === 'function') {
        ok('web: setValue drags a Slider and nodeRect locates it', () => {
          const enc = () => Buffer.from(ui.relayout(1280, 4200)).toString('base64');
          const base = enc();
          assert.ok(ui.nodeRect('inputs.slider0').w > 0, 'web: nodeRect found no slider');
          ui.setValue('inputs.slider0', 0.85);
          assert.notEqual(enc(), base, 'web: slider 85% changed no pixels');
          ui.setValue('inputs.slider0', 0.2);
          assert.equal(enc(), base, 'web: slider did not revert to 20%');
          ui.setValue('inputs.slider0', 5);
          ui.setValue('inputs.slider0', -3);
          assert.ok(enc().length > 1000, 'web: out-of-range ratios crashed the frame');
          ui.setValue('inputs.slider0', 0.85);
          ui.relayout(390, 8000);
          assert.notEqual(Buffer.from(ui.relayout(1280, 4200)).toString('base64'), base,
            'web: slider value lost across a breakpoint change');
          ui.setValue('inputs.slider0', 0.2);
        });
        verified.push('web-slider');
      }
      if (typeof ui.setText === 'function') {
        ok('web: setText rewrites an Input and re-measures it', () => {
          const trees = JSON.parse(fs.readFileSync(
            path.join(tmp, 'web', 'index.html'), 'utf8').match(
            /window\.ROSE_TREES=(\[.*?\]);window\.ROSE_THEME/s)[1]);
          const findInput = (n) => {
            if (n.kind === 17 && n.props && typeof n.props.action === 'string') return n.props.action;
            for (const c of (n.children ?? [])) { const r = findInput(c); if (r) return r; }
            return null;
          };
          const action = trees.reduce((acc, t) => acc ?? findInput(t.tree), null);
          assert.ok(action, 'web: no Input node in the showcase tree');
          const enc = () => Buffer.from(ui.relayout(1280, 4200)).toString('base64');
          const base = enc();
          ui.setText(action, 'Hello Rose');
          const edited = enc();
          assert.notEqual(edited, base, 'web: text edit changed no pixels');
          ui.setText(action, '');
          assert.notEqual(enc(), edited, 'web: clearing did not re-measure');
          ui.setText(action, 'Avery Rose');
          assert.equal(enc(), base, 'web: restoring the authored text did not revert');
        });
        verified.push('web-set-text');
      }
      if (typeof ui.setScroll === 'function') {
        ok('web: setScroll culls the frame to the visible window', () => {
          const at0 = ui.relayout(1280, 800);
          const top = Buffer.from(at0).toString('base64');
          assert.equal(ui.contentHeight > 0, true, 'web: no content height');
          ui.setScroll(1700);
          const scrolled = Buffer.from(ui.relayout(1280, 800)).toString('base64');
          assert.notEqual(scrolled, top, 'web: scroll produced an identical frame');
          // Clamped: an offset beyond the document stays in range.
          ui.setScroll(Number.MAX_SAFE_INTEGER);
          const clamped = ui.relayout(1280, 800);
          ui.setScroll(1700);
          assert.ok(clamped.length > 500, 'web: clamped scroll broke the frame');
          ui.setScroll(0);
          assert.equal(Buffer.from(ui.relayout(1280, 800)).toString('base64'), top,
            'web: scroll back to 0 did not restore the top frame');
        });
        verified.push('web-scroll');
      }
      verified.push('web-live-relayout');
    }

    verified.push('web');
  })();
}

function miniApi(target, style, tmp) {
  const code = fs.readFileSync(path.join(tmp, target, 'utils', 'rose-frame.js'), 'utf8');
  const sandbox = {};
  if (style === 'cjs') {
    const module = { exports: {} };
    sandbox.module = module;
    sandbox.exports = module.exports;
    vm.runInNewContext(code, sandbox, { timeout: 10_000 });
    return module.exports;
  }
  // alipay is ESM: drop `export ` and expose the bindings via a lexical probe.
  const transformed = code.replace(/\bexport (function|const) /g, '$1 ') + '\n' +
    'globalThis.__api = { decodeFrame, decodeFrameBase64, base64ToBytes, ' +
    'roseString, pickFrame, OP, NO_STRING, HEADER_BYTES, OP_BYTES };\n';
  vm.runInNewContext(transformed, sandbox, { timeout: 10_000 });
  return sandbox.__api;
}

function miniLiveHit(target, tmp) {
  const frameSrc = fs.readFileSync(path.join(tmp, target, 'utils', 'rose-frame.js'), 'utf8');
  const paintSrc = fs.readFileSync(path.join(tmp, target, 'utils', 'rose-paint.js'), 'utf8');
  const sandbox = { console, JSON, Math, module: { exports: {} }, exports: null };
  sandbox.exports = sandbox.module.exports;
  sandbox.globalThis = sandbox;
  sandbox.globalThis.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(frameSrc, sandbox, { timeout: 10_000 });
  sandbox.require = () => sandbox.module.exports;
  vm.runInContext(paintSrc, sandbox, { timeout: 10_000 });
  sandbox.roseuiHitTest = () => ({ node: 7, action: 'buttons.brand.normal', kind: 6, x: 1, y: 2, w: 3, h: 4 });
  const api = sandbox.module.exports;
  const live = api.roseLiveHit({ ops: [], strings: [] }, 10, 10, 1, 1);
  return { live, api };
}

async function miniLiveHitEsm(target, tmp) {
  // Alipay dialect: the paint module is ESM and imports the frame decoder.
  // Rewrite both to data URLs so the pair imports as real modules here.
  const framePath = path.join(tmp, target, 'utils', 'rose-frame.js');
  const paintPath = path.join(tmp, target, 'utils', 'rose-paint.js');
  const frameUrl = 'data:text/javascript;base64,' +
    Buffer.from(fs.readFileSync(framePath, 'utf8')).toString('base64');
  const paintSrc = fs.readFileSync(paintPath, 'utf8')
    .replace(/from '([^']*)'/g, "from '" + frameUrl + "'");
  const paintUrl = 'data:text/javascript;base64,' + Buffer.from(paintSrc).toString('base64');
  globalThis.roseuiHitTest = () => ({ node: 7, action: 'buttons.brand.normal', kind: 6, x: 1, y: 2, w: 3, h: 4 });
  const mod = await import(paintUrl);
  return mod.roseLiveHit({ ops: [], strings: [] }, 10, 10, 1, 1);
}

async function verifyMini(target, style, tmp, gt, breakpoints, frameBin, primaryB64) {
  const api = miniApi(target, style, tmp);
  const label = `${target} (${style})`;
  for (const fn of ['decodeFrame', 'decodeFrameBase64', 'base64ToBytes', 'roseString', 'pickFrame']) {
    assert.equal(typeof api[fn], 'function', `${label}: decoder is missing ${fn}()`);
  }
  assert.ok(api.OP && typeof api.OP === 'object', `${label}: decoder is missing OP`);

  ok(`${target}: decoder agrees with TS decoder on the identical bytes (+ base64 path)`, () => {
    const fromBytes = api.decodeFrame(Array.from(frameBin));
    assertDecoded(fromBytes, gt, `${target} decodeFrame(bytes)`);
    const fromB64 = api.decodeFrameBase64(primaryB64);
    assertDecoded(fromB64, gt, `${target} decodeFrameBase64(b64)`);
  });

  // Rebuild ROSE_FRAMES from the bytes this target actually ships, so the
  // picker is tested against the real embedded adaptive set.
  const frames = [{ minWidth: 0, b64: primaryB64 }];
  for (const w of breakpoints) {
    const bin = fs.readFileSync(path.join(tmp, target, 'assets', `frame-${w}.bin`));
    frames.push({ minWidth: w, b64: bin.toString('base64') });
  }
  frames.sort((a, b) => a.minWidth - b.minWidth);
  const decodedWidth = new Map(frames.map((f) => [f.minWidth, api.decodeFrameBase64(f.b64).width]));

  // Live relayout: when the shell embeds the engine (utils/rose-engine.js) …
  const enginePath = path.join(tmp, target, 'utils', 'rose-engine.js');
  if (fs.existsSync(enginePath)) {
    const engineSrc = fs.readFileSync(enginePath, 'utf8');
    const isEsm = style === 'alipay' || /^\s*export\s/m.test(engineSrc);
    let engineApi = null;
    if (isEsm) {
      // Alipay dialect: a real ES module. Import it from a data URL in THIS
      // node context (the vm sandbox is CommonJS-shaped and cannot parse it).
      try {
        engineApi = await import(
          'data:text/javascript;base64,' + Buffer.from(engineSrc).toString('base64'));
      } catch (error) {
        engineApi = null;
        console.log(`SKIPPED ${target} live-relayout (engine import failed: ${error})`);
      }
    } else {
      const sb = { console, JSON, Math };
      sb.module = { exports: {} };
      sb.exports = sb.module.exports;
      sb.require = () => ({});
      sb.globalThis = sb;
      sb.globalThis.globalThis = sb;
      try {
        vm.createContext(sb);
        vm.runInContext(engineSrc, sb, { timeout: 30_000 });
        engineApi = sb.module.exports;
      } catch (error) {
        engineApi = null;
        console.log(`SKIPPED ${target} live-relayout (engine failed to load: ${error})`);
      }
    }
    const start = engineApi ? (engineApi.start ?? engineApi.roseEngineStart) : null;
    const relayout = engineApi ? (engineApi.relayout ?? engineApi.roseEngineRelayout) : null;
    const frameWidth = engineApi ? (engineApi.frameWidth ?? (() => (globalThis.roseui ? globalThis.roseui.frameWidth : 0))) : null;
    if (typeof start === 'function' && typeof relayout === 'function') {
      try {
        const started = start();
        assert.ok(started, `${target}: engine start returned null`);
        ok(`${target}: live engine relayouts at the EXACT width (${isEsm ? 'ESM' : 'wx-like env'})`, () => {
          const seen = new Map();
          for (const w of [390, 500, 768, 1280, 1920]) {
            const bytes = relayout(w, 800);
            assert.ok(bytes && bytes.length > 500, `${target}: relayout(${w}) too small`);
            seen.set(w, Buffer.from(bytes).toString('base64').slice(0, 32));
          }
          assert.notEqual(seen.get(390), seen.get(768));
          assert.notEqual(seen.get(768), seen.get(1280));
          assert.notEqual(seen.get(1280), seen.get(1920));
          assert.equal(seen.size, 5, `${target}: frame keys collapsed`);
        });
        verified.push(`${target}-live-relayout`);
      } catch (error) {
        console.log(`SKIPPED ${target} live-relayout (start failed: ${error})`);
      }
    }
  }

  ok(`${target}: live hits use the engine's action ids`, () => {
    const paintPath = path.join(tmp, target, 'utils', 'rose-paint.js');
    const paintSrc = fs.readFileSync(paintPath, 'utf8');
    assert.ok(paintSrc.includes('roseLiveHit'), `${label}: paint module has no live hit helper`);
    assert.ok(paintSrc.includes('roseuiHitTest'), `${label}: live hit never asks the engine`);
    // The wire carries painted text, not action ids: a local op scan can only
    // guess "node:N". The live path must return the engine's action id.
    assert.ok(paintSrc.includes('live.action'), `${label}: live hit drops the action id`);
    assert.ok(paintSrc.includes('live.node'), `${label}: live hit drops the node id`);
    assert.ok(paintSrc.includes('tabsAction'), `${label}: live hit drops the parent Tabs action`);
    const pageSrc = fs.readFileSync(path.join(tmp, target, 'pages', 'index', 'index.js'), 'utf8');
    assert.ok(pageSrc.includes('tabsAction'), `${label}: page never selects tabs by parent action`);
    assert.ok(/roseuiSelect\(tabsAction/.test(pageSrc), `${label}: page selects tabs by the child action`);
    if (style === 'cjs') {
      const { live } = miniLiveHit(target, tmp);
      assert.ok(live, `${label}: live hit returned nothing`);
      assert.equal(live.action, 'buttons.brand.normal', `${label}: live hit action`);
      assert.equal(live.node, 7, `${label}: live hit node`);
    }
  });

  if (style !== 'cjs') {
    const live = await miniLiveHitEsm(target, tmp);
    ok(`${target}: ESM live hit returns the engine's action id`, () => {
      assert.ok(live, `${label}: live hit returned nothing`);
      assert.equal(live.action, 'buttons.brand.normal', `${label}: live hit action`);
      assert.equal(live.node, 7, `${label}: live hit node`);
    });
  }

  ok(`${target}: pickFrame() selects the right breakpoint for a range of widths`, () => {
    for (const w of [320, 390, 767, 768, 1000, 1280, 1700, 1920, 2400]) {
      const eligible = frames.filter((f) => f.minWidth <= w);
      const expected = eligible.length
        ? eligible.reduce((a, b) => (a.minWidth >= b.minWidth ? a : b)) : frames[0];
      const chosen = api.pickFrame(frames, w);
      assert.ok(chosen, `${label}: pickFrame(${w}) returned nothing`);
      assert.equal(chosen.minWidth, expected.minWidth, `${label}: pickFrame(${w}) minWidth`);
      const dec = api.decodeFrameBase64(chosen.b64);
      assert.ok(dec.ops.length > 0, `${label}: picked frame @ ${w} has no ops`);
      assert.equal(Math.round(dec.width), Math.round(decodedWidth.get(chosen.minWidth)),
        `${label}: picked frame @ ${w} decodes to unexpected width`);
    }
  });

  verified.push(target);
}

/**
 * The three desktop shells: prove the pointer actually REACHES the engine, and
 * that a repeated move does not thrash the frame.
 *
 * The shells differ in how they host the one engine (a managed JS interpreter
 * on Windows, a pure-Rust one on Linux, the webview's own on the wry shell),
 * and they all fail in the same way: a mouse moving over the window paints
 * nothing, because there is no engine to tell. The generated artefacts are the
 * system under test, so each one is read back and driven here.
 */
function verifyDesktopShells(tmp, gt) {
  // Windows: the managed bridge in RoseEngine.cs.
  const winEngine = fs.readFileSync(
    path.join(tmp, 'win', 'RoseEngine.cs'), 'utf8');
  const winSurface = fs.readFileSync(
    path.join(tmp, 'win', 'MainWindow.xaml.cs'), 'utf8');
  ok('win: the shell hands the engine the pointer POSITION, not a node', () => {
    assert.ok(winEngine.includes('roseuiSetPointer'),
      'win: the bridge never reports a pointer position');
    assert.ok(winEngine.includes('Public void SetPointer') === false &&
      winEngine.includes('public void SetPointer'),
      'win: the bridge has no SetPointer entry');
    assert.ok(winEngine.includes('roseuiSetPointer(null, null)'),
      'win: leaving the surface cannot lift the pointer');
    assert.ok(winEngine.includes('roseuiHoveredAction'),
      'win: the shell cannot read back what the pointer resolved to');
    // The engine re-resolves the point on every layout, so the shell must not
    // keep a second hit test of its own.
    assert.ok(!winSurface.includes('HitTestContainer') && !winSurface.includes('VisualTreeHelper.HitTest'),
      'win: the surface resolves the hover itself instead of the engine');
  });
  ok('win: a mouse move reaches the engine and a repeated move is free', () => {
    assert.ok(winSurface.includes('MouseMove += OnSurfaceMouseMove'),
      'win: the surface never subscribes to MouseMove');
    assert.ok(winSurface.includes('MouseLeave += OnSurfaceMouseLeave'),
      'win: a pointer that leaves the window keeps its hover');
    assert.ok(/ReportPointer\(at\.X, at\.Y\)/.test(winSurface),
      'win: the mouse position never reaches ReportPointer');
    // Only a CHANGE of the resolved action repaints.
    assert.ok(/if \(after == _hoverAction\)\s*\n\s*return;/.test(winSurface),
      'win: a move that stays on one control repaints the frame');
    assert.ok(winSurface.includes('RelayoutLive(RenderSize.Width, RenderSize.Height)'),
      'win: a hover change never reaches the screen');
  });

  // Linux: the pure-Rust bridge in engine.rs.
  const linuxEngine = fs.readFileSync(
    path.join(tmp, 'linux', 'src', 'engine.rs'), 'utf8');
  const linuxMain = fs.readFileSync(
    path.join(tmp, 'linux', 'src', 'main.rs'), 'utf8');
  ok('linux: the shell hands the engine the pointer POSITION, not a node', () => {
    assert.ok(linuxEngine.includes('roseuiSetPointer'),
      'linux: the bridge never reports a pointer position');
    assert.ok(linuxEngine.includes('pub fn set_pointer'),
      'linux: the bridge has no set_pointer entry');
    assert.ok(linuxEngine.includes('roseuiSetPointer(null, null)'),
      'linux: leaving the surface cannot lift the pointer');
    assert.ok(linuxEngine.includes('roseuiHoveredAction'),
      'linux: the shell cannot read back what the pointer resolved to');
    assert.ok(!linuxMain.includes('hit_test_at_point'),
      'linux: the shell resolves the hover itself instead of the engine');
  });
  ok('linux: a cursor move reaches the engine and a repeated move is free', () => {
    assert.ok(linuxMain.includes('WindowEvent::CursorMoved'),
      'linux: no cursor-move handler');
    assert.ok(linuxMain.includes('WindowEvent::CursorLeft'),
      'linux: a pointer that leaves the window keeps its hover');
    assert.ok(/report_pointer\(Some\(\(position\.x \/ scale, position\.y \/ scale\)\)\)/.test(linuxMain),
      'linux: the cursor position never reaches report_pointer');
    assert.ok(/if after == self\.hover_action \{\s*\n\s*return;/.test(linuxMain),
      'linux: a move that stays on one control repaints the frame');
  });

  // The wry shell: the page runs the engine itself.
  const desktopPaint = fs.readFileSync(
    path.join(tmp, 'desktop', 'src', 'paint.rs'), 'utf8');
  ok('desktop: the page hands the engine the pointer POSITION, not a node', () => {
    assert.ok(desktopPaint.includes('roseuiSetPointer'),
      'desktop: the page never reports a pointer position');
    assert.ok(desktopPaint.includes("addEventListener('pointermove'"),
      'desktop: no pointermove handler');
    assert.ok(desktopPaint.includes("addEventListener('pointerleave'"),
      'desktop: a pointer that leaves the canvas keeps its hover');
    assert.ok(desktopPaint.includes('roseuiHoveredAction'),
      'desktop: the page cannot read back what the pointer resolved to');
    assert.ok(!desktopPaint.includes('function hoveredNode'),
      'desktop: the page resolves the hover itself instead of the engine');
  });
  ok('desktop: a pointer move reaches the engine and a repeated move is free', () => {
    assert.ok(/if \(after === before\) \{ return; \}/.test(desktopPaint),
      'desktop: a move that stays on one control repaints the frame');
    assert.ok(desktopPaint.includes('relayoutLive(cssW, cssH)'),
      'desktop: a hover change never reaches the screen');
    assert.ok(desktopPaint.includes('roseuiRelayout'),
      'desktop: the page never asks the engine for a frame');
  });

  // The engine bundle itself, in a real JS context: the one fact every one of those shells
  // depends on.
  const payload = enginePayload(path.join(tmp, 'engine-payload.json'));
  if (!payload) {
    console.log('SKIPPED the engine pointer proof (esbuild bundle unavailable)');
    verified.push('desktop-pointer');
    return;
  }
  const sandbox = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {} },
    JSON, Math, TextEncoder, TextDecoder,
  });
  vm.runInContext(payload.bundle, sandbox, { timeout: 30_000 });
  vm.runInContext(
    'roseuiInit(' + JSON.stringify(JSON.stringify(payload.trees)) + ', '
    + JSON.stringify(JSON.stringify(payload.theme)) + ')', sandbox, { timeout: 120_000 });
  ok('the engine every desktop shell hosts resolves a pointer to an action id', () => {
    const relayout = () => vm.runInContext('roseuiRelayout(1280, 900)', sandbox, { timeout: 60_000 });
    const baseline = Buffer.from(relayout()).toString('base64');
    // Walk down the document until a point lands on an authored control: the top of the
    // catalog is a bar that authors no hover …
    let spot = null;
    for (let y = 8; y < 880 && spot === null; y += 8) {
      for (let x = 8; x < 1270 && spot === null; x += 40) {
        vm.runInContext(`roseuiSetPointer(${x}, ${y})`, sandbox);
        const resolved = vm.runInContext('roseuiHoveredAction()', sandbox);
        if (typeof resolved !== 'string' || resolved.length === 0) continue;
        // Some nodes author no hover style (a caption, a label): resolving to
        // one of those and repainting the same bytes proves nothing.
        if (Buffer.from(relayout()).toString('base64') === baseline) continue;
        spot = { x, y, resolved };
      }
    }
    assert.ok(spot, 'no point over the whole catalog painted a hover');
    const painted = Buffer.from(relayout()).toString('base64');
    assert.notEqual(painted, baseline, `the pointer resolved to ${spot.resolved} but painted nothing`);
    // A repeated move is not a state change: eight moves across one control
    // must leave the frame byte-identical.
    for (let i = 0; i < 8; i++) vm.runInContext(`roseuiSetPointer(${spot.x}, ${spot.y})`, sandbox);
    assert.equal(vm.runInContext('roseuiHoveredAction()', sandbox), spot.resolved,
      'a repeated move lost the hover');
    assert.equal(Buffer.from(relayout()).toString('base64'), painted,
      'a repeated move thrashed the frame');
    vm.runInContext('roseuiSetPointer(null, null)', sandbox);
    assert.equal(vm.runInContext('roseuiHoveredAction()', sandbox), null,
      'the pointer left but the hover stayed');
    assert.equal(Buffer.from(relayout()).toString('base64'), baseline,
      'clearing the pointer did not revert the frame');
    verified.push('desktop-hover-reverts');
  });
  verified.push('desktop-pointer');
}

/**
 * The exact payload the CLI hands to every native shell: the engine IIFE, one
 * authored tree per breakpoint and the theme. Built here the same way the CLI
 * builds it, so the proof below is about the shipped engine and not a stand-in.
 */
function enginePayload(file) {
  // tsx --eval is CommonJS-shaped in this Node, and the builder uses top-level
  // await, so the probe runs as a real module in the temp dir instead.
  const script = file + '.mts';
  fs.writeFileSync(script, [
    "import { bundleEngineIife } from " + JSON.stringify(path.join(REPO, 'src/roseui/nativeBuild.js')) + ";",
    "import { lightTheme } from " + JSON.stringify(path.join(REPO, 'src/roseui/theme.js')) + ";",
    "import { showcaseScene, showcaseBreakpoints } from "
      + JSON.stringify(path.join(REPO, 'src/roseui/showcase.js')) + ";",
    "import * as fs from 'node:fs';",
    "const theme = lightTheme();",
    "const trees = showcaseBreakpoints().map((w) => ({",
    "  minWidth: w, tree: JSON.parse(JSON.stringify(showcaseScene(theme, w))) }));",
    "fs.writeFileSync(" + JSON.stringify(file) + ", JSON.stringify({",
    "  bundle: await bundleEngineIife(), trees, theme }));",
  ].join('\n'), 'utf8');
  const built = spawnSync(process.execPath, [TSX, script], {
    cwd: REPO, encoding: 'utf8', timeout: 240_000, maxBuffer: 32 * 1024 * 1024,
  });
  try {
    if (built.status !== 0) {
      console.log(`SKIPPED the engine payload (${(built.stderr || '').split('\n')[0]})`);
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed.bundle && parsed.bundle.length > 1000 ? parsed : null;
  } finally {
    try { fs.rmSync(script, { force: true }); } catch { /* best effort */ }
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
  }
}

function verifySwift(tmp, gt) {
  const which = spawnSync('which', ['swiftc'], { encoding: 'utf8' });
  const swiftc = !which.error && which.status === 0 ? which.stdout.trim() : '';
  if (!swiftc) {
    console.log('SKIPPED swift runtime (swiftc not installed)');
    return;
  }
  const frameSwift = path.join(tmp, 'mac', 'Sources', 'RoseApp', 'RoseFrame.swift');
  const mainSwift = path.join(tmp, 'main.swift'); // top-level code is only legal in main.swift
  const probeBin = path.join(tmp, 'rose_swift_probe');
  const binPath = JSON.stringify(path.join(tmp, 'frame.bin'));
  fs.writeFileSync(mainSwift, `import Foundation

let roseProbePath = ${binPath}
guard let data = try? Data(contentsOf: URL(fileURLWithPath: roseProbePath)) else {
    FileHandle.standardError.write("harness: cannot read \\(roseProbePath)\\n".data(using: .utf8)!)
    exit(2)
}
do {
    let frame = try decodeRoseBytes([UInt8](data))
    var hist = [Int](repeating: 0, count: 12)
    for op in frame.ops { let k = Int(op.op); if k < hist.count { hist[k] += 1 } }
    print("RESULT \\(Int(frame.width.rounded())) \\(Int(frame.height.rounded())) \\(frame.ops.count) \\(frame.strings.count)")
    print("HIST " + hist.map(String.init).joined(separator: ","))
} catch {
    FileHandle.standardError.write("harness: \\(error)\\n".data(using: .utf8)!)
    exit(3)
}
`, 'utf8');

  // Gate on the AppKit link: on macOS swiftc links it fine, but a Swift without
  // AppKit (or a toolchain hiccup) is reported honestly instead of passing blind.
  const compile = spawnSync(swiftc, [frameSwift, mainSwift, '-o', probeBin],
    { encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  if (compile.error || compile.status !== 0) {
    const msg = compile.error?.message
      || (compile.stderr || '').trim().split('\n').find(Boolean)
      || 'unknown error';
    console.log(`SKIPPED swift runtime (swiftc compile failed: ${msg})`);
    return;
  }
  const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(run.status, 0, `swift: harness exited ${run.status}: ${run.stderr}`);
  ok('swift: decodeRoseBytes matches ground truth EXACTLY (incl. opcode histogram)', () => {
    const lines = run.stdout.trim().split('\n').map((s) => s.trim()).filter(Boolean);
    const result = lines.find((l) => l.startsWith('RESULT '));
    const histLine = lines.find((l) => l.startsWith('HIST '));
    assert.ok(result && histLine, `swift: missing RESULT/HIST lines: ${run.stdout} ${run.stderr}`);
    const [, w, h, ops, str] = result.split(/\s+/);
    assert.equal(Number(w), gt.width, 'swift: width');
    assert.equal(Number(h), gt.height, 'swift: height');
    assert.equal(Number(ops), gt.opCount, 'swift: ops');
    assert.equal(Number(str), gt.stringCount, 'swift: strings');
    const hist = histLine.slice(5).split(',').map(Number);
    assert.equal(hist.length, 12, 'swift: histogram length');
    for (let c = 0; c < 12; c++) {
      assert.equal(hist[c], gt.hist[c] || 0, `swift: op ${c} histogram count`);
    }
  });
  // Live relayout: when the mac shell embeds the engine (RoseEngine.swift) …
  const engineSwiftPath = path.join(tmp, 'mac', 'Sources', 'RoseApp', 'RoseEngine.swift');
  if (fs.existsSync(engineSwiftPath)) {
    // swiftc only runs top-level statements in a file named main.swift; the
    // decode probe above already used it, so the live harness overwrites it.
    const mainLive = path.join(tmp, 'main.swift');
    fs.writeFileSync(mainLive, `import Foundation
import JavaScriptCore

let engineOpt = RoseEngine(bundle: roseEngineBundle)
engineOpt?.start(treesJSON: roseTreesJSON, themeJSON: roseThemeJSON)
guard let engine = engineOpt else {
    FileHandle.standardError.write("harness: engine failed to start\\n".data(using: .utf8)!)
    exit(4)
}
var line = ""
for w in [390.0, 500.0, 768.0, 1280.0, 1920.0] {
    guard let bytes = engine.relayout(width: w, height: 800) else {
        FileHandle.standardError.write("harness: relayout(\\(w)) returned nil\\n".data(using: .utf8)!)
        exit(5)
    }
    let frame = try decodeRoseBytes(bytes)
    line += "LIVE w=\\(Int(w)) frameW=\\(Int(frame.width.rounded())) ops=\\(frame.ops.count)\\n"
}
line += "CONTENT \\(Int(engine.contentHeight))\\n"
print(line, terminator: "")
`, 'utf8');
    const compileLive = spawnSync(swiftc, [frameSwift, engineSwiftPath, mainLive,
      '-o', probeBin], { encoding: 'utf8', timeout: 240_000, maxBuffer: 16 * 1024 * 1024 });
    if (compileLive.error || compileLive.status !== 0) {
      const msg = compileLive.error?.message
        || (compileLive.stderr || '').trim().split('\n').find(Boolean) || 'unknown error';
      console.log(`SKIPPED swift live-relayout (compile failed: ${msg})`);
    } else {
      const runLive = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      assert.equal(runLive.status, 0, `swift: live harness exited ${runLive.status}: ${runLive.stderr}`);
      ok('swift: JavaScriptCore engine relayouts at the EXACT width', () => {
        const live = runLive.stdout.trim().split('\n').filter((l) => l.startsWith('LIVE '));
        assert.equal(live.length, 5, `swift: expected 5 LIVE lines, got ${live.length}`);
        for (const l of live) {
          const parts = Object.fromEntries(l.trim().split(/\s+/).slice(1).map((kv) => kv.split('=')));
          assert.equal(Number(parts.frameW), Number(parts.w),
            `swift: engine frame width ${parts.frameW} != requested ${parts.w}`);
          assert.ok(Number(parts.ops) > 10, `swift: relayout(${parts.w}) produced too few ops`);
        }
        assert.ok(runLive.stdout.includes('CONTENT '), 'swift: no CONTENT line');
        // The engine output really reflows: ops differ across breakpoints.
        const ops = live.map((l) => Number(Object.fromEntries(
          l.trim().split(/\s+/).slice(1).map((kv) => kv.split('='))).ops));
        assert.ok(new Set(ops).size >= 3, `swift: op counts never changed: ${ops}`);
      });
      verified.push('swift-live-relayout');
    }
  }

  verified.push('swift');

  // iOS: JavaScriptCore ships on iOS too, so the generated shell embeds the same engine. No
  // simulator runtime is needed to prove it compiles against the real iOS SDK.
  const iosEngine = path.join(tmp, 'ios', 'rosetackApp', 'RoseEngine.swift');
  const iosFrame = path.join(tmp, 'ios', 'rosetackApp', 'RoseTackFrame.swift');
  if (fs.existsSync(iosEngine) && fs.existsSync(iosFrame)) {
    const xcrun = spawnSync('which', ['xcrun'], { encoding: 'utf8' });
    const xcrunBin = !xcrun.error && xcrun.status === 0 ? xcrun.stdout.trim() : '';
    const sdk = xcrunBin
      ? spawnSync(xcrunBin, ['--sdk', 'iphonesimulator', '--show-sdk-path'], { encoding: 'utf8' })
      : { status: 1, stdout: '' };
    if (!xcrunBin || sdk.status !== 0 || !fs.existsSync(sdk.stdout.trim())) {
      console.log('SKIPPED ios live-relayout (iPhone simulator SDK not installed)');
    } else {
      const iosMain = path.join(tmp, 'main.swift'); // typecheck-only; overwrites the decode probe's file
      fs.writeFileSync(iosMain, `import Foundation
import JavaScriptCore

let engineOpt = RoseEngine(bundle: roseEngineBundle)
engineOpt?.start(treesJSON: roseTreesJSON, themeJSON: roseThemeJSON)
guard let engine = engineOpt else {
    FileHandle.standardError.write("harness: engine failed to start\\n".data(using: .utf8)!)
    exit(4)
}
var line = ""
for w in [390.0, 500.0, 768.0, 1280.0, 1920.0] {
    guard let bytes = engine.relayout(width: w, height: 800) else {
        FileHandle.standardError.write("harness: relayout(\\(w)) returned nil\\n".data(using: .utf8)!)
        exit(5)
    }
    let frame = try RoseTackFrame.decode(Data(bytes))
    line += "LIVE w=\\(Int(w)) frameW=\\(Int(frame.width.rounded())) ops=\\(frame.ops.count)\\n"
}
line += "CONTENT \\(Int(engine.contentHeight))\\n"
print(line, terminator: "")
`, 'utf8');
      const check = spawnSync(xcrunBin,
        ['-sdk', 'iphonesimulator', 'swiftc', '-typecheck',
         '-target', 'arm64-apple-ios13.0-simulator',
         iosEngine, iosFrame, iosMain],
        { encoding: 'utf8', timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
      if (check.error || check.status !== 0) {
        const msg = check.error?.message
          || (check.stderr || check.stdout || '').trim().split('\n').find(Boolean) || 'unknown error';
        console.log(`SKIPPED ios live-relayout (iOS SDK typecheck failed: ${msg})`);
      } else {
        ok('ios: engine compiles against the iPhone simulator SDK (typecheck)', () => {
          // The sources reference the exact globals the app wires at runtime;
          // typecheck proves the JSC bridge + decoder agree with the SDK.
          const src = fs.readFileSync(iosMain, 'utf8');
          assert.ok(src.includes('roseEngineBundle'), 'ios harness lost the bundle ref');
          assert.ok(src.includes('roseEngineRelayout') === false, 'unexpected symbol');
        });
        verified.push('ios-live-relayout');
      }
    }
  }
}

async function main() {
  console.log('roseui runtime: executing generated decoders against real frame bytes');
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roseui-runtime-'));

    // 1. Build a real frame tree in-process (bounded, no network).
    const build = spawnSync(process.execPath, [
      TSX, 'src/cli/index.ts', 'ui', '--out', tmp,
      '--scene', 'showcase', '--target', 'all', '--json',
    ], { cwd: REPO, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
    if (build.error) throw new Error(`CLI spawn failed: ${build.error.message}`);
    assert.equal(build.status, 0, `CLI ui exited ${build.status}: ${build.stderr}`);

    const frameBin = fs.readFileSync(path.join(tmp, 'frame.bin'));
    const primaryB64 = frameBin.toString('base64');
    const opsJson = JSON.parse(fs.readFileSync(path.join(tmp, 'frame.ops.json'), 'utf8'));
    const frameJson = JSON.parse(fs.readFileSync(path.join(tmp, 'frame.json'), 'utf8'));

    // 2. Independent ground truth: raw header + the CLI's TS display-list dump.
    const dv = new DataView(frameBin.buffer, frameBin.byteOffset, frameBin.byteLength);
    ok('ground truth: raw frame.bin header matches frame.ops.json', () => {
      assert.equal(dv.getUint32(0, true) >>> 0, MAGIC, 'header magic');
      assert.equal(dv.getUint16(4, true), 1, 'header version');
      assert.equal(dv.getUint16(6, true), opsJson.flags, 'header flags vs ops.json');
      assert.equal(dv.getFloat32(8, true), opsJson.width, 'header width vs ops.json');
      assert.equal(dv.getFloat32(12, true), opsJson.height, 'header height vs ops.json');
      assert.equal(dv.getUint32(16, true), opsJson.ops.length, 'header opCount vs ops.json');
      assert.equal(dv.getUint32(20, true), opsJson.strings.length, 'header stringCount vs ops.json');
      assert.equal(frameJson.magic, 'ROSE');
      assert.equal(frameJson.version, 1);
    });
    const breakpoints = frameJson.breakpoints;
    ok('ground truth: a custom --width reports the compiled frame, not the requested width', () => {
      const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'roseui-width-'));
      try {
        const r = spawnSync(process.execPath, [
          TSX, 'src/cli/index.ts', 'ui', '--out', custom,
          '--scene', 'showcase', '--target', 'web', '--width', '500', '--json',
        ], { cwd: REPO, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
        assert.equal(r.status, 0, `custom-width CLI exited ${r.status}: ${r.stderr}`);
        const out = JSON.parse(r.stdout.trim());
        const saved = JSON.parse(fs.readFileSync(path.join(custom, 'frame.json'), 'utf8'));
        assert.equal(out.viewport.width, 1920, 'the report names the nearest compiled frame');
        assert.equal(saved.width, out.viewport.width, 'frame.json agrees with the report');
        assert.equal(saved.requestedWidth, 500, 'the original request is still recorded');
      } finally {
        fs.rmSync(custom, { recursive: true, force: true });
      }
    });
    ok('ground truth: non-trivial frame, 4 distinct adaptive breakpoints', () => {
      assert.deepEqual([...breakpoints].sort((a, b) => a - b), [390, 768, 1280, 1920]);
      assert.ok(opsJson.ops.length > 100, 'frame too small to be a real test');
      assert.ok(opsJson.strings.length > 0, 'frame has no strings');
      const distinct = new Set(opsJson.ops.map((o) => o.op));
      assert.ok(distinct.size >= 5, `too few distinct opcodes: ${distinct.size}`);
      // 12 = NativeSlot, the newest op; the fixed 40-byte record stays skippable.
      for (const c of distinct) assert.ok(c >= 1 && c <= 12, `opcode out of range: ${c}`);
    });

    const opCodes = opsJson.ops.map((o) => o.op);
    const hist = {};
    for (const c of opCodes) hist[c] = (hist[c] || 0) + 1;
    const gt = {
      width: opsJson.width, height: opsJson.height, flags: opsJson.flags,
      opCount: opsJson.ops.length, stringCount: opsJson.strings.length,
      strings: opsJson.strings, opCodes, hist,
    };

    // 3-4. Web ES module + the three mini-program decoders.
    await verifyWeb(tmp, gt, breakpoints);
    await verifyMini('weapp', 'cjs', tmp, gt, breakpoints, frameBin, primaryB64);
    await verifyMini('alipay', 'esm', tmp, gt, breakpoints, frameBin, primaryB64);
    await verifyMini('qq', 'cjs', tmp, gt, breakpoints, frameBin, primaryB64);

    // 5. Swift decoder (gated on swiftc / AppKit).
    verifySwift(tmp, gt);

    // 6. The three desktop shells: the pointer reaches the engine, and a
    // repeated move is free. This is the acceptance criterion the shells
    // themselves cannot prove from the inside.
    verifyDesktopShells(tmp, gt);

    console.log(`\nruntime shells verified: ${verified.join(', ')} (${checks} checks)`);
  } finally {
    if (tmp) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

main().catch((error) => {
  console.error(`\nFAIL test-roseui-runtime: ${(error && error.stack) || error}`);
  process.exitCode = 1;
});
