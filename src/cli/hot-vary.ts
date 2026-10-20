// The dimensions a SHARED cache entry is negotiated on. Every server-side cache in this
// framework …
export function hotVaryValues(
  pathname: string,
  hotVaryFor: ((p: string) => string[] | null) | undefined,
  get: (name: string) => string | null | undefined,
): string[] {
  const al = String(get('accept-language') ?? '').trim().toLowerCase();
  const dims = hotVaryFor?.(pathname) ?? [];
  if (!dims.length) return [al];
  return [al, ...dims.map((d) => String(get(d) ?? '').trim())];
}
