// utils/rose-paint.js - canvas 2D painter for every ROSE FRAME v1 opcode.
// Distinct implementation: #RRGGBBAA colors, quadraticCurveTo corners, and a
// clip stack instead of a depth counter.
var roseFrame = require('./rose-frame.js');
var OP = roseFrame.OP;
var roseString = roseFrame.roseString;

function hex2(v) {
  var s = v.toString(16);
  return s.length < 2 ? '0' + s : s;
}

function roseColor(c) {
  var a = (c >>> 24) & 255;
  var r = (c >>> 16) & 255;
  var g = (c >>> 8) & 255;
  var b = c & 255;
  return '#' + hex2(r) + hex2(g) + hex2(b) + hex2(a);
}

function roundPath(ctx, x, y, w, h, radius) {
  var rr = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

// env = { cssW, cssH, scaleX, scaleY, dpr, images, requestImage }
function paintFrame(ctx, frame, env) {
  ctx.setTransform(env.dpr, 0, 0, env.dpr, 0, 0);
  ctx.clearRect(0, 0, env.cssW, env.cssH);
  ctx.fillStyle = (frame.flags & 2) !== 0 ? '#111318ff' : '#ffffffff';
  ctx.fillRect(0, 0, env.cssW, env.cssH);
  ctx.save();
  var clips = [];
  for (var i = 0; i < frame.ops.length; i++) {
    var op = frame.ops[i];
    var x = op.x * env.scaleX;
    var y = op.y * env.scaleY;
    var w = op.w * env.scaleX;
    var h = op.h * env.scaleY;
    switch (op.op) {
      case OP.Rect:
        ctx.fillStyle = roseColor(op.color);
        ctx.fillRect(x, y, w, h);
        break;
      case OP.RoundedRect:
        roundPath(ctx, x, y, w, h, op.p0 * env.scaleX);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      case OP.Text: {
        var size = Math.max(1, op.p0 * env.scaleY);
        ctx.font = Math.round(op.p1) + ' ' + size.toFixed(2) + 'px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = roseColor(op.color);
        ctx.fillText(roseString(frame, op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case OP.Circle:
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      case OP.Line:
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(op.w * env.scaleX, op.h * env.scaleY);
        ctx.lineWidth = Math.max(1, op.p0 * env.scaleX);
        ctx.strokeStyle = roseColor(op.color);
        ctx.stroke();
        break;
      case OP.Image: {
        var src = roseString(frame, op.text);
        var img = env.images[src];
        if (img) {
          ctx.save();
          roundPath(ctx, x, y, w, h, 0);
          ctx.clip();
          ctx.drawImage(img, x, y, w, h);
          ctx.restore();
        } else {
          // shortcut: assets load asynchronously; when to upgrade: preload sources.
          ctx.fillStyle = '#0000000f';
          ctx.fillRect(x, y, w, h);
          ctx.strokeStyle = roseColor(op.color);
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, w, h);
          ctx.fillStyle = roseColor(op.color);
          ctx.font = '12px sans-serif';
          ctx.fillText(src.slice(0, 28), x + 4, y + 16);
          if (src && env.requestImage) { env.requestImage(src); }
        }
        break;
      }
      case OP.Shadow:
        ctx.shadowBlur = Math.max(0, op.p0 * env.scaleX);
        ctx.shadowOffsetY = op.p1 * env.scaleY;
        ctx.shadowColor = roseColor(op.color);
        break;
      case OP.Gradient: {
        var rad = op.p0 * Math.PI / 180;
        var grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
        grad.addColorStop(0, roseColor(op.color));
        grad.addColorStop(1, roseColor(op.endColor));
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, w, h);
        break;
      }
      case OP.Clip:
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        clips.push(true);
        break;
      case OP.Restore:
        if (clips.length > 0) { ctx.restore(); clips.pop(); }
        ctx.shadowColor = '#00000000';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        break;
      case OP.Border:
        ctx.strokeStyle = roseColor(op.color);
        ctx.lineWidth = Math.max(1, op.p1 * env.scaleX);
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
        ctx.strokeStyle = 'rgba(128,128,128,0.85)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        break;
      }
      default:
        break;
    }
  }
  while (clips.length > 0) { ctx.restore(); clips.pop(); }
  ctx.restore();
}

function hitTest(frame, px, py, scaleX, scaleY) {
  var x = px / scaleX;
  var y = py / scaleY;
  for (var i = frame.ops.length - 1; i >= 0; i--) {
    var op = frame.ops[i];
    if (op.op === OP.Shadow || op.op === OP.Clip || op.op === OP.Restore) { continue; }
    var inside;
    if (op.op === OP.Line) {
      var pad = Math.max(1, op.p0);
      inside = x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
        y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad;
    } else {
      inside = x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h;
    }
    if (inside) {
      var text = roseString(frame, op.text);
      var isContent = op.op === OP.Text || op.op === OP.Image;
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
function roseLiveHit(frame, px, py, scaleX, scaleY) {
  if (typeof globalThis.roseuiHitTest === 'function') {
    var live = globalThis.roseuiHitTest(px / scaleX, py / scaleY);
    if (live) {
      return { node: live.node, action: live.action, text: '', kind: live.kind, tabsAction: live.tabsAction, tabsCount: live.tabsCount, tabsIndex: live.tabsIndex };
    }
    return null;
  }
  return hitTest(frame, px, py, scaleX, scaleY);
}

module.exports = {
  roseColor: roseColor,
  paintFrame: paintFrame,
  hitTest: hitTest,
  roseLiveHit: roseLiveHit
};
