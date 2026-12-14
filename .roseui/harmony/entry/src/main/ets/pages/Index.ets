// roseui ROSE FRAME v1 logical viewport: 1280 x 2200 @ density 2
// Live relayout: the host repaints the exact viewport on every change.
import { RoseEngineHost } from '../rosetack/RoseEngineHost';
import { RoseTackCanvas } from '../rosetack/RoseTackCanvas';

@Entry
@Component
struct Index {
  private host: RoseEngineHost = new RoseEngineHost();
  @Ref private canvas: RoseTackCanvas = new RoseTackCanvas();
  @State private fieldAction: string = '';
  @State private fieldX: number = 0;
  @State private fieldY: number = 0;
  @State private fieldW: number = 0;
  @State private fieldH: number = 0;
  @State private fieldValue: string = '';

  /** All engine work ends in a frame from the JSON bridge. */
  private relayoutFrame(): void {
    this.host.relayout(1280, 2200, (bytes: number[]) => {
      this.canvas.acceptFrame(bytes);
    });
  }

  /** Slider tap-x -> value ratio through the engine-reported node box. */
  private applySlider(action: string, x: number): void {
    this.host.roseuiNodeRect(action, (rect) => {
      if (rect === null || rect.w <= 0) {
        return;
      }
      const ratio = Math.max(0, Math.min(1, (x - rect.x) / Math.max(1, rect.w)));
      this.host.roseuiSetValue(action, ratio, () => {
        this.relayoutFrame();
      });
    });
  }

  private fieldOnChange(value: string): void {
    if (this.fieldAction === '') return;
    this.host.roseuiSetText(this.fieldAction, value, () => {
      this.relayoutFrame();
    });
  }

  aboutToAppear(): void {
    this.relayoutFrame();
    // A touch-down carries no action: the engine bridge identifies a Slider
    // and arms the canvas for the following touch-moves.
    this.canvas.onEngineDrag = (action: string, x: number, y: number) => {
      if (action === '') {
        this.host.roseuiHitTest(x, y, (hit) => {
          if (hit !== null && hit.kind === 19) {
            this.canvas.setEngineDragAction(hit.action);
            this.applySlider(hit.action, x);
          }
        });
      } else {
        this.applySlider(action, x);
      }
    };
    // A text field hit positions the keyboard-capturing overlay.
    this.canvas.onEngineFocus = (action: string, x: number, y: number,
                                 w: number, h: number) => {
      this.fieldAction = action;
      this.fieldX = x;
      this.fieldY = y;
      this.fieldW = w;
      this.fieldH = h;
      this.host.roseuiNodeText(action, (text) => {
        this.fieldValue = text;
      });
      this.host.roseuiSetFocus(action, () => { this.relayoutFrame(); });
    };
    // Taps run the engine semantics (the same state the web and native
    // shells write), then the relayout repaints through the frame callback.
    this.canvas.onEngineTap = (action: string, x: number, y: number) => {
      // Only the engine knows the authored action id and the PARENT Tabs
      // action a band belongs to (the frame carries painted text, not ids).
      this.host.roseuiHitTest(x, y, (hit) => {
        const done = () => { this.relayoutFrame(); };
        // A null hit means disabled or empty: never fall back to the op-scan
        // action, which would activate a control the engine refused.
        if (hit === null) {
          if (this.fieldAction !== '') {
            this.fieldAction = '';
            this.host.roseuiSetFocus(null, done);
          } else {
            done();
          }
          return;
        }
        if (this.fieldAction !== '' && hit.kind !== 17) {
          this.fieldAction = '';
          this.host.roseuiSetFocus(null, () => {});
        }
        const tabsAction: string = hit.tabsAction !== undefined ? hit.tabsAction : '';
        if (tabsAction.length > 0 && hit.tabsIndex !== undefined && hit.tabsIndex >= 0) {
          // The engine reports the REAL band ordinal; widths can differ.
          this.host.roseuiSelect(tabsAction, hit.tabsIndex, done);
          return;
        }
        if (tabsAction.length > 0) {
          // Older engine: estimate from the parent box.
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
    };
  }

  build() {
    Column() {
      RoseTackCanvas()
      // Invisible native field: ArkUI owns the keyboard/IME, the engine owns
      // the painted glyphs. It is mounted only while a field is focused.
      if (this.fieldAction !== '') {
        TextInput({ text: this.fieldValue })
          .id('roseuiField')
          .position({ x: this.fieldX, y: this.fieldY })
          .width(this.fieldW)
          .height(this.fieldH)
          .defaultFocus(true)
          .opacity(0)
          .onChange((value: string) => { this.fieldOnChange(value); })
          .onBlur(() => {
            this.fieldAction = '';
            this.host.roseuiSetFocus(null, () => { this.relayoutFrame(); });
          })
      }
      // Hidden ArkWeb host: the JSON bridge lives here; the field above and
      // this mounted component share the one controller.
      RoseEngineHost()
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FFFFFFFF')
  }
}
