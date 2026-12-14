
/// <reference lib="dom" />
/// <reference types="node" />
/**
 * A reactive value as a `.rose` script sees it.
 *
 * The .rose compiler turns one declaration into three emitted forms:
 *
 *   let open = $state(false);
 *   open()            // read, call form (what a template uses)
 *   open = !open      // a write: the generated setter takes the value
 *   open && open.x    // a value position: truthiness, members
 *
 * Which form applies is decided by the .rose compiler, not by TypeScript, and
 * no single static type is all three: `() => T` forbids the write, and `T`
 * forbids the call. The declaration therefore models the READ (the call, the
 * members) precisely, and gives the WRITE its own channel type - `SetterOf<T>`,
 * which accepts a plain T - instead of pretending the declaration is a T.
 * `rosetack check` skips a write statement whose target is one of these
 * declarations, because the compiler rewrites it before it could ever be a
 * TypeScript statement.
 */
interface Getter<T> {
  (): T;
  /** Slot the compiler's write form binds to; never read at runtime. */
  __set(value: T): void;
  readonly [has: string]: any;
}

/** A store shared by every request in this process (and, with a transport, every worker). */
interface Store<T> {
  get(): T;
  set(v: T): void;
  update(fn: (v: T) => T): void;
}

/** Declare reactive state. Server-rendered into the document, resumed by the client with zero hydration. */
declare function $state<T>(initial: T): Getter<T>;
declare namespace $state {
  /** `$state.raw(x)` is plain state here - rosetack state is never deep-proxied. */
  function raw<T>(initial: T): Getter<T>;
  /** A plain copy for code that expects a proxy to strip; rosetack state is already plain, so this returns the value. */
  function snapshot<T>(value: T): T;
}

/** Write reactive state by key - the same write the generated setter performs. */
declare function $setState<T>(key: string, value: T): void;

/**
 * Computed state: compiles to a plain getter over the signals the expression
 * reads, so every read recomputes - no subscription machinery, never
 * serialized. Top-level declarations only. The expression is rosetack syntax
 * (bare state reads are callified at compile time), so it checks as `any`.
 */
declare function $derived(expr: any): Getter<any>;

/** Log the values whenever they change (a debugging aid; compiled to an effect over the expressions). */
declare function $inspect(...values: unknown[]): void;
declare namespace $derived {
  /** `$derived.by(fn)` derives the value of fn() - the function form of `$derived(expr)`. */
  function by<T>(fn: () => T): Getter<T>;
}

/** Like $state, but every write mirrors to localStorage (JSON, `rosetack:` prefix) and boot re-seeds from it. */
declare function $persist<T>(initial: T): Getter<T>;

/**
 * Declaration form: `let x = $kv(() => expensive(), 60)`. The compiler turns
 * it into seeded $state backed by the server-side memo - the value arrives
 * with the first render and every request inside the TTL shares one compute.
 * Once the TTL runs out the memo keeps the old value and answers with it while
 * ONE background recompute refreshes the entry, so a hot key never makes a
 * render wait on its own refresh.
 */
declare function $kv<T>(compute: () => T | Promise<T>, ttlSeconds?: number): Getter<T>;

/**
 * Tag the document being rendered, so `revalidateTag('posts')` drops every cached
 * path that declared it. `export const tags = ['posts', 'post:' + id]` compiles to
 * this call; calling it directly works anywhere a render (or an action) runs.
 */
declare function $cacheTag(...tags: Array<string | string[]>): void;

/**
 * Drop every cached document carrying the tag. Exact match by default; pass
 * `{ prefix: true }` to invalidate `post:*` for `revalidateTag('post:')`.
 * Returns the number of paths invalidated (0 for an unknown tag).
 */
declare function revalidateTag(tag: string, options?: { prefix?: boolean }): number;

/**
 * Drop one cached pathname so its next GET renders again. `{ prefix: true }`
 * covers the path and everything below it. Returns the number of paths invalidated.
 */
declare function revalidatePath(pathname: string, options?: { prefix?: boolean }): number;


declare function $data<T>(fn: () => T | Promise<T>): Getter<T>;

/**
 * The props of the server island whose body is rendering. On the server this is
 * the value the page passed to `<Island server props={...}>` (or
 * `{#island hydrate="server" props={...}}`); on the client it is the same JSON
 * the server embedded in the wrapper. Reads plain JSON data only.
 */
declare function $island<T = Record<string, unknown>>(): T;

/** The per-request bag filled by `pages/_middleware.rose` (auth, db, cache). */
declare function getContext<T = Record<string, unknown>>(): T;

// The parsed query string of the request being rendered (`?page=2&q=x` -> `{ page: '2', q: 'x' }`).
declare function $query(): Record<string, string>;


declare function $t(key: string, vars?: Record<string, string | number>): string;

/** Locale-aware number formatting (`Intl.NumberFormat`), using the current [lang]. */
declare function $num(value: number, options?: Intl.NumberFormatOptions): string;

/** Locale-aware date formatting (`Intl.DateTimeFormat`); the default time zone is UTC so SSR and the client agree. */
/** Locale-aware plural by CLDR category ({ one, other, few, ... }). */
declare function $plural(count: number, forms: Partial<Record<Intl.LDMLPluralRule, string>> & { other: string }, options?: { locale?: string; type?: 'cardinal' | 'ordinal' }): string;
/** Locale-aware list join (Intl.ListFormat). */
declare function $list(items: readonly string[], options?: Intl.ListFormatOptions & { locale?: string }): string;
/** A URL-safe slug: accents folded, spaces and punctuation collapsed to one dash, any-script letters kept. */
declare function $slugify(text: string): string;
/** Cut text to at most `max` code points, appending an ellipsis when shortened (never splits an emoji or CJK glyph). */
declare function $truncate(text: string, max: number, ellipsis?: string): string;

declare function $date(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string;

/** Locale-aware relative time ("3 days ago"); `now` pins the reference instant. */
declare function $rel(value: Date | number | string, now?: Date | number): string;

/** 'rtl' for a right-to-left locale (ar, he, fa, ur, ...), 'ltr' otherwise. */
declare function localeDir(lang: string): string;


declare function ensureLocale(lang: string): Promise<void>;

/** Merge a dictionary that arrived at runtime (a fetched pack, or your own import()). */
declare function loadLocale(lang: string, dict: Record<string, string>): void;

/** A named, process-wide store. Values must be JSON-serializable. */
declare function $store<T>(name: string, initial: T): Store<T>;

/** What `$push.subscribe()` hands back: the endpoint IS the token the push service posts to; keys are the payload-encryption keys. */
interface PushSubscriptionJSON {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string } | null;
}

/**
 * Web Push (the browser half): `$push.subscribe({ vapidKey })` asks the
 * PushManager for a subscription, report the result to YOUR server, and send
 * with `rosetack/webpush` (VAPID + aes128gcm). Inert on the server (null).
 */
declare var $push: {
  supported(): boolean;
  permission(): string;
  request(): Promise<string>;
  subscription(): Promise<PushSubscriptionJSON | null>;
  subscribe(options?: string | { applicationServerKey?: string | Uint8Array; vapidKey?: string; userVisibleOnly?: boolean }): Promise<PushSubscriptionJSON | null>;
  unsubscribe(): Promise<boolean>;
};

/**
 * The built-in data layer's table client (server-only - the client bundle
 * tree-shakes it): `$db.users.find({ where: { email }, orderBy: 'id', limit: 10 })`,
 * `$db.transaction(async (tx) => ...)`. Table methods are typed by the
 * definitions registered with defineTable().
 */
declare var $db: import('../data/query.js').DbClient;

/**
 * Chainable validation: `$schema.object({ email: $schema.string().email(),
 * age: $schema.number().int().min(1) })`. `$schema.request(request, shape)`
 * parses a handler's body/query/params and returns the 422 response on failure.
 */
declare var $schema: import('../data/validate.js').SchemaApi;

/** Parse the request's cookies (server) or this document's (client). */
declare function $cookies(request?: Request): Record<string, string>;

/** Build a Set-Cookie value with the safe defaults: HttpOnly, SameSite=Lax, Path=/, 7 days. */
declare function $sessionCookie(
  name: string,
  value: string,
  opts?: { path?: string; maxAge?: number; sameSite?: 'Strict' | 'Lax' | 'None'; secure?: boolean; httpOnly?: boolean }
): string;

/** Client-side navigation (SPA) to a URL; a full load on the server or without the router. */
declare function $navigate(url: string, opts?: { replace?: boolean }): void;

/** Collect a Set-Cookie for this request's response (server). The options default to the
 *  same safe values as $sessionCookie. */
declare function $setCookie(
  name: string,
  value: string,
  opts?: { path?: string; maxAge?: number; sameSite?: 'Strict' | 'Lax' | 'None'; secure?: boolean; httpOnly?: boolean }
): void;

/** Expire a cookie (Max-Age=0 + epoch Expires). Pass the same `path` that set it. */
declare function $clearCookie(
  name: string,
  opts?: { path?: string; sameSite?: 'Strict' | 'Lax' | 'None'; secure?: boolean; httpOnly?: boolean }
): void;

/** Write a sealed cookie: the JSON value is authenticated-encrypted. */
declare function $sealCookie(name: string, value: unknown, opts?: { secret?: string; aad?: string; path?: string; maxAge?: number; sameSite?: 'Strict' | 'Lax' | 'None'; secure?: boolean; httpOnly?: boolean }): void;
/** Read and decode a sealed cookie, or null when absent, tampered or wrong secret. */
declare function $unsealCookie<T = unknown>(name: string, request?: Request, opts?: { secret?: string; aad?: string }): T | null;

/** True when the request reached a loopback name (localhost/127.x/[::1]) -
 *  the gate a desktop shell puts in front of a convenience switch. */
declare function $isLocal(request?: Request): boolean;

interface SSEEventOptions {
  event?: string;
  id?: string;
  retry?: number;
}

interface SSEWriter {
  readonly closed: boolean;
  readonly signal: AbortSignal;
  readonly lastEventId: string;
  send(data: unknown, opts?: SSEEventOptions): boolean;
  event(name: string, data: unknown, opts?: Omit<SSEEventOptions, 'event'>): boolean;
  comment(text: string): boolean;
  close(): void;
  onClose(fn: () => void): () => void;
  drain(): Promise<void>;
}

/** A server-sent events Response: text/event-stream, no buffering, heartbeats,
 *  client-disconnect cancellation, and one close handler per stream. */
declare function $sse(
  run: (sse: SSEWriter) => void | Promise<void>,
  init?: { heartbeat?: number; retry?: number; lastEventId?: string; headers?: HeadersInit; status?: number },
): Response;

/** What one durable job run receives. */
interface JobContext {
  id: string;
  name: string;
  /** 1-based attempt number of this run. */
  attempt: number;
  maxAttempts: number;
  /** Aborted when the run exceeds its timeout or the worker drains. */
  signal: AbortSignal;
}

interface JobOptions {
  run: (payload: any, ctx: JobContext) => unknown;
  /** Extra attempts after the first one (default 0). */
  retries?: number;
  /** Base delay in ms (doubled per attempt) or a function of the attempt. */
  backoff?: number | ((attempt: number) => number);
  /** Per-run deadline in ms. */
  timeout?: number;
}

/** Register a durable background job; the worker starts with `rosetack serve` / `preview` / `dev`. */
declare function $job(name: string, options: JobOptions): boolean;

/** Enqueue a job instance and return its id immediately (server only). */
declare function $dispatch(name: string, payload?: unknown): string;

/** Register a five-field cron task; one worker in a cluster claims each due minute. */
declare function $cron(expression: string, fn: () => unknown, options?: { timeout?: number; name?: string }): boolean;

/** Run once after the client has adopted the server's DOM. */
declare function onMount(fn: () => void): void;

/** Register a teardown for the next navigation. */
declare function onCleanup(fn: () => void): void;

/** Debounce a burst of calls to one (cancel/flush on the result). */
/** setInterval cleared on unmount; the result stops it early. */
declare function $interval(fn: () => void, ms: number): () => void;
/** setTimeout cleared on unmount; the result cancels it. */
declare function $timeout(fn: () => void, ms: number): () => void;
/** A reactive matchMedia: the getter is true while the query matches. */
declare function $matchMedia(query: string): () => boolean;
declare function $debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { cancel(): void; flush(): void };
/** Throttle calls to at most one per window (cancel on the result). */
declare function $throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { cancel(): void };

declare function $effect(fn: () => void | (() => void)): () => void;

/** Run fn without subscribing the current effect to the signals it reads. */
declare function untrack<T>(fn: () => T): T;

/** Re-render the current route in place - `$data` re-runs, zero requests. */
declare function refresh(): Promise<void>;

/** HTML-escape a value into a string (the same escape the template markers use). */
declare function esc(v: unknown): string;

/**
 * The one cross-platform system-capability call: `useNative('clipboard-write', { text })`,
 * `useNative('fs-read', { path })`, `useNative('window-open', { route: '/ai' })`...
 * The wired targets rewrite it into their platform's own API; an unimplemented
 * pair answers `null` (the contract's "empty answer", never a crash). The full
 * capability table and each capability's return shape live in the export
 * surface (`rosetack export surface`).
 */
declare function useNative(
  capability: string,
  options?: Record<string, unknown>,
): Promise<unknown>;

/** Call a server action by name; the response is adopted in place. */
declare function $action(name: string, e?: Event): Promise<void>;


declare class ActionError extends Error {
  code: number;
  field?: string;
  constructor(message: string, code?: number, field?: string);
}

/** What the dispatch seeds into state when an action fails (what `$actionError()` returns). */
interface ActionErrorInfo {
  action: string;
  message: string;
  code: number;
  field?: string;
}

// The failure of the action that produced the response being rendered, or null.
declare function $actionError(): ActionErrorInfo | null;

// An incremental patch: an action's return value may map a state key to an OPERATION instead of a whole replacement.
declare function $append(value: unknown): unknown;
declare function $prepend(value: unknown): unknown;
declare function $merge(value: Record<string, unknown>): unknown;

/** Whether a state key already holds a value (what `$data` checks before fetching). */
declare function hasState(key: string): boolean;

/** The best dictionary for an Accept-Language header (null when none matches). */
declare function bestLocale(header: string | null | undefined): string | null;

// === Globals the compiler injects when a route uses them === These live on globalThis in
// the built bundle …

/** Authenticated encryption for tokens that leave the server (AES-256-GCM). */
declare var $seal: {
  seal(plaintext: string, opts?: { secret?: string; aad?: string }): string;
  unseal(token: string, opts?: { secret?: string; aad?: string }): string | null;
};

declare var __rosetackAuth: {
  hashPassword(pw: string): string;
  verifyPassword(pw: string, hash: string): boolean;
  signSession(data: Record<string, unknown>, secret: string, ttlSeconds?: number): string;
  verifySession<T = Record<string, unknown>>(token: string, secret: string): T | null;
  csrfToken(secret: string, sessionId: string): string;
  verifyCsrf(token: string, secret: string, sessionId: string): boolean;
};

declare var __rosetackKvApi: {
  kv: {
    /** The value while fresh; undefined once expired (the stale value is peek's). */
    get(key: string): unknown;
    /** The raw entry - value, expiry and staleness - for a caller that must inspect it. */
    peek(key: string): { v: unknown; exp: number; stale?: boolean } | undefined;
    set(key: string, value: unknown, ttlSeconds?: number): void;
    del(key: string): void;
    /** True only while the entry is still inside its TTL. */
    has(key: string): boolean;
  };
  kvMemo: typeof $kv;
};

/** Augmented by the generated src/.rosetack/content.ts from each collection's _schema.ts. */
interface RosetackContentCollections {}

interface rosetackContentEntry {
  slug: string;
  title?: string;
  date?: string;
  tags?: string[];
  excerpt?: string;
  body: string;
  html?: string;
  toc?: unknown[];
  readingTime?: number;
  wordCount?: number;
  [key: string]: unknown;
}

// Before any schema is generated the interface is empty: keep the loose string
// API so a project without schemas still typechecks.
type rosetackContentCollection = keyof RosetackContentCollections extends never ? string : keyof RosetackContentCollections;
type rosetackContentMeta<C extends string> = C extends keyof RosetackContentCollections
  ? { slug: string } & RosetackContentCollections[C]
  : { slug: string } & Record<string, unknown>;

declare var __rosetackContent: {
  list<C extends rosetackContentCollection>(coll: C, filter?: { tag: string }): Array<rosetackContentMeta<C>>;
  rss(coll: rosetackContentCollection, opts: { title: string; origin: string; description: string }): string;
  get<C extends rosetackContentCollection>(coll: C, slug: string, vars?: Record<string, string>): (rosetackContentMeta<C> & rosetackContentEntry) | null;
};

declare var __rosetackExtras: {
  v: {
    validate(body: Record<string, unknown>, rules: Record<string, string[]>): {
      ok: boolean;
      errors: Record<string, string>;
      values: Record<string, unknown>;
    };
  };
};

/** Server-side background job scheduler, available in API routes and middleware. */
interface RosetackJobStatus {
  name: string;
  kind: 'every' | 'cron' | 'once';
  running: boolean;
  runs: number;
  errors: number;
  lastRun?: number;
  lastError?: string;
}
declare var __rosetackJobs: {
  register(name: string, fn: () => void | Promise<void> | boolean | Promise<boolean>, opts: { every?: number; cron?: string; once?: number; onError?: (err: unknown) => void }): boolean;
  every(name: string, seconds: number, fn: () => void | Promise<void> | boolean | Promise<boolean>, onError?: (err: unknown) => void): void;
  cron(name: string, expression: string, fn: () => void | Promise<void> | boolean | Promise<boolean>, onError?: (err: unknown) => void): void;
  once(name: string, delaySeconds: number, fn: () => void | Promise<void> | boolean | Promise<boolean>, onError?: (err: unknown) => void): void;
  start(): void;
  stop(): Promise<void>;
  cancel(name: string): void;
  cancelAll(): void;
  status(): RosetackJobStatus[];
};

/** Named view transitions: `globalThis.__rosetackTransitions.pulse = (el, ms) => () => {}` - used by `transition:pulse` in templates. */
declare var __rosetackTransitions: Record<string, (el: HTMLElement, duration: number) => () => void>;


declare function redirect(path: string, status?: 301 | 302 | 303 | 307 | 308): never;


declare function notFound(): never;

// === Network listeners (isomorphic) === On the server these open real sockets when the
// serve worker boots (`__startNetwork`); on the client every handle is an inert no-op …

/** The sender of a UDP datagram (what `rinfo` carries in `onMessage`). */
interface RemoteInfo {
  address: string;
  family: string;
  port: number;
  size: number;
}

interface UDPSocket {
  send(msg: Buffer, port: number, host?: string): void;
  close(): void;
  address(): { port: number; host: string; family: string };
  joinMulticast(multicastAddress: string): void;
  leaveMulticast(multicastAddress: string): void;
}

/**
 * Listen for UDP datagrams (LoRa gateways, sensor feeds) from inside a rosetack
 * app. Only registers the spec; the framework binds it at serve-worker boot, so
 * a build/prerender never opens a socket.
 */
declare function $udp(
  port: number,
  opts?: {
    host?: string;
    onMessage?: (msg: Buffer, rinfo: RemoteInfo) => void;
    onError?: (err: Error) => void;
  }
): UDPSocket;

interface TCPsocket {
  write(data: string | Buffer): void;
  end(data?: string | Buffer): void;
  destroy(): void;
  on(event: 'data', fn: (data: Buffer) => void): void;
  on(event: 'close', fn: () => void): void;
  on(event: 'error', fn: (err: Error) => void): void;
  readonly remoteAddress?: string;
}

interface TCPServer {
  close(): void;
  address(): { port: number; host: string };
}

/**
 * A TCP server (a number, or opts with onConnection) or a TCP client (a host
 * string, or opts with onConnect). Same register-at-boot discipline as $udp.
 */
declare function $tcp(
  portOrHost: number | string,
  opts?: {
    port?: number;
    host?: string;
    idleTimeout?: number;
    onConnection?: (socket: TCPsocket) => void;
    onData?: (socket: TCPsocket, data: Buffer) => void;
    onIdle?: (socket: TCPsocket) => void;
    onConnect?: () => void;
    onClose?: () => void;
    onError?: (err: Error) => void;
  }
): TCPServer | TCPsocket;

interface Listener {
  close(): void;
  address(): { port: number; host: string };
}

/** General-port listener: protocol 'http' | 'websocket' | 'udp' | 'tcp' (default 'http'). */
declare function $listen(
  port: number,
  opts?: {
    protocol?: 'http' | 'websocket' | 'udp' | 'tcp';
    host?: string;
    onConnection?: (socket: unknown) => void;
    onData?: (data: Buffer, remote: unknown) => void;
  }
): Listener;

/** One connection served by a `$websocket` server. */
interface WebSocket {
  send(data: string | Buffer): void;
  close(): void;
  on(event: 'message', fn: (data: string | Buffer) => void): void;
  on(event: 'close', fn: () => void): void;
  on(event: 'error', fn: (err: Error) => void): void;
  readonly remoteAddress?: string;
}

interface WebSocketServer {
  close(): void;
  clients(): WebSocket[];
  broadcast(data: string | Buffer): void;
}

/**
 * A zero-dependency RFC 6455 WebSocket server on its own port. The returned
 * facade stays live: broadcast()/close() reach the bound server whenever the
 * app calls them (on the client the facade is an inert no-op).
 */
declare function $websocket(
  port: number,
  opts?: {
    host?: string;
    path?: string;
    pingInterval?: number;
    onConnection?: (ws: WebSocket) => void;
    onMessage?: (ws: WebSocket, data: string | Buffer) => void;
    onClose?: (ws: WebSocket) => void;
    onError?: (err: Error) => void;
  }
): WebSocketServer;

interface MQTTClient {
  connect(): Promise<void>;
  disconnect(): void;
  subscribe(topic: string, opts?: { qos?: 0 | 1 | 2 }): void;
  unsubscribe(topic: string): void;
  publish(topic: string, message: string | Buffer, opts?: { qos?: 0 | 1 | 2; retain?: boolean }): void;
  readonly connected: boolean;
}

/**
 * A zero-dependency MQTT 3.1.1 client (QoS 0/1). `broker` is a URL like
 * `mqtt://localhost:1883`. Packets sent before CONNACK queue and flush on
 * connect. On the client the facade is an inert no-op.
 */
declare function $mqtt(
  broker: string,
  opts?: {
    clientId?: string;
    username?: string;
    password?: string;
    keepalive?: number;
    clean?: boolean;
    reconnect?: boolean;
    reconnectDelay?: number;
    reconnectMax?: number;
    onConnect?: () => void;
    onMessage?: (topic: string, message: Buffer) => void;
    onError?: (err: Error) => void;
  }
): MQTTClient;
