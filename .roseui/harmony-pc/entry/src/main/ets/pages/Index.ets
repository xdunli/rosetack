// roseui ROSE FRAME v1 PC entry. Logical viewport: 1280 x 2200 @ density 2
import { RoseEngineHost } from '../rosetack/RoseEngineHost';
import { PcWindowState, pcWindowController, roseKeyToAction } from '../pc/WindowController';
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
  /** The action id the pointer last resolved to, so a move inside one control
   *  does not repaint. The engine owns the resolution. */
  private hoverAction: string = '';
  private frame: RoseFrame = roseEmbeddedFrame();
  private sink: RoseActionSink = new PcActionSink();
  private host: RoseEngineHost = new RoseEngineHost();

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
    // Live relayout: the host repaints the exact content area; the frame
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
    // Fit the authored width and reserve the real document height; the
    // Scroll viewer below owns vertical panning.
    this.scaleX = contentW / Math.max(1, this.frame.width);
    this.scaleY = this.scaleX;
    this.canvasH = Math.max(1, this.frame.height * this.scaleY);
    this.status = state.width + 'x' + state.height + ' dpr=' + state.dpr;
  }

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
              onEngineTap: (action: string, x: number, y: number) => {
                this.onCanvasTap(action, x, y);
              },
            })
          }
          .width('100%')
          .height(this.canvasH)
          .onHover((isHover: boolean) => {
            // Leaving the canvas lifts the pointer; the engine reverts the
            // frame to the authored state on the next relayout.
            if (!isHover && this.hoverAction.length > 0) {
              this.onCanvasHover(Number.NaN, Number.NaN);
            }
          })
          .onMouse((event: MouseEvent) => {
            this.onCanvasHover(event.x / this.scaleX, event.y / this.scaleY);
          })
        }
        .width('100%')
        .height('100%')
        .scrollBar(BarState.Auto)
      }
      .width('100%')
      .layoutWeight(1)
      // Hidden ArkWeb host: the JSON bridge lives here; the field above
      // and this mounted component share the one controller.
      RoseEngineHost()
    }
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
