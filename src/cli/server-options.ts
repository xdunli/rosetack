import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

/**
 * Safe defaults for every long-running Rosetack server. A value is in
 * milliseconds; an explicit 0 disables that bound.
 */
export const SERVER_TIMEOUT_DEFAULTS = {
  /** Maximum time to read complete request headers. */
  headersTimeout: 30_000,
  /** Maximum time to receive the complete request, including its body. */
  requestTimeout: 30_000,
  /** Maximum time to send a response. Event streams opt out per response. */
  writeTimeout: 30_000,
  /** Maximum idle keep-alive time between requests. */
  keepAliveTimeout: 5_000,
  /** Maximum time to read a bounded request body. */
  readBodyTimeout: 30_000,
  /** Total time for draining, app hooks, and plugin hooks during shutdown. */
  shutdownTimeout: 10_000,
} as const;

export type ServerTimeoutOptions = {
  headersTimeout?: number;
  requestTimeout?: number;
  writeTimeout?: number;
  keepAliveTimeout?: number;
  readBodyTimeout?: number;
  shutdownTimeout?: number;
};

export type TlsOptions = {
  /** A PEM certificate string, or a path to a PEM file. */
  cert: string;
  /** A PEM private-key string, or a path to a PEM file. */
  key: string;
  /** Passphrase for an encrypted private key. */
  passphrase?: string;
};

export type ServerOptions = {
  /** Milliseconds; 0 disables a timeout only when explicitly configured. */
  timeouts?: ServerTimeoutOptions;
  /** Alias for `timeouts`, accepted in project configuration. */
  timeout?: ServerTimeoutOptions;
  /** Serve HTTPS with a PEM certificate and private key. */
  https?: TlsOptions;
};

export type ResolvedServerOptions = {
  timeouts: Required<ServerTimeoutOptions>;
  https: TlsOptions | null;
};

/** The `server` key of rosetack.config.js. */
export type ServerConfig = {
  server?: ServerOptions;
};

function ms(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function envName(key: string, prefix: string): string {
  return `${prefix}_${key.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase()).toUpperCase()}`;
}

/** An environment override, or undefined when empty / non-numeric / negative. */
function envMs(key: string, prefix: string): number | undefined {
  const raw = process.env[envName(key, prefix)];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}

/**
 * Resolve defaults < project config < environment < explicit options.
 * `explicit` is the CLI (or a factory argument) and always wins. An empty or
 * invalid environment value is treated as unset, so it cannot shadow a
 * project value with a silent fallback to the default.
 */
export function resolveServerOptions(
  explicit: ServerOptions = {},
  sourceConfig: ServerOptions = {},
  envPrefix = 'ROSETACK',
): ResolvedServerOptions {
  const projectTimeouts = { ...(sourceConfig.timeout ?? {}), ...(sourceConfig.timeouts ?? {}) };
  const explicitTimeouts = { ...(explicit.timeout ?? {}), ...(explicit.timeouts ?? {}) };
  const timeouts = {} as Required<ServerTimeoutOptions>;

  const keys: Array<keyof ServerTimeoutOptions> = [
    'headersTimeout', 'requestTimeout', 'writeTimeout', 'keepAliveTimeout', 'readBodyTimeout', 'shutdownTimeout',
  ];
  for (const key of keys) {
    const chosen = explicitTimeouts[key] ?? envMs(key, envPrefix) ?? projectTimeouts[key];
    timeouts[key] = ms(chosen, SERVER_TIMEOUT_DEFAULTS[key]);
  }

  const httpsConfig = explicit.https ?? sourceConfig.https ?? null;
  return { timeouts, https: httpsConfig ? normalizeTls(httpsConfig) : null };
}

/** Read PEM contents once; a path is resolved from the process directory. */
export function normalizeTls(tls: TlsOptions): TlsOptions {
  const readPem = (value: string, kind: 'certificate' | 'key'): string => {
    if (value.includes('-----BEGIN')) return value;
    const file = path.resolve(value);
    if (!fs.existsSync(file)) throw new Error(`rosetack: TLS ${kind} file not found: ${file}`);
    return fs.readFileSync(file, 'utf8');
  };
  return { ...tls, cert: readPem(tls.cert, 'certificate'), key: readPem(tls.key, 'key') };
}

/** One server factory for both transports, so every caller gets the same handler. */
export function createHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  tls: TlsOptions | null,
): http.Server {
  if (!tls) return http.createServer(handler);
  const options: https.ServerOptions = { cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' };
  if (tls.passphrase) options.passphrase = tls.passphrase;
  return https.createServer(options, handler);
}

/** Apply transport bounds before listen. */
export function applyServerTimeouts(
  server: Pick<http.Server, 'requestTimeout' | 'headersTimeout' | 'keepAliveTimeout' | 'timeout'> & {
    connectionsCheckingInterval?: number;
    setTimeout?: (msecs: number) => unknown;
  },
  timeouts: Required<ServerTimeoutOptions>,
): void {
  server.requestTimeout = timeouts.requestTimeout;
  server.keepAliveTimeout = timeouts.keepAliveTimeout;
  server.headersTimeout =
    timeouts.headersTimeout > 0 && timeouts.keepAliveTimeout > 0 && timeouts.headersTimeout <= timeouts.keepAliveTimeout
      ? timeouts.keepAliveTimeout + 1
      : timeouts.headersTimeout;
  server.timeout = 0;
  server.setTimeout?.(0);
  if (server.connectionsCheckingInterval !== undefined) {
    server.connectionsCheckingInterval = Math.min(server.connectionsCheckingInterval, 250);
  }
}

/** Event streams opt out of the write bound; their heartbeat is the liveness signal. */
export function disableResponseTimeout(res: any): void {
  res.__rosetackNoWriteTimeout = true;
  if (res.__rosetackWriteTimer) clearTimeout(res.__rosetackWriteTimer);
  res.__rosetackWriteTimer = undefined;
}

/**
 * Arm the write bound when a write is actually pending. A response that only
 * sends a few bytes is not killed for idling; a peer that stopped reading is.
 */
export function trackResponseWrites(res: any, timeoutMs: number): void {
  if (res.__rosetackTrackedWrites) return;
  res.__rosetackTrackedWrites = true;
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let pendingWrites = 0;

  const cancel = () => {
    if (res.__rosetackWriteTimer) clearTimeout(res.__rosetackWriteTimer);
    res.__rosetackWriteTimer = undefined;
  };
  const arm = () => {
    if (res.__rosetackNoWriteTimeout || timeoutMs <= 0 || pendingWrites <= 0 || res.destroyed || res.writableEnded) return;
    if (res.__rosetackWriteTimer) return;
    const timer = setTimeout(() => {
      res.__rosetackWriteTimer = undefined;
      try { res.destroy(); } catch { /* already gone */ }
    }, timeoutMs);
    timer.unref?.();
    res.__rosetackWriteTimer = timer;
  };
  const finishOne = () => {
    pendingWrites = Math.max(0, pendingWrites - 1);
    if (pendingWrites === 0) cancel();
    else arm();
  };
  const withCallback = (cb: ((err?: Error) => void) | undefined) => (err?: Error) => { finishOne(); cb?.(err); };

  res.write = function (chunk: any, encoding?: any, callback?: any): boolean {
    let cb: ((err?: Error) => void) | undefined;
    let enc: string | undefined;
    if (typeof encoding === 'function') cb = encoding;
    else { enc = encoding; cb = callback; }
    pendingWrites++;
    const ret = originalWrite(chunk, enc, withCallback(cb));
    if (!ret) arm();
    return ret;
  };
  res.end = function (chunk?: any, encoding?: any, callback?: any): any {
    let cb: (() => void) | undefined;
    let enc: string | undefined;
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; }
    else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    else { enc = encoding; cb = callback; }
    if (chunk !== undefined && chunk !== null && chunk.length !== 0) {
      pendingWrites++;
      const ret = originalWrite(chunk, enc, finishOne);
      if (!ret) arm();
      return originalEnd(undefined, undefined, () => { cancel(); cb?.(); });
    }
    cancel();
    return originalEnd(chunk, enc, cb);
  };
}

/**
 * Write one chunk and wait for the socket to accept more when it applies
 * backpressure. Resolves false when the peer is gone or the write timed out.
 */
export async function writeChunk(res: any, chunk: Uint8Array | string, timeoutMs: number): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(chunk)) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
      resolve(ok);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const onError = () => finish(false);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { res.destroy(); } catch { /* already gone */ }
        finish(false);
      }, timeoutMs);
      timer.unref?.();
    }
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
  });
}

/**
 * Collect a request body with a byte budget and a read deadline. Refusal ends
 * the response once; the request stream is resumed or destroyed so the socket
 * cannot keep feeding a body nobody stores.
 */
export function readBodyBounded(
  req: any,
  res: any,
  timeoutMs: number,
  maxBytes: number,
  onDone: (body: Buffer) => void,
  opts: { destroyOnLimit?: boolean } = {},
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let refused = false;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { if (timer) clearTimeout(timer); timer = undefined; };
  const refuse = (status: number, message: string, destroy: boolean) => {
    if (finished || refused) return;
    refused = true;
    clear();
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.statusCode = status;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(message);
    }
    if (destroy) { try { req.destroy(); } catch { /* already gone */ } }
    else { try { req.resume(); } catch { /* already ended */ } }
  };
  const complete = () => {
    if (finished || refused) return;
    finished = true;
    clear();
    onDone(Buffer.concat(chunks));
  };
  req.on('data', (c: Buffer) => {
    if (finished || refused) return;
    // The budget is cumulative over the whole body: every chunk that fits is
    // kept, and only the one that would cross the limit is refused.
    if (size + c.length > maxBytes) {
      refuse(413, `Payload too large (limit ${maxBytes} bytes)`, opts.destroyOnLimit === true);
      return;
    }
    size += c.length;
    chunks.push(c);
  });
  req.on('end', complete);
  req.on('error', () => { refused = true; clear(); });
  req.on('close', () => { if (!finished && !refused) { refused = true; clear(); } });
  if (timeoutMs > 0) {
    timer = setTimeout(() => refuse(408, 'Request body timed out', true), timeoutMs);
    timer.unref?.();
  }
}
