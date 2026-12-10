/**
 * roseui - NativeSlot: a rect in the display list reserved for an embedded
 * native view. The engine never draws the view's content; it emits one Native
 * op carrying the node index, the transformed rect and a string payload
 * (`id` plus optional `key=value` params). Each shell decides how to attach
 * the view: the web shell hands the slots to a registered host callback (or
 * paints a placeholder), native shells route them to their own embedder.
 */
import { NATIVE_PAYLOAD_SEP, NO_STRING, OP } from './contract.js';
import type { RoseDisplayList } from './contract.js';

/** One visible NativeSlot, in viewport coordinates (already scrolled, clipped
 *  by visibility and translated by the animation timeline). */
export interface RoseNativeSlot {
  readonly node: number;
  readonly id: string;
  readonly params: Readonly<Record<string, string>>;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** Intersection of the Clip scopes enclosing the op, when any. A host that
   *  can clip (a DOM overlay with overflow) must stay inside it. */
  readonly clip?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

/** Host-side embedder. `place` is called after every layout that produces a
 *  frame; an empty array means no native views are on screen (clear them). */
export interface RoseNativeHost {
  place(slots: readonly RoseNativeSlot[]): void;
}

/** Serialize a NativeSlot payload: `id`, or `id\0key=value\n...`. */
export function nativePayload(id: string, params?: string | null): string {
  const key = typeof id === 'string' ? id : '';
  const body = typeof params === 'string' ? params.replace(/\r\n?/g, '\n') : '';
  return body.length > 0 ? key + NATIVE_PAYLOAD_SEP + body : key;
}

/** Authoring helper: a params map (or an already encoded string) as the
 *  newline-joined form the wire carries. Keys are sorted, values flattened to
 *  one line, and non-primitive values are dropped - deterministic everywhere. */
export function nativeParams(params: unknown): string {
  if (typeof params === 'string') return params.replace(/\r\n?/g, '\n');
  if (!params || typeof params !== 'object' || Array.isArray(params)) return '';
  const out: string[] = [];
  for (const key of Object.keys(params as Record<string, unknown>).sort()) {
    const value = (params as Record<string, unknown>)[key];
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    out.push(`${key}=${String(value).replace(/[\r\n]/g, ' ')}`);
  }
  return out.join('\n');
}

/** Split a payload back into its id and params table. */
export function parseNativePayload(payload: string): { id: string; params: Record<string, string> } {
  const text = typeof payload === 'string' ? payload : '';
  const at = text.indexOf(NATIVE_PAYLOAD_SEP);
  const id = at < 0 ? text : text.slice(0, at);
  const params: Record<string, string> = {};
  if (at >= 0) {
    for (const line of text.slice(at + 1).split('\n')) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (key.length > 0) params[key] = line.slice(eq + 1).trim();
    }
  }
  return { id, params };
}

interface RoseBox { x: number; y: number; w: number; h: number }

function intersect(a: RoseBox, b: RoseBox): RoseBox | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return right > x && bottom > y ? { x, y, w: right - x, h: bottom - y } : null;
}

/** Every Native op of a display list as a host slot, in painter order. Clip
 *  scopes are tracked so a slot carries the exact visible intersection. */
export function nativeSlots(dl: RoseDisplayList): RoseNativeSlot[] {
  const out: RoseNativeSlot[] = [];
  const clips: RoseBox[] = [];
  for (let i = 0; i < dl.count; i++) {
    const code = dl.op[i];
    if (code === OP.Clip) {
      clips.push({
        x: dl.rect[i * 4]!, y: dl.rect[i * 4 + 1]!,
        w: dl.rect[i * 4 + 2]!, h: dl.rect[i * 4 + 3]!,
      });
      continue;
    }
    if (code === OP.Restore) {
      if (clips.length > 0) clips.pop();
      continue;
    }
    if (code !== OP.Native) continue;
    let clip: RoseBox | undefined;
    for (const scope of clips) {
      clip = clip === undefined ? scope : intersect(clip, scope) ?? undefined;
      if (clip === undefined) break;
    }
    // A Native op fully outside its clip scopes has nothing to show.
    if (clips.length > 0 && clip === undefined) continue;
    const t = dl.text[i]!;
    const payload = t === NO_STRING ? '' : dl.strings[t] ?? '';
    const { id, params } = parseNativePayload(payload);
    out.push({
      node: dl.node[i]!,
      id,
      params,
      x: dl.rect[i * 4]!,
      y: dl.rect[i * 4 + 1]!,
      w: dl.rect[i * 4 + 2]!,
      h: dl.rect[i * 4 + 3]!,
      ...(clip === undefined ? {} : { clip }),
    });
  }
  return out;
}
