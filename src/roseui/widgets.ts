import { W } from './contract.js';
import type { RoseProps, RoseWidget, WidgetKind } from './contract.js';

type Builder = (props?: RoseProps, ...children: RoseWidget[]) => RoseWidget;

const nativeClone = (globalThis as unknown as {
  structuredClone?: <T>(value: T) => T;
}).structuredClone;

const DATE_MUTATORS = [
  'setDate', 'setFullYear', 'setHours', 'setMilliseconds', 'setMinutes',
  'setMonth', 'setSeconds', 'setTime', 'setUTCDate', 'setUTCFullYear',
  'setUTCHours', 'setUTCMilliseconds', 'setUTCMinutes', 'setUTCMonth',
  'setUTCSeconds', 'setYear',
] as const;

function lockMutators(obj: object, names: readonly string[]): void {
  for (const name of names) {
    Object.defineProperty(obj, name, {
      value: () => { throw new TypeError('immutable'); },
    });
  }
}

function freezeClone(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  const obj = value as object;
  if (seen.has(obj)) return obj;
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) freezeClone(item, seen);
  } else if (obj instanceof Map) {
    for (const [entryKey, entryValue] of obj) {
      freezeClone(entryKey, seen);
      freezeClone(entryValue, seen);
    }
    lockMutators(obj, ['set', 'delete', 'clear']);
  } else if (obj instanceof Set) {
    for (const entry of obj) freezeClone(entry, seen);
    lockMutators(obj, ['add', 'delete', 'clear']);
  } else if (obj instanceof Date) {
    lockMutators(obj, DATE_MUTATORS);
  } else {
    for (const key of Reflect.ownKeys(obj)) {
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (descriptor && 'value' in descriptor) freezeClone(descriptor.value, seen);
    }
  }
  try {
    return Object.freeze(obj);
  } catch {
    // shortcut: typed arrays stay index-mutable, upgrade to a proxy if props carry buffers.
    return obj;
  }
}

function descriptorClone(
  source: object,
  proto: object | null,
  freeze: boolean,
  seen: WeakMap<object, unknown>,
): object {
  const out = Object.create(proto) as object;
  seen.set(source, out);
  for (const key of Reflect.ownKeys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor) continue;
    if ('value' in descriptor) descriptor.value = cloneValue(descriptor.value, freeze, seen);
    Object.defineProperty(out, key, descriptor);
  }
  return out;
}

function cloneValue(value: unknown, freeze: boolean, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  const source = value as object;
  if (seen.has(source)) return seen.get(source);
  if (Array.isArray(source)) {
    const out: unknown[] = [];
    seen.set(source, out);
    for (const item of source) out.push(cloneValue(item, freeze, seen));
    return freeze ? Object.freeze(out) : out;
  }
  const proto = Object.getPrototypeOf(source) as object | null;
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = Object.create(proto) as Record<string, unknown>;
    seen.set(source, out);
    for (const key of Object.keys(source)) {
      out[key] = cloneValue((source as Record<string, unknown>)[key], freeze, seen);
    }
    return freeze ? Object.freeze(out) : out;
  }
  let out: object;
  if (nativeClone) {
    try {
      out = nativeClone(source) as object;
      seen.set(source, out);
    } catch {
      out = descriptorClone(source, proto, freeze, seen);
    }
  } else {
    out = descriptorClone(source, proto, freeze, seen);
  }
  if (freeze) freezeClone(out);
  return out;
}

function copyProps(props: RoseProps, freeze: boolean): RoseProps {
  return cloneValue(props, freeze) as RoseProps;
}

function make(kind: WidgetKind): Builder {
  return (props: RoseProps = {}, ...children: RoseWidget[]): RoseWidget =>
    Object.freeze({
      kind,
      props: copyProps(props, true),
      children: Object.freeze([...children]) as readonly RoseWidget[],
    }) as RoseWidget;
}

export const roseScaffold = make(W.Scaffold);
export const roseAppBar = make(W.AppBar);
export const roseSurface = make(W.Surface);
export const roseCard = make(W.Card);
export const roseText = make(W.Text);
export const roseButton = make(W.Button);
export const roseIcon = make(W.Icon);
export const roseImage = make(W.Image);
export const roseRow = make(W.Row);
export const roseColumn = make(W.Column);
export const roseStack = make(W.Stack);
export const roseGrid = make(W.Grid);
export const roseList = make(W.List);
export const roseListItem = make(W.ListItem);
export const roseDivider = make(W.Divider);
export const roseSpacer = make(W.Spacer);
export const roseInput = make(W.Input);
export const roseSwitch = make(W.Switch);
export const roseSlider = make(W.Slider);
export const roseProgress = make(W.Progress);
export const roseBadge = make(W.Badge);
export const roseAvatar = make(W.Avatar);
export const roseTabs = make(W.Tabs);
export const roseDialog = make(W.Dialog);
export const roseChart = make(W.Chart);
export const roseTable = make(W.Table);
export const roseTooltip = make(W.Tooltip);
export const roseMenu = make(W.Menu);
export const roseNative = make(W.Native);

export const WIDGET_NAMES: Record<number, string> = Object.freeze({
  [W.Scaffold]: 'Scaffold',
  [W.AppBar]: 'AppBar',
  [W.Surface]: 'Surface',
  [W.Card]: 'Card',
  [W.Text]: 'Text',
  [W.Button]: 'Button',
  [W.Icon]: 'Icon',
  [W.Image]: 'Image',
  [W.Row]: 'Row',
  [W.Column]: 'Column',
  [W.Stack]: 'Stack',
  [W.Grid]: 'Grid',
  [W.List]: 'List',
  [W.ListItem]: 'ListItem',
  [W.Divider]: 'Divider',
  [W.Spacer]: 'Spacer',
  [W.Input]: 'Input',
  [W.Switch]: 'Switch',
  [W.Slider]: 'Slider',
  [W.Progress]: 'Progress',
  [W.Badge]: 'Badge',
  [W.Avatar]: 'Avatar',
  [W.Tabs]: 'Tabs',
  [W.Dialog]: 'Dialog',
  [W.Chart]: 'Chart',
  [W.Table]: 'Table',
  [W.Tooltip]: 'Tooltip',
  [W.Menu]: 'Menu',
  [W.Native]: 'Native',
});

export function widgetName(kind: number): string {
  return WIDGET_NAMES[kind] ?? 'Unknown';
}

export function walk(
  root: RoseWidget,
  visit: (node: RoseWidget, index: number, parent: number) => void,
): number {
  const stack: Array<{ readonly node: RoseWidget; readonly parent: number }> = [
    { node: root, parent: -1 },
  ];
  let index = 0;
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const current = index++;
    visit(frame.node, current, frame.parent);
    for (let i = frame.node.children.length - 1; i >= 0; i--) {
      const child = frame.node.children[i];
      if (child !== undefined) stack.push({ node: child, parent: current });
    }
  }
  return index;
}

export function cloneWidget(
  root: RoseWidget,
  patch?: (props: RoseProps) => RoseProps,
): RoseWidget {
  const cloneNode = (node: RoseWidget): RoseWidget => {
    const draft = copyProps(node.props, false);
    const next = patch ? patch(draft) : draft;
    const children = Object.freeze(node.children.map(cloneNode)) as readonly RoseWidget[];
    return Object.freeze({
      kind: node.kind,
      props: copyProps(next, true),
      children,
    }) as RoseWidget;
  };
  return cloneNode(root);
}
