

type ShutdownHook = {
  name: string;
  fn: () => void | Promise<void>;
};

export type HookResult = { name: string; ok: boolean; error?: string };

export interface DrainableServer {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface DrainOptions {
  /** Human-readable reason, logged by the caller and passed to hooks. */
  reason: string;
  /** Total budget for draining and hooks; 0 waits indefinitely. */
  timeoutMs: number;
  /** App and plugin cleanup. Runs while in-flight requests drain. */
  hooks?: () => void | Promise<unknown>;
  /** Called once before the listener closes, e.g. to flip readiness to false. */
  onDrain?: () => void;
  /** Log sink; defaults to nothing (the caller owns the message). */
  log?: (message: string) => void;
}

export interface DrainResult {
  /** Every in-flight request finished and every hook settled. */
  drained: boolean;
  /** The deadline expired and remaining connections were closed. */
  timedOut: boolean;
  durationMs: number;
}

const shutdownHooks: ShutdownHook[] = [];


let draining: Promise<HookResult[]> | null = null;

// Exposed on globalThis because esbuild bundles app code with no external allowlist: a static import from the app would be inlined as a SECOND copy.
(globalThis as unknown as { __rosetackOnShutdown?: typeof onShutdown }).__rosetackOnShutdown =
  onShutdown;
(globalThis as unknown as { __rosetackRunShutdownHooks?: typeof runShutdownHooks }).__rosetackRunShutdownHooks =
  runShutdownHooks;

/** Returns an unregister function - a hot-swapped client must drop its old hook. */
export function onShutdown(name: string, fn: () => void | Promise<void>): () => void {
  const hook: ShutdownHook = { name, fn };
  shutdownHooks.push(hook);
  return () => {
    const at = shutdownHooks.indexOf(hook);
    if (at !== -1) shutdownHooks.splice(at, 1);
  };
}

/**
 * Never rejects; a throwing hook is reported and the rest still run. A
 * positive `timeoutMs` bounds how long THIS caller waits - the hooks keep
 * their single shared run, so a later caller without a deadline still sees
 * the full result.
 */
export function runShutdownHooks(reason: string, timeoutMs = 0): Promise<HookResult[]> {
  if (!draining) {
    draining = (async () => {
      const results: HookResult[] = [];
      for (const hook of shutdownHooks.slice()) {
        try {
          await hook.fn();
          results.push({ name: hook.name, ok: true });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          results.push({ name: hook.name, ok: false, error: message });
          console.error(`[rosetack] shutdown hook ${hook.name} failed (${reason}):`, message);
        }
      }
      return results;
    })().finally(() => {
      draining = null;
    });
  }
  const all = draining;
  if (timeoutMs <= 0) return all;
  return Promise.race([
    all,
    new Promise<HookResult[]>((resolve) => {
      const timer = setTimeout(
        () => resolve([{ name: '(shutdown)', ok: false, error: `timed out after ${timeoutMs}ms` }]),
        timeoutMs,
      );
      timer.unref?.();
      all.finally(() => clearTimeout(timer));
    }),
  ]);
}

/**
 * Stop accepting connections, let in-flight requests finish, run cleanup
 * hooks, and force the remaining sockets closed at the deadline. Never
 * rejects; the caller decides the exit code from `timedOut`.
 */
export async function drainServer(server: DrainableServer, opts: DrainOptions): Promise<DrainResult> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  try { opts.onDrain?.(); } catch (err) { log(`drain callback failed: ${err instanceof Error ? err.message : String(err)}`); }

  const closed = new Promise<void>((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    try {
      server.close(() => finish());
    } catch {
      finish();
    }
    try { server.closeIdleConnections?.(); } catch { /* noop */ }
  });

  let hooks: Promise<void> = Promise.resolve();
  try {
    hooks = Promise.resolve(opts.hooks?.()).then(() => undefined).catch((err) => {
      log(`shutdown hooks failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  } catch (err) {
    log(`shutdown hooks failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (opts.timeoutMs <= 0) {
    await Promise.allSettled([closed, hooks]);
    return { drained: true, timedOut: false, durationMs: Date.now() - started };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), opts.timeoutMs);
  });
  const outcome = await Promise.race([
    Promise.allSettled([closed, hooks]).then(() => 'done' as const),
    deadline,
  ]);
  if (timer) clearTimeout(timer);
  if (outcome === 'done') {
    return { drained: true, timedOut: false, durationMs: Date.now() - started };
  }

  log(`drain deadline (${opts.timeoutMs}ms) reached - closing remaining connections`);
  try { server.closeAllConnections?.(); } catch { /* noop */ }
  // Give close callbacks a turn to fire, but never wait on a hook that
  // ignored its own deadline.
  await Promise.race([
    Promise.allSettled([closed, hooks]),
    new Promise<void>((resolve) => setTimeout(resolve, 250)),
  ]);
  return { drained: false, timedOut: true, durationMs: Date.now() - started };
}

export function shutdownHookCount(): number {
  return shutdownHooks.length;
}
