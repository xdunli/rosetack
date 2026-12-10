import type http from 'node:http';
import { disableResponseTimeout, writeChunk } from './server-options.js';

const FRAMING_HEADERS = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive']);

export function isEventStream(response: Response): boolean {
  return (response.headers.get('content-type') || '').toLowerCase().startsWith('text/event-stream');
}

/**
 * Send a Web Response without buffering its body: one reader, one write at a
 * time, backpressure honoured, and the reader cancelled the moment the client
 * disconnects. Event streams additionally opt out of the response write bound
 * (their heartbeat is the liveness signal).
 */
export async function pipeWebResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  response: Response,
  writeTimeoutMs: number,
): Promise<number> {
  const sse = isEventStream(response);
  let bytes = 0;
  res.statusCode = response.status;
  const cookies = response.headers.getSetCookie?.() ?? [];
  response.headers.forEach((value, key) => {
    if (cookies.length && key.toLowerCase() === 'set-cookie') return;
    if (FRAMING_HEADERS.has(key.toLowerCase())) return;
    res.setHeader(key, value);
  });
  if (cookies.length) res.setHeader('set-cookie', cookies);
  if (sse) disableResponseTimeout(res);
  try { res.flushHeaders?.(); } catch { /* client gone */ }

  const body = response.body;
  if (!body || req.method === 'HEAD' || response.status === 204 || response.status === 304) {
    res.end();
    return bytes;
  }

  const reader = body.getReader();
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    void reader.cancel().catch(() => {});
  };
  res.once('close', onClose);
  req.once('aborted', onClose);
  const drainTimeout = writeTimeoutMs > 0 ? writeTimeoutMs : 30_000;
  try {
    while (!clientGone) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (!(await writeChunk(res, value, drainTimeout))) break;
      bytes += value.byteLength;
    }
    if (!clientGone && !res.writableEnded) res.end();
  } catch {
    try { res.destroy(); } catch { /* already gone */ }
  } finally {
    res.off('close', onClose);
    req.off('aborted', onClose);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return bytes;
}
