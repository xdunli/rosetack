import { RoseFrame, roseString, roseEmbeddedFrame, roseDecodeFrame, roseHit, roseDispatchAction } from './RoseTackFrame';
// roseui ROSE FRAME v1 canvas painter. Every opcode is painted in order.

export function roseColor(c: number): string {
  const a = (c >>> 24) & 0xff;
  const r = (c >>> 16) & 0xff;
  const g = (c >>> 8) & 0xff;
  const b = c & 0xff;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}

export function roseRoundPath(ctx: CanvasRenderingContext2D, x: number, y: number,
  w: number, h: number, radius: number): void {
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

export function rosePaintOps(ctx: CanvasRenderingContext2D, frame: RoseFrame,
  sx: number, sy: number, ox: number, oy: number): void {
  ctx.clearRect(0, 0, ctx.width, ctx.height);
  ctx.fillStyle = (frame.flags & 2) !== 0 ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, ctx.width, ctx.height);
  ctx.save();
  let depth = 0;
  for (let i = 0; i < frame.ops.length; i++) {
    const op = frame.ops[i];
    const x = ox + op.x * sx;
    const y = oy + op.y * sy;
    const w = op.w * sx;
    const h = op.h * sy;
    switch (op.op) {
      case 1: { // Rect
        ctx.fillStyle = roseColor(op.color);
        ctx.fillRect(x, y, w, h);
        break;
      }
      case 2: { // RoundedRect, param0 = radius
        roseRoundPath(ctx, x, y, w, h, op.p0 * sx);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      }
      case 3: { // Text, baseline = y + (h + fontSize * 0.72) / 2
        const size = Math.max(1, op.p0 * sy);
        ctx.font = Math.round(op.p1).toString() + ' ' + size.toFixed(2) + 'px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = roseColor(op.color);
        ctx.fillText(roseString(frame, op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case 4: { // Circle
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      }
      case 5: { // Line: w/h are absolute end coordinates
        const ex = ox + op.w * sx;
        const ey = oy + op.h * sy;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(ex, ey);
        ctx.lineWidth = Math.max(1, op.p0 * sx);
        ctx.strokeStyle = roseColor(op.color);
        ctx.stroke();
        break;
      }
      case 6: { // Image
        // shortcut: no PixelMap/asset loader in ArkTS canvas; when to upgrade: resolve
        // source ids via resourceManager.getMediaContent and call ctx.drawImage.
        const src = roseString(frame, op.text);
        ctx.fillStyle = 'rgba(0,0,0,0.06)';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = roseColor(op.color);
        ctx.lineWidth = 1;
        ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = roseColor(op.color);
        ctx.font = '12px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(src.length > 28 ? src.substring(0, 28) : src, x + 4, y + 16);
        break;
      }
      case 7: { // Shadow
        ctx.shadowBlur = Math.max(0, op.p0 * sx);
        ctx.shadowOffsetY = op.p1 * sy;
        ctx.shadowColor = roseColor(op.color);
        break;
      }
      case 8: { // Gradient: p1's 32 bits are the end ARGB
        const rad = op.p0 * Math.PI / 180;
        const dx = Math.cos(rad) * w;
        const dy = Math.sin(rad) * h;
        const grad = ctx.createLinearGradient(x, y, x + dx, y + dy);
        grad.addColorStop(0, roseColor(op.color));
        grad.addColorStop(1, roseColor(op.endColor));
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, w, h);
        break;
      }
      case 9: { // Clip pushes
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        depth += 1;
        break;
      }
      case 10: { // Restore pops
        if (depth > 0) {
          ctx.restore();
          depth -= 1;
        }
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        break;
      }
      case 11: { // Border: stroked rounded rect
        ctx.strokeStyle = roseColor(op.color);
        ctx.lineWidth = Math.max(1, op.p1 * sx);
        if (op.p0 > 0) {
          roseRoundPath(ctx, x, y, w, h, op.p0 * sx);
          ctx.stroke();
        } else {
          ctx.strokeRect(x, y, w, h);
        }
        break;
      }
      case 12: { // NativeSlot: EXTENSION POINT - attach an ArkUI component here.
        // The display list only reserves the rect; a host that embeds real
        // native content replaces this placeholder frame.
        ctx.strokeStyle = 'rgba(128,128,128,0.85)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        break;
      }
      default: {
        break;
      }
    }
  }
  while (depth > 0) {
    ctx.restore();
    depth -= 1;
  }
  ctx.restore();
}

@Component
export struct RoseTackCanvas {
  private settings: RenderingContextSettings = new RenderingContextSettings(true);
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.settings);
  private frame: RoseFrame = roseEmbeddedFrame();
  private sx: number = 1;
  private sy: number = 1;
  // Live relayout: the host relayouts at the exact viewport size and hands
  // back a decoded frame; the embedded frame is only the first-paint fallback.
  /** Set by the page: runs the engine semantics for a tap (switch flip, tab
   *  band select) and relayouts. */
  onEngineTap: ((action: string, x: number, y: number) => void) | null = null;
  /** Set by the page: continuous slider dragging (touchmove). */
  onEngineDrag: ((action: string, x: number, y: number) => void) | null = null;
  /** Set by the page: focus a text field at its box (the overlay TextInput
   *  captures the system keyboard; onChange feeds the engine). */
  onEngineFocus: ((action: string, x: number, y: number, w: number, h: number) => void) | null = null;
  private dragAction: string | null = null;
  /** The page arms a Slider drag after the engine bridge identifies the hit. */
  setEngineDragAction(action: string | null): void {
    this.dragAction = action;
  }
  onTouchStartLive(x: number, y: number): void {
    this.dragAction = null;
    // Empty action means "down": the page runs roseuiHitTest through the bridge.
    if (this.onEngineDrag !== null) this.onEngineDrag('', x, y);
  }
  onTouchMoveLive(x: number, y: number): void {
    if (this.dragAction !== null && this.onEngineDrag !== null) {
      this.onEngineDrag(this.dragAction, x, y);
    }
  }
  onTouchEndLive(): void {
    this.dragAction = null;
  }

  private repaint(): void {
    this.sx = this.ctx.width / this.frame.width;
    this.sy = this.ctx.height / this.frame.height;
    rosePaintOps(this.ctx, this.frame, this.sx, this.sy, 0, 0);
  }
  /** Consume an engine frame: the host hands back JSON byte arrays. */
  acceptFrame(bytes: number[]): void {
    try {
      this.frame = roseDecodeFrame(new Uint8Array(bytes));
      this.repaint();
    } catch (e) {
      // An unparseable answer keeps the last good frame.
    }
  }


  build() {
    Canvas(this.ctx)
      .width('100%')
      .height('100%')
      .backgroundColor('#FFFFFFFF')
      .onReady(() => {
        this.repaint();
      })
      // Live mode: a host start lives in the Ability (it owns the ArkWeb
      // lifecycle); the canvas only consumes the frames it publishes.
      .onClick((event: ClickEvent) => {
        const hit = roseHit(this.frame, event.x / this.sx, event.y / this.sy);
        if (hit.found) {
          roseDispatchAction(hit.node, hit.action);
          if (this.onEngineTap !== null) {
            this.onEngineTap(hit.action, event.x / this.sx, event.y / this.sy);
          }
          // kind 17 = Input: route to the keyboard-capturing overlay.
          if (this.onEngineFocus !== null && hit.node !== undefined) {
            for (const op of this.frame.ops) {
              if (op.node === hit.node && op.w > 0 && op.h > 0) {
                this.onEngineFocus(hit.action, op.x * this.sx, op.y * this.sy,
                  op.w * this.sx, op.h * this.sy);
                break;
              }
            }
          }
        }
      })
      .onTouch((event: TouchEvent) => {
        const t = event.touches.length > 0 ? event.touches[0] : event.changedTouches[0];
        if (event.type === TouchType.Down) {
          this.onTouchStartLive(t.x / this.sx, t.y / this.sy);
        } else if (event.type === TouchType.Move) {
          this.onTouchMoveLive(t.x / this.sx, t.y / this.sy);
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.onTouchEndLive();
        }
      })
  }
}
