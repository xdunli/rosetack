/**
 * Types for `rosetack/webpush` - the zero-dependency Web Push sender
 * (RFC 8291 payload encryption + RFC 8292 VAPID).
 */

/** What `$push.subscribe()` hands back in the browser. */
export interface PushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys?: { p256dh?: string; auth?: string } & Record<string, unknown>;
}

export interface VapidConfig {
  /** Contact: `mailto:you@example.com` or an `https://` URL. */
  subject: string;
  /** VAPID public key, base64url uncompressed P-256 point (65 bytes). */
  publicKey: string;
  /** VAPID private key, base64url raw P-256 scalar (32 bytes). Server-only. */
  privateKey: string;
}

export interface SendNotificationOptions {
  /** VAPID keys + contact. Required by most push services. */
  vapid?: VapidConfig;
  /** Seconds the push service may hold the message (TTL header; default 4 weeks). */
  ttl?: number;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  /** Opaque collapse key: a newer message replaces an undelivered one. */
  topic?: string;
  headers?: Record<string, string>;
  /** Request timeout in ms (default 15000). */
  timeout?: number;
}

export declare function generateVAPIDKeys(): { publicKey: string; privateKey: string };
export declare function vapidAuthorization(endpoint: string, vapid: VapidConfig, expiresInSeconds?: number): Promise<string>;
export declare function encryptPayload(subscription: PushSubscription, payload: string | Uint8Array): Promise<{ body: Uint8Array; headers: Record<string, string> }>;
export declare function decryptPayload(subscriptionPrivateKey: Uint8Array, subscription: PushSubscription, body: Uint8Array): Promise<Uint8Array>;
export declare function sendNotification(
  subscription: PushSubscription,
  payload: string | Uint8Array | Record<string, unknown> | null,
  opts?: SendNotificationOptions,
): Promise<{ statusCode: number; body: string }>;
export declare function base64urlEncode(bytes: Uint8Array | ArrayBuffer | string): string;
export declare function base64urlDecode(s: string): Uint8Array;
export declare const webpush: {
  sendNotification: typeof sendNotification;
  encryptPayload: typeof encryptPayload;
  generateVAPIDKeys: typeof generateVAPIDKeys;
  vapidAuthorization: typeof vapidAuthorization;
  base64urlEncode: typeof base64urlEncode;
  base64urlDecode: typeof base64urlDecode;
};
export default webpush;
