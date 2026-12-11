/**
 * Byte-range parsing for static files and media. One parser answers:
 *   - a single range (206 + Content-Range),
 *   - a well-formed range outside the body (416 with bytes * / size),
 *   - anything unhandleable (whole representation).
 *
 * `If-Range` is evaluated by the caller before this parser: a stale validator
 * means the Range header is ignored, exactly as a changed file should be sent
 * whole.
 */

export interface ByteRange {
  start: number;
  end: number;
}

export type ParsedByteRanges =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'ranges'; ranges: ByteRange[] };

/** Cap the number of ranges a hostile client can make the server copy. */
export const MAX_BYTE_RANGES = 64;

export function parseByteRange(header: string, size: number): ByteRange | 'invalid' | null {
  const parsed = parseByteRanges(header, size);
  if (parsed.kind === 'invalid') return 'invalid';
  if (parsed.kind === 'none') return null;
  return parsed.ranges[0] ?? null;
}

export function parseByteRanges(header: string, size: number, maxRanges = MAX_BYTE_RANGES): ParsedByteRanges {
  const raw = String(header || '').trim();
  if (!raw) return { kind: 'none' };
  const unit = /^bytes\s*=\s*(.*)$/i.exec(raw);
  if (!unit) return { kind: 'none' };
  const specs = unit[1]!.split(',').map((s) => s.trim()).filter(Boolean);
  if (specs.length === 0 || specs.length > maxRanges) return { kind: 'none' };
  if (size <= 0) return { kind: 'invalid' };

  const ranges: ByteRange[] = [];
  for (const spec of specs) {
    const m = /^(\d*)-(\d*)$/.exec(spec);
    if (!m) return { kind: 'none' };
    const [, from, to] = m;
    if (!from && !to) return { kind: 'invalid' };
    if (!from) {
      const suffix = Number(to);
      if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'invalid' };
      const start = Math.max(0, size - suffix);
      ranges.push({ start, end: size - 1 });
      continue;
    }
    const start = Number(from);
    let end = to ? Number(to) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { kind: 'invalid' };
    // A range that starts past the end is unsatisfiable, not malformed: skip
    // it so a mixed request still answers its valid ranges, and only a request
    // whose every range is past the end becomes 416.
    if (start >= size) continue;
    if (end < start) return { kind: 'invalid' };
    if (end >= size) end = size - 1;
    ranges.push({ start, end });
  }
  if (ranges.length === 0) return { kind: 'invalid' };
  const total = ranges.reduce((sum, r) => sum + (r.end - r.start + 1), 0);
  if (total > size) return { kind: 'none' };
  return { kind: 'ranges', ranges };
}

/**
 * If-Range: an entity-tag must match the current validator (the framework's
 * tags are weak, so the opaque token is compared directly), or a date must be
 * at least the file's modification time. A malformed value never enables a
 * range; an absent value keeps it enabled.
 */
export function ifRangeAllows(header: string | string[] | undefined | null, etag: string, mtimeMs?: number): boolean {
  if (!header) return true;
  const value = (Array.isArray(header) ? header.join(',') : String(header)).trim();
  if (!value) return true;
  if (value.startsWith('W/') || value.startsWith('"')) return value === etag;
  if (mtimeMs === undefined) return false;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return false;
  return Math.floor(mtimeMs / 1000) <= Math.floor(at / 1000);
}
