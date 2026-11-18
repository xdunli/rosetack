/**
 * roseui platform shell: HarmonyOS PC / 2in1 (ArkTS + ArkUI Canvas).
 *
 * Shares the frozen ROSE FRAME v1 decoder and painter with the phone shell, but
 * the application itself is a desktop-class one: window resize with adaptive
 * relayout, pointer hover highlighting, keyboard shortcuts, a second ability /
 * sub-window, a 960vp minimum window, a menu bar and a sidebar+content split.
 */
import { Buffer } from 'node:buffer';
import { engineHostEts } from './harmony.js';
import type { RoseShell, RoseShellOptions } from '../contract.js';
import { roseFrameEts, rosePainterEts } from './harmony.js';

export const CAPABILITIES: readonly string[] = [
  'harmonyos', 'arkts', 'arkui-canvas', '2in1', 'pc', 'tablet',
  'window-resize', 'adaptive-relayout', 'pointer-hover', 'engine-hover-state',
  'keyboard-shortcuts', 'multi-window', 'menu-bar', 'sidebar-layout',
  'decoder-v1', 'touch-actions',
];

function q(value: string): string {
  return JSON.stringify(value);
}

function pcCanvasEts(): string {
  return String.raw`import { RoseFrame, roseString, roseEmbeddedFrame, roseHit, roseDispatchAction } from './RoseTackFrame';
${rosePainterEts().replace("import { RoseFrame, roseString } from './RoseTackFrame';\n", '')}
@Component
export struct RoseTackCanvas {
  @Prop @Watch('onStateChange') scaleX: number = 1;
  @Prop @Watch('onStateChange') scaleY: number = 1;
  @Prop @Watch('onStateChange') offsetX: number = 0;
  @Prop @Watch('onStateChange') offsetY: number = 0;
  private settings: RenderingContextSettings = new RenderingContextSettings(true);
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.settings);
  private frame: RoseFrame = roseEmbeddedFrame();
  /** Set by the page: canvas clicks reach the engine through the JSON bridge. */
  onEngineTap: ((action: string, x: number, y: number) => void) | null = null;

  private onStateChange(): void {
    this.repaint();
  }

  private repaint(): void {
    rosePaintOps(this.ctx, this.frame, this.scaleX, this.scaleY,
      this.offsetX, this.offsetY);
  }

  build() {
    Canvas(this.ctx)
      .width('100%')
      .height('100%')
      .backgroundColor('#FFFFFFFF')
      .onReady(() => {
        this.repaint();
      })
      .onClick((event: ClickEvent) => {
        const hx = (event.x - this.offsetX) / this.scaleX;
        const hy = (event.y - this.offsetY) / this.scaleY;
        const hit = roseHit(this.frame, hx, hy);
        if (hit.found) {
          roseDispatchAction(hit.node, hit.action);
          if (this.onEngineTap !== null) {
            this.onEngineTap(hit.action, hx, hy);
          }
        }
      })
  }
}
`;
}

function windowControllerEts(appId: string): string {
  return String.raw`import window from '@ohos.window';
import common from '@ohos.app.ability.common';
import Want from '@ohos.app.ability.Want';

export interface PcWindowState {
  width: number;
  height: number;
  dpr: number;
}
export type PcListener = (state: PcWindowState) => void;

/** Owns the PC window stage: resize events, limits and the second window. */
export class PcWindowController {
  private stage: window.WindowStage | null = null;
  private main: window.Window | null = null;
  private sub: window.Window | null = null;
  private state: PcWindowState = { width: 1280, height: 800, dpr: 1 };
  private listeners: PcListener[] = [];

  onCreate(stage: window.WindowStage): void {
    this.stage = stage;
    const win = stage.getMainWindowSync();
    this.main = win;
    try {
      win.setWindowLimits({ minWidth: 960, minHeight: 600, maxWidth: 0, maxHeight: 0 });
    } catch (e) {
      console.error('roseui setWindowLimits: ' + JSON.stringify(e));
    }
    win.on('windowSizeChange', (size: window.Size) => {
      this.state = {
        width: Math.max(960, size.width),
        height: Math.max(600, size.height),
        dpr: this.state.dpr,
      };
      this.emit();
    });
    const rect = win.getWindowProperties().windowRect;
    this.state = {
      width: Math.max(960, rect.width),
      height: Math.max(600, rect.height),
      dpr: this.state.dpr,
    };
    this.emit();
  }

  private emit(): void {
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i](this.state);
    }
  }

  subscribe(listener: PcListener): void {
    this.listeners.push(listener);
    listener(this.state);
  }

  current(): PcWindowState {
    return this.state;
  }

  /** Multi-window path 1: an in-process sub-window hosting pages/Secondary. */
  openSecondaryWindow(): void {
    if (this.stage === null) {
      return;
    }
    if (this.sub !== null) {
      this.sub.showWindow();
      return;
    }
    this.stage.createSubWindow('roseui-secondary', (err, sub) => {
      if (err.code) {
        console.error('roseui createSubWindow: ' + JSON.stringify(err));
        return;
      }
      this.sub = sub;
      sub.setUIContent('pages/Secondary', (loadErr) => {
        if (loadErr.code) {
          console.error('roseui secondary loadContent: ' + JSON.stringify(loadErr));
        }
      });
      sub.resize(960, 640);
      sub.moveWindowTo(120, 120);
      sub.showWindow();
    });
  }

  /** Multi-window path 2: start the declared second ability in its own window. */
  startSecondaryAbility(context: common.UIAbilityContext): void {
    const want: Want = {
      bundleName: ${appId},
      abilityName: 'SecondaryAbility',
      moduleName: 'entry',
      parameters: { source: 'roseui-pc-shortcut' },
    };
    context.startAbility(want, (err) => {
      if (err.code) {
        console.error('roseui startAbility: ' + JSON.stringify(err));
      }
    });
  }
}

let controller: PcWindowController | null = null;
export function pcWindowController(): PcWindowController {
  if (controller === null) {
    controller = new PcWindowController();
  }
  return controller;
}

/** ArkUI onKeyEvent -> stable action ids. KEYCODE_1..9 are 2001..2009. */
export function roseKeyToAction(event: KeyEvent): string {
  let text = '';
  if (event.keyText !== undefined && event.keyText !== null) {
    text = event.keyText.toUpperCase();
  }
  if (text === 'N') {
    return 'action:new-window';
  }
  if (text === 'W') {
    return 'action:close-window';
  }
  if (text === 'R') {
    return 'action:refresh';
  }
  if (text === 'F') {
    return 'action:find';
  }
  if (text === 'S') {
    return 'action:sidebar';
  }
  const digit = event.keyCode - 2000;
  if (digit >= 1 && digit <= 9) {
    return 'node:' + digit;
  }
  return '';
}
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const appId = q(opts.appId);
  const appName = q(opts.appName);
  const version = q(opts.version);
  const frame = Buffer.from(opts.frame).toString('base64');
  const width = String(opts.viewport.width);
  const height = String(opts.viewport.height);
  const density = String(opts.viewport.density);

  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  const files: Record<string, string> = {
    'AppScope/app.json5': String.raw`{
  "app": {
    "bundleName": ${appId},
    "vendor": "roseui-pc",
    "versionCode": 10000,
    "versionName": ${version},
    "label": "$string:app_name",
    "minAPIVersion": 12,
    "targetAPIVersion": 14
  }
}
`,
    'entry/src/main/module.json5': String.raw`{
  "module": {
    "name": "entry",
    "type": "entry",
    "description": "$string:module_desc",
    "mainElement": "EntryAbility",
    "deviceTypes": ["2in1", "pc", "tablet"],
    "deliveryWithInstall": true,
    "installationFree": false,
    "pages": "$profile:main_pages",
    "requestPermissions": [],
    "abilities": [
      {
        "name": "EntryAbility",
        "srcEntry": "./ets/entryability/EntryAbility.ets",
        "description": "$string:EntryAbility_desc",
        "label": "$string:EntryAbility_label",
        "exported": true,
        "startWindowBackground": "$color:start_window_background",
        "metadata": [
          { "name": "roseui.minWindowWidth", "value": "960" },
          { "name": "roseui.minWindowHeight", "value": "600" }
        ],
        "skills": [
          { "entities": ["entity.system.home"], "actions": ["action.system.home"] }
        ]
      },
      {
        "name": "SecondaryAbility",
        "srcEntry": "./ets/entryability/SecondaryAbility.ets",
        "description": "$string:SecondaryAbility_desc",
        "label": "$string:SecondaryAbility_label",
        "exported": false,
        "startWindowBackground": "$color:start_window_background",
        "skills": []
      }
    ]
  }
}
`,
    'oh-package.json5': String.raw`{
  "name": ${appId},
  "version": ${version},
  "description": "roseui ROSE FRAME v1 HarmonyOS PC / 2in1 shell",
  "main": "",
  "author": "roseui",
  "license": "MIT",
  "dependencies": {},
  "devDependencies": {
    "@ohos/hvigor": "5.0.0",
    "@ohos/hvigor-ohos-plugin": "5.0.0"
  }
}
`,
    'build-profile.json5': String.raw`{
  "app": {
    "signingConfigs": [],
    "products": [
      {
        "name": "pc",
        "signingConfig": "default",
        "compatibleSdkVersion": "5.0.2(14)",
        "runtimeOS": "HarmonyOS",
        "deviceTypes": ["2in1", "pc", "tablet"],
        "buildOption": {
          "strictMode": { "caseSensitiveCheck": true, "useNormalizedOHMUrl": true }
        }
      }
    ],
    "buildModeSet": [{ "name": "debug" }, { "name": "release" }]
  },
  "modules": [
    {
      "name": "entry",
      "srcPath": "./entry",
      "targets": [{ "name": "pc", "applyToProducts": ["pc"] }]
    }
  ]
}
`,
    'hvigorfile.ts': String.raw`import { appTasks } from '@ohos/hvigor-ohos-plugin';

export default {
  system: appTasks,
  plugins: [],
};
`,
    'entry/src/main/ets/entryability/EntryAbility.ets': String.raw`import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import { pcWindowController } from '../pc/WindowController';

export default class EntryAbility extends UIAbility {
  onWindowStageCreate(windowStage: window.WindowStage): void {
    pcWindowController().onCreate(windowStage);
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        console.error('roseui loadContent failed: ' + JSON.stringify(err));
      }
    });
  }

  onWindowStageDestroy(): void {
    console.info('roseui PC window stage destroyed');
  }
}
`,
    'entry/src/main/ets/entryability/SecondaryAbility.ets': String.raw`import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';

export default class SecondaryAbility extends UIAbility {
  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Secondary', (err) => {
      if (err.code) {
        console.error('roseui secondary loadContent failed: ' + JSON.stringify(err));
      }
    });
  }
}
`,
    'entry/src/main/ets/pages/Index.ets': String.raw`// roseui ROSE FRAME v1 PC entry. Logical viewport: ${width} x ${height} @ density ${density}
${live ? `import { RoseEngineHost } from '../rosetack/RoseEngineHost';
` : ''}import { PcWindowState, pcWindowController, roseKeyToAction } from '../pc/WindowController';
import { RoseTackCanvas } from '../rosetack/RoseTackCanvas';
import {
  RoseFrame, RoseActionSink, roseEmbeddedFrame, roseDecodeFrame, roseHit,
  roseSetActionSink, roseDispatchAction,
} from '../rosetack/RoseTackFrame';

class PcActionSink implements RoseActionSink {
  onAction(node: number, action: string): void {
    console.info('roseui PC action ' + action + ' node=' + node);
    if (action === 'action:new-window') {
      pcWindowController().openSecondaryWindow();
    }
  }
}

@Entry
@Component
struct Index {
  @State private winW: number = 1280;
  @State private winH: number = 800;
  @State private sidebarWidth: number = 280;
  @State private menuHeight: number = 40;
  @State private scaleX: number = 1;
  @State private scaleY: number = 1;
  @State private canvasH: number = 1;
  @State private status: string = 'ready';
${live ? `  /** The action id the pointer last resolved to, so a move inside one control
   *  does not repaint. The engine owns the resolution. */
  private hoverAction: string = '';
` : ''}  private frame: RoseFrame = roseEmbeddedFrame();
  private sink: RoseActionSink = new PcActionSink();
${live ? '  private host: RoseEngineHost = new RoseEngineHost();\n' : ''}
  aboutToAppear(): void {
    roseSetActionSink(this.sink);
    pcWindowController().subscribe((state: PcWindowState) => {
      this.relayout(state);
    });
  }

  /** Adaptive relayout on every windowSizeChange. */
  private relayout(state: PcWindowState): void {
    this.winW = state.width;
    this.winH = state.height;
    this.sidebarWidth = state.width >= 1280 ? 280 : 220;
    this.menuHeight = state.width >= 960 ? 40 : 0;
    const contentW = Math.max(1, state.width - this.sidebarWidth);
    const contentH = Math.max(1, state.height - this.menuHeight);
${live ? `    // Live relayout: the host repaints the exact content area; the frame
    // arrives already sized to it, so the painter scale stays 1.
    if (this.host !== null) {
      this.host.relayout(contentW, contentH, (bytes: number[]) => {
        try {
          this.frame = roseDecodeFrame(new Uint8Array(bytes));
          this.scaleX = 1;
          this.scaleY = 1;
          this.canvasH = Math.max(1, contentH);
          this.status = state.width + 'x' + state.height + ' live';
        } catch (e) {
          // An unparseable answer keeps the last good frame.
        }
      });
      return;
    }
` : ''}    // Fit the authored width and reserve the real document height; the
    // Scroll viewer below owns vertical panning.
    this.scaleX = contentW / Math.max(1, this.frame.width);
    this.scaleY = this.scaleX;
    this.canvasH = Math.max(1, this.frame.height * this.scaleY);
    this.status = state.width + 'x' + state.height + ' dpr=' + state.dpr;
  }
${live ? `
  /** Pointer hover: report the POSITION and let the engine resolve it. The
   *  engine re-resolves after every relayout, so a scroll keeps the hover on
   *  whatever is actually under the cursor - a shell-side hit test would pin
   *  the tint to the row that scrolled away. */
  private onCanvasHover(x: number, y: number): void {
    const hasPoint = Number.isFinite(x) && Number.isFinite(y);
    this.host.roseuiHoveredAction((before: string | null) => {
      const was: string = before !== null ? before : '';
      this.host.roseuiSetPointer(hasPoint ? x : null, hasPoint ? y : null, () => {
        this.host.roseuiHoveredAction((after: string | null) => {
          const now: string = after !== null ? after : '';
          if (now === this.hoverAction && now === was) {
            return;
          }
          this.hoverAction = now;
          this.relayout(pcWindowController().current());
        });
      });
    });
  }

  /** Canvas clicks reach the engine only through the JSON bridge. */
  private onCanvasTap(action: string, x: number, y: number): void {
    this.host.roseuiHitTest(x, y, (hit) => {
      const done = () => { this.relayout(pcWindowController().current()); };
      // A null hit means disabled or empty: never activate a control the
      // engine refused.
      if (hit === null) { done(); return; }
      const tabsAction: string = hit.tabsAction !== undefined ? hit.tabsAction : '';
      if (tabsAction.length > 0 && hit.tabsIndex !== undefined && hit.tabsIndex >= 0) {
        this.host.roseuiSelect(tabsAction, hit.tabsIndex, done);
        return;
      }
      if (tabsAction.length > 0) {
        const bandCount: number = hit.tabsCount !== undefined && hit.tabsCount > 0
          ? hit.tabsCount : 3;
        this.host.roseuiNodeRect(tabsAction, (rect) => {
          if (rect !== null && rect.w > 0) {
            const idx = Math.max(0, Math.min(bandCount - 1,
              Math.floor((x - rect.x) / (rect.w / bandCount))));
            this.host.roseuiSelect(tabsAction, idx, done);
          } else {
            done();
          }
        });
        return;
      }
      this.host.roseuiToggle(hit.action, done);
    });
  }
` : ''}
  build() {
    Column() {
      Row() {
        Text('File').fontSize(14).margin({ right: 16 })
        Text('Edit').fontSize(14).margin({ right: 16 })
        Text('View').fontSize(14).margin({ right: 16 })
        Text('Window').fontSize(14).margin({ right: 16 })
          .onClick(() => {
            pcWindowController().openSecondaryWindow();
          })
        Blank()
        Text(this.status).fontSize(12).fontColor('#FF666666')
      }
      .width('100%')
      .height(this.menuHeight)
      .padding({ left: 16, right: 16 })
      .backgroundColor('#FFF3F4F6')

      Row() {
        Column() {
          Text('Sidebar').fontSize(16).margin({ bottom: 12 })
          Text('Overview').fontSize(14)
            .onClick(() => { roseDispatchAction(0, 'action:overview'); })
          Text('Details').fontSize(14).margin({ top: 8 })
            .onClick(() => { roseDispatchAction(0, 'action:details'); })
          Text('New window').fontSize(14).margin({ top: 8 })
            .onClick(() => { pcWindowController().openSecondaryWindow(); })
        }
        .width(this.sidebarWidth)
        .height('100%')
        .padding(16)
        .backgroundColor('#FFFAFAFC')

        Scroll() {
          Stack() {
            RoseTackCanvas({
              scaleX: this.scaleX,
              scaleY: this.scaleY,
              offsetX: 0,
              offsetY: 0,
${live ? `              onEngineTap: (action: string, x: number, y: number) => {
                this.onCanvasTap(action, x, y);
              },
` : ''}            })
          }
          .width('100%')
          .height(this.canvasH)
${live ? `          .onHover((isHover: boolean) => {
            // Leaving the canvas lifts the pointer; the engine reverts the
            // frame to the authored state on the next relayout.
            if (!isHover && this.hoverAction.length > 0) {
              this.onCanvasHover(Number.NaN, Number.NaN);
            }
          })
          .onMouse((event: MouseEvent) => {
            this.onCanvasHover(event.x / this.scaleX, event.y / this.scaleY);
          })
` : ''}        }
        .width('100%')
        .height('100%')
        .scrollBar(BarState.Auto)
      }
      .width('100%')
      .layoutWeight(1)
${live ? `      // Hidden ArkWeb host: the JSON bridge lives here; the field above
      // and this mounted component share the one controller.
      RoseEngineHost()
` : ''}    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FFFFFFFF')
    .focusable(true)
    .defaultFocus(true)
    .onKeyEvent((event: KeyEvent) => {
      const action = roseKeyToAction(event);
      if (action.length === 0) {
        return;
      }
      if (action === 'action:new-window') {
        pcWindowController().openSecondaryWindow();
      } else if (action === 'action:refresh') {
        this.relayout(pcWindowController().current());
      } else {
        roseDispatchAction(0, action);
      }
    })
  }
}
`,
    'entry/src/main/ets/pages/Secondary.ets': String.raw`import { RoseTackCanvas } from '../rosetack/RoseTackCanvas';

@Entry
@Component
struct Secondary {
  build() {
    Column() {
      Text('roseui secondary window').fontSize(18).margin(12)
      Stack() {
        RoseTackCanvas({
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
        })
      }
      .width('100%')
      .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FFFFFFFF')
  }
}
`,
    'entry/src/main/ets/pc/WindowController.ets': windowControllerEts(appId),
    'entry/src/main/ets/rosetack/RoseTackFrame.ets': roseFrameEts(frame),
    'entry/src/main/ets/rosetack/RoseTackCanvas.ets': pcCanvasEts(),
    'entry/src/main/resources/base/profile/main_pages.json': String.raw`{
  "src": ["pages/Index", "pages/Secondary"]
}
`,
    'entry/src/main/resources/base/element/string.json': String.raw`{
  "string": [
    { "name": "app_name", "value": ${appName} },
    { "name": "module_desc", "value": "roseui HarmonyOS PC / 2in1 shell" },
    { "name": "EntryAbility_desc", "value": "PC ROSE FRAME v1 renderer" },
    { "name": "EntryAbility_label", "value": ${appName} },
    { "name": "SecondaryAbility_desc", "value": "Secondary ROSE window" },
    { "name": "SecondaryAbility_label", "value": "Rose Secondary" }
  ]
}
`,
    'entry/src/main/resources/base/element/color.json': String.raw`{
  "color": [
    { "name": "start_window_background", "value": "#FFFFFFFF" }
  ]
}
`,
    '.github/workflows/harmony-pc.yml': String.raw`name: harmony-pc-shell
on: [push, pull_request, workflow_dispatch]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Verify PC project layout and desktop-only handlers
        shell: bash
        run: |
          test -f AppScope/app.json5
          test -f entry/src/main/module.json5
          test -f entry/src/main/ets/pc/WindowController.ets
          test -f entry/src/main/ets/pages/Secondary.ets
          grep -q '2in1' entry/src/main/module.json5
          grep -q 'onKeyEvent' entry/src/main/ets/pages/Index.ets
          # Hover is an engine STATE, not a shell highlight: no shell keeps a
          # second highlight of its own on top of the painted frame.
          ! grep -q 'roseHoverNode' entry/src/main/ets/rosetack/RoseTackCanvas.ets
          ! grep -q 'hoveredNode' entry/src/main/ets/pages/Index.ets
${live ? `          # The live product reports the POINTER, not a node: the engine
          # re-resolves it after every relayout, so a scroll keeps the hover.
          grep -q 'roseuiSetPointer' entry/src/main/ets/pages/Index.ets
          grep -q 'onHover' entry/src/main/ets/pages/Index.ets
` : ''}
          grep -q 'windowSizeChange' entry/src/main/ets/pc/WindowController.ets
          # The live engine host ships with the shell since 0.3.0.
          test -f entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'roseInit()' entry/src/main/ets/rosetack/RoseEngineHost.ets
          # Static bridge assertions: ArkTS clicks must cross via JSON only.
          grep -q 'runJavaScript' entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'JSON.stringify' entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'onEngineTap' entry/src/main/ets/rosetack/RoseTackCanvas.ets
          grep -q 'this.host.roseuiHitTest' entry/src/main/ets/pages/Index.ets
      # DevEco Studio / hvigor build steps for the PC (2in1) product:
      #   export DEVECO_HOME=/opt/deveco-studio
      #   export PATH=$DEVECO_HOME/tools/node/bin:$DEVECO_HOME/tools/hvigor/bin:$PATH
      #   ohpm install --all
      #   hvigorw --mode module -p product=pc assembleHap
      #   hvigorw --mode project -p product=pc assembleApp
      - name: Build PC HAP with DevEco/hvigor
        shell: bash
        run: |
          if [ -x ./hvigorw ]; then
            ohpm install --all
            ./hvigorw --mode module -p product=pc assembleHap
          else
            echo "DevEco CLI missing. Install DevEco Studio, then run:"
            echo "  ohpm install --all"
            echo "  hvigorw --mode module -p product=pc assembleHap"
          fi
`,
  };

  // Live relayout: the same ArkWeb host the phone shell uses; the PC shell already rescales
  // on windowSizeChange, and the host repaints the exact window at that size.
  if (live) {
    files['entry/src/main/ets/rosetack/RoseEngineHost.ets'] = engineHostEts(
      opts.engineIife as string,
      JSON.stringify(opts.sceneTrees),
      JSON.stringify(opts.theme),
    );
  }

  return {
    files,
    entry: 'entry/src/main/ets/pages/Index.ets',
    capabilities: CAPABILITIES,
  };
}
