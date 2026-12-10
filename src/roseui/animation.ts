/**
 * roseui - engine-owned animation timeline.
 *
 * Animation state never enters the display-list wire. The timeline interpolates
 * numeric scene fields and paint-only translation offsets; ordinary paint +
 * encode emits one snapshot per frame. Opacity, translation, radius and color
 * alpha are paint-only and never trigger re-layout.
 *
 * A non-looping track is live up to its final instant and then LANDS: the exact
 * target value stays painted, and the engine re-encodes that frame before
 * returning to its idle byte cache, so a settled timeline costs nothing.
 */
import type { RoseScene, RoseStyle } from './contract.js';

export type RoseAnimEasing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';
export type RoseAnimProperty =
  | 'opacity' | 'x' | 'y' | 'translateX' | 'translateY' | 'radius' | 'colorAlpha';
type CanonicalProperty = 'opacity' | 'x' | 'y' | 'radius' | 'colorAlpha';

export interface RoseAnimationSpec {
  /** Action id of the target node, or a scene index. */
  readonly target: string | number;
  readonly property: RoseAnimProperty;
  /** Omit to start from the value painted right now (seamless replacement). */
  readonly from?: number;
  readonly to: number;
  readonly duration: number;
  readonly delay?: number;
  readonly easing?: RoseAnimEasing;
  /** Repeat forever; false plays once and holds the target value. */
  readonly loop?: boolean;
  /** Stable identity; a later call with the same id replaces this track. */
  readonly id?: string;
}

export interface RoseAnimationHandle { readonly id: string; cancel(): void; }

interface Track {
  readonly id: string;
  readonly index: number;
  readonly property: CanonicalProperty;
  readonly from: number;
  readonly to: number;
  readonly start: number;
  readonly duration: number;
  readonly easing: RoseAnimEasing;
  readonly loop: boolean;
  /** Authored value cancel() restores. */
  readonly originalValue: number;
  /** Authored packed color cancel() restores whole. */
  readonly originalBg: number;
  /** Captured RGB source for colorAlpha, so its hue stays the authored one. */
  readonly color: number;
}

const EASINGS = new Set<RoseAnimEasing>(['linear', 'ease-in', 'ease-out', 'ease-in-out']);
const clamp01 = (v: number): number => v < 0 ? 0 : v > 1 ? 1 : v;
const PROPERTY_READ: Readonly<Record<Exclude<CanonicalProperty, 'x' | 'y'>, (s: RoseStyle) => number>> = {
  opacity: (s) => s.opacity,
  radius: (s) => s.radius,
  colorAlpha: (s) => ((s.bg >>> 24) & 0xff) / 255,
};

/** Cubic easings on a normalized 0..1 clock. Endpoints are exact. */
export function ease(style: RoseAnimEasing, t: number): number {
  const k = clamp01(Number.isFinite(t) ? t : 0);
  if (style === 'ease-in') return k * k * k;
  if (style === 'ease-out') return 1 - (1 - k) * (1 - k) * (1 - k);
  if (style === 'ease-in-out') return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  return k;
}

export class RoseTimeline {
  private readonly scene: RoseScene;
  private readonly clock: () => number;
  private tracks: Track[] = [];
  /** Authored translation per node+axis; translation is not part of RoseStyle. */
  private readonly originalOffsets = new Map<number, number>();
  /** The authored packed color per node, so a colorAlpha chain restores hue too. */
  private readonly originalBg = new Map<number, number>();
  private nextId = 1;
  private time: number;
  readonly offsets: Float32Array;
  /** The instant the last encoded frame was painted at, or NaN before one. */
  private paintedAt = Number.NaN;
  /** The instant of the most recent landing, or NaN when none settled yet. */
  private landedAt = Number.NaN;
  /** Tracks that are live right now (running, waiting or looping). */
  private live = 0;

  constructor(scene: RoseScene, clock?: () => number) {
    this.scene = scene;
    // Call the injected clock without a receiver: shells pass a method
    // (`engine.now`) or a fake clock's function, and `performance.now` throws
    // when called on another object.
    this.clock = typeof clock === 'function'
      ? (): number => (clock as () => number)()
      : (): number => (typeof performance !== 'undefined'
        && typeof performance.now === 'function' ? performance.now() : 0);
    this.time = this.clock();
    this.offsets = new Float32Array(scene.count * 2);
  }

  get currentTime(): number { return this.time; }
  get activeCount(): number { return this.tracks.length; }

  /** Record that the frame just encoded was painted at `currentTime`. */
  markFrame(): void { this.paintedAt = this.time; }

  /** True when the next frame differs from the cached one: a live track paints
   *  at the new instant, or a tween landed after the last painted frame and
   *  its final value must be encoded once. Afterwards the idle cache answers. */
  get frameStale(): boolean { return this.live > 0 || this.landedAt !== this.paintedAt; }

  /** Map an action id (or a scene index) to a node index; -1 when absent. */
  private resolve(target: string | number): number {
    if (typeof target === 'number')
      return Number.isInteger(target) && target >= 0 && target < this.scene.count ? target : -1;
    for (let i = 0; i < this.scene.count; i++) {
      const s = this.scene.style[i]!;
      if (s.actionIdx >= 0 && this.scene.strings[s.actionIdx] === target) return i;
    }
    return -1;
  }

  /** The value painted right now for one node+property. */
  private value(index: number, property: CanonicalProperty): number {
    if (property === 'x') return this.offsets[index * 2] ?? 0;
    if (property === 'y') return this.offsets[index * 2 + 1] ?? 0;
    return PROPERTY_READ[property]!(this.scene.style[index]!);
  }

  /**
   * Queue an animation. Replacing a live track on the same node+property keeps
   * the replacement chain's authored value for cancel(), and starts the new
   * track from the value on screen when `from` is omitted. A new id for the
   * same node+property takes over; an id already used by another node is an
   * error, so "cancel by id" can never hit the wrong node.
   */
  animate(spec: RoseAnimationSpec): RoseAnimationHandle {
    const index = this.resolve(spec.target);
    if (index < 0) throw new Error(`roseui animation: unknown target ${String(spec.target)}`);
    const authored = spec.property;
    const property = (authored === 'translateX' ? 'x'
      : authored === 'translateY' ? 'y' : authored) as CanonicalProperty;
    if (!(property in PROPERTY_READ || property === 'x' || property === 'y'))
      throw new Error(`roseui animation: unknown property ${String(authored)}`);
    if (!(Number.isFinite(spec.to) && Number.isFinite(spec.from ?? 0) && Number.isFinite(spec.duration)))
      throw new Error('roseui animation: from, to and duration must be finite');
    if (spec.duration < 0) throw new Error('roseui animation: duration must not be negative');
    if (spec.delay !== undefined && !(Number.isFinite(spec.delay) && spec.delay >= 0))
      throw new Error('roseui animation: delay must be a non-negative number');
    const easing = spec.easing ?? 'linear';
    if (!EASINGS.has(easing)) throw new Error(`roseui animation: unknown easing ${easing}`);

    const id = typeof spec.id === 'string' && spec.id.length > 0 ? spec.id : `anim-${this.nextId++}`;
    const owner = this.tracks.find((t) => t.index === index && t.property === property);
    const idOwner = this.tracks.find((t) => t.id === id);
    if (idOwner && idOwner !== owner) throw new Error(`roseui animation: id ${id} is in use`);

    // Capture the clock before any work: reading it after validation let a
    // fake clock advance between the schedule and the first painted frame.
    const at = this.clock();
    const current = this.value(index, property);
    const offsetKey = index * 2 + (property === 'y' ? 1 : 0);
    if ((property === 'x' || property === 'y') && !this.originalOffsets.has(offsetKey))
      this.originalOffsets.set(offsetKey, this.offsets[offsetKey] ?? 0);
    // The authored color is captured once per node: after a colorAlpha chain
    // the live style only holds a mid-tween alpha.
    if (!this.originalBg.has(index)) this.originalBg.set(index, this.scene.style[index]!.bg >>> 0);

    // Detach the previous track silently: its authored values are inherited by
    // this one, and the value on screen is what it had painted last.
    this.tracks = this.tracks.filter((t) => t !== owner && t !== idOwner);
    const authoredBg = this.originalBg.get(index)!;
    const track: Track = {
      id, index, property,
      from: Number.isFinite(spec.from) ? spec.from! : current,
      to: spec.to,
      start: at + (spec.delay ?? 0),
      duration: spec.duration,
      easing,
      loop: spec.loop === true,
      originalValue: owner ? owner.originalValue : current,
      originalBg: authoredBg,
      color: owner ? owner.color : authoredBg,
    };
    this.tracks.push(track);
    this.live = this.tracks.length;
    if (track.start <= at) {
      this.time = at;
      this.write(track, track.from);
    }
    return { id, cancel: () => { this.cancelById(id); } };
  }

  /** Cancel one id, or every track with no argument. Each cancelled track puts
   *  its authored value back, so the next frame is the untouched scene. */
  cancel(id?: string | null): void {
    if (id === undefined || id === null) {
      const active = this.tracks.slice();
      this.tracks = [];
      for (let i = active.length - 1; i >= 0; i--) this.restoreTrack(active[i]!);
    } else {
      const t = this.tracks.find((x) => x.id === id);
      if (!t) return;
      this.tracks = this.tracks.filter((x) => x !== t);
      this.restoreTrack(t);
    }
    this.live = this.tracks.length;
    this.dropSpentSnapshots();
  }

  /** Cancel exactly the track this handle owns, leaving any replacement that
   *  took over the same node+property alive. */
  cancelById(id: string): void {
    const t = this.tracks.find((x) => x.id === id);
    if (!t) return;
    this.tracks = this.tracks.filter((x) => x !== t);
    this.restoreTrack(t);
    this.live = this.tracks.length;
    this.dropSpentSnapshots();
  }

  /** Authored snapshots are only needed while some track can still restore. */
  private dropSpentSnapshots(): void {
    for (const key of [...this.originalOffsets.keys()]) {
      const axis = (key & 1) ? 'y' : 'x';
      if (!this.tracks.some((t) => t.index === (key >> 1) && t.property === axis))
        this.originalOffsets.delete(key);
    }
    for (const key of [...this.originalBg.keys()]) {
      if (!this.tracks.some((t) => t.index === key)) this.originalBg.delete(key);
    }
  }

  private restoreTrack(t: Track): void {
    const style = this.scene.style[t.index]!;
    switch (t.property) {
      case 'opacity': style.opacity = t.originalValue; break;
      case 'radius': style.radius = t.originalValue; break;
      case 'colorAlpha': style.bg = t.originalBg; break;
      case 'x':
        this.offsets[t.index * 2] = this.originalOffsets.get(t.index * 2) ?? 0;
        break;
      case 'y':
        this.offsets[t.index * 2 + 1] = this.originalOffsets.get(t.index * 2 + 1) ?? 0;
        break;
    }
  }

  /**
   * Move every live track to `time` (or the injected clock) and paint it.
   * Returns true while anything is still running or waiting for its delay.
   */
  advance(time?: number): boolean {
    const now = typeof time === 'number' && Number.isFinite(time) ? time : this.clock();
    this.time = now;
    const live: Track[] = [];
    let landed = false;
    for (const t of this.tracks) {
      const elapsed = now - t.start;
      if (elapsed < 0) {
        // Delay: keep the start value painted, never the previous frame's value.
        this.write(t, t.from);
        live.push(t);
        continue;
      }
      const end = t.start + t.duration;
      if (t.loop) {
        const phase = t.duration > 0 ? (elapsed % t.duration) / t.duration : 0;
        this.write(t, t.from + (t.to - t.from) * ease(t.easing, phase));
        live.push(t);
        continue;
      }
      if (now < end) {
        this.write(t, t.from + (t.to - t.from) * ease(t.easing, elapsed / t.duration));
        live.push(t);
        continue;
      }
      // Landed: paint the exact target and drop the track. The value stays
      // painted, so the next frame is the static frame at the target.
      this.write(t, t.to);
      landed = true;
    }
    this.tracks = live;
    this.live = live.length;
    if (landed) this.landedAt = now;
    return live.length > 0;
  }

  /** Paint one interpolated value. Only a real change touches the scene. */
  private write(t: Track, value: number): void {
    const style = this.scene.style[t.index]!;
    switch (t.property) {
      case 'opacity': {
        const v = Math.max(0, Math.min(1, value));
        if (style.opacity !== v) style.opacity = v;
        return;
      }
      case 'radius': {
        const v = Math.max(0, value);
        if (style.radius !== v) style.radius = v;
        return;
      }
      case 'colorAlpha': {
        const alpha = Math.round(clamp01(value) * 255) & 0xff;
        const bg = ((alpha << 24) | (t.color & 0x00ffffff)) >>> 0;
        if (style.bg !== bg) style.bg = bg;
        return;
      }
      case 'x': {
        const o = t.index * 2;
        if (this.offsets[o] !== value) this.offsets[o] = value;
        return;
      }
      case 'y': {
        const o = t.index * 2 + 1;
        if (this.offsets[o] !== value) this.offsets[o] = value;
        return;
      }
    }
  }

  /** Shift one already-emitted op rectangle by its node's paint-only
   *  translation. Layout boxes, hit regions and the windowing cull stay put. */
  translateRect(node: number, rect: Float32Array, opIndex: number): void {
    const x = this.offsets[node * 2] ?? 0;
    const y = this.offsets[node * 2 + 1] ?? 0;
    if (x === 0 && y === 0) return;
    const o = opIndex * 4;
    rect[o] += x;
    rect[o + 1] += y;
  }
}
