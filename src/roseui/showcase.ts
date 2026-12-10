/**
 * roseui showcase - the flagship control catalog over the frozen widget set W.
 * Every widget, every interaction state, every palette slot and every semantic
 * variant, in one responsive tree with no absolute positioning.
 */
import type {
  Color, RosePalette, RoseProps, RoseTheme, RoseWidget,
} from './contract.js';
import {
  roseScaffold, roseAppBar, roseSurface, roseCard, roseText, roseButton,
  roseIcon, roseImage, roseRow, roseColumn, roseStack, roseGrid, roseList,
  roseListItem, roseDivider, roseSpacer, roseInput, roseSwitch, roseSlider,
  roseProgress, roseBadge, roseAvatar, roseTabs, roseDialog, roseChart,
  roseTable, roseTooltip, roseMenu, roseNative,
} from './widgets.js';

type Font = keyof RoseTheme['type'];
type Slot = keyof RosePalette;
type Variant = (typeof VARIANTS)[number];
type Scale = (i: number) => number;

const SLOTS: readonly Slot[] = [
  'brand', 'onBrand', 'brandSoft', 'surface', 'surfaceAlt', 'surfaceRaised',
  'onSurface', 'onSurfaceMuted', 'outline', 'outlineSoft',
  'success', 'warning', 'danger', 'info', 'scrim', 'shadow',
];

const VARIANTS = [
  'brand', 'neutral', 'danger', 'success', 'warning', 'info', 'outline', 'ghost',
] as const;
const STATES = ['normal', 'hover', 'pressed', 'focus', 'disabled'] as const;

export const SHOWCASE_CATEGORIES: readonly string[] = Object.freeze([
  'Typography', 'Palette', 'Buttons', 'Inputs & selection',
  'Data display', 'Containers & layout', 'Feedback & overlay',
]);

export function showcaseBreakpoints(): readonly number[] {
  return Object.freeze([390, 768, 1280, 1920]);
}

interface Kit {
  readonly theme: RoseTheme;
  readonly p: RosePalette;
  readonly s: Scale;   // pad / gap SCALE INDEX
  readonly r: Scale;   // radius SCALE INDEX
  readonly e: Scale;   // elevation SCALE INDEX
  readonly px: Scale;  // resolved spacing in logical pixels
  readonly touch: number;
  readonly contentW: number;
  readonly cardW: number;
  readonly innerW: number;
  readonly headingW: number;
  readonly gapPx: number;
  readonly cols: number;
  readonly swatchCols: number;
  readonly panelW: number;
  readonly panelInnerW: number;
  readonly swatchW: number;
}

const clampIndex = (i: number, len: number): number => {
  const hi = Math.max(0, len - 1);
  const n = Number.isFinite(i) ? Math.trunc(i) : 0;
  return n < 0 ? 0 : n > hi ? hi : n;
};

function makeKit(theme: RoseTheme, width: number): Kit {
  const s: Scale = (i) => clampIndex(i, theme.space.length);
  const r: Scale = (i) => clampIndex(i, theme.radius.length);
  const e: Scale = (i) => clampIndex(i, theme.elevation.length);
  const px: Scale = (i) => theme.space[s(i)] ?? 0;
  const margin = px(5);
  const contentW = Math.max(280, width - 2 * margin);
  const cardW = contentW;
  const innerW = cardW - 2 * px(4);
  const gapPx = px(3);
  const cols = width < 700 ? 1 : width <= 1100 ? 2 : width >= 1700 ? 4 : 3;
  const swatchCols = Math.min(8, cols * 2);
  const panelW = Math.max(64, Math.floor((innerW - (cols - 1) * gapPx) / cols));
  const swatchW = Math.max(64, Math.floor((innerW - (swatchCols - 1) * gapPx) / swatchCols));
  return {
    theme, p: theme.palette, s, r, e, px,
    touch: theme.minTouch,
    contentW, cardW, innerW,
    headingW: Math.min(innerW, 420),
    gapPx, cols, swatchCols, panelW,
    panelInnerW: Math.max(48, panelW - 2 * px(2)),
    swatchW,
  };
}

function fittedW(k: Kit, label: string, font: Font, pad: number, cap: number): number {
  const size = k.theme.type[font].size;
  return Math.max(40, Math.min(cap, Math.ceil(label.length * size * 0.62 + pad)));
}

function T(k: Kit, key: string, label: string, font: Font, extra: RoseProps = {}): RoseWidget {
  return roseText({
    key,
    text: label,
    font,
    width: fittedW(k, label, font, 32, k.innerW),
    height: Math.max(k.theme.type[font].lineHeight, k.theme.type[font].size * 1.25),
    textColor: k.p.onSurface,
    ...extra,
  });
}

function B(k: Kit, key: string, label: string, extra: RoseProps = {}): RoseWidget {
  return roseButton({
    key, action: key,
    text: label,
    font: 'label',
    width: fittedW(k, label, 'label', 40, k.innerW),
    height: k.touch,
    minHeight: k.touch,
    radius: k.r(2),
    color: k.p.brand,
    textColor: k.p.onBrand,
    ...extra,
  });
}

function BadgeW(k: Kit, key: string, label: string, color: Color, extra: RoseProps = {}): RoseWidget {
  return roseBadge({
    key,
    text: label,
    font: 'caption',
    width: fittedW(k, label, 'caption', 24, k.innerW),
    height: k.theme.type.caption.lineHeight + k.px(2),
    pad: k.s(1),
    radius: k.r(6),
    color,
    textColor: k.p.onBrand,
    ...extra,
  });
}

function Av(k: Kit, key: string, initials: string, extra: RoseProps = {}): RoseWidget {
  return roseAvatar({
    key, text: initials, font: 'label',
    width: k.touch, height: k.touch,
    radius: k.r(6),
    color: k.p.brandSoft, textColor: k.p.brand,
    ...extra,
  });
}

function Ic(k: Kit, key: string, glyph: string, extra: RoseProps = {}): RoseWidget {
  return roseIcon({
    key, action: key, text: glyph, font: 'title',
    width: k.touch, height: k.touch,
    radius: k.r(2),
    color: k.p.brandSoft, textColor: k.p.brand,
    ...extra,
  });
}

function panel(
  k: Kit, key: string, caption: string, height: number, ...children: RoseWidget[]
): RoseWidget {
  // The authored height is a band for the widest breakpoint. Where the caption plus the
  // children need less, the panel takes their height instead of framing them in dead space.
  const capH = k.theme.type.caption.lineHeight + k.px(2);
  const natural = children.reduce((sum, child) => {
    const own = child.props.height;
    const floor = child.props.minHeight;
    const h = Math.max(
      typeof own === 'number' ? own : 0,
      typeof floor === 'number' ? floor : 0,
    );
    return sum + (h > 0 ? h + k.px(2) : 0);
  }, capH + 2 * k.px(2));
  const fitted = Math.max(1, Math.min(height, natural));
  return roseColumn(
    {
      key, width: k.panelW, height: fitted,
      pad: k.s(2), gap: k.s(2), radius: k.r(2),
      dir: 'column', align: 'start',
      color: k.p.surfaceAlt, textColor: k.p.onSurface,
    },
    T(k, `${key}.cap`, caption, 'caption', {
      width: fittedW(k, caption, 'caption', 32, k.panelInnerW),
      textColor: k.p.onSurfaceMuted,
    }),
    ...children,
  );
}

function section(
  k: Kit, id: string, title: string, items: readonly RoseWidget[], perRow: number, rowH: number,
  align: 'start' | 'end' = 'start', wrap = false,
): RoseWidget {
  const rows: RoseWidget[] = [];
  const heights: number[] = [];
  for (let i = 0, r = 0; i < items.length; i += perRow, r += 1) {
    const rowItems = items.slice(i, i + perRow);
    // A row is as tall as its tallest child, never the authored band. The band was tuned
    // for the widest breakpoint and left dead space everywhere else: at two columns a 160px …
    const tallest = rowItems.reduce((m, w) => {
      const own = w.props.height;
      return typeof own === 'number' && own > m ? own : m;
    }, 0);
    const h = Math.max(1, tallest > 0 ? tallest : rowH);
    heights.push(h);
    rows.push(roseRow(
      {
        key: `${id}.row.${r}`,
        width: k.innerW, height: h,
        gap: k.s(3), dir: 'row', align, justify: 'start', wrap,
      },
      ...rowItems,
    ));
  }
  const headingH = k.theme.type.title.lineHeight;
  const cardH = 2 * k.px(4) + headingH + heights.reduce((sum, h) => sum + h + k.px(2), 0) + k.px(3);
  return roseCard(
    {
      key: `${id}.card`,
      width: k.cardW, height: cardH,
      pad: k.s(4), gap: k.s(2), radius: k.r(3), elevation: k.e(2),
      dir: 'column', align: 'start',
      color: k.p.surfaceRaised, textColor: k.p.onSurface,
    },
    T(k, `${id}.heading`, title, 'title', { width: k.headingW }),
    ...rows,
  );
}

function typographyItems(k: Kit): RoseWidget[] {
  const levels: readonly Font[] = ['display', 'headline', 'title', 'body', 'label', 'caption'];
  const labels: readonly string[] = [
    'Display', 'Headline', 'Title', 'Body copy', 'Small label', 'Tiny caption',
  ];
  return levels.map((font, i) => {
    const label = labels[i] ?? font;
    const type = k.theme.type[font];
    // Narrow panels drop the weight token so the annotation fits beside
    // the specimen without spilling out of the card.
    const text = k.panelW < 700
      ? label + ' \u00b7 ' + type.size
      : label + ' \u00b7 ' + type.size + ' \u00b7 W' + type.weight;
    return T(k, `type.${font}`, text, font, {
      width: fittedW(k, text, font, 32, k.panelW),
    });
  });
}

function hexOf(argb: number): string {
  const r = (argb >>> 16) & 0xff;
  const g = (argb >>> 8) & 0xff;
  const b = argb & 0xff;
  return '#' + r.toString(16).padStart(2, '0') + g.toString(16).padStart(2, '0') + b.toString(16).padStart(2, '0');
}

function paletteItems(k: Kit): RoseWidget[] {
  return SLOTS.map((slot) => {
    const id = `palette.${slot}`;
    return roseColumn(
      { key: id, width: k.swatchW, height: 41 + k.s(1) + 2 * k.theme.type.caption.lineHeight,
        gap: k.s(1), dir: 'column', align: 'start' },
      roseCard({
        key: `${id}.chip`, width: k.swatchW, height: 40,
        pad: k.s(0), radius: k.r(2), elevation: k.e(0),
        color: k.p[slot], swatch: slot, textColor: k.p.onSurface,
        borderWidth: 1, borderColor: k.p.outline,
      }),
      roseColumn(
        { key: `${id}.meta`, width: k.swatchW, gap: 0, dir: 'column', align: 'start' },
        T(k, `${id}.cap`, slot, 'caption', {
          width: fittedW(k, slot, 'caption', 24, k.swatchW),
          textColor: k.p.onSurfaceMuted,
        }),
        T(k, `${id}.hex`, hexOf(k.p[slot]), 'caption', {
          width: fittedW(k, hexOf(k.p[slot]), 'caption', 24, k.swatchW),
          textColor: k.p.onSurfaceMuted,
        }),
      ),
    );
  });
}

function variantColor(k: Kit, v: Variant): Color {
  const p = k.p;
  switch (v) {
    case 'brand': return p.brand;
    // A capsule painted in the panel's own fill disappears into it; both
    // light variants take the raised surface so the edge still reads.
    case 'neutral': return p.surfaceRaised;
    case 'danger': return p.danger;
    case 'success': return p.success;
    case 'warning': return p.warning;
    case 'info': return p.info;
    case 'outline': return p.brandSoft;
    default: return p.brandSoft;
  }
}

function buttonItems(k: Kit): RoseWidget[] {
  return VARIANTS.map((v) => {
    const id = `buttons.${v}`;
    const accent = v === 'brand' || v === 'danger' || v === 'success'
      || v === 'warning' || v === 'info';
    // One horizontal capsule row: the five states sit side by side so a glance compares
    // them (the vertical stack needed 5 rows per card).
    const perLine = 3;
    const rows = Math.ceil(STATES.length / perLine);
    const states: RoseWidget[] = STATES.map((st, i) => B(k, `${id}.${st}`, st, {
      // caption font keeps the 7-glyph 'disabled' inside a one-line
      // capsule at every breakpoint (label font needs ~8px more).
      font: 'caption',
      width: Math.floor((k.panelInnerW - 2 * k.s(2) * (perLine - 1)) / perLine) - 3,
      // The paint pass lets the variant index override authored colors, which turned
      // neutral/outline labels white on a near-white fill.
      state: st,
      color: variantColor(k, v),
      textColor: accent ? k.p.onBrand : v === 'outline' ? k.p.brand : k.p.onSurface,
      // The state machine already paints the visual difference between normal, hover,
      // pressed, focus and disabled (tint, ring, alpha).
      opacity: 1,
      elevation: st === 'focus' ? k.e(2) : k.e(0),
      radius: k.touch / 2,
      marginStart: i === 0 ? 0 : 0,
    }));
    const rowH = rows * (k.touch + k.px(2)) + (rows - 1) * k.s(2);
    const row = roseRow(
      { key: `${id}.states`, width: k.panelInnerW, height: rowH,
        gap: k.s(2), dir: 'row', align: 'center', justify: 'start',
        pad: k.s(2), wrap: true },
      ...states,
    );
    return panel(k, id, `${v} / 5 states`, rowH + k.touch + k.px(4), row);
  });
}

function inputItems(k: Kit): RoseWidget[] {
  const w = k.panelInnerW;
  const items: RoseWidget[] = [];
  const push = (key: string, caption: string, child: RoseWidget): void => {
    items.push(panel(k, `inputs.${key}`, caption, 84, child));
  };
  push('name', 'Input / name', roseInput({
    key: 'inputs.name.field', action: 'inputs.name.field',
    text: 'Avery Rose', font: 'body',
    width: w, height: k.touch, minHeight: k.touch,
    pad: k.s(3), radius: k.r(2),
    color: k.p.surfaceRaised, textColor: k.p.onSurface,
  }));
  push('search', 'Input / search', roseInput({
    key: 'inputs.search.field', action: 'inputs.search.field',
    text: 'Search widgets', font: 'body',
    width: w, height: k.touch, minHeight: k.touch,
    pad: k.s(3), radius: k.r(2),
    color: k.p.surfaceRaised, textColor: k.p.onSurfaceMuted,
  }));
  push('switchOn', 'Switch / on', roseSwitch({
    key: 'inputs.on.toggle', action: 'inputs.on.toggle',
    active: true, width: 72, height: 40, radius: k.r(6),
    color: k.p.success, textColor: k.p.onBrand,
  }));
  push('switchOff', 'Switch / off', roseSwitch({
    key: 'inputs.off.toggle', action: 'inputs.off.toggle',
    active: false, width: 72, height: 40, radius: k.r(6),
    color: k.p.outline, textColor: k.p.onSurface,
  }));
  for (const [i, value] of [0.2, 0.5, 0.85].entries()) {
    push(`slider${i}`, `Slider / ${Math.round(value * 100)}%`, roseSlider({
      key: `inputs.slider${i}`, action: `inputs.slider${i}`,
      value, max: 1, width: w, height: k.px(2), minHeight: k.touch,
      radius: k.r(6), color: k.p.brandSoft, textColor: k.p.brand,
    }));
  }
  for (const [i, value] of [0.25, 0.6, 1].entries()) {
    push(`progress${i}`, `Progress / ${Math.round(value * 100)}%`, roseProgress({
      key: `inputs.progress${i}`,
      value, max: 1, width: w, height: 10,
      radius: k.r(6), color: k.p.outlineSoft, textColor: k.p.brand,
    }));
  }
  const tabW = Math.max(48, Math.floor((w - 12) / 3));
  push('tabs', 'Tabs / 3 items', roseTabs({
    key: 'inputs.tabs.bar', action: 'inputs.tabs.bar',
    width: w, height: k.touch, gap: k.s(2), pad: k.s(1), radius: k.r(2),
    columns: 3, value: 0,
    color: k.p.surfaceRaised, align: 'center', justify: 'start',
  },
    ...['One', 'Two', 'Three'].map((label, i) => B(k, `inputs.tabs.${label}`, label, {
      width: tabW, height: 36, minHeight: 0,
      color: i === 0 ? k.p.brand : k.p.surfaceAlt,
      textColor: i === 0 ? k.p.onBrand : k.p.onSurface,
      active: i === 0,
    })),
  ));
  return items;
}

function dataItems(k: Kit): RoseWidget[] {
  const w = k.panelInnerW;
  const items: RoseWidget[] = [];
  items.push(panel(k, 'data.chart', 'Chart / bars', 128,
    roseChart({
      key: 'data.chart.box', text: 'Weekly sessions', font: 'caption',
      width: w, height: 92, radius: k.r(3),
      color: k.p.surfaceRaised, textColor: k.p.brand,
      value: 0.68, max: 1,
    })));
  const cell = Math.max(40, Math.floor((w - 2 * k.px(2)) / 3));
  const tableRows = [
    ['North', '12.8k', '8.4%'],
    ['East', '9.6k', '7.1%'],
    ['West', '7.4k', '9.2%'],
  ].map((cols, i) => roseRow(
    { key: `data.table.r${i}`, width: w, height: 26, gap: k.s(2), dir: 'row', align: 'center' },
    ...cols.map((v, j) => T(k, `data.table.r${i}.c${j}`, v, 'caption', { width: cell })),
  ));
  items.push(panel(k, 'data.table', 'Table / 3 rows', 128,
    roseTable({
      key: 'data.table.box', width: w, height: 92,
      columns: 3, gap: k.s(1), radius: k.r(2),
      color: k.p.surfaceRaised, dir: 'column', align: 'start',
    }, ...tableRows)));
  const badgeColors: readonly Color[] = [k.p.brand, k.p.success, k.p.info, k.p.warning];
  items.push(panel(k, 'data.badge', 'Badge / shortcuts', 128,
    roseRow(
      { key: 'data.badge.row', width: w, height: 28, gap: k.s(2), dir: 'row', align: 'center' },
      ...['New', 'Live', 'Done', 'Draft'].map((label, i) =>
        BadgeW(k, `data.badge.${label}`, label, badgeColors[i] ?? k.p.brand)),
    )));
  items.push(panel(k, 'data.avatar', 'Avatar / initials', 128,
    roseRow(
      { key: 'data.avatar.row', width: w, height: k.touch, gap: k.s(2), dir: 'row', align: 'center' },
      Av(k, 'data.avatar.AR', 'AR'), Av(k, 'data.avatar.MC', 'MC'), Av(k, 'data.avatar.SK', 'SK'),
    )));
  items.push(panel(k, 'data.icon', 'Icon / glyphs', 128,
    roseRow(
      { key: 'data.icon.row', width: w, height: k.touch, gap: k.s(2), dir: 'row', align: 'center' },
      Ic(k, 'data.icon.plus', '+'), Ic(k, 'data.icon.check', 'v'), Ic(k, 'data.icon.star', '*'),
    )));
  items.push(panel(k, 'data.image', 'Image / asset', 128,
    roseImage({
      key: 'data.image.box', src: 'data:image/png;base64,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',
      // The bitmap is square; the box stays square, or the mark is squashed
      // flat. A wide frame used to stretch a 256x256 asset into 200x92.
      width: Math.min(w, 92), height: 92, radius: k.r(2),
      color: k.p.brandSoft, textColor: k.p.brand,
    })));
  items.push(panel(k, 'data.divider', 'Divider & Spacer', 128,
    roseDivider({ key: 'data.divider.a', width: w, height: 2, color: k.p.outlineSoft }),
    roseSpacer({ key: 'data.divider.gap', width: w, height: 16, grow: 0 }),
    roseDivider({ key: 'data.divider.b', width: w, height: 2, color: k.p.outline }),
  ));
  return items;
}

function containerItems(k: Kit): RoseWidget[] {
  const w = k.panelInnerW;
  const items: RoseWidget[] = [];
  const cellText = (key: string, label: string, width: number, fg: Color): RoseWidget =>
    T(k, key, label, 'caption', { width, textColor: fg });
  const third = Math.max(40, Math.floor((w - 2 * k.px(2)) / 3));

  items.push(panel(k, 'containers.row', 'Row / 3 cells', 128,
    roseRow(
      { key: 'containers.row.box', width: w, height: 40, gap: k.s(2), dir: 'row',
        align: 'center', color: k.p.surfaceRaised, radius: k.r(2) },
      cellText('containers.row.a', 'Left', third, k.p.onSurface),
      cellText('containers.row.b', 'Center', third, k.p.onSurface),
      cellText('containers.row.c', 'Right', third, k.p.onSurface),
    )));
  items.push(panel(k, 'containers.column', 'Column / 3 lines', 128,
    roseColumn(
      { key: 'containers.column.box', width: w, height: 84, gap: k.s(1), dir: 'column',
        align: 'start', color: k.p.surfaceRaised, radius: k.r(2), pad: k.s(2) },
      cellText('containers.column.a', 'First line', w - 2 * k.px(2), k.p.onSurface),
      cellText('containers.column.b', 'Second line', w - 2 * k.px(2), k.p.onSurfaceMuted),
      cellText('containers.column.c', 'Third line', w - 2 * k.px(2), k.p.onSurface),
    )));
  const half = Math.floor((w - k.px(2)) / 2);
  items.push(panel(k, 'containers.stack', 'Stack / inline', 128,
    roseStack(
      { key: 'containers.stack.box', width: w, height: 40, gap: k.s(2), dir: 'row', align: 'center' },
      roseCard({ key: 'containers.stack.a', width: half, height: 32, pad: k.s(0),
        radius: k.r(2), elevation: k.e(0), color: k.p.brandSoft, textColor: k.p.brand }),
      roseCard({ key: 'containers.stack.b', width: half, height: 32, pad: k.s(0),
        radius: k.r(2), elevation: k.e(0), color: k.p.outlineSoft, textColor: k.p.onSurface }),
    )));
  const gridCell = Math.max(32, Math.floor((w - 3 * k.px(2)) / 4));
  items.push(panel(k, 'containers.grid', 'Grid / 4 cells', 128,
    roseGrid(
      { key: 'containers.grid.box', width: w, height: 40, gap: k.s(2), columns: 4,
        dir: 'row', align: 'center' },
      ...[0, 1, 2, 3].map((i) => roseCard({
        key: `containers.grid.c${i}`, width: gridCell, height: 32, pad: k.s(0),
        radius: k.r(1), elevation: k.e(0),
        color: i % 2 === 0 ? k.p.brandSoft : k.p.outlineSoft,
        textColor: k.p.onSurface,
      })),
    )));
  items.push(panel(k, 'containers.list', 'List / ListItem', 128,
    roseList(
      { key: 'containers.list.box', width: w, height: 84, gap: k.s(2), dir: 'column', align: 'start' },
      ...['Inbox', 'Archive'].map((label, i) => roseListItem(
        { key: `containers.list.item${i}`, action: `containers.list.item${i}`,
          width: w, height: 36, pad: k.s(2), gap: k.s(2), radius: k.r(2),
          color: k.p.surfaceRaised, textColor: k.p.onSurface, align: 'center' },
        cellText(`containers.list.item${i}.t`, label, w - 2 * k.px(2), k.p.onSurface),
      )),
    )));
  items.push(panel(k, 'containers.surface', 'Surface', 128,
    roseSurface(
      { key: 'containers.surface.box', width: w, height: 60, pad: k.s(2), radius: k.r(2),
        dir: 'column', color: k.p.surfaceRaised, textColor: k.p.onSurface },
      cellText('containers.surface.t', 'Surface panel', w - 2 * k.px(2), k.p.onSurface),
    )));
  items.push(panel(k, 'containers.card', 'Card', 128,
    roseCard(
      { key: 'containers.card.box', width: w, height: 60, pad: k.s(2), radius: k.r(2),
        elevation: k.e(1), dir: 'column', color: k.p.surfaceRaised, textColor: k.p.onSurface },
      cellText('containers.card.t', 'Card panel', w - 2 * k.px(2), k.p.onSurface),
    )));
  items.push(panel(k, 'containers.scaffold', 'Scaffold', 128,
    roseScaffold(
      { key: 'containers.scaffold.box', width: w, height: 60, pad: k.s(2), gap: k.s(1),
        dir: 'column', align: 'start', color: k.p.surface, textColor: k.p.onSurface },
      cellText('containers.scaffold.t', 'Scaffold body', w - 2 * k.px(2), k.p.onSurface),
    )));
  // Gradient + clipping: the two wire features a catalog must show, because
  // they are the ops every shell has to draw correctly.
  items.push(panel(k, 'containers.gradient', 'Gradient & clipping', 128,
    roseCard(
      { key: 'containers.gradient.box', width: w, height: 52, pad: k.s(0), radius: k.r(2),
        color: k.p.brand, gradientTo: k.p.brandSoft, gradientAngle: 0,
        textColor: k.p.onBrand, clip: true },
      cellText('containers.gradient.t', 'Gradient fill', Math.min(w - 2 * k.px(2), 160), k.p.onBrand),
    ),
    roseCard(
      { key: 'containers.clip.box', width: w, height: 44, pad: k.s(0), radius: k.r(2),
        color: k.p.surfaceRaised, clip: true, textColor: k.p.onSurface,
        borderWidth: 1, borderColor: k.p.outline },
      cellText('containers.clip.t', 'Clipped content', Math.min(w - 2 * k.px(2), 160), k.p.onSurface),
    ),
  ));
  items.push(panel(k, 'containers.appbar', 'AppBar', 128,    roseAppBar(
      { key: 'containers.appbar.box', width: w, height: 60, pad: k.s(2), gap: k.s(2),
        dir: 'row', align: 'center', color: k.p.brand, textColor: k.p.onBrand, radius: k.r(2) },
      cellText('containers.appbar.t', 'App bar', Math.min(w - 2 * k.px(2), 160), k.p.onBrand),
    )));
  items.push(panel(k, 'containers.tooltip', 'Tooltip', 128,
    roseTooltip(
      { key: 'containers.tooltip.box', width: w, height: 48, pad: k.s(2), radius: k.r(2),
        font: 'caption', color: k.p.scrim, textColor: k.p.onSurface, align: 'center' },
      cellText('containers.tooltip.t', 'Inline tip', Math.min(w - 2 * k.px(2), 160), k.p.onSurface),
    )));
  items.push(panel(k, 'containers.menu', 'Menu', 128,
    roseMenu(
      { key: 'containers.menu.box', width: w, height: 88, pad: k.s(2), gap: k.s(2),
        radius: k.r(2), elevation: k.e(2), dir: 'column', align: 'start',
        color: k.p.surfaceRaised, textColor: k.p.onSurface },
      B(k, 'containers.menu.a', 'Open', { width: w - 2 * k.px(2), height: 30, minHeight: 0,
        color: k.p.surfaceAlt, textColor: k.p.onSurface }),
      B(k, 'containers.menu.b', 'Save', { width: w - 2 * k.px(2), height: 30, minHeight: 0,
        color: k.p.surfaceAlt, textColor: k.p.onSurface }),
    )));
  items.push(panel(k, 'containers.dialog', 'Dialog', 128,
    roseDialog(
      { key: 'containers.dialog.box', width: w, height: 88, pad: k.s(2), gap: k.s(2),
        radius: k.r(3), elevation: k.e(3), dir: 'column', align: 'start',
        color: k.p.surfaceRaised, textColor: k.p.onSurface },
      cellText('containers.dialog.t', 'Dialog body', w - 2 * k.px(2), k.p.onSurface),
    )));
  // NativeSlot: the engine reserves the rect and emits a Native op; the web
  // shell overlays a host view or draws its placeholder frame.
  items.push(panel(k, 'containers.native', 'NativeSlot', 112,
    roseNative({
      key: 'containers.native.box', id: 'showcase.native', params: 'mode=inline',
      width: w, height: 56, minHeight: 0,
      action: 'containers.native',
    })));
  return items;
}

function feedbackItems(k: Kit): RoseWidget[] {
  const w = k.panelInnerW;
  const label = (key: string, text: string, width: number, fg: Color): RoseWidget =>
    T(k, key, text, 'caption', { width, textColor: fg });
  const items: RoseWidget[] = [];
  items.push(panel(k, 'feedback.tooltip', 'Tooltip / inline', 144,
    roseTooltip(
      { key: 'feedback.tooltip.box', width: w, height: 56, pad: k.s(2), radius: k.r(2),
        font: 'caption', color: k.p.scrim, textColor: k.p.onSurface, align: 'center' },
      label('feedback.tooltip.t', 'Tap a control for help', Math.min(w - 2 * k.px(2), 220), k.p.onSurface),
    )));
  items.push(panel(k, 'feedback.menu', 'Menu / inline', 144,
    roseMenu(
      { key: 'feedback.menu.box', width: w, height: 108, pad: k.s(2), gap: k.s(2),
        radius: k.r(3), elevation: k.e(2), dir: 'column', align: 'start',
        color: k.p.surfaceRaised, textColor: k.p.onSurface },
      ...['Copy', 'Share', 'Delete'].map((name, i) => B(k, `feedback.menu.${name}`, name, {
        width: w - 2 * k.px(2), height: 28, minHeight: 0,
        color: i === 2 ? k.p.danger : k.p.surfaceAlt,
        textColor: i === 2 ? k.p.onBrand : k.p.onSurface,
      })),
    )));
  const rowW = w - 2 * k.px(3);
  const half = Math.max(48, Math.floor((rowW - k.px(2)) / 2));
  items.push(panel(k, 'feedback.dialog', 'Dialog / inline', 144,
    roseDialog(
      { key: 'feedback.dialog.box', width: w, height: 112, pad: k.s(3), gap: k.s(2),
        radius: k.r(4), elevation: k.e(4), dir: 'column', align: 'start',
        color: k.p.surfaceRaised, textColor: k.p.onSurface },
      label('feedback.dialog.t', 'Save this layout?', rowW, k.p.onSurface),
      roseRow(
        { key: 'feedback.dialog.actions', width: rowW, height: 36,
          gap: k.s(2), dir: 'row', align: 'center', justify: 'end' },
        B(k, 'feedback.dialog.cancel', 'Cancel', {
          width: half, height: 30, minHeight: 0,
          color: k.p.surfaceAlt, textColor: k.p.onSurface,
        }),
        B(k, 'feedback.dialog.save', 'Save', {
          width: half, height: 30, minHeight: 0,
          color: k.p.brand, textColor: k.p.onBrand,
        }),
      ),
    )));
  return items;
}

export function showcaseScene(
  theme: RoseTheme, width: number, only?: readonly string[],
): RoseWidget {
  const k = makeKit(theme, width);
  const titles = SHOWCASE_CATEGORIES.map((name, i) => `${i + 1} ${name}`);
  const all: Array<[string, RoseWidget]> = [
    ['typography', section(k, 'typography', titles[0] ?? 'Typography', typographyItems(k), 1,
      k.panelW < 700 ? 60 : 110,
      k.panelW < 700 ? 'start' : 'end', k.panelW >= 700)],
    ['palette', section(k, 'palette', titles[1] ?? 'Palette', paletteItems(k), k.swatchCols,
      41 + k.s(1) + 2 * k.theme.type.caption.lineHeight)],
    ['buttons', section(k, 'buttons', titles[2] ?? 'Buttons', buttonItems(k), k.cols, 296)],
    ['inputs', section(k, 'inputs', titles[3] ?? 'Inputs & selection', inputItems(k), k.cols, 88)],
    ['data', section(k, 'data', titles[4] ?? 'Data display', dataItems(k), k.cols, 132)],
    ['containers', section(k, 'containers', titles[5] ?? 'Containers & layout', containerItems(k), k.cols, 132)],
    ['feedback', section(k, 'feedback', titles[6] ?? 'Feedback & overlay', feedbackItems(k), k.cols, 148)],
  ];
  // A single category renders on its own so one screenshot stays legible.
  const sections: RoseWidget[] = only && only.length > 0
    ? all.filter(([id]) => only.includes(id)).map(([, widget]) => widget)
    : all.map(([, widget]) => widget);

  const body: RoseWidget[] = [];
  sections.forEach((widget, i) => {
    body.push(roseSpacer({
      key: `showcase.gap.${i}`, width: k.cardW, height: k.px(6), grow: 0,
    }));
    body.push(widget);
  });
  body.push(roseSpacer({
    key: 'showcase.gap.end', width: k.cardW, height: k.px(6), grow: 0,
  }));

  return roseScaffold(
    {
      key: 'showcase.root',
      width,
      pad: k.s(5), gap: k.s(3),
      dir: 'column', align: 'start',
      font: 'body',
      color: k.p.surface, textColor: k.p.onSurface,
    },
    roseAppBar(
      {
        key: 'showcase.appbar',
        width: k.cardW, height: k.touch + 2 * k.px(3),
        pad: k.s(3), gap: k.s(3), radius: k.r(2), elevation: k.e(1),
        dir: 'row', align: 'center', justify: 'start',
        color: k.p.brand, textColor: k.p.onBrand,
      },
      roseImage({
        key: 'showcase.appbar.mark',
        src: 'data:image/png;base64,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',
        width: 40, height: 40, radius: k.r(2),
        color: k.p.onBrand, textColor: k.p.brand,
      }),
      T(k, 'showcase.appbar.title', 'Rose UI', 'title', {
        width: fittedW(k, 'Rose UI', 'title', 32, k.cardW),
        textColor: k.p.onBrand,
      }),
      roseSpacer({ key: 'showcase.appbar.gap', height: 40, grow: 1 }),
      roseImage({
        key: 'showcase.appbar.user',
        src: 'data:image/png;base64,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',
        width: 40, height: 40, radius: 20,
        color: k.p.onBrand, textColor: k.p.brand,
      }),
    ),
    T(k, 'showcase.intro', '28 widgets / 16 colors / 5 states', 'caption', {
      width: fittedW(k, '28 widgets / 16 colors / 5 states', 'caption', 32, k.contentW),
      textColor: k.p.onSurfaceMuted,
    }),
    ...body,
  );
}
