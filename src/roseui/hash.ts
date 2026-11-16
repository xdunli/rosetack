/**
 * roseui hashing - node:crypto only. Kept out of wire.ts/host.ts so the
 * browser engine can encode and decode frames without pulling in node.
 */
import { createHash } from 'node:crypto';

export function frameHash(bytes: Uint8Array): string {
  // Hash exactly the view's logical bytes on every host/runtime.
  const full = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  return createHash('sha256').update(full ? bytes : bytes.slice()).digest('hex');
}

export function svgHash(svg: string): string {
  return createHash('sha256').update(svg, 'utf8').digest('hex');
}
