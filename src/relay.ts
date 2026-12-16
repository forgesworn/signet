// Nostr Relay Client
// WebSocket-based publish/subscribe with NIP-42 AUTH support

import { signEvent, getPublicKey, verifyEvent, verifyEventSync } from './crypto.js';
import type { NostrEvent, UnsignedEvent } from './types.js';
import { SignetValidationError } from './errors.js';
import { validateFieldSizeBounds } from './validation.js';

/** NIP-42 client authentication event kind */
const NIP42_AUTH_KIND = 22242;

/** Maximum WebSocket message size (1 MB) — prevents DoS via oversized relay messages */
const MAX_MESSAGE_SIZE = 1_048_576;

/** How long the relay has to answer a published event, in ms */
const PUBLISH_TIMEOUT_MS = 10_000;

/** Longest AUTH challenge the client will sign */
const MAX_CHALLENGE_LENGTH = 256;

/** Distinct AUTH challenges answered on one connection; a relay that keeps re-challenging gets no more */
const MAX_AUTH_CHALLENGES = 4;

/** Default bound on one AUTH (signing plus the relay's OK), in ms */
const DEFAULT_AUTH_TIMEOUT_MS = 15_000;

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/** Nostr relay message types (relay → client) */
export type RelayMessage =
  | ['EVENT', string, NostrEvent]
  | ['OK', string, boolean, string]
  | ['EOSE', string]
  | ['NOTICE', string]
  | ['AUTH', string]
  | ['CLOSED', string, string];

/** Nostr subscription filter */
export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  '#d'?: string[];
  '#p'?: string[];
  '#L'?: string[];
  '#l'?: string[];
  since?: number;
  until?: number;
  limit?: number;
}

/** Subscription callback */
export type SubscriptionCallback = (event: NostrEvent) => void;

/** Relay connection state */
export type RelayState = 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * Signs the relay's AUTH event (kind 22242) without handing the client a
 * private key, for example a signer on another device. The client builds the
 * event for `pubkey`, the connected relay URL and the relay's challenge; the
 * signed event must carry the same pubkey, kind, `relay` and `challenge` tags
 * and a valid signature, or it is not sent.
 */
export interface RelayAuthSigner {
  /** Public key (64-char hex) to authenticate as */
  readonly pubkey: string;
  /** Sign the AUTH event. May be slow or throw; bounded by `authTimeout`. */
  signEvent(event: UnsignedEvent): Promise<NostrEvent>;
}

/** Options for the relay client */
export interface RelayOptions {
  /** Private key for relay AUTH (hex). Do not combine with `authSigner`. */
  authPrivateKey?: string;
  /**
   * Signer for relay AUTH that keeps the key to itself. Do not combine with
   * `authPrivateKey`.
   *
   * With either AUTH option, the client answers the relay's challenge, and
   * holds back further EVENT, REQ and CLOSE messages until the relay answers
   * that AUTH (or `authTimeout` passes). An EVENT refused with
   * `auth-required:`, or a REQ closed with it, is sent once more after
   * answering the latest challenge, and never again.
   */
  authSigner?: RelayAuthSigner;
  /** Bound on one AUTH, signing plus the relay's OK, in ms (default: 15000) */
  authTimeout?: number;
  /** Called with the reason when an AUTH attempt fails (signer error, bad event, relay refusal, timeout) */
  onAuthFailed?: (reason: string) => void;
  /** Connection timeout in ms (default: 5000) */
  connectTimeout?: number;
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean;
  /** Reconnect delay in ms (default: 3000) */
  reconnectDelay?: number;
  /** Max reconnect attempts (default: 5) */
  maxReconnectAttempts?: number;
  /** Verify event signatures before delivering to callbacks (default: true).
   *  Events that fail verification are silently dropped. */
  verifyEvents?: boolean;
  /** Callback for rejected events (signature or ID verification failed) */
  onEventRejected?: (event: NostrEvent, reason: string) => void;
}

interface PendingSubscription {
  filters: NostrFilter[];
  callback: SubscriptionCallback;
  eoseCallback?: () => void;
}

interface PendingPublish {
  event: NostrEvent;
  resolve: (result: { ok: boolean; message: string }) => void;
  timeout?: ReturnType<typeof setTimeout>;
  /** Already sent again after an `auth-required:` refusal */
  authRetried: boolean;
}

type AuthResult = { ok: true } | { ok: false; message: string };

/** A frame waiting behind an AUTH in flight */
interface HeldFrame {
  frame: string;
  /** Called once it goes out */
  onSent?: () => void;
  /** Called if its socket goes away first */
  onDropped?: () => void;
}

/** Relays prefix refusals that need AUTH with `auth-required:` */
function isAuthRequired(message: unknown): boolean {
  return typeof message === 'string' && message.startsWith('auth-required:');
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'unknown error';
}

/**
 * Nostr relay client with NIP-42 AUTH support.
 * Handles publishing events, subscribing to filters, and authentication.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private state: RelayState = 'disconnected';
  private subscriptions = new Map<string, PendingSubscription>();
  private pendingPublishes = new Map<string, PendingPublish>();
  private subCounter = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectRequested = false;
  private onStateChange?: (state: RelayState) => void;

  // AUTH state. All of it belongs to the current socket and is reset with it.
  /** Bumped whenever the socket's AUTH state is reset; work from an older epoch is dropped */
  private authEpoch = 0;
  /** The relay's latest challenge on this socket */
  private authChallenge: string | null = null;
  /** One AUTH run per challenge, shared by everything waiting on it */
  private authRuns = new Map<string, Promise<AuthResult>>();
  /** AUTH runs still in flight; while any is, outgoing frames are held */
  private authHolds = 0;
  private heldFrames: HeldFrame[] = [];
  /** AUTH events sent and waiting for the relay's OK, by event id */
  private authOkWaiters = new Map<string, (result: { ok: boolean; message: string }) => void>();
  /** Subscriptions already sent again after an `auth-required:` CLOSED */
  private subAuthRetried = new Set<string>();

  constructor(
    private url: string,
    private options: RelayOptions = {}
  ) {
    if (!/^wss?:\/\//i.test(this.url)) {
      throw new SignetValidationError('Relay URL must use ws:// or wss:// scheme');
    }
    // Enforce TLS for non-localhost connections — identity data must not travel in cleartext
    if (/^ws:\/\//i.test(this.url) && !/^ws:\/\/(localhost|127\.0\.0\.1)([:\/]|$)/i.test(this.url)) {
      throw new SignetValidationError('Relay URL must use wss:// for non-localhost connections');
    }
    if (options.authSigner && options.authPrivateKey) {
      throw new SignetValidationError('Pass either authPrivateKey or authSigner, not both');
    }
    if (options.authSigner && (typeof options.authSigner.pubkey !== 'string'
        || !HEX_PUBKEY.test(options.authSigner.pubkey.toLowerCase())
        || typeof options.authSigner.signEvent !== 'function')) {
      throw new SignetValidationError('authSigner needs a 64-character hex pubkey and a signEvent function');
    }
    this.options = {
      connectTimeout: 5000,
      autoReconnect: true,
      reconnectDelay: 3000,
      maxReconnectAttempts: 5,
      verifyEvents: true,
      authTimeout: DEFAULT_AUTH_TIMEOUT_MS,
      ...options,
    };
  }

  /** Get current connection state */
  getState(): RelayState {
    return this.state;
  }

  /** Set a state change listener */
  onStateChanged(callback: (state: RelayState) => void): void {
    this.onStateChange = callback;
  }

  private setState(state: RelayState): void {
    this.state = state;
    this.onStateChange?.(state);
  }

  /** Connect to the relay */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.state === 'connected') {
        resolve();
        return;
      }

      this.setState('connecting');

      const timeout = setTimeout(() => {
        this.ws?.close();
        reject(new SignetValidationError(`Connection timeout after ${this.options.connectTimeout}ms`));
      }, this.options.connectTimeout);

      this.resetAuth();
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.onopen = () => {
        clearTimeout(timeout);
        this.setState('connected');
        this.reconnectAttempts = 0;
        // Re-subscribe existing subscriptions
        for (const [id, sub] of this.subscriptions) {
          this.sendSubscription(id, sub.filters);
        }
        resolve();
      };

      ws.onclose = () => {
        clearTimeout(timeout);
        if (this.ws === ws) this.resetAuth();
        this.setState('disconnected');
        this.handleReconnect();
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        this.setState('error');
        reject(new SignetValidationError('WebSocket connection failed'));
      };

      ws.onmessage = (msg) => {
        // Only the current socket speaks for this relay: a challenge or answer
        // arriving on a socket this client has replaced is never acted on.
        if (this.ws !== ws) return;
        if (typeof msg.data !== 'string') return; // ignore binary frames
        this.handleMessage(msg.data);
      };
    });
  }

  /** Disconnect from the relay */
  disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.disconnectRequested = true;
    this.ws?.close();
    this.ws = null;
    this.setState('disconnected');

    // Clean up pending publishes
    for (const [, pending] of this.pendingPublishes) {
      clearTimeout(pending.timeout);
      pending.resolve({ ok: false, message: 'Disconnected' });
    }
    this.pendingPublishes.clear();
    this.resetAuth();
  }

  /** Publish an event to the relay */
  async publish(event: NostrEvent): Promise<{ ok: boolean; message: string }> {
    if (this.state !== 'connected' || !this.ws) {
      throw new SignetValidationError('Not connected to relay');
    }
    if (!/^[0-9a-f]{64}$/.test(event.id)) {
      throw new SignetValidationError('Invalid event ID: must be a 64-character lowercase hex string');
    }

    return new Promise((resolve) => {
      const pending: PendingPublish = { event, resolve, authRetried: false };
      this.pendingPublishes.set(event.id, pending);
      this.sendPublish(pending);
    });
  }

  /**
   * Send a publish, or hold it behind an AUTH in flight. Its timer starts when
   * the EVENT actually goes out, so a slow signer does not time it out (the
   * AUTH has its own bound). A held EVENT whose socket closes is settled then.
   */
  private sendPublish(pending: PendingPublish): void {
    clearTimeout(pending.timeout);
    pending.timeout = undefined;
    const outcome = this.sendFrame(JSON.stringify(['EVENT', pending.event]), {
      onSent: () => this.armPublishTimer(pending),
      onDropped: () => this.settlePublish(pending, { ok: false, message: 'Connection closed before the event was sent' }),
    });
    if (outcome !== 'held') this.armPublishTimer(pending);
  }

  private settlePublish(pending: PendingPublish, result: { ok: boolean; message: string }): void {
    if (this.pendingPublishes.get(pending.event.id) !== pending) return;
    clearTimeout(pending.timeout);
    this.pendingPublishes.delete(pending.event.id);
    pending.resolve(result);
  }

  private armPublishTimer(pending: PendingPublish): void {
    clearTimeout(pending.timeout);
    pending.timeout = setTimeout(() => {
      if (this.pendingPublishes.get(pending.event.id) === pending) {
        this.pendingPublishes.delete(pending.event.id);
      }
      pending.resolve({ ok: false, message: 'Publish timeout' });
    }, PUBLISH_TIMEOUT_MS);
  }

  /**
   * Subscribe to events matching the given filters.
   * @returns Subscription ID (use to close the subscription)
   */
  subscribe(
    filters: NostrFilter[],
    onEvent: SubscriptionCallback,
    onEose?: () => void
  ): string {
    const subId = `signet-sub-${++this.subCounter}`;

    this.subscriptions.set(subId, {
      filters,
      callback: onEvent,
      eoseCallback: onEose,
    });

    if (this.state === 'connected') {
      this.sendSubscription(subId, filters);
    }

    return subId;
  }

  /** Close a subscription */
  closeSubscription(subId: string): void {
    this.subscriptions.delete(subId);
    if (this.state === 'connected' && this.ws) {
      this.sendFrame(JSON.stringify(['CLOSE', subId]));
    }
  }

  /**
   * Fetch events matching filters (returns after EOSE).
   * Convenience method that subscribes, collects events, and closes.
   */
  fetch(filters: NostrFilter[], timeoutMs: number = 30000): Promise<NostrEvent[]> {
    return new Promise((resolve) => {
      const events: NostrEvent[] = [];
      let resolved = false;

      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        this.closeSubscription(subId);
        resolve(events);
      };

      const maxEvents = 10_000;
      const subId = this.subscribe(
        filters,
        (event) => { events.push(event); if (events.length >= maxEvents) done(); },
        () => done(),
      );

      // Timeout guard: resolve with events collected so far if EOSE never arrives
      const timer = setTimeout(() => done(), timeoutMs);
    });
  }

  private sendSubscription(subId: string, filters: NostrFilter[]): void {
    this.sendFrame(JSON.stringify(['REQ', subId, ...filters]));
  }

  /**
   * Send a frame on the current socket, or hold it while an AUTH is in
   * flight so the relay sees the AUTH first. Held frames keep their order.
   */
  private sendFrame(frame: string, hooks: Omit<HeldFrame, 'frame'> = {}): 'sent' | 'held' | 'no-socket' {
    if (!this.ws) return 'no-socket';
    if (this.authHolds > 0) {
      this.heldFrames.push({ frame, ...hooks });
      return 'held';
    }
    this.ws.send(frame);
    return 'sent';
  }

  private flushHeldFrames(): void {
    const held = this.heldFrames;
    this.heldFrames = [];
    for (const item of held) {
      if (!this.ws) {
        item.onDropped?.();
        continue;
      }
      this.ws.send(item.frame);
      item.onSent?.();
    }
  }

  private handleMessage(data: string): void {
    if (data.length > MAX_MESSAGE_SIZE) return;
    try {
      const msg: unknown = JSON.parse(data);
      if (!Array.isArray(msg) || msg.length < 2 || typeof msg[0] !== 'string') return;

      switch (msg[0]) {
        case 'EVENT': {
          if (msg.length < 3 || typeof msg[1] !== 'string' || typeof msg[2] !== 'object' || msg[2] === null) break;
          const raw = msg[2] as Record<string, unknown>;
          // Validate required NostrEvent fields before casting
          if (typeof raw.id !== 'string' || typeof raw.pubkey !== 'string' ||
              typeof raw.kind !== 'number' || typeof raw.created_at !== 'number' ||
              !Array.isArray(raw.tags) || typeof raw.content !== 'string' ||
              typeof raw.sig !== 'string') break;
          const subId = msg[1] as string;
          const event = raw as unknown as NostrEvent;
          const boundsErrors: string[] = [];
          validateFieldSizeBounds(event, boundsErrors);
          if (boundsErrors.length > 0) {
            break; // reject oversized events
          }
          const sub = this.subscriptions.get(subId);
          if (sub) {
            if (this.options.verifyEvents !== false) {
              verifyEvent(event).then((valid) => {
                if (valid) {
                  sub.callback(event);
                } else {
                  this.options.onEventRejected?.(event, 'invalid signature or event ID');
                }
              });
            } else {
              sub.callback(event);
            }
          }
          break;
        }

        case 'OK': {
          if (msg.length < 4 || typeof msg[1] !== 'string' || typeof msg[2] !== 'boolean' || typeof msg[3] !== 'string') break;
          const eventId = msg[1] as string;
          const accepted = msg[2] as boolean;
          const message = msg[3] as string;
          const authWaiter = this.authOkWaiters.get(eventId);
          if (authWaiter) {
            this.authOkWaiters.delete(eventId);
            authWaiter({ ok: accepted, message });
            break;
          }
          const pending = this.pendingPublishes.get(eventId);
          if (!pending) break;
          if (!accepted && isAuthRequired(message) && this.retryPublishAfterAuth(pending, message)) break;
          clearTimeout(pending.timeout);
          this.pendingPublishes.delete(eventId);
          pending.resolve({ ok: accepted, message });
          break;
        }

        case 'CLOSED': {
          if (typeof msg[1] !== 'string') break;
          const subId = msg[1] as string;
          if (isAuthRequired(msg[2])) this.retrySubscriptionAfterAuth(subId);
          break;
        }

        case 'EOSE': {
          if (typeof msg[1] !== 'string') break;
          const sub = this.subscriptions.get(msg[1]);
          sub?.eoseCallback?.();
          break;
        }

        case 'AUTH': {
          if (typeof msg[1] !== 'string') break;
          // Cap challenge length to prevent oversized AUTH events from malicious relays
          if (msg[1].length === 0 || msg[1].length > MAX_CHALLENGE_LENGTH) break;
          this.authChallenge = msg[1];
          if (this.canAuth()) void this.authenticate(msg[1]);
          break;
        }

        case 'NOTICE': {
          // Relay notices are informational — log but don't act
          break;
        }
      }
    } catch {
      // Malformed message — ignore
    }
  }

  private canAuth(): boolean {
    return !!(this.options.authSigner || this.options.authPrivateKey);
  }

  /**
   * An EVENT refused with `auth-required:`: answer the latest challenge, then
   * send it once more with a fresh timer. False when there is nothing to retry
   * with (no AUTH option, no challenge yet, or already retried).
   */
  private retryPublishAfterAuth(pending: PendingPublish, refusal: string): boolean {
    if (pending.authRetried || !this.canAuth() || !this.authChallenge) return false;
    pending.authRetried = true;
    // The AUTH has its own bound; the resend gets a fresh publish timer.
    clearTimeout(pending.timeout);
    const epoch = this.authEpoch;
    void this.authenticate(this.authChallenge).then((result) => {
      if (this.pendingPublishes.get(pending.event.id) !== pending) return; // settled meanwhile
      if (this.authEpoch !== epoch || this.state !== 'connected') {
        this.settlePublish(pending, { ok: false, message: `${refusal} (connection closed during AUTH)` });
        return;
      }
      if (!result.ok) {
        this.settlePublish(pending, { ok: false, message: `${refusal} (AUTH failed: ${result.message})` });
        return;
      }
      this.sendPublish(pending);
    });
    return true;
  }

  /** A REQ closed with `auth-required:`: answer the latest challenge, then send it once more on this socket. */
  private retrySubscriptionAfterAuth(subId: string): void {
    const sub = this.subscriptions.get(subId);
    if (!sub || !this.canAuth() || !this.authChallenge || this.subAuthRetried.has(subId)) return;
    this.subAuthRetried.add(subId);
    const epoch = this.authEpoch;
    void this.authenticate(this.authChallenge).then((result) => {
      if (!result.ok || this.authEpoch !== epoch || this.subscriptions.get(subId) !== sub) return;
      this.sendSubscription(subId, sub.filters);
    });
  }

  /**
   * Answer a challenge on the current socket: one run per challenge, shared by
   * every caller. Outgoing frames are held until it settles.
   */
  private authenticate(challenge: string): Promise<AuthResult> {
    const known = this.authRuns.get(challenge);
    if (known) return known;
    if (this.authRuns.size >= MAX_AUTH_CHALLENGES) {
      return Promise.resolve({ ok: false, message: 'too many AUTH challenges on one connection' });
    }
    const epoch = this.authEpoch;
    this.authHolds++;
    const run = this.runAuth(this.ws, epoch, challenge).then((result) => {
      if (this.authEpoch === epoch) {
        this.authHolds--;
        if (this.authHolds === 0) this.flushHeldFrames();
      }
      if (!result.ok) this.options.onAuthFailed?.(result.message);
      return result;
    });
    this.authRuns.set(challenge, run);
    return run;
  }

  /** Build, sign, check and send one AUTH event, then wait for the relay's OK; bounded by `authTimeout`. */
  private runAuth(ws: WebSocket | null, epoch: number, challenge: string): Promise<AuthResult> {
    const timeoutMs = this.options.authTimeout ?? DEFAULT_AUTH_TIMEOUT_MS;
    let sentId: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<AuthResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, message: `timed out after ${timeoutMs}ms` }), timeoutMs);
    });
    const attempt = (async (): Promise<AuthResult> => {
      const signer = this.options.authSigner;
      const privateKey = this.options.authPrivateKey;
      const pubkey = signer ? signer.pubkey.toLowerCase() : getPublicKey(privateKey!);
      const unsigned: UnsignedEvent = {
        kind: NIP42_AUTH_KIND,
        pubkey,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['relay', this.url],
          ['challenge', challenge],
        ],
        content: '',
      };
      let signed: NostrEvent;
      try {
        signed = signer ? await signer.signEvent(unsigned) : await signEvent(unsigned, privateKey!);
      } catch (err) {
        return { ok: false, message: `signer failed: ${errorText(err)}` };
      }
      const problem = this.checkAuthEvent(signed, pubkey, challenge);
      if (problem) return { ok: false, message: `signer ${problem}` };
      if (!ws || this.ws !== ws || this.authEpoch !== epoch || this.state !== 'connected') {
        return { ok: false, message: 'connection changed before AUTH was sent' };
      }
      const answered = new Promise<{ ok: boolean; message: string }>((resolve) => {
        this.authOkWaiters.set(signed.id, resolve);
      });
      sentId = signed.id;
      ws.send(JSON.stringify(['AUTH', signed]));
      const answer = await answered;
      return answer.ok ? { ok: true } : { ok: false, message: `relay refused it: ${answer.message || 'no reason given'}` };
    })();
    return Promise.race([attempt, timedOut]).finally(() => {
      clearTimeout(timer);
      if (sentId) this.authOkWaiters.delete(sentId);
    });
  }

  /** Why a signed AUTH event must not be sent, or null when it may */
  private checkAuthEvent(signed: unknown, pubkey: string, challenge: string): string | null {
    if (typeof signed !== 'object' || signed === null) return 'returned no event';
    const ev = signed as NostrEvent;
    if (typeof ev.pubkey !== 'string' || ev.pubkey.toLowerCase() !== pubkey) {
      return 'returned an event for a different pubkey';
    }
    const hasTag = (name: string, value: string) =>
      Array.isArray(ev.tags) && ev.tags.some((t) => Array.isArray(t) && t[0] === name && t[1] === value);
    if (ev.kind !== NIP42_AUTH_KIND || !hasTag('relay', this.url) || !hasTag('challenge', challenge)) {
      return 'returned a different event from the AUTH event it was given';
    }
    if (typeof ev.id !== 'string' || typeof ev.sig !== 'string' || !verifyEventSync(ev)) {
      return 'returned an event with an invalid id or signature';
    }
    return null;
  }

  /** Forget the socket's AUTH state; anything waiting on an AUTH answer is told the connection closed. */
  private resetAuth(): void {
    this.authEpoch++;
    this.authChallenge = null;
    this.authRuns.clear();
    this.authHolds = 0;
    const dropped = this.heldFrames;
    this.heldFrames = [];
    for (const item of dropped) item.onDropped?.();
    this.subAuthRetried.clear();
    const waiters = [...this.authOkWaiters.values()];
    this.authOkWaiters.clear();
    for (const settle of waiters) settle({ ok: false, message: 'connection closed' });
  }

  private handleReconnect(): void {
    if (this.disconnectRequested || !this.options.autoReconnect) return;
    if (this.reconnectAttempts >= (this.options.maxReconnectAttempts ?? 5)) return;

    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {
        // Will retry via onclose handler
      });
    }, this.options.reconnectDelay);
  }
}

/**
 * Publish a Signet event to multiple relays.
 *
 * WARNING: Relay URLs are accepted as-is. Callers are responsible for
 * validating that URLs come from trusted sources and do not encode credentials.
 * The RelayClient constructor enforces wss:// for non-localhost connections.
 */
export async function publishToRelays(
  event: NostrEvent,
  relayUrls: string[]
): Promise<Map<string, { ok: boolean; message: string }>> {
  const results = new Map<string, { ok: boolean; message: string }>();

  const promises = relayUrls.map(async (url) => {
    const relay = new RelayClient(url);
    try {
      await relay.connect();
      const result = await relay.publish(event);
      results.set(url, result);
    } catch (err) {
      results.set(url, { ok: false, message: err instanceof Error ? err.message : 'Connection failed' });
    } finally {
      relay.disconnect();
    }
  });

  await Promise.allSettled(promises);
  return results;
}

/**
 * Fetch Signet events from a relay by kind and optional filters.
 *
 * WARNING: Relay URL is accepted as-is. Callers are responsible for
 * validating that URLs come from trusted sources and do not encode credentials.
 */
export async function fetchFromRelay(
  relayUrl: string,
  filters: NostrFilter[]
): Promise<NostrEvent[]> {
  const relay = new RelayClient(relayUrl);
  try {
    await relay.connect();
    return await relay.fetch(filters);
  } finally {
    relay.disconnect();
  }
}
