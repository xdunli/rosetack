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
  roseTable, roseTooltip, roseMenu,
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
  return roseColumn(
    {
      key, width: k.panelW, height,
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
    // A single-column row has no siblings to share the authored row height:
    // use the child's own height so narrow cards do not grow empty bands.
    const only = rowItems.length === 1 ? rowItems[0]!.props.height : undefined;
    const h = typeof only === 'number' ? Math.max(1, only) : rowH;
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
    case 'neutral': return p.surfaceAlt;
    case 'danger': return p.danger;
    case 'success': return p.success;
    case 'warning': return p.warning;
    case 'info': return p.info;
    case 'outline': return p.outline;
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
      variant: v,
      state: st,
      color: variantColor(k, v),
      textColor: accent ? k.p.onBrand : k.p.onSurface,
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
      key: 'data.image.box', src: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MDAiIGhlaWdodD0iMTg0IiB2aWV3Qm94PSIwIDAgNDAwIDE4NCI+CiAgPGRlZnM+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjOTYyNzRmIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI2U1OGZiMSIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICA8L2RlZnM+CiAgPHJlY3Qgd2lkdGg9IjQwMCIgaGVpZ2h0PSIxODQiIGZpbGw9InVybCgjZykiLz4KICA8ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMDAsOTIpIiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmY3ZjMiIHN0cm9rZS13aWR0aD0iMyIgb3BhY2l0eT0iMC45Ij4KICAgIDxjaXJjbGUgcj0iMjYiLz4KICAgIDxjaXJjbGUgcj0iNDIiIHN0cm9rZS1kYXNoYXJyYXk9IjEwIDgiLz4KICAgIDxjaXJjbGUgcj0iNTgiIHN0cm9rZS1kYXNoYXJyYXk9IjMgMTEiLz4KICAgIDxwYXRoIGQ9Ik0wLC03MCBMMCw3MCBNLTcwLDAgTDcwLDAiLz4KICA8L2c+CiAgPGNpcmNsZSBjeD0iMjAwIiBjeT0iOTIiIHI9IjEwIiBmaWxsPSIjZmZmN2YzIi8+Cjwvc3ZnPg==',
      width: Math.min(w, 200), height: 92, radius: k.r(2),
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

export function showcaseScene(theme: RoseTheme, width: number): RoseWidget {
  const k = makeKit(theme, width);
  const titles = SHOWCASE_CATEGORIES.map((name, i) => `${i + 1} ${name}`);
  const sections: RoseWidget[] = [
    section(k, 'typography', titles[0] ?? 'Typography', typographyItems(k), k.cols,
      k.panelW < 700 ? 60 : 110,
      k.panelW < 700 ? 'start' : 'end', k.panelW >= 700),
    section(k, 'palette', titles[1] ?? 'Palette', paletteItems(k), k.swatchCols,
      41 + k.s(1) + 2 * k.theme.type.caption.lineHeight),
    section(k, 'buttons', titles[2] ?? 'Buttons', buttonItems(k), k.cols, 296),
    section(k, 'inputs', titles[3] ?? 'Inputs & selection', inputItems(k), k.cols, 88),
    section(k, 'data', titles[4] ?? 'Data display', dataItems(k), k.cols, 132),
    section(k, 'containers', titles[5] ?? 'Containers & layout', containerItems(k), k.cols, 132),
    section(k, 'feedback', titles[6] ?? 'Feedback & overlay', feedbackItems(k), k.cols, 148),
  ];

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
        src: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNjc0IDE2NzQiPjxwYXRoIGZpbGw9IiMwMDAwMDAiIGQ9Ik0gNzQ3IDE1MTUgQyA3NDIgMTUxNSA3MzggMTUxNCA3MzcgMTUxNCBDIDczNiAxNTEzIDczMCAxNTA5IDcyMiAxNTA0IEMgNzE1IDE0OTggNjkyIDE0ODIgNjcxIDE0NjggQyA2NTAgMTQ1MyA2MjkgMTQzOSA2MjQgMTQzNSBDIDYyMCAxNDMyIDYxNSAxNDI5IDYxNCAxNDI5IEMgNjEyIDE0MjggNjExIDE0MjYgNjE0IDE0MjUgQyA2MTUgMTQyNSA2MjQgMTQyNCA2MzUgMTQyNCBDIDY1OCAxNDIzIDY2NiAxNDIyIDY4NyAxNDE1IEMgNzIwIDE0MDYgNzI2IDE0MDUgNzM2IDE0MDUgQyA3NDggMTQwNSA3NTEgMTQwNSA3NzkgMTQxOCBDIDc5MCAxNDIzIDgxOSAxNDM2IDg0NSAxNDQ2IEMgODcwIDE0NTcgOTAzIDE0NzEgOTE3IDE0NzggQyA5MzEgMTQ4NCA5NDUgMTQ5MSA5NDkgMTQ5MiBDIDk1MiAxNDkzIDk1NSAxNDk1IDk1NSAxNDk1IEMgOTU1IDE0OTcgOTQxIDE1MTAgOTM2IDE1MTMgTCA5MzIgMTUxNSA4NDQgMTUxNSBDIDc5NiAxNTE1IDc1MiAxNTE1IDc0NyAxNTE1IFogTSAxMjQ5IDE1MDUgQyAxMjQ2IDE1MDQgMTIzNiAxNTAxIDEyMjcgMTQ5OSBDIDEyMDYgMTQ5NCAxMTEwIDE0NzAgMTAzMiAxNDUxIEMgOTk5IDE0NDMgOTM5IDE0MjggODk3IDE0MTggQyA4MzUgMTQwMiA3OTIgMTM5MiA3NzkgMTM4OSBDIDc3NSAxMzg5IDc3NyAxMzg3IDc5NCAxMzgyIEMgODA0IDEzNzkgODM5IDEzNjggODcyIDEzNTggQyA5NTggMTMzMCA5NzIgMTMyNiAxMDMxIDEzMDkgQyAxMDYwIDEzMDAgMTEwMCAxMjg4IDExMjAgMTI4MiBDIDExNDAgMTI3NiAxMTYyIDEyNzAgMTE2OCAxMjY4IEMgMTE4MyAxMjY0IDExODggMTI2MSAxMjA0IDEyNDggQyAxMjIzIDEyMzIgMTI1NiAxMjA3IDEyODQgMTE4OCBDIDEzMTQgMTE2OCAxMzIxIDExNjEgMTM1MSAxMTI1IEMgMTM2MiAxMTEyIDEzNzUgMTA5NyAxMzgwIDEwOTEgQyAxMzkxIDEwNzkgMTQwMSAxMDY1IDE0MDEgMTA2NCBDIDE0MDAgMTA2MyAxMzk2IDEwNjYgMTM4NCAxMDc3IEMgMTM1OSAxMDk5IDEzMjMgMTEyNCAxMjQ3IDExNjkgQyAxMjM3IDExNzYgMTIyNCAxMTgzIDEyMjAgMTE4NiBDIDEyMTAgMTE5MyAxMjAxIDExOTggMTIwMSAxMTk2IEMgMTIwMSAxMTk1IDEyMTAgMTE4NCAxMjE4IDExNzQgQyAxMjI1IDExNjUgMTI0MyAxMTQwIDEyNjMgMTExMiBDIDEyNzkgMTA4OCAxMjg0IDEwODQgMTM0MyAxMDQwIEMgMTM4OSAxMDA1IDE0MDggOTg4IDE0MzIgOTYwIEMgMTQzNyA5NTQgMTQ0NCA5NDYgMTQ0OCA5NDIgQyAxNDYwIDkzMCAxNDc0IDkwOCAxNDkwIDg3NCBDIDE1MDcgODQyIDE1MzAgNzk0IDE1MzAgNzkyIEMgMTUzMCA3ODkgMTUzNiA3OTMgMTU2MCA4MTMgQyAxNTc4IDgyOSAxNTgxIDgzMiAxNTk0IDg0MSBDIDE2MDUgODQ5IDE2MDcgODUyIDE2MTUgODc0IEMgMTYyMSA4OTAgMTY0NSA5NTMgMTY1OCA5ODYgQyAxNjY4IDEwMTMgMTY3MyAxMDI2IDE2NzQgMTAzMiBMIDE2NzQgMTAzNyAxNjY3IDEwNDEgQyAxNjY0IDEwNDQgMTY1NSAxMDQ5IDE2NDggMTA1MyBDIDE2MzQgMTA2MSAxNjExIDEwNzQgMTU4OCAxMDg5IEMgMTU3OCAxMDk1IDE1NjQgMTEwMiAxNTU4IDExMDYgQyAxNTQ1IDExMTIgMTU0NiAxMTExIDE1MzggMTEzMiBDIDE1MzQgMTE0MSAxNTIwIDExNzQgMTUwNiAxMjA1IEMgMTQ1NyAxMzIxIDE0MzUgMTM3MyAxNDMyIDEzODIgQyAxNDI2IDEzOTcgMTQyNyAxMzk3IDE0MTEgMTQwNiBDIDE0MDMgMTQxMSAxMzkxIDE0MTkgMTM4NCAxNDI0IEMgMTM3NyAxNDI4IDEzNjMgMTQzNyAxMzU0IDE0NDQgQyAxMzM3IDE0NTQgMTMyMyAxNDY0IDEyODMgMTQ5MiBDIDEyNjEgMTUwNyAxMjYxIDE1MDcgMTI0OSAxNTA1IFogTSA1MjQgMTQwMCBDIDUxNCAxMzk5IDQ4OSAxMzk4IDQ2OCAxMzk3IEMgNDQ4IDEzOTYgNDEyIDEzOTQgMzkwIDEzOTQgQyAzNjcgMTM5MyAzNDAgMTM5MiAzMzAgMTM5MSBMIDMxMiAxMzkxIDMwMyAxMzc5IEMgMjgwIDEzNDkgMTk1IDEyMzcgMTc4IDEyMTYgTCAxNjAgMTE5MiAxMzcgMTE4MiBDIDEyMyAxMTc2IDkyIDExNjUgNTggMTE1NCBDIDI2IDExNDMgMCAxMTM1IDAgMTEzNSBDIC0xIDExMzMgOTEgODg5IDk0IDg4NiBDIDk1IDg4NiAxMDggODc3IDEyMiA4NjcgQyAxMzcgODU4IDE1NSA4NDYgMTYyIDg0MSBDIDE2OSA4MzYgMTc1IDgzMiAxNzUgODMyIEMgMjM1IDkwOSAyOTcgOTc3IDMyMiA5OTUgQyAzMjggOTk5IDM1MiAxMDE2IDM3NiAxMDMzIEMgNDE4IDEwNjIgNDIwIDEwNjMgNDM5IDEwODIgQyA0NTAgMTA5MiA0NTkgMTEwMCA0NTkgMTEwMSBDIDQ1OSAxMTAxIDQ1NyAxMTAwIDQ1NCAxMDk5IEMgNDUxIDEwOTggNDQxIDEwOTQgNDMxIDEwOTAgQyAzOTAgMTA3NCAzMjYgMTA0MyAyOTYgMTAyNSBDIDI5NCAxMDI0IDI5NCAxMDI0IDI5NyAxMDI4IEMgMzE2IDEwNDggMzUwIDEwODAgMzU4IDEwODUgQyAzODYgMTEwMSA0NDkgMTEzNiA0NjcgMTE0NiBDIDQ5MSAxMTU5IDQ4OCAxMTU4IDU0NiAxMTczIEMgNTY0IDExNzggNjE5IDExOTIgNjY4IDEyMDUgTCA3NTggMTIyOSA4MTggMTI1MiBDIDg4MiAxMjc3IDkyMSAxMjk0IDkyMSAxMjk3IEMgOTIxIDEzMDMgNTYzIDE0MDEgNTQ2IDE0MDEgQyA1NDMgMTQwMSA1MzMgMTQwMCA1MjQgMTQwMCBaIE0gOTQyIDEyODAgQyA5MjAgMTI2MyA4NjIgMTIzMSA4MjMgMTIxNCBDIDgxMCAxMjA4IDgwMSAxMjA0IDc2MiAxMTkwIEMgNzQ2IDExODQgNzMwIDExNzcgNzI5IDExNzUgQyA3MjYgMTE2NyA3NjkgMTExOSA4MDIgMTA5MiBDIDgyOSAxMDcwIDg4MCAxMDM1IDg5NyAxMDI2IEMgOTA3IDEwMjEgOTM5IDEwMDkgOTkwIDk5MiBDIDEwMDQgOTg2IDEwNDYgOTcyIDEwODIgOTU4IEMgMTExOCA5NDUgMTE1MiA5MzMgMTE1OCA5MzEgQyAxMTgzIDkyNCAxMTg0IDkyMyAxMjAyIDg5NiBDIDEyMDcgODg4IDEyMjEgODY4IDEyMzMgODUyIEMgMTI0NiA4MzYgMTI1OCA4MTggMTI2MSA4MTMgQyAxMjY3IDgwNCAxMjc0IDc5NSAxMjc1IDc5NSBDIDEyNzUgNzk1IDEyNzQgNzk5IDEyNzMgODA0IEMgMTI3MyA4MDggMTI2OCA4MzUgMTI2MyA4NjQgQyAxMjUyIDkzMCAxMjQ5IDk0NSAxMjQzIDk3MCBDIDEyNDEgOTgwIDEyMzYgOTk5IDEyMzMgMTAxMiBDIDEyMzAgMTAyNiAxMjI1IDEwNDggMTIyMiAxMDYxIEMgMTIxOCAxMDc0IDEyMTQgMTA5MCAxMjEzIDEwOTYgQyAxMjA5IDExMTMgMTIwNiAxMTE3IDExODkgMTEzNiBDIDExNjIgMTE2NyAxMTQ4IDExODQgMTEzMCAxMjA5IEMgMTExMSAxMjM3IDExMDggMTIzOSAxMDY2IDEyNTEgQyAxMDM1IDEyNjAgOTg3IDEyNzUgOTc0IDEyODAgQyA5NjYgMTI4MyA5NjAgMTI4NCA5NTUgMTI4NSBMIDk0OCAxMjg1IDk0MiAxMjgwIFogTSA2ODIgMTE2MyBDIDY3MiAxMTYwIDY0OCAxMTUzIDYyOCAxMTQ4IEMgNjA3IDExNDIgNTgzIDExMzUgNTc0IDExMzQgQyA1NDMgMTEyNiA1NDQgMTEyNyA1MzIgMTEwOCBDIDUyOSAxMTAyIDUyMiAxMDkyIDUxNyAxMDg0IEMgNDg3IDEwMzkgNDc2IDEwMjAgNDU5IDk3NiBDIDQyNyA4OTQgNDI5IDkwMSA0MjUgODc2IEMgNDIwIDg0OSA0MTcgODIzIDQxMSA3NTYgQyA0MDkgNzQwIDQwOCA3MjQgNDA3IDcyMCBDIDQwNiA3MTQgNDA3IDcxMSA0MDggNzE0IEMgNDA5IDcxNyA0MjIgNzM4IDQzMSA3NTEgQyA0MzcgNzU5IDQ0OCA3NzUgNDU2IDc4OCBDIDQ3NCA4MTQgNDc2IDgxNiA0OTYgODQwIEMgNTEyIDg2MCA1MjQgODc2IDUyOCA4ODMgTCA1MzEgODg4IDU1OSA5MDAgQyA1NzUgOTA2IDYxNSA5MjMgNjQ4IDkzNiBDIDczOSA5NzMgNzc1IDk4OSA4MDAgMTAwNCBDIDgwNyAxMDA4IDgxNCAxMDExIDgxNiAxMDEyIEMgODIwIDEwMTMgODIwIDEwMTYgODE2IDEwMTggQyA4MDggMTAyMiA3ODIgMTA0MyA3NzMgMTA1NCBDIDc3MSAxMDU2IDc2NiAxMDY0IDc2MiAxMDcwIEMgNzU4IDEwNzYgNzQ3IDEwOTMgNzM3IDExMDcgQyA3MjAgMTEzMiA3MTAgMTE0OSA3MDQgMTE2MSBDIDcwMiAxMTY0IDcwMCAxMTY3IDcwMCAxMTY3IEMgNjk5IDExNjcgNjkxIDExNjUgNjgyIDExNjMgWiBNIDEyOTAgMTAzMCBDIDEyOTMgMTAxNSAxMzAwIDk3NSAxMzAzIDk1OCBDIDEzMDUgOTQ2IDEzMDcgOTMyIDEzMDggOTI4IEMgMTMxMiA5MDAgMTMxMiA5MDUgMTMxMiA4MTIgTCAxMzEyIDcyMiAxMzE0IDcxNiBDIDEzMTYgNzEyIDEzMTkgNzA0IDEzMjIgNjk4IEMgMTMyOSA2ODAgMTMzMCA2NzcgMTMzMCA2NjcgQyAxMzMwIDY0NSAxMzIzIDU3NSAxMzIwIDU2MyBDIDEzMTkgNTU5IDEzMTQgNTUzIDEyOTIgNTM1IEMgMTI4NCA1MjkgMTI3MSA1MTcgMTI2MyA1MTAgQyAxMjQyIDQ5MSAxMjMzIDQ4MyAxMjI0IDQ3OSBDIDEyMTkgNDc3IDEyMDggNDcyIDExOTggNDY3IEwgMTE4MCA0NTggMTE3NCA0NDcgQyAxMTcxIDQ0MSAxMTY3IDQzNSAxMTY2IDQzMiBDIDExNjQgNDMwIDExNTkgNDIxIDExNTQgNDEyIEMgMTEzNSAzNzggMTEyOSAzNzAgMTA5NyAzNDEgQyAxMDcyIDMxNyAxMDU2IDMwNCAxMDQ0IDI5NiBDIDEwMzYgMjkxIDEwMzQgMjg4IDEwMzkgMjg5IEMgMTA2NCAyOTUgMTE3OSAzMDYgMTI2NiAzMTEgQyAxMjg1IDMxMiAxMzA0IDMxMyAxMzA4IDMxNCBMIDEzMTQgMzE0IDEzMzMgMzUxIEMgMTM0MyAzNzIgMTM1NyA0MDIgMTM2NSA0MTggQyAxMzc0IDQzOSAxMzc5IDQ0OSAxMzgyIDQ1MiBDIDEzODQgNDU0IDEzOTQgNDU5IDE0MDkgNDY3IEMgMTQyMiA0NzMgMTQ0MiA0ODMgMTQ1MyA0ODkgQyAxNDY0IDQ5NSAxNDg2IDUwNiAxNTAxIDUxNCBDIDE1MTYgNTIxIDE1MjkgNTI3IDE1MjkgNTI3IEMgMTUyOSA1MjcgMTUyOCA1NTIgMTUyNyA1ODIgQyAxNTI3IDYxMyAxNTI2IDY1NiAxNTI2IDY4MCBDIDE1MjYgNzI3IDE1MjYgNzI5IDE1MTkgNzQyIEMgMTUxNyA3NDcgMTUxMyA3NTUgMTUxMSA3NjAgQyAxNDgzIDgyMyAxNDIyIDkyMiAxMzkyIDk1MCBDIDEzODMgOTU5IDEzNzUgOTY2IDEzNTQgOTgzIEMgMTM0NCA5OTAgMTMzMSAxMDAyIDEzMjQgMTAwNyBDIDEzMTEgMTAxOCAxMzAwIDEwMjcgMTI5NCAxMDMxIEwgMTI5MCAxMDMzIDEyOTAgMTAzMCBaIE0gMzkxIDk5OCBDIDMyMiA5NDkgMjU0IDg4NSAyMDIgODIwIEMgMTk1IDgxMCAxODUgNzk4IDE4MSA3OTIgQyAxNjkgNzc4IDE2OSA3NzcgMTY3IDc0OCBDIDE2NSA3MTIgMTU3IDU4MyAxNTYgNTY4IEMgMTU1IDU2MCAxNTUgNTUwIDE1NSA1NDUgQyAxNTUgNTMzIDE1MiA1MzYgMTg3IDUxNyBDIDI3MyA0NzMgMjg5IDQ2NCAzMTQgNDQ1IEMgMzI5IDQzMyAzMzAgNDMzIDM0MCA0MzEgQyAzNDUgNDMwIDM2NCA0MjYgMzgxIDQyMSBDIDQxNCA0MTQgNDMwIDQxMCA0MzEgNDExIEMgNDMxIDQxMiA0MzAgNDE1IDQyOSA0MTggQyA0MjggNDIyIDQyNiA0MzIgNDI1IDQ0MCBDIDQyNCA0NDkgNDIwIDQ3MiA0MTcgNDkyIEMgNDA5IDUzNyA0MDggNTUwIDQwOCA1NzEgQyA0MDggNTkxIDQwNyA1OTYgNDAzIDYwMyBDIDQwMSA2MDUgMzk0IDYyMiAzODYgNjM5IEMgMzc5IDY1NiAzNzAgNjc1IDM2NyA2ODEgTCAzNjMgNjkyIDM2MyA3ODcgQyAzNjMgODkyIDM2MyA4ODUgMzcwIDkwMSBDIDM3MiA5MDUgMzc3IDkyMCAzODMgOTM0IEMgMzk0IDk2NSAzOTkgOTc2IDQwNCA5ODYgQyA0MDkgOTk5IDQxNCAxMDEzIDQxMiAxMDEzIEMgNDEyIDEwMTMgNDAyIDEwMDYgMzkxIDk5OCBaIE0gODM4IDk5NSBDIDgzNSA5OTMgODMwIDk5MCA4MjUgOTg3IEMgODIxIDk4NCA4MDkgOTc3IDc5OCA5NzEgQyA3ODcgOTY1IDc2NCA5NTEgNzQ2IDk0MSBDIDY5OSA5MTMgNjY5IDg5NiA2NDAgODgxIEMgNTkwIDg1NCA1ODAgODQ3IDU3OSA4NDQgQyA1NzcgODM5IDU3NiA4MjMgNTc1IDc5OCBDIDU3NCA3ODQgNTcyIDc2NSA1NzIgNzU2IEMgNTcwIDczMCA1NjkgNjczIDU3MCA2NDIgQyA1NzEgNjI2IDU3MSA2MTAgNTcxIDYwNiBDIDU3MSA2MDIgNTcxIDYwMCA1NzIgNjAxIEMgNTc0IDYwMSA1ODIgNjEzIDU5MiA2MjggQyA2MDQgNjQ4IDYxMiA2NjAgNjMwIDY4NCBDIDYzOCA2OTUgNjQ3IDcwNyA2NDkgNzExIEMgNjU1IDcxOSA2NjEgNzIzIDY3NyA3MjggQyA2ODIgNzMwIDY5OCA3MzcgNzEyIDc0MyBDIDgzNCA3OTcgODgxIDgyNSA5MzAgODcyIEMgOTM4IDg4MCA5NjggOTExIDk3NSA5MjAgQyA5ODEgOTI3IDk4MCA5MjQgOTcwIDkwNCBDIDk2MCA4ODQgOTUwIDg2OSA5NDIgODYwIEMgOTM5IDg1NyA5MzQgODUyIDkzMiA4NDkgQyA5MTUgODI3IDg4NCA4MDMgODUxIDc4NiBDIDg0MyA3ODIgODQxIDc4MCA4NDIgNzc5IEMgODQ0IDc3OCA4NTkgNzczIDg4NyA3NjMgQyA4OTggNzYwIDkyMSA3NTIgOTM4IDc0NiBDIDk1NSA3NDAgOTc5IDczMiA5OTIgNzI4IEMgMTAzMyA3MTUgMTAzMiA3MTYgMTA0NCA2OTcgQyAxMDU5IDY3MiAxMDc2IDY0NiAxMDg5IDYyNyBDIDEwOTcgNjE1IDExMDYgNjAxIDExMDggNTk3IEwgMTExMyA1ODkgMTExMyA2MDAgQyAxMTE1IDYyNSAxMTEyIDcxMiAxMTA5IDc1NiBDIDExMDYgNzk5IDEwOTQgODkxIDEwOTIgODkzIEMgMTA5MiA4OTMgMTA3MyA5MDAgMTA1MSA5MDggQyAxMDAyIDkyNiA5NjYgOTQwIDkzNyA5NTIgQyA5MTEgOTYzIDkxMCA5NjMgODgwIDk3OSBDIDg0NSA5OTkgODQ1IDk5OSA4MzggOTk1IFogTSAxMTI5IDg3NSBDIDExMjkgODczIDExMzEgODYxIDExMzkgODE2IEMgMTE1MyA3NDQgMTE1NSA3MTYgMTE1MSA2NTkgQyAxMTUwIDY0NyAxMTQ5IDYyOSAxMTQ4IDYxOSBDIDExNDcgNTk3IDExNDQgNTc5IDExNDIgNTc0IEMgMTE0MiA1NzIgMTEzOSA1NjggMTEzNiA1NjQgQyAxMTI4IDU1NCAxMTE3IDUzOSAxMTA1IDUyMiBDIDEwODQgNDkzIDEwNjQgNDY3IDEwNTUgNDU4IEMgMTA1MSA0NTUgMTA0OSA0NTMgMTA0OSA0NTIgQyAxMDUxIDQ1MCAxMDkxIDQ2MSAxMTM5IDQ3NSBDIDExNTggNDgxIDExNzggNDg3IDExODQgNDg4IEMgMTIwNiA0OTQgMTIwNyA0OTUgMTIyNSA1MjAgQyAxMjM0IDUzMiAxMjYxIDU2OCAxMjY5IDU3OCBDIDEyNzIgNTgyIDEyNzIgNTgyIDEyNzMgNTk2IEMgMTI3NCA2MDQgMTI3NSA2MjAgMTI3NiA2MzEgQyAxMjc4IDY2NiAxMjc3IDY3NCAxMjcwIDcwNCBDIDEyNjUgNzI1IDEyNjIgNzMzIDEyNjEgNzM1IEMgMTI1NiA3NDMgMTI0MiA3NTkgMTIyMCA3ODQgQyAxMjEzIDc5MCAxMjAzIDgwMiAxMTk2IDgxMCBDIDExNjkgODM5IDExMzIgODc3IDExMzAgODc3IEMgMTEyOSA4NzcgMTEyOSA4NzYgMTEyOSA4NzUgWiBNIDUyNSA4MTEgQyA1MDYgNzg4IDQ5MyA3NjggNDU4IDcwNSBDIDQyNiA2NDYgNDI1IDY0MyA0MjggNjEyIEMgNDI5IDYwNCA0MzEgNTg3IDQzMiA1NzQgQyA0MzYgNTQyIDQ0NyA0NDkgNDUwIDQzMyBDIDQ1NSA0MDYgNDU2IDQwMiA0NjggMzkwIEMgNDcxIDM4NiA0ODIgMzczIDQ5MiAzNjEgQyA1MTEgMzM3IDUxMSAzMzggNTMxIDMyNyBDIDUzOSAzMjMgNTYxIDMxMCA1ODEgMjk4IEMgNjQ1IDI1OCA2NzMgMjQ1IDcyMCAyMjkgQyA3NDYgMjIxIDc4OCAyMTEgNzk0IDIxMiBDIDc5NSAyMTIgNzg3IDIzMCA3MzkgMzI3IEMgNzA4IDM5MCA2ODIgNDQxIDY4MSA0NDEgQyA2ODAgNDQyIDY3NiA0NDMgNjcxIDQ0NCBDIDYzMyA0NTQgNTk0IDQ3NyA1NzQgNTAwIEMgNTU5IDUxOCA1NTQgNTI5IDU0NCA1NjYgQyA1NDEgNTc3IDUzNiA1OTYgNTMzIDYwOCBDIDUyMSA2NDcgNTIwIDY1MiA1MjIgNjg0IEMgNTIzIDY5NyA1MjUgNzIwIDUyNiA3MzQgQyA1MjcgNzYzIDUyOSA3ODUgNTMyIDgwNSBDIDUzMiA4MTIgNTMzIDgxOCA1MzMgODE4IEMgNTMzIDgxOSA1MjkgODE1IDUyNSA4MTEgWiBNIDg4NSA3MzkgQyA4NjkgNzMxIDg2NiA3MzAgODQzIDczMCBDIDgxOSA3MzAgODE1IDczMSA3OTkgNzM2IEMgNzkyIDczOSA3ODYgNzQxIDc4NSA3NDEgQyA3ODQgNzQxIDc4NCA3MzYgNzg1IDcyNSBMIDc4NSA3MTkgNzkzIDcxNSBDIDgwMyA3MTEgODE3IDcwMSA4MjEgNjk4IEMgODI1IDY5NCA4MjUgNjkwIDgyNiA2NTggQyA4MjcgNjQwIDgyOCA1OTcgODI5IDU2MCBDIDgzMSA1MjQgODMyIDQ4MSA4MzMgNDY2IEMgODM0IDQ1MCA4MzQgNDI2IDgzNSA0MTIgQyA4MzcgMzcyIDgzNyAzNTEgODM2IDM0NSBMIDgzNiAzMzkgODMzIDM0MSBDIDgyOSAzNDQgODI4IDM1MiA4MjcgMzg2IEMgODI0IDQ3NiA4MjMgNTExIDgyMSA1NjAgQyA4MTkgNTg5IDgxOCA2MjQgODE4IDYzNiBDIDgxNyA2NjggODE1IDY4NSA4MTMgNjg4IEMgODExIDY5MiA3ODggNzA2IDc4NiA3MDUgQyA3ODUgNzAzIDgwNyAzODggODE0IDMwOSBDIDgxNiAyOTQgODE4IDI2NSA4MjAgMjQ1IEMgODI0IDE5NiA4MzEgMTM2IDgzMiAxMzAgQyA4MzUgMTI0IDg0OSAyMzkgODYyIDM3MiBDIDg3MSA0NjMgODg5IDY1OCA4OTMgNzEwIEMgODkzIDcyMiA4OTQgNzM0IDg5NSA3MzggQyA4OTUgNzQxIDg5NSA3NDQgODk1IDc0NCBDIDg5NSA3NDQgODkwIDc0MiA4ODUgNzM5IFogTSA5MzMgNzIwIEMgOTMzIDcyMCA5MzUgNzE2IDkzNyA3MTEgQyA5NDIgNzAwIDk1MCA2NzcgOTUzIDY2NyBDIDk1NSA2NTggOTU1IDY1MyA5NTQgNjQ2IEMgOTQ1IDYxNyA5NDIgNjA4IDkzNiA1OTUgQyA5MjEgNTYzIDkxMyA1NDEgOTA5IDUyMiBDIDkwNiA1MDggOTA2IDUwOCA5MTMgNTE0IEMgOTM4IDUzNiA5NjUgNTY4IDk3NSA1ODcgQyA5ODAgNTk2IDk4OCA2MzAgOTkwIDY0NyBMIDk5MCA2NTQgOTgzIDY2NyBDIDk3MSA2ODkgOTYwIDcwMiA5NDMgNzE0IEMgOTM0IDcyMSA5MzMgNzIxIDkzMyA3MjAgWiBNIDg3MCA3MTEgQyA4NjUgNjk4IDg2NCA2OTIgODYzIDY1MiBDIDg2MiA2MzIgODYwIDU5MCA4NTggNTU4IEMgODU2IDUyNyA4NTQgNDg1IDg1NCA0NjYgQyA4NTMgNDQ4IDg1MiA0MjcgODUxIDQyMCBDIDg1MCA0MTMgODUwIDQwNyA4NTAgNDA2IEMgODUwIDQwNCA4NTAgNDA0IDg0OSA0MDYgQyA4NDYgNDEzIDg1MCA2OTQgODUzIDcwMCBDIDg1NCA3MDMgODcxIDcyMCA4NzIgNzIwIEMgODczIDcyMCA4NzEgNzE2IDg3MCA3MTEgWiBNIDcxNCA3MTMgQyA3MTEgNzExIDcwNCA3MDUgNjk4IDcwMSBMIDY4OCA2OTQgNjg4IDY1NSBDIDY4OCA2MTAgNjg3IDYxNSA3MDAgNTk3IEMgNzA0IDU5MSA3MTEgNTgxIDcxNSA1NzQgQyA3MjkgNTUxIDczOSA1MzYgNzQxIDUzMyBMIDc0MiA1MzAgNzU5IDUzMCBMIDc3NiA1MzAgNzY5IDUzOCBDIDc1NSA1NTMgNzUzIDU1NiA3NDAgNTk0IEwgNzMyIDYyMCA3MzIgNjUxIEMgNzMyIDY4OCA3MzIgNjg3IDc0NCA2OTggQyA3NTMgNzA2IDc1NCA3MDggNzQ4IDcwOCBDIDc0NSA3MDkgNzM5IDcxMSA3MzMgNzEzIEMgNzIwIDcxOCA3MjAgNzE4IDcxNCA3MTMgWiBNIDk5NyA2ODcgQyA5OTcgNjg1IDk5OCA2NzIgMTAwMCA2NTkgQyAxMDA2IDYxMCAxMDA1IDU4NiA5OTUgNTYzIEMgOTg4IDU0NSA5NzggNTM0IDk1MSA1MTMgQyA5MjMgNDkwIDkxMCA0NzUgOTAzIDQ1NSBMIDkwMCA0NDcgOTAzIDQ0NiBDIDkxMyA0NDAgOTI3IDQzNSA5MzAgNDM1IEMgOTQwIDQzNSA5NzEgNDQyIDk4MyA0NDcgQyA5ODkgNDUwIDk5NCA0NTcgMTAxNiA0ODggQyAxMDIzIDQ5OSAxMDM2IDUxNiAxMDQ0IDUyNyBDIDEwNTMgNTM4IDEwNjAgNTQ5IDEwNjEgNTUxIEMgMTA2MiA1NTYgMTA2MSA2MDEgMTA1OSA2MDkgQyAxMDU4IDYxMiAxMDU0IDYxNyAxMDUxIDYyMiBDIDEwNDcgNjI3IDEwMzkgNjM4IDEwMzIgNjQ3IEMgMTAyMCA2NjMgMTAxMyA2NzMgMTAwMiA2ODUgTCA5OTcgNjkwIDk5NyA2ODcgWiBNIDY2MiA2NzEgQyA2NTQgNjYwIDYyOSA2MjQgNjI0IDYxNCBDIDYyMCA2MDkgNjIwIDYwOCA2MjAgNjAwIEMgNjIwIDU4MSA2MzAgNTMxIDYzNyA1MTUgQyA2MzkgNTExIDY0NCA1MDMgNjQ4IDQ5NyBDIDY1MyA0OTEgNjU3IDQ4NCA2NTggNDgyIEMgNjYyIDQ3NSA2NzYgNDY1IDcxMyA0NDMgTCA3MzcgNDI4IDc1MSA0MjUgQyA3NTkgNDIzIDc2NSA0MjIgNzY1IDQyMiBDIDc2NiA0MjIgNzU2IDQ0NyA3NDMgNDc2IEwgNzIwIDUzMCA3MDUgNTUyIEMgNjk3IDU2NCA2ODggNTc2IDY4NiA1NzkgQyA2NjkgNjAxIDY2MyA2MzYgNjY5IDY3MiBDIDY2OSA2NzcgNjcwIDY4MSA2NzAgNjgxIEMgNjY5IDY4MSA2NjYgNjc3IDY2MiA2NzEgWiBNIDEwOTUgNDQ0IEMgMTA2NyA0MzcgMTA2NSA0MzcgMTA0OCA0MjkgQyA5NTYgMzg4IDg4NiAzNTMgODc4IDM0NSBMIDg3NSAzNDMgODc5IDMzOSBDIDkwMCAzMjIgOTIxIDMxNCA5NDggMzEzIEMgOTc1IDMxMiAxMDAwIDMxOSAxMDI3IDMzMyBDIDEwNDMgMzQyIDEwNzMgMzY4IDEwODYgMzgyIEMgMTEwMCA0MDAgMTEyNCA0MzggMTEyNyA0NDkgQyAxMTI4IDQ1MiAxMTI5IDQ1MiAxMDk1IDQ0NCBaIi8+PC9zdmc+Cg==',
        width: 40, height: 40, radius: k.r(2),
        color: k.p.onBrand, textColor: k.p.brand,
      }),
      T(k, 'showcase.appbar.title', 'Rose UI', 'title', {
        width: fittedW(k, 'Rose UI', 'title', 32, k.cardW),
        textColor: k.p.onBrand,
      }),
      roseSpacer({ key: 'showcase.appbar.gap', height: 40, grow: 1 }),
      Av(k, 'showcase.appbar.user', 'AR', {
        width: 40, height: 40, color: k.p.onBrand, textColor: k.p.brand,
      }),
    ),
    T(k, 'showcase.intro', '28 widgets / 16 colors / 5 states', 'caption', {
      width: fittedW(k, '28 widgets / 16 colors / 5 states', 'caption', 32, k.contentW),
      textColor: k.p.onSurfaceMuted,
    }),
    ...body,
  );
}
