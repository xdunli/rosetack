import type {
  RosePalette, RoseProps, RoseTheme, RoseWidget,
} from './contract.js';
import {
  roseScaffold, roseAppBar, roseSurface, roseCard, roseText, roseButton,
  roseIcon, roseImage, roseRow, roseColumn, roseStack, roseGrid, roseList,
  roseListItem, roseDivider, roseSpacer, roseInput, roseSwitch, roseSlider,
  roseProgress, roseBadge, roseAvatar, roseTabs, roseDialog, roseChart,
  roseTable, roseTooltip, roseMenu,
} from './widgets.js';

export { walk } from './widgets.js';

type Accent = 'brand' | 'success' | 'warning' | 'info' | 'danger';

interface Kit {
  readonly p: RosePalette;
  readonly s: (i: number) => number;
  readonly r: (i: number) => number;
  readonly e: (i: number) => number;
  readonly px: (i: number) => number;
  readonly step: number;
  readonly cardW: number;
  readonly cardH: number;
  readonly chartW: number;
  readonly chartH: number;
  readonly gridH: number;
  readonly listH: number;
  readonly tableH: number;
  readonly appBarH: number;
  readonly sideW: number;
  readonly imageW: number;
  readonly imageH: number;
  readonly dialogW: number;
  readonly dialogH: number;
  readonly menuH: number;
  readonly buttonW: number;
  readonly buttonH: number;
  readonly rowH: number;
  /** True when the frame is too narrow for the desktop composition. */
  readonly compact: boolean;
  /** Line height of the title type step, in logical pixels. */
  readonly titleLine: number;
}

interface Metric {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly delta: string;
  readonly progress: number;
  readonly accent: Accent;
}

interface Activity {
  readonly id: string;
  readonly initials: string;
  readonly name: string;
  readonly detail: string;
  readonly time: string;
  readonly badge: string;
  readonly accent: Accent;
}

interface Region {
  readonly id: string;
  readonly name: string;
  readonly sessions: string;
  readonly conversion: string;
  readonly status: string;
  readonly accent: Accent;
}

interface Shortcut {
  readonly id: string;
  readonly label: string;
  readonly badge: string;
  readonly accent: Accent;
}

const METRICS: readonly Metric[] = [
  { id: 'revenue', label: 'Revenue', value: '$1.24M', delta: '+18.4%', progress: 0.72, accent: 'success' },
  { id: 'activation', label: 'Activation', value: '68.2%', delta: '+6.1%', progress: 0.68, accent: 'brand' },
  { id: 'latency', label: 'p95 latency', value: '84 ms', delta: '-12%', progress: 0.42, accent: 'info' },
];

const ACTIVITY: readonly Activity[] = [
  { id: 'deploy', initials: 'MC', name: 'Maya Chen', detail: 'Shipped Atlas 2.4 to production', time: '2m', badge: 'Live', accent: 'success' },
  { id: 'review', initials: 'JL', name: 'Jonas Lee', detail: 'Reviewed Q4 forecast with finance', time: '18m', badge: 'Review', accent: 'warning' },
  { id: 'sync', initials: 'SK', name: 'Sana Khan', detail: 'Cleared the EU sync backlog', time: '1h', badge: 'Done', accent: 'brand' },
  { id: 'draft', initials: 'AR', name: 'Avery Rose', detail: 'Drafted the platform brief', time: '3h', badge: 'Draft', accent: 'info' },
];

const TABS = [
  { id: 'overview', label: 'Overview', active: true },
  { id: 'activity', label: 'Activity', active: false },
  { id: 'reports', label: 'Reports', active: false },
  { id: 'team', label: 'Team', active: false },
] as const;

const REGIONS: readonly Region[] = [
  { id: 'north', name: 'North', sessions: '12,840', conversion: '8.4%', status: 'On track', accent: 'success' },
  { id: 'east', name: 'East', sessions: '9,612', conversion: '7.1%', status: 'Watch', accent: 'warning' },
  { id: 'west', name: 'West', sessions: '7,408', conversion: '9.2%', status: 'Strong', accent: 'brand' },
];

const MENU_ITEMS = [
  { id: 'export', label: 'Export CSV' },
  { id: 'invite', label: 'Invite teammate' },
  { id: 'archive', label: 'Archive view' },
] as const;

const SETTINGS_OPTIONS = [
  { id: 'digest', label: 'Weekly digest', detail: 'Monday summary in your inbox', active: true },
  { id: 'alerts', label: 'Critical alerts', detail: 'Push only for P1 incidents', active: true },
  { id: 'tips', label: 'Product tips', detail: 'Short onboarding notes', active: false },
] as const;

const SHORTCUTS: readonly Shortcut[] = [
  { id: 'keys', label: 'Keyboard shortcuts', badge: '⌘K', accent: 'brand' },
  { id: 'tokens', label: 'API tokens', badge: '3', accent: 'info' },
  { id: 'audit', label: 'Audit log', badge: 'New', accent: 'success' },
];

function clampIndex(index: number, length: number): number {
  const hi = Math.max(0, length - 1);
  return Math.min(Math.max(index, 0), hi);
}

function makeKit(theme: RoseTheme, width: number): Kit {
  const s = (i: number): number => clampIndex(i, theme.space.length);
  const r = (i: number): number => clampIndex(i, theme.radius.length);
  const e = (i: number): number => clampIndex(i, theme.elevation.length);
  const px = (i: number): number => theme.space[s(i)] ?? 0;
  const step = Math.max(16, px(7) || 32);
  const buttonH = theme.minTouch;
  const buttonW = Math.max(buttonH * 2, step * 3);
  // The dashboard is authored for a desktop window, but a narrow frame is still a real
  // target: a fixed 640px card is clipped, not reflowed …
  const pageMargin = px(5);
  const columnW = Math.max(0, width - 2 * pageMargin);
  const cardW = Math.min(step * 20, Math.max(240, columnW));
  return {
    p: theme.palette,
    s, r, e, px, step,
    cardW,
    // The hero card stacks a head row, the chart, an action row, a progress bar and a
    // slider.
    cardH: buttonH * 3 + step * 5 + step * 11 / 2 + px(2) * 4 + px(4),
    chartW: Math.min(step * 18, Math.max(160, cardW - 2 * px(4))),
    chartH: step * 5,
    gridH: step * 4,
    listH: step * 9,
    tableH: step * 5,
    appBarH: buttonH + px(4) * 2,
    sideW: Math.min(step * 8, Math.max(120, cardW - 2 * px(4))),
    imageW: step * 5,
    imageH: step * 4,
    dialogW: Math.min(step * 12, Math.max(180, cardW - 2 * px(4))),
    dialogH: step * 8,
    menuH: buttonH * 4 + px(4),
    buttonW,
    buttonH,
    rowH: buttonH + px(2),
    // Below this width the desktop composition stops fitting: an app bar with four trailing
    // actions …
    compact: cardW < 560,
    titleLine: theme.type.title.lineHeight,
  };
}

function keyed(prefix: string, suffix: string, props: RoseProps = {}): RoseProps {
  return { ...props, key: `${prefix}.${suffix}` };
}

function actionable(prefix: string, suffix: string, props: RoseProps = {}): RoseProps {
  const id = `${prefix}.${suffix}`;
  return { ...props, key: id, action: id };
}

function appBar(k: Kit, prefix: string, title: string, subtitle: string, cta: string): RoseWidget {
  return roseAppBar(
    keyed(prefix, 'appbar', {
      height: k.appBarH,
      pad: k.s(4),
      gap: k.s(3),
      radius: k.r(2),
      elevation: k.e(1),
      color: k.p.brand,
      textColor: k.p.onBrand,
      align: 'center',
      justify: 'start',
    }),
    roseIcon(actionable(prefix, 'appbar.mark', {
      text: '✦',
      font: 'title',
      width: k.buttonH,
      height: k.buttonH,
      radius: k.r(6),
      tone: 'transparent',
      color: k.p.onBrand,
      textColor: k.p.brand,
    })),
    roseColumn(
      keyed(prefix, 'appbar.titles', { gap: k.s(1), grow: 1 }),
      roseText(keyed(prefix, 'appbar.title', {
        text: title,
        font: 'title',
        textColor: k.p.onBrand,
      })),
      roseText(keyed(prefix, 'appbar.subtitle', {
        text: subtitle,
        font: 'caption',
        textColor: k.p.onBrand,
        opacity: 0.82,
      })),
    ),
    roseButton(actionable(prefix, 'appbar.cta', {
      text: cta,
      font: 'label',
      width: k.buttonW,
      height: k.buttonH,
      minHeight: k.buttonH,
      radius: k.r(2),
      color: k.p.onBrand,
      textColor: k.p.brand,
    })),
    // A narrow app bar keeps the mark, the titles and the primary action; the avatar and
    // the overflow menu would push the action off the frame …
    ...(k.compact ? [] : [roseAvatar(keyed(prefix, 'appbar.avatar', {
      text: 'AR',
      font: 'label',
      width: k.buttonH,
      height: k.buttonH,
      radius: k.r(6),
      color: k.p.brandSoft,
      textColor: k.p.brand,
    }))]),
    ...(k.compact ? [] : [roseIcon(actionable(prefix, 'appbar.overflow', {
      text: '⋯',
      font: 'title',
      width: k.buttonH,
      height: k.buttonH,
      radius: k.r(6),
      tone: 'transparent',
      color: k.p.onBrand,
      textColor: k.p.brand,
    }))]),
  );
}

function metricSurface(k: Kit, prefix: string, item: Metric): RoseWidget {
  const id = `metric.${item.id}`;
  const width = Math.floor(k.cardW / 3) - k.px(4);
  const accent = k.p[item.accent];
  return roseSurface(
    keyed(prefix, id, {
      width,
      height: k.gridH,
      pad: k.s(3),
      gap: k.s(2),
      radius: k.r(3),
      elevation: k.e(1),
      dir: 'column',
      color: k.p.surfaceAlt,
      textColor: k.p.onSurface,
    }),
    roseText(keyed(prefix, `${id}.label`, {
      text: item.label,
      font: 'caption',
      textColor: k.p.onSurfaceMuted,
    })),
    roseRow(
      keyed(prefix, `${id}.valueRow`, {
        height: k.buttonH,
        gap: k.s(2),
        align: 'center',
        justify: 'between',
      }),
      roseText(keyed(prefix, `${id}.value`, {
        text: item.value,
        font: 'headline',
        textColor: k.p.onSurface,
      })),
      roseBadge(keyed(prefix, `${id}.delta`, {
        text: item.delta,
        font: 'caption',
        pad: k.s(1),
        radius: k.r(6),
        color: accent,
        textColor: k.p.onBrand,
      })),
    ),
    roseProgress(keyed(prefix, `${id}.progress`, {
      value: item.progress,
      max: 1,
      width: width - k.px(4),
      height: k.px(2) + 2,
      radius: k.r(3),
      color: k.p.outlineSoft,
      textColor: accent,
    })),
  );
}

function activityItem(k: Kit, prefix: string, item: Activity): RoseWidget {
  const id = `activity.${item.id}`;
  return roseListItem(
    actionable(prefix, id, {
      height: k.rowH,
      pad: k.s(3),
      gap: k.s(3),
      radius: k.r(2),
      color: k.p.surfaceAlt,
      textColor: k.p.onSurface,
      align: 'center',
      justify: 'start',
    }),
    roseAvatar(keyed(prefix, `${id}.avatar`, {
      text: item.initials,
      font: 'label',
      width: k.buttonH,
      height: k.buttonH,
      radius: k.r(6),
      color: k.p.brandSoft,
      textColor: k.p.brand,
    })),
    roseColumn(
      keyed(prefix, `${id}.copy`, { gap: k.s(1), grow: 1 }),
      roseText(keyed(prefix, `${id}.name`, {
        text: item.name,
        font: 'label',
        textColor: k.p.onSurface,
      })),
      roseText(keyed(prefix, `${id}.detail`, {
        text: item.detail,
        font: 'caption',
        textColor: k.p.onSurfaceMuted,
      })),
    ),
    roseBadge(keyed(prefix, `${id}.badge`, {
      text: item.badge,
      font: 'caption',
      pad: k.s(1),
      radius: k.r(6),
      color: k.p[item.accent],
      textColor: k.p.onBrand,
    })),
    roseText(keyed(prefix, `${id}.time`, {
      text: item.time,
      font: 'caption',
      width: k.compact ? k.px(7) : k.buttonW / 2,
      textColor: k.p.onSurfaceMuted,
    })),
    // The trailing affordance is the first thing to go when the row cannot hold avatar +
    // copy + badge + time + icon …
    ...(k.compact ? [] : [roseIcon(actionable(prefix, `${id}.open`, {
      text: '›',
      font: 'title',
      width: k.buttonH,
      height: k.buttonH,
      radius: k.r(6),
      tone: 'transparent',
      color: k.p.outlineSoft,
      textColor: k.p.onSurfaceMuted,
    }))]),
  );
}

function regionRow(k: Kit, prefix: string, item: Region): RoseWidget {
  const id = `region.${item.id}`;
  const cellW = Math.floor(k.chartW / 4) - k.px(3);
  return roseRow(
    keyed(prefix, id, {
      height: k.buttonH,
      gap: k.s(2),
      pad: k.s(2),
      radius: k.r(1),
      color: k.p.surfaceAlt,
      align: 'center',
      justify: 'between',
    }),
    roseText(keyed(prefix, `${id}.name`, {
      text: item.name,
      width: cellW,
      font: 'label',
      textColor: k.p.onSurface,
    })),
    roseText(keyed(prefix, `${id}.sessions`, {
      text: item.sessions,
      width: cellW,
      font: 'body',
      textColor: k.p.onSurface,
    })),
    roseText(keyed(prefix, `${id}.conversion`, {
      text: item.conversion,
      width: cellW,
      font: 'body',
      textColor: k.p.onSurface,
    })),
    roseBadge(keyed(prefix, `${id}.status`, {
      text: item.status,
      width: cellW,
      font: 'caption',
      pad: k.s(1),
      radius: k.r(6),
      color: k.p[item.accent],
      textColor: k.p.onBrand,
    })),
  );
}

function headerTitles(k: Kit, prefix: string, compact: boolean): RoseWidget {
  return roseColumn(
    keyed(prefix, 'header.titles', { gap: k.s(1) }),
    roseText(keyed(prefix, 'header.title', {
      text: 'Operations overview',
      font: compact ? 'title' : 'headline',
      textColor: k.p.onSurface,
    })),
    roseText(keyed(prefix, 'header.subtitle', {
      text: compact
        ? 'Live signals across 6 products'
        : 'Live signals across 6 products · 1280x800 frame',
      font: 'caption',
      textColor: k.p.onSurfaceMuted,
    })),
  );
}

function headerExport(k: Kit, prefix: string): RoseWidget {
  return roseButton(actionable(prefix, 'header.export', {
    text: 'Export',
    font: 'label',
    width: k.buttonW,
    height: k.buttonH,
    minHeight: k.buttonH,
    radius: k.r(2),
    color: k.p.brand,
    textColor: k.p.onBrand,
  }));
}

/**
 * The dashboard header in both compositions. A row and a column have different
 * main axes, so the height differs too: the narrow stack needs room for its
 * three children or the action is pushed out of the authored box.
 */
function headerBlock(k: Kit, prefix: string): RoseWidget {
  if (k.compact) {
    return roseColumn(
      keyed(prefix, 'header', {
        width: k.cardW,
        height: k.titleLine * 2 + k.buttonH + k.px(4),
        gap: k.s(2),
        align: 'start',
        justify: 'start',
      }),
      headerTitles(k, prefix, true),
      headerExport(k, prefix),
    );
  }
  return roseRow(
    keyed(prefix, 'header', {
      width: k.cardW,
      height: k.buttonH * 2,
      gap: k.s(3),
      align: 'center',
      justify: 'between',
    }),
    headerTitles(k, prefix, false),
    roseSpacer(keyed(prefix, 'header.spacer', { grow: 1 })),
    roseTooltip(
      actionable(prefix, 'header.tip', {
        text: 'Tip: hover a metric for details',
        width: k.sideW,
        height: k.buttonH,
        minHeight: k.buttonH,
        pad: k.s(2),
        radius: k.r(2),
        color: k.p.scrim,
        textColor: k.p.onSurface,
        font: 'caption',
        align: 'center',
      }),
      roseText(keyed(prefix, 'header.tip.label', {
        text: 'Why this rose?',
        font: 'label',
        textColor: k.p.onSurface,
      })),
    ),
    headerExport(k, prefix),
  );
}

function buildDashboard(k: Kit, prefix: string): RoseWidget {
  const dialogW = k.dialogW / 2;
  const dialogH = k.dialogH / 2;
  const footerW = k.sideW - k.px(4) * 2;
  return roseScaffold(
    keyed(prefix, 'root', {
      pad: k.s(5),
      gap: k.s(4),
      font: 'body',
      color: k.p.surface,
      textColor: k.p.onSurface,
      clip: true,
    }),
    appBar(k, prefix, 'Rose Studio', 'Unified operations · Q4 review', 'New report'),
    roseColumn(
      keyed(prefix, 'content', {
        gap: k.s(3),
        pad: k.s(5),
        grow: 1,
        minWidth: k.cardW,
        dir: 'column',
        align: 'stretch',
        clip: true,
      }),
      // Header: a desktop row of titles + actions, or a narrow stack. On a 390px frame a
      // headline plus a 96px action cannot share a line …
      headerBlock(k, prefix),
      roseCard(
        keyed(prefix, 'hero', {
          width: k.cardW,
          height: k.cardH,
          pad: k.s(4),
          gap: k.s(3),
          radius: k.r(4),
          elevation: k.e(2),
          dir: 'column',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
          clip: true,
        }),
        roseRow(
          keyed(prefix, 'hero.head', {
            height: k.buttonH,
            gap: k.s(3),
            align: 'center',
            justify: 'between',
          }),
          roseText(keyed(prefix, 'hero.title', {
            text: 'Revenue momentum',
            font: 'title',
            textColor: k.p.onSurface,
          })),
          roseBadge(keyed(prefix, 'hero.growth', {
            text: '+18.4%',
            font: 'caption',
            pad: k.s(1),
            radius: k.r(6),
            color: k.p.success,
            textColor: k.p.onBrand,
          })),
        ),
        roseStack(
          keyed(prefix, 'hero.chartStack', {
            width: k.chartW,
            height: k.chartH,
            radius: k.r(3),
            gap: 0,
            align: 'stretch',
            clip: true,
          }),
          roseChart(keyed(prefix, 'hero.chart', {
            text: 'Weekly revenue',
            width: k.chartW,
            height: k.chartH,
            radius: k.r(3),
            color: k.p.surfaceAlt,
            textColor: k.p.brand,
            font: 'caption',
            value: 0.72,
            max: 1,
          })),
          roseBadge(keyed(prefix, 'hero.live', {
            text: 'Live',
            absolute: true,
            x: k.px(4),
            y: k.px(4),
            font: 'caption',
            pad: k.s(1),
            radius: k.r(6),
            tone: 'brand',
            textColor: k.p.onBrand,
          })),
          roseDialog(
            actionable(prefix, 'hero.dialog', {
              text: 'Forecast',
              absolute: true,
              x: k.chartW - dialogW - k.px(4),
              y: k.px(4),
              width: dialogW,
              height: dialogH,
              pad: k.s(3),
              gap: k.s(2),
              radius: k.r(4),
              elevation: k.e(4),
              dir: 'column',
              align: 'start',
              color: k.p.surfaceRaised,
              textColor: k.p.onSurface,
            }),
            roseText(keyed(prefix, 'hero.dialog.text', {
              text: 'On pace for 1.2M',
              font: 'label',
              textColor: k.p.onSurface,
            })),
            roseButton(actionable(prefix, 'hero.dialog.apply', {
              text: 'Apply',
              font: 'label',
              width: k.buttonW,
              height: k.buttonH,
              minHeight: k.buttonH,
              radius: k.r(2),
              color: k.p.brand,
              textColor: k.p.onBrand,
            })),
          ),
        ),
        roseRow(
          keyed(prefix, 'hero.actions', {
            height: k.buttonH,
            gap: k.s(3),
            align: 'center',
            wrap: true,
          }),
          roseButton(actionable(prefix, 'hero.refresh', {
            text: 'Refresh',
            font: 'label',
            width: k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            tone: 'brand',
            textColor: k.p.onBrand,
          })),
          roseButton(actionable(prefix, 'hero.compare', {
            text: 'Compare',
            font: 'label',
            width: k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            color: k.p.surfaceAlt,
            textColor: k.p.onSurface,
          })),
          roseButton(actionable(prefix, 'hero.share', {
            text: 'Share',
            font: 'label',
            width: k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            color: k.p.brandSoft,
            textColor: k.p.brand,
          })),
          roseSpacer(keyed(prefix, 'hero.actions.spacer', { grow: 1 })),
          roseSwitch(actionable(prefix, 'hero.autosync', {
            active: true,
            width: k.buttonH + k.px(4),
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(6),
            color: k.p.success,
            textColor: k.p.onBrand,
          })),
        ),
        roseProgress(keyed(prefix, 'hero.progress', {
          value: 0.72,
          max: 1,
          width: k.chartW,
          height: k.px(2) + 2,
          radius: k.r(3),
          color: k.p.outlineSoft,
          textColor: k.p.brand,
        })),
        roseSlider(actionable(prefix, 'hero.budget', {
          value: 0.64,
          max: 1,
          width: k.chartW,
          height: k.px(2),
          minHeight: k.buttonH,
          radius: k.r(2),
          color: k.p.brandSoft,
          textColor: k.p.brand,
        })),
      ),
      roseDivider(keyed(prefix, 'divider.top', {
        width: k.cardW,
        height: 1,
        color: k.p.outlineSoft,
      })),
      roseGrid(
        keyed(prefix, 'metrics', {
          width: k.cardW,
          height: k.gridH,
          gap: k.s(3),
          columns: METRICS.length,
          wrap: true,
          align: 'stretch',
        }),
        ...METRICS.map((item) => metricSurface(k, prefix, item)),
      ),
      roseList(
        keyed(prefix, 'activity', {
          width: k.cardW,
          height: k.listH,
          gap: k.s(2),
          pad: k.s(2),
          align: 'stretch',
          clip: true,
        }),
        ...ACTIVITY.map((item) => activityItem(k, prefix, item)),
      ),
      roseTabs(
        actionable(prefix, 'tabs', {
          width: k.cardW,
          height: k.buttonH,
          minHeight: k.buttonH,
          gap: k.s(2),
          radius: k.r(2),
          color: k.p.surfaceAlt,
          active: true,
          align: 'center',
          justify: 'start',
        }),
        ...TABS.map((tab) => roseButton(actionable(prefix, `tab.${tab.id}`, {
          text: tab.label,
          font: 'label',
          // Four tabs at the default button width need 4 * 96 + gaps; a narrow
          // frame gives each band an equal share of the bar instead.
          width: k.compact
            ? Math.floor((k.cardW - k.px(2) * 2 - k.px(3) * (TABS.length - 1)) / TABS.length)
            : k.buttonW,
          height: k.buttonH,
          minHeight: k.buttonH,
          radius: k.r(2),
          color: tab.active ? k.p.brand : k.p.surfaceAlt,
          textColor: tab.active ? k.p.onBrand : k.p.onSurface,
          active: tab.active,
        }))),
      ),
      roseInput(actionable(prefix, 'search', {
        text: 'Search workspaces, people or metrics',
        width: k.cardW,
        height: k.buttonH,
        minHeight: k.buttonH,
        pad: k.s(3),
        radius: k.r(2),
        font: 'body',
        color: k.p.surfaceAlt,
        textColor: k.p.onSurfaceMuted,
        shrink: 0,
      })),
      roseDivider(keyed(prefix, 'divider.middle', {
        width: k.cardW,
        height: 1,
        color: k.p.outlineSoft,
      })),
      roseTooltip(
        actionable(prefix, 'tip', {
          text: 'Every shell decodes the same ROSE frame bytes',
          width: k.cardW,
          height: k.buttonH,
          minHeight: k.buttonH,
          pad: k.s(2),
          radius: k.r(2),
          color: k.p.scrim,
          textColor: k.p.onSurface,
          font: 'caption',
          align: 'center',
        }),
        roseText(keyed(prefix, 'tip.label', {
          text: 'Deterministic by construction',
          font: 'label',
          textColor: k.p.onSurface,
        })),
      ),
      roseCard(
        keyed(prefix, 'regions', {
          width: k.cardW,
          height: k.compact
            ? k.tableH * 1.5 + k.buttonH * 3
            : k.tableH + k.buttonH * 2,
          pad: k.s(4),
          gap: k.s(3),
          radius: k.r(3),
          elevation: k.e(1),
          dir: 'column',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
        }),
        // A fixed row cannot hold a title, a badge and an action on a narrow frame, so the
        // head wraps onto a second line instead of clipping.
        roseRow(
          keyed(prefix, 'regions.head', {
            width: k.chartW,
            height: k.compact ? k.buttonH * 2 : k.buttonH,
            gap: k.s(2),
            align: 'center',
            justify: 'start',
            wrap: k.compact,
          }),
          roseText(keyed(prefix, 'regions.title', {
            text: 'Regional performance',
            font: 'title',
            textColor: k.p.onSurface,
          })),
          roseBadge(keyed(prefix, 'regions.badge', {
            text: '3 regions',
            font: 'caption',
            pad: k.s(1),
            radius: k.r(6),
            color: k.p.info,
            textColor: k.p.onBrand,
          })),
          roseButton(actionable(prefix, 'regions.details', {
            text: 'Details',
            font: 'label',
            width: k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            color: k.p.brandSoft,
            textColor: k.p.brand,
          })),
        ),
        roseDivider(keyed(prefix, 'regions.divider', {
          width: k.chartW,
          height: 1,
          color: k.p.outlineSoft,
        })),
        roseTable(
          keyed(prefix, 'regions.table', {
            width: k.chartW,
            height: k.compact ? k.tableH * 1.5 : k.tableH,
            columns: k.compact ? 2 : 4,
            gap: 0,
            radius: k.r(2),
            color: k.p.surfaceAlt,
            align: 'center',
          }),
          ...REGIONS.map((item) => regionRow(k, prefix, item)),
        ),
      ),
      roseColumn(
        keyed(prefix, 'footer', {
          width: k.cardW,
          height: k.compact
            ? k.imageH + k.menuH + k.buttonH * 3 + k.px(6)
            : k.menuH + k.buttonH * 2 + k.px(4),
          gap: k.s(3),
          align: 'stretch',
        }),
        // The cover + menu pair only fits side by side while the frame is wide;
        // on a narrow frame each takes the full width and they stack.
        roseRow(
          keyed(prefix, 'footer.top', {
            width: k.cardW,
            height: k.compact ? k.imageH + k.menuH + k.px(4) : k.menuH,
            gap: k.s(3),
            align: 'start',
            justify: 'start',
            wrap: k.compact,
            dir: k.compact ? 'column' : 'row',
          }),
          roseSurface(
            keyed(prefix, 'footer.cover', {
              width: k.sideW,
              height: k.imageH,
              pad: k.s(2),
              gap: k.s(2),
              radius: k.r(3),
              elevation: k.e(1),
              dir: 'column',
              color: k.p.surfaceAlt,
              textColor: k.p.onSurfaceMuted,
            }),
            roseImage(keyed(prefix, 'footer.image', {
              src: 'atlas-cover',
              width: footerW,
              height: k.imageH - k.buttonH - k.px(2),
              radius: k.r(2),
              color: k.p.brandSoft,
              textColor: k.p.brand,
            })),
            roseText(keyed(prefix, 'footer.caption', {
              text: 'Atlas cover · local asset id',
              font: 'caption',
              textColor: k.p.onSurfaceMuted,
            })),
          ),
          roseMenu(
            actionable(prefix, 'footer.menu', {
              width: k.sideW,
              height: k.menuH,
              pad: k.s(2),
              gap: k.s(2),
              radius: k.r(3),
              elevation: k.e(2),
              align: 'start',
              color: k.p.surfaceRaised,
              textColor: k.p.onSurface,
            }),
            roseText(keyed(prefix, 'footer.menu.title', {
              text: 'Quick actions',
              font: 'label',
              textColor: k.p.onSurfaceMuted,
            })),
            ...MENU_ITEMS.map((item) => roseButton(actionable(prefix, `footer.menu.${item.id}`, {
              text: item.label,
              font: 'label',
              width: footerW,
              height: k.buttonH,
              minHeight: k.buttonH,
              radius: k.r(2),
              color: k.p.surfaceAlt,
              textColor: k.p.onSurface,
            }))),
          ),
          roseSpacer(keyed(prefix, 'footer.top.spacer', { grow: 1 })),
        ),
        roseRow(
          keyed(prefix, 'footer.bottom', {
            width: k.cardW,
            height: k.buttonH * 2,
            gap: k.s(3),
            align: 'center',
            justify: 'between',
          }),
          roseColumn(
            keyed(prefix, 'footer.notes', { gap: k.s(2), grow: 1 }),
            roseText(keyed(prefix, 'footer.note.title', {
              text: 'One frame, every platform.',
              font: 'title',
              textColor: k.p.onSurface,
            })),
            roseText(keyed(prefix, 'footer.note.body', {
              text: 'Layout, paint and wire stay deterministic from phone to desktop.',
              font: 'caption',
              textColor: k.p.onSurfaceMuted,
            })),
          ),
          roseTooltip(
            actionable(prefix, 'footer.tip', {
              text: 'Shells decode the same bytes',
              width: k.sideW,
              height: k.buttonH,
              minHeight: k.buttonH,
              pad: k.s(2),
              radius: k.r(2),
              color: k.p.scrim,
              textColor: k.p.onSurface,
              font: 'caption',
              align: 'center',
            }),
            roseButton(actionable(prefix, 'footer.tip.button', {
              text: 'How it works',
              font: 'label',
              // The label is wider than a default button's content box.
              width: k.buttonW + k.px(2),
              height: k.buttonH,
              minHeight: k.buttonH,
              radius: k.r(2),
              color: k.p.brandSoft,
              textColor: k.p.brand,
            })),
          ),
        ),
      ),
    ),
  );
}

function buildSettings(k: Kit): RoseWidget {
  const prefix = 'settings';
  return roseScaffold(
    keyed(prefix, 'root', {
      pad: k.s(5),
      gap: k.s(4),
      font: 'body',
      color: k.p.surface,
      textColor: k.p.onSurface,
      clip: true,
    }),
    appBar(k, prefix, 'Preferences', 'Tune the workspace', 'Save changes'),
    roseColumn(
      keyed(prefix, 'content', {
        width: k.cardW,
        gap: k.s(3),
        pad: k.s(5),
        grow: 1,
        dir: 'column',
        align: 'stretch',
        clip: true,
      }),
      roseText(keyed(prefix, 'heading', {
        text: 'Workspace settings',
        font: 'headline',
        textColor: k.p.onSurface,
      })),
      roseDivider(keyed(prefix, 'divider.top', {
        width: k.chartW,
        height: 1,
        color: k.p.outlineSoft,
      })),
      roseCard(
        keyed(prefix, 'profile', {
          width: k.chartW,
          height: k.cardH / 2,
          pad: k.s(4),
          gap: k.s(3),
          radius: k.r(3),
          elevation: k.e(1),
          dir: 'column',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
        }),
        roseRow(
          keyed(prefix, 'profile.head', {
            height: k.buttonH,
            gap: k.s(3),
            align: 'center',
            justify: 'start',
          }),
          roseAvatar(keyed(prefix, 'profile.avatar', {
            text: 'AR',
            font: 'label',
            width: k.buttonH,
            height: k.buttonH,
            radius: k.r(6),
            color: k.p.brandSoft,
            textColor: k.p.brand,
          })),
          roseText(keyed(prefix, 'profile.name', {
            // One step down on a narrow frame; the full label is 333px wide at
            // the title step and cannot share a row with an avatar and a button.
            text: k.compact ? 'Avery Rose' : 'Avery Rose · Workspace owner',
            font: k.compact ? 'label' : 'title',
            textColor: k.p.onSurface,
          })),
          roseSpacer(keyed(prefix, 'profile.spacer', { grow: 1 })),
          roseButton(actionable(prefix, 'profile.edit', {
            text: 'Edit',
            font: 'label',
            width: k.compact ? k.buttonH * 2 : k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            color: k.p.brand,
            textColor: k.p.onBrand,
          })),
        ),
        roseText(keyed(prefix, 'profile.hint', {
          text: 'Profile changes stay local to this frame.',
          font: 'caption',
          textColor: k.p.onSurfaceMuted,
        })),
        roseInput(actionable(prefix, 'profile.bio', {
          text: 'Building calm, deterministic interfaces',
          width: k.chartW - k.px(4) * 2,
          height: k.buttonH,
          minHeight: k.buttonH,
          pad: k.s(3),
          radius: k.r(2),
          font: 'body',
          color: k.p.surfaceAlt,
          textColor: k.p.onSurface,
        })),
      ),
      roseCard(
        keyed(prefix, 'notifications', {
          width: k.chartW,
          height: k.cardH - k.step * 2,
          pad: k.s(4),
          gap: k.s(2),
          radius: k.r(3),
          elevation: k.e(1),
          dir: 'column',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
        }),
        ...SETTINGS_OPTIONS.map((option) => roseRow(
          keyed(prefix, `option.${option.id}`, {
            height: k.rowH,
            gap: k.s(3),
            pad: k.s(2),
            radius: k.r(2),
            color: k.p.surfaceAlt,
            align: 'center',
            justify: 'between',
          }),
          roseColumn(
            keyed(prefix, `option.${option.id}.copy`, { gap: k.s(1), grow: 1 }),
            roseText(keyed(prefix, `option.${option.id}.label`, {
              text: option.label,
              font: 'label',
              textColor: k.p.onSurface,
            })),
            roseText(keyed(prefix, `option.${option.id}.detail`, {
              text: option.detail,
              font: 'caption',
              textColor: k.p.onSurfaceMuted,
            })),
          ),
          roseSwitch(actionable(prefix, `option.${option.id}.switch`, {
            active: option.active,
            width: k.buttonH + k.px(4),
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(6),
            color: option.active ? k.p.success : k.p.outline,
            textColor: k.p.onBrand,
          })),
        )),
      ),
      roseSlider(actionable(prefix, 'density', {
        value: 0.55,
        max: 1,
        width: k.chartW,
        height: k.px(2),
        minHeight: k.buttonH,
        radius: k.r(2),
        color: k.p.brandSoft,
        textColor: k.p.brand,
      })),
      roseDivider(keyed(prefix, 'divider.middle', {
        width: k.chartW,
        height: 1,
        color: k.p.outlineSoft,
      })),
      roseList(
        keyed(prefix, 'shortcuts', {
          width: k.chartW,
          height: k.listH * 2 / 3,
          gap: k.s(2),
          pad: k.s(2),
          clip: true,
        }),
        ...SHORTCUTS.map((item) => roseListItem(
          actionable(prefix, `shortcut.${item.id}`, {
            height: k.rowH,
            pad: k.s(3),
            gap: k.s(3),
            radius: k.r(2),
            color: k.p.surfaceAlt,
            textColor: k.p.onSurface,
            align: 'center',
          }),
          roseText(keyed(prefix, `shortcut.${item.id}.label`, {
            text: item.label,
            font: 'label',
            textColor: k.p.onSurface,
            grow: 1,
          })),
          roseBadge(keyed(prefix, `shortcut.${item.id}.badge`, {
            text: item.badge,
            font: 'caption',
            pad: k.s(1),
            radius: k.r(6),
            color: k.p[item.accent],
            textColor: k.p.onBrand,
          })),
          roseIcon(actionable(prefix, `shortcut.${item.id}.open`, {
            text: '›',
            font: 'title',
            width: k.buttonH,
            height: k.buttonH,
            radius: k.r(6),
            tone: 'transparent',
            color: k.p.outlineSoft,
            textColor: k.p.onSurfaceMuted,
          })),
        )),
      ),
      roseTooltip(
        actionable(prefix, 'tip', {
          text: 'Settings reuse the same closed widget set',
          width: k.chartW,
          height: k.buttonH,
          minHeight: k.buttonH,
          pad: k.s(2),
          radius: k.r(2),
          color: k.p.scrim,
          textColor: k.p.onSurface,
          font: 'caption',
          align: 'center',
        }),
        roseText(keyed(prefix, 'tip.label', {
          text: 'No platform-specific view tree',
          font: 'label',
          textColor: k.p.onSurface,
        })),
      ),
      roseMenu(
        actionable(prefix, 'menu', {
          width: k.sideW,
          height: k.menuH,
          pad: k.s(2),
          gap: k.s(2),
          radius: k.r(3),
          elevation: k.e(2),
          align: 'start',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
        }),
        roseText(keyed(prefix, 'menu.title', {
          text: 'Workspace tools',
          font: 'label',
          textColor: k.p.onSurfaceMuted,
        })),
        roseButton(actionable(prefix, 'menu.audit', {
          text: 'Open audit log',
          font: 'label',
          width: k.sideW - k.px(4) * 2,
          height: k.buttonH,
          minHeight: k.buttonH,
          radius: k.r(2),
          color: k.p.surfaceAlt,
          textColor: k.p.onSurface,
        })),
        roseButton(actionable(prefix, 'menu.reset', {
          text: 'Reset layout',
          font: 'label',
          width: k.sideW - k.px(4) * 2,
          height: k.buttonH,
          minHeight: k.buttonH,
          radius: k.r(2),
          color: k.p.danger,
          textColor: k.p.onBrand,
        })),
      ),
    ),
  );
}

function buildEmpty(k: Kit): RoseWidget {
  const prefix = 'empty';
  return roseScaffold(
    keyed(prefix, 'root', {
      pad: k.s(5),
      gap: k.s(4),
      font: 'body',
      color: k.p.surface,
      textColor: k.p.onSurface,
      clip: true,
    }),
    appBar(k, prefix, 'Empty state', 'A clean starting point', 'Create report'),
    roseColumn(
      keyed(prefix, 'content', {
        width: k.dialogW,
        gap: k.s(3),
        pad: k.s(5),
        grow: 1,
        dir: 'column',
        align: 'center',
        justify: 'center',
        clip: true,
      }),
      roseSpacer(keyed(prefix, 'spacer.top', { grow: 1 })),
      roseSurface(
        keyed(prefix, 'art', {
          width: k.dialogW,
          height: k.imageH + k.buttonH,
          pad: k.s(3),
          gap: k.s(2),
          radius: k.r(4),
          elevation: k.e(1),
          dir: 'column',
          align: 'center',
          color: k.p.surfaceAlt,
          textColor: k.p.onSurfaceMuted,
        }),
        roseImage(keyed(prefix, 'art.image', {
          src: 'empty-garden',
          width: k.imageW * 2,
          height: k.imageH,
          radius: k.r(3),
          color: k.p.brandSoft,
          textColor: k.p.brand,
        })),
        roseText(keyed(prefix, 'art.caption', {
          text: 'A quiet canvas, ready for data',
          font: 'caption',
          textColor: k.p.onSurfaceMuted,
        })),
      ),
      roseText(keyed(prefix, 'headline', {
        text: 'Nothing here yet',
        font: 'display',
        textColor: k.p.onSurface,
      })),
      roseText(keyed(prefix, 'body', {
        text: 'Create your first report to fill this frame with live signals.',
        font: 'body',
        textColor: k.p.onSurfaceMuted,
      })),
      roseDialog(
        actionable(prefix, 'dialog', {
          text: 'Start a report',
          width: k.dialogW,
          height: k.dialogH / 2,
          pad: k.s(4),
          gap: k.s(3),
          radius: k.r(4),
          elevation: k.e(4),
          dir: 'column',
          align: 'start',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
        }),
        roseText(keyed(prefix, 'dialog.text', {
          text: 'Pick a template and share the same frame everywhere.',
          font: 'label',
          textColor: k.p.onSurface,
        })),
        roseRow(
          keyed(prefix, 'dialog.actions', {
            height: k.buttonH,
            gap: k.s(3),
            align: 'center',
            justify: 'end',
          }),
          roseButton(actionable(prefix, 'dialog.cancel', {
            text: 'Later',
            font: 'label',
            width: k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            color: k.p.surfaceAlt,
            textColor: k.p.onSurface,
          })),
          roseButton(actionable(prefix, 'dialog.create', {
            text: 'Create',
            font: 'label',
            width: k.buttonW,
            height: k.buttonH,
            minHeight: k.buttonH,
            radius: k.r(2),
            tone: 'brand',
            textColor: k.p.onBrand,
          })),
        ),
      ),
      roseDivider(keyed(prefix, 'divider', {
        width: k.dialogW,
        height: 1,
        color: k.p.outlineSoft,
      })),
      roseTooltip(
        actionable(prefix, 'tip', {
          text: 'Empty states are widgets too',
          width: k.dialogW,
          height: k.buttonH,
          minHeight: k.buttonH,
          pad: k.s(2),
          radius: k.r(2),
          color: k.p.scrim,
          textColor: k.p.onSurface,
          font: 'caption',
          align: 'center',
        }),
        roseText(keyed(prefix, 'tip.label', {
          text: 'No random data, no placeholders',
          font: 'label',
          textColor: k.p.onSurface,
        })),
      ),
      roseMenu(
        actionable(prefix, 'menu', {
          width: k.sideW,
          height: k.menuH,
          pad: k.s(2),
          gap: k.s(2),
          radius: k.r(3),
          elevation: k.e(2),
          align: 'start',
          color: k.p.surfaceRaised,
          textColor: k.p.onSurface,
        }),
        roseText(keyed(prefix, 'menu.title', {
          text: 'Next steps',
          font: 'label',
          textColor: k.p.onSurfaceMuted,
        })),
        roseButton(actionable(prefix, 'menu.import', {
          text: 'Import data',
          font: 'label',
          width: k.sideW - k.px(4) * 2,
          height: k.buttonH,
          minHeight: k.buttonH,
          radius: k.r(2),
          color: k.p.surfaceAlt,
          textColor: k.p.onSurface,
        })),
        roseButton(actionable(prefix, 'menu.templates', {
          text: 'Browse templates',
          font: 'label',
          width: k.sideW - k.px(4) * 2,
          height: k.buttonH,
          minHeight: k.buttonH,
          radius: k.r(2),
          color: k.p.brandSoft,
          textColor: k.p.brand,
        })),
      ),
      roseSpacer(keyed(prefix, 'spacer.bottom', { grow: 1 })),
    ),
  );
}

/**
 * The dashboard gallery, authored against a viewport width.
 *
 * Width is an argument, not an afterthought: the same tree is compiled at every
 * breakpoint, and a card that stays 640px wide inside a 390px frame is clipped
 * rather than reflowed. Omitting the width keeps the authored desktop measure.
 */
export function galleryScene(theme: RoseTheme, width = 1280): RoseWidget {
  return buildDashboard(makeKit(theme, width), 'scene');
}

export function galleryVariants(theme: RoseTheme, width = 1280): Readonly<Record<string, RoseWidget>> {
  const k = makeKit(theme, width);
  return Object.freeze({
    dashboard: buildDashboard(k, 'dashboard'),
    settings: buildSettings(k),
    empty: buildEmpty(k),
  });
}
