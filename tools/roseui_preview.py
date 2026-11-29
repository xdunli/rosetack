#!/usr/bin/env python3
"""roseui preview - render a ROSE display list with real TrueType fonts.

The engine's built-in rasterizer is dependency-free by design (a 5x7 bitmap
font), which is fine for byte-level tests but ugly to look at. This tool reads
the same display list and paints it with Pillow + a real font at 2x
supersampling, so `frame.png` is a faithful, anti-aliased preview of what the
native shells actually draw. It is a development aid, never a runtime dep.

Usage: python3 tools/roseui_preview.py <frame.ops.json> <out.png>
"""
import base64
import io
import json
import math
import struct
import sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

OPS = {1: 'rect', 2: 'rrect', 3: 'text', 4: 'circle', 5: 'line',
       6: 'image', 7: 'shadow', 8: 'gradient', 9: 'clip', 10: 'restore',
       11: 'border'}

FONT_CANDIDATES = [
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/System/Library/Fonts/Supplemental/Helvetica.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/Library/Fonts/Arial Unicode.ttf',
    # Windows: without these the loader falls back to a fixed ~11px default and
    # the whole type ramp (72 down to 18) collapses to one unreadable size.
    'C:/Windows/Fonts/segoeui.ttf',
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/DejaVuSans.ttf',
]
FONT_BOLD_CANDIDATES = [
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    '/System/Library/Fonts/Supplemental/Helvetica Bold.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    'C:/Windows/Fonts/segoeuib.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
] + FONT_CANDIDATES

_FONT_CACHE = {}


def font_for(size, weight):
    key = (max(6, int(size)), weight >= 600)
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    found = None
    for p in (FONT_BOLD_CANDIDATES if key[1] else FONT_CANDIDATES):
        try:
            found = ImageFont.truetype(p, key[0])
            break
        except Exception:
            continue
    if found is None:
        # A sizeable default keeps the ramp proportional on hosts with no
        # matching TrueType file instead of dropping everything to 11px.
        try:
            found = ImageFont.load_default(key[0])
        except Exception:
            found = ImageFont.load_default()
    _FONT_CACHE[key] = found
    return found


def rgba(c):
    c = int(c) & 0xFFFFFFFF
    a = (c >> 24) & 0xFF
    return ((c >> 16) & 0xFF, (c >> 8) & 0xFF, c & 0xFF, a)


def main(src, dst):
    with open(src, 'r', encoding='utf-8') as fh:
        data = json.load(fh)
    W = max(1, int(data['width']))
    H = max(1, int(data['height']))
    S = 2  # supersampling
    img = Image.new('RGBA', (W * S, H * S), rgba(data.get('background', 0xFFFFFBFF)))
    strings = data.get('strings', [])
    clips = []

    def layer():
        return Image.new('RGBA', img.size, (0, 0, 0, 0))

    def composite(src_layer, box=None):
        # clip stack: intersect with the current clip rect
        if clips:
            mask = Image.new('L', img.size, 0)
            ImageDraw.Draw(mask).rectangle(
                tuple(int(v * S) for v in clips[-1]), fill=255)
            img.paste(src_layer, (0, 0), Image.composite(src_layer.split()[3],
                      Image.new('L', img.size, 0), mask))
        else:
            img.alpha_composite(src_layer)

    def R(op, k, default=0):
        return op['rect'][k] if k < len(op['rect']) else default

    for raw in data['ops']:
        op = dict(raw)
        op['name'] = OPS.get(op['op'], 'rect')
        x, y, w, h = [float(v) for v in op['rect'][:4]]
        col = rgba(op['color'])
        p0 = float(op['param0'] or 0)
        # param1's raw bits carry the Gradient end-ARGB; other ops use it as a
        # plain number (border width, text weight, shadow offset).
        p1bits = int(op.get('param1Bits') or 0)
        p1 = struct.unpack('<f', struct.pack('<I', p1bits))[0]
        name = op['name']
        box = (x * S, y * S, (x + w) * S, (y + h) * S)
        lay = layer()
        d = ImageDraw.Draw(lay)

        if name in ('rect', 'rrect'):
            r = p0 * S if name == 'rrect' else 0
            if r > 0:
                d.rounded_rectangle(box, radius=max(0, r), fill=col)
            else:
                d.rectangle(box, fill=col)
            composite(lay)
        elif name == 'border':
            r = p0 * S
            width = max(1, int(p1 * S))
            if r > 0:
                d.rounded_rectangle(box, radius=max(0, r), outline=col, width=width)
            else:
                d.rectangle(box, outline=col, width=width)
            composite(lay)
        elif name == 'circle':
            d.ellipse(box, fill=col)
            composite(lay)
        elif name == 'line':
            d.line((x * S, y * S, w * S, h * S), fill=col,
                   width=max(1, int(p0 * S)))
            composite(lay)
        elif name == 'text':
            ti = op['text']
            text = strings[ti] if isinstance(ti, int) and 0 <= ti < len(strings) else ''
            if not text:
                continue
            fs = p0 if p0 > 0 else 14
            fnt = font_for(fs * S, p1)
            baseline = y + (h + fs * 0.72) / 2
            d.text((x * S, (baseline - fs * 1.0) * S), text, font=fnt, fill=col)
            composite(lay)
        elif name == 'shadow':
            # soft offset shadow: a blurred rounded rect under the node
            blur = max(1, p0)
            pad = int(blur * S * 1.5)
            sh = Image.new('RGBA', img.size, (0, 0, 0, 0))
            sd = ImageDraw.Draw(sh)
            sd.rounded_rectangle((x * S, (y + p1) * S, (x + w) * S, (y + h + p1) * S),
                                 radius=8 * S, fill=col)
            sh = sh.filter(ImageFilter.GaussianBlur(max(0.5, blur * S / 2)))
            img.alpha_composite(sh)
        elif name == 'gradient':
            # param1's raw bits are the end ARGB
            end = p1bits
            a, b = rgba(op['color']), rgba(end)
            grad = Image.new('RGBA', (max(1, int(w * S)), max(1, int(h * S))))
            gd = ImageDraw.Draw(grad)
            for px in range(grad.width):
                t = px / max(1, grad.width - 1)
                gd.line((px, 0, px, grad.height), fill=tuple(
                    int(a[k] + (b[k] - a[k]) * t) for k in range(4)))
            lay.paste(grad, (int(x * S), int(y * S)))
            composite(lay)
        elif name == 'clip':
            clips.append((x, y, x + w, y + h))
        elif name == 'restore':
            if clips:
                clips.pop()
        elif name == 'image':
            # The src rides in the text slot (a string-table index). A PNG data
            # URI is painted for real - the app bar's mark, the logo chips - so
            # the preview shows the brand instead of an empty swatch. Anything
            # else (an SVG data URI, a path) keeps the placeholder swatch.
            ti = op.get('text')
            src = strings[ti] if isinstance(ti, int) and 0 <= ti < len(strings) else ''
            r = p0 * S if p0 > 0 else 6 * S
            if r > 0:
                d.rounded_rectangle(box, radius=max(0, r), fill=col)
            else:
                d.rectangle(box, fill=col)
            if src.startswith('data:image/png;base64,'):
                try:
                    raw = base64.b64decode(src.split(',', 1)[1])
                    pic = Image.open(io.BytesIO(raw)).convert('RGBA')
                    size = (max(1, int(w * S)), max(1, int(h * S)))
                    pic = pic.resize(size, Image.LANCZOS)
                    mask = Image.new('L', size, 0)
                    ImageDraw.Draw(mask).rounded_rectangle(
                        (0, 0, size[0] - 1, size[1] - 1), radius=max(0, r), fill=255)
                    lay.paste(pic, (int(x * S), int(y * S)), mask)
                except Exception:
                    pass
            composite(lay)

    out = img.resize((W, H), Image.LANCZOS).convert('RGBA')
    out.save(dst)
    print(f'roseui preview: {W}x{H} -> {dst} ({len(data["ops"])} ops)')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    main(sys.argv[1], sys.argv[2])
