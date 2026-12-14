// utils/rose-paint.js - painter for every ROSE FRAME v1 opcode on the legacy
// my.createCanvasContext context: setters are methods, nothing appears until
// ctx.draw() flushes the recorded actions.
import { OP, roseString } from './rose-frame.js';

export function roseColor(c) {
  const a = (c >>> 24) & 255;
  const r = (c >>> 16) & 255;
  const g = (c >>> 8) & 255;
  const b = c & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}

function roundPath(ctx, x, y, w, h, radius) {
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

function clearShadow(ctx) {
  ctx.setShadow({ offsetX: 0, offsetY: 0, blur: 0, color: 'rgba(0,0,0,0)' });
}

// env = { cssW, cssH, scaleX, scaleY, dpr, images, requestImage }
export function paintFrame(ctx, frame, env) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, env.cssW, env.cssH);
  ctx.setFillStyle((frame.flags & 2) !== 0 ? '#111318' : '#ffffff');
  ctx.fillRect(0, 0, env.cssW, env.cssH);
  ctx.save();
  let depth = 0;
  for (let i = 0; i < frame.ops.length; i++) {
    const op = frame.ops[i];
    const x = op.x * env.scaleX;
    const y = op.y * env.scaleY;
    const w = op.w * env.scaleX;
    const h = op.h * env.scaleY;
    switch (op.op) {
      case OP.Rect:
        ctx.setFillStyle(roseColor(op.color));
        ctx.fillRect(x, y, w, h);
        break;
      case OP.RoundedRect:
        roundPath(ctx, x, y, w, h, op.p0 * env.scaleX);
        ctx.setFillStyle(roseColor(op.color));
        ctx.fill();
        break;
      case OP.Text: {
        const size = Math.max(1, op.p0 * env.scaleY);
        // shortcut: legacy context has no font-weight setter; when to upgrade: type=2d.
        ctx.setFontSize(size);
        ctx.setTextAlign('left');
        ctx.setTextBaseline('alphabetic');
        ctx.setFillStyle(roseColor(op.color));
        ctx.fillText(roseString(frame, op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case OP.Circle:
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.setFillStyle(roseColor(op.color));
        ctx.fill();
        break;
      case OP.Line:
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(op.w * env.scaleX, op.h * env.scaleY);
        ctx.setLineWidth(Math.max(1, op.p0 * env.scaleX));
        ctx.setStrokeStyle(roseColor(op.color));
        ctx.stroke();
        break;
      case OP.Image: {
        const src = roseString(frame, op.text);
        const img = env.images[src];
        if (img) {
          ctx.save();
          roundPath(ctx, x, y, w, h, 0);
          ctx.clip();
          ctx.drawImage(img, x, y, w, h);
          ctx.restore();
        } else {
          ctx.setFillStyle('rgba(0,0,0,0.06)');
          ctx.fillRect(x, y, w, h);
          ctx.setStrokeStyle(roseColor(op.color));
          ctx.setLineWidth(1);
          ctx.strokeRect(x, y, w, h);
          ctx.setFillStyle(roseColor(op.color));
          ctx.setFontSize(12);
          ctx.fillText(src.slice(0, 28), x + 4, y + 16);
          if (src && env.requestImage) { env.requestImage(src); }
        }
        break;
      }
      case OP.Shadow:
        ctx.setShadow({
          offsetX: 0,
          offsetY: op.p1 * env.scaleY,
          blur: Math.max(0, op.p0 * env.scaleX),
          color: roseColor(op.color)
        });
        break;
      case OP.Gradient: {
        const rad = op.p0 * Math.PI / 180;
        const grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
        grad.addColorStop(0, roseColor(op.color));
        grad.addColorStop(1, roseColor(op.endColor));
        ctx.setFillStyle(grad);
        ctx.fillRect(x, y, w, h);
        break;
      }
      case OP.Clip:
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        depth += 1;
        break;
      case OP.Restore:
        if (depth > 0) { ctx.restore(); depth -= 1; }
        clearShadow(ctx);
        break;
      case OP.Border:
        ctx.setStrokeStyle(roseColor(op.color));
        ctx.setLineWidth(Math.max(1, op.p1 * env.scaleX));
        if (op.p0 > 0) {
          roundPath(ctx, x, y, w, h, op.p0 * env.scaleX);
          ctx.stroke();
        } else {
          ctx.strokeRect(x, y, w, h);
        }
        break;
      case OP.Native: {
        // EXTENSION POINT: a mini-program host embeds a native component at
        // this rect (cover-view, map, video, ...). Until one registers, frame
        // the slot so the reserved area stays visible.
        var nativeHost = env && env.nativeSlot;
        if (typeof nativeHost === 'function') { nativeHost(op, x, y, w, h); break; }
        ctx.setStrokeStyle('rgba(128,128,128,0.85)');
        ctx.setLineWidth(1);
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        break;
      }
      default:
        break;
    }
  }
  while (depth > 0) { ctx.restore(); depth -= 1; }
  ctx.restore();
  ctx.draw();
}

export function hitTest(frame, px, py, scaleX, scaleY) {
  const x = px / scaleX;
  const y = py / scaleY;
  for (let i = frame.ops.length - 1; i >= 0; i--) {
    const op = frame.ops[i];
    if (op.op === OP.Shadow || op.op === OP.Clip || op.op === OP.Restore) { continue; }
    let inside;
    if (op.op === OP.Line) {
      const pad = Math.max(1, op.p0);
      inside = x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
        y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad;
    } else {
      inside = x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h;
    }
    if (inside) {
      const text = roseString(frame, op.text);
      const isContent = op.op === OP.Text || op.op === OP.Image;
      return {
        node: op.node,
        action: !isContent && text ? text : 'node:' + op.node,
        text: isContent ? text : ''
      };
    }
  }
  return null;
}

/** Live hit: the engine knows authored action ids; the wire only carries
 *  painted text, so the op scan above is a fallback for prebuilt frames. */
export function roseLiveHit(frame, px, py, scaleX, scaleY) {
  if (typeof globalThis.roseuiHitTest === 'function') {
    const live = globalThis.roseuiHitTest(px / scaleX, py / scaleY);
    if (live) {
      return { node: live.node, action: live.action, text: '', kind: live.kind, tabsAction: live.tabsAction, tabsCount: live.tabsCount, tabsIndex: live.tabsIndex };
    }
    return null;
  }
  return hitTest(frame, px, py, scaleX, scaleY);
}
