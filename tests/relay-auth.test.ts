import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { RelayClient, type RelayAuthSigner } from '../src/relay.js';
import { generateKeyPair, signEvent, verifyEvent } from '../src/crypto.js';
import type { NostrEvent, UnsignedEvent } from '../src/types.js';

// --- A fake relay that demands AUTH, behind a mock WebSocket ---

const RELAY_URL = 'wss://relay.example.com/auth';

type Frame = unknown[];

interface RelayBehaviour {
  /** Send the challenge as soon as the socket opens (otherwise only on the first frame) */
  challengeOnOpen: boolean;
  /** Refuse EVENT and REQ until some key has authenticated */
  requireAuth: boolean;
  /** Refuse every AUTH */
  refuseAuth: boolean;
  /** Keep refusing EVENT with auth-required even after AUTH */
  alwaysAuthRequired: boolean;
  /** Answer frames on their own (otherwise the test answers) */
  autoAnswer: boolean;
}

class MockSocket {
  static instances: MockSocket[] = [];
  static behaviour: RelayBehaviour;

  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  frames: Frame[] = [];
  challenge = `challenge-${MockSocket.instances.length + 1}`;
  challengeSent = false;
  authed = new Set<string>();
  behaviour: RelayBehaviour = { ...MockSocket.behaviour };

  constructor(public url: string) {
    MockSocket.instances.push(this);
  }

  open() {
    this.onopen?.();
    if (this.behaviour.challengeOnOpen) this.sendChallenge();
  }

  sendChallenge(value = this.challenge) {
    this.challenge = value;
    this.challengeSent = true;
    this.reply(['AUTH', value]);
  }

  reply(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  close() {
    // Tests decide when onclose fires
  }

  send(data: string) {
    const frame = JSON.parse(data) as Frame;
    this.frames.push(frame);
    if (!this.behaviour.autoAnswer) return;
    // Answer on a later task, as a network would
    setTimeout(() => this.answer(frame), 0);
  }

  async answer(frame: Frame) {
    const b = this.behaviour;
    if (!this.challengeSent) this.sendChallenge();
    if (frame[0] === 'AUTH') {
      const ev = frame[1] as NostrEvent;
      const tag = (name: string) => ev.tags.find((t) => t[0] === name)?.[1];
      const fits = ev.kind === 22242 && tag('challenge') === this.challenge && tag('relay') === this.url
        && (await verifyEvent(ev));
      if (fits && !b.refuseAuth) {
        this.authed.add(ev.pubkey);
        this.reply(['OK', ev.id, true, '']);
      } else {
        this.reply(['OK', ev.id, false, 'auth-required: that AUTH does not match']);
      }
    } else if (frame[0] === 'EVENT') {
      const ev = frame[1] as NostrEvent;
      const refused = b.alwaysAuthRequired || (b.requireAuth && !this.authed.has(ev.pubkey));
      this.reply(['OK', ev.id, !refused, refused ? 'auth-required: sign in to this relay first' : '']);
    } else if (frame[0] === 'REQ') {
      const sub = frame[1] as string;
      if (b.alwaysAuthRequired || (b.requireAuth && this.authed.size === 0)) {
        this.reply(['CLOSED', sub, 'auth-required: sign in to this relay first']);
      } else {
        this.reply(['EOSE', sub]);
      }
    }
  }

  kinds(kind: string): Frame[] {
    return this.frames.filter((f) => f[0] === kind);
  }
}

vi.stubGlobal('WebSocket', MockSocket);

afterAll(() => {
  vi.unstubAllGlobals();
});

function lastSocket(): MockSocket {
  return MockSocket.instances[MockSocket.instances.length - 1];
}

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

async function connected(client: RelayClient): Promise<MockSocket> {
  const p = client.connect();
  const ws = lastSocket();
  ws.open();
  await p;
  return ws;
}

/** A signer that keeps its key to itself, as a hardware signer does */
function keySigner(privateKey: string, pubkey: string) {
  const calls: UnsignedEvent[] = [];
  const signer: RelayAuthSigner = {
    pubkey,
    signEvent: async (event) => {
      calls.push(event);
      return signEvent(event, privateKey);
    },
  };
  return { signer, calls };
}

async function signedNote(privateKey: string, pubkey: string, content = 'hello'): Promise<NostrEvent> {
  return signEvent({ kind: 24133, pubkey, created_at: Math.floor(Date.now() / 1000), tags: [], content }, privateKey);
}

const keys = generateKeyPair();

describe('RelayClient AUTH through a signer', () => {
  beforeEach(() => {
    MockSocket.instances = [];
    MockSocket.behaviour = {
      challengeOnOpen: true,
      requireAuth: true,
      refuseAuth: false,
      alwaysAuthRequired: false,
      autoAnswer: true,
    };
  });

  describe('options', () => {
    it('rejects authPrivateKey and authSigner together', () => {
      const { signer } = keySigner(keys.privateKey, keys.publicKey);
      expect(() => new RelayClient(RELAY_URL, { authPrivateKey: keys.privateKey, authSigner: signer }))
        .toThrow('not both');
    });

    it('rejects a signer without a 64-character hex pubkey', () => {
      const bad = { pubkey: 'abc', signEvent: async (e: UnsignedEvent) => e as NostrEvent };
      expect(() => new RelayClient(RELAY_URL, { authSigner: bad })).toThrow('64-character hex pubkey');
    });
  });

  describe('ordering', () => {
    it('answers a challenge that arrives first, and sends the EVENT only after the relay accepts the AUTH', async () => {
      MockSocket.behaviour.autoAnswer = false;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const publishing = client.publish(note);
      await until(() => ws.kinds('AUTH').length === 1, 'AUTH sent');
      await settle();
      expect(ws.frames.map((f) => f[0])).toEqual(['AUTH']); // the EVENT waits for the relay's answer
      ws.reply(['OK', (ws.frames[0][1] as NostrEvent).id, true, '']);
      await until(() => ws.kinds('EVENT').length === 1, 'EVENT sent');
      ws.reply(['OK', note.id, true, '']);

      expect(await publishing).toEqual({ ok: true, message: '' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        kind: 22242,
        pubkey: keys.publicKey,
        content: '',
        tags: [['relay', RELAY_URL], ['challenge', ws.challenge]],
      });
      // AUTH went out first; the EVENT once, after it
      expect(ws.frames.map((f) => f[0])).toEqual(['AUTH', 'EVENT']);
      client.disconnect();
    });

    it('holds REQ and CLOSE behind an AUTH in flight, in order', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const signer: RelayAuthSigner = {
        pubkey: keys.publicKey,
        signEvent: async (event) => { await gate; return signEvent(event, keys.privateKey); },
      };
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);

      const subId = client.subscribe([{ kinds: [24133] }], () => {});
      client.closeSubscription(subId);
      expect(ws.frames).toEqual([]); // nothing goes out while the AUTH is being signed

      release();
      await until(() => ws.frames.length === 3, 'AUTH, REQ and CLOSE sent');
      expect(ws.frames.map((f) => f[0])).toEqual(['AUTH', 'REQ', 'CLOSE']);
      client.disconnect();
    });

    it('starts the publish timer only when a held EVENT goes out, so a slow signer does not time it out', async () => {
      vi.useFakeTimers();
      try {
        MockSocket.behaviour.autoAnswer = false;
        const signer: RelayAuthSigner = {
          pubkey: keys.publicKey,
          signEvent: (event) => new Promise<NostrEvent>((resolve) => {
            setTimeout(() => resolve(signEvent(event, keys.privateKey)), 12_000);
          }),
        };
        const client = new RelayClient(RELAY_URL, { authSigner: signer, authTimeout: 45_000, autoReconnect: false });
        const ws = await connected(client);
        const note = await signedNote(keys.privateKey, keys.publicKey);

        let settled: { ok: boolean; message: string } | null = null;
        void client.publish(note).then((r) => { settled = r; });
        await vi.advanceTimersByTimeAsync(11_000);
        expect(settled).toBeNull(); // past the 10 s publish bound, still waiting on the signer
        expect(ws.frames).toEqual([]);

        await vi.advanceTimersByTimeAsync(1_500);
        expect(ws.frames.map((f) => f[0])).toEqual(['AUTH']);
        ws.reply(['OK', (ws.frames[0][1] as NostrEvent).id, true, '']);
        await vi.advanceTimersByTimeAsync(0);
        expect(ws.frames.map((f) => f[0])).toEqual(['AUTH', 'EVENT']);

        await vi.advanceTimersByTimeAsync(9_000);
        ws.reply(['OK', note.id, true, '']);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toEqual({ ok: true, message: '' });
        expect(ws.kinds('EVENT')).toHaveLength(1);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('settles a held EVENT whose socket closes, and never sends it later', async () => {
      MockSocket.behaviour.autoAnswer = false;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const signer: RelayAuthSigner = {
        pubkey: keys.publicKey,
        signEvent: async (event) => { await gate; return signEvent(event, keys.privateKey); },
      };
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const publishing = client.publish(note);
      ws.onclose?.();
      expect(await publishing).toEqual({ ok: false, message: 'Connection closed before the event was sent' });

      release();
      await settle();
      expect(ws.frames).toEqual([]);
      client.disconnect();
    });

    it('sends at once when the relay never challenges (no change without a challenge)', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      MockSocket.behaviour.requireAuth = false;
      MockSocket.behaviour.autoAnswer = false;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const publishing = client.publish(note);
      expect(ws.frames.map((f) => f[0])).toEqual(['EVENT']);
      ws.reply(['OK', note.id, true, '']);
      expect(await publishing).toEqual({ ok: true, message: '' });
      expect(calls).toHaveLength(0);
      client.disconnect();
    });
  });

  describe('retry once after auth-required', () => {
    it('answers the challenge and sends an EVENT that went out before it once more', async () => {
      MockSocket.behaviour.challengeOnOpen = false; // the EVENT beats the challenge
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result).toEqual({ ok: true, message: '' });
      expect(calls).toHaveLength(1);
      expect(ws.frames.map((f) => f[0])).toEqual(['EVENT', 'AUTH', 'EVENT']);
      expect((ws.frames[2][1] as NostrEvent).id).toBe(note.id);
      client.disconnect();
    });

    it('waits for the AUTH already being signed when the refusal arrives meanwhile, and signs once', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      MockSocket.behaviour.autoAnswer = false;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let signCalls = 0;
      const signer: RelayAuthSigner = {
        pubkey: keys.publicKey,
        signEvent: async (event) => { signCalls++; await gate; return signEvent(event, keys.privateKey); },
      };
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const publishing = client.publish(note);
      expect(ws.frames.map((f) => f[0])).toEqual(['EVENT']);
      ws.sendChallenge(); // the client starts signing
      ws.reply(['OK', note.id, false, 'auth-required: sign in to this relay first']); // refusal while signing
      await settle();
      expect(signCalls).toBe(1);
      expect(ws.frames.map((f) => f[0])).toEqual(['EVENT']);

      release();
      await until(() => ws.kinds('AUTH').length === 1, 'AUTH sent');
      const auth = ws.kinds('AUTH')[0][1] as NostrEvent;
      ws.reply(['OK', auth.id, true, '']);
      await until(() => ws.kinds('EVENT').length === 2, 'EVENT sent again');
      ws.reply(['OK', note.id, true, '']);

      expect(await publishing).toEqual({ ok: true, message: '' });
      expect(signCalls).toBe(1);
      client.disconnect();
    });

    it('sends a REQ closed with auth-required once more after AUTH, and fetch completes', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);

      const events = await client.fetch([{ kinds: [24133], '#p': [keys.publicKey] }], 2000);

      expect(events).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(ws.frames.map((f) => f[0])).toEqual(['REQ', 'AUTH', 'REQ', 'CLOSE']);
      expect(ws.frames[0][1]).toBe(ws.frames[2][1]);
      client.disconnect();
    });

    it('never retries an EVENT more than once', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      MockSocket.behaviour.alwaysAuthRequired = true;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result).toEqual({ ok: false, message: 'auth-required: sign in to this relay first' });
      expect(ws.kinds('EVENT')).toHaveLength(2);
      expect(calls).toHaveLength(1);
      client.disconnect();
    });

    it('never sends a REQ more than twice on one connection', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      MockSocket.behaviour.alwaysAuthRequired = true;
      const { signer } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);

      client.subscribe([{ kinds: [24133] }], () => {});
      await until(() => ws.kinds('REQ').length === 2, 'REQ sent again');
      await settle();

      expect(ws.kinds('REQ')).toHaveLength(2);
      expect(ws.kinds('AUTH')).toHaveLength(1);
      client.disconnect();
    });

    it('passes an auth-required refusal straight through without an AUTH option (unchanged)', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      const client = new RelayClient(RELAY_URL, { autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result).toEqual({ ok: false, message: 'auth-required: sign in to this relay first' });
      expect(ws.frames.map((f) => f[0])).toEqual(['EVENT']);
      client.disconnect();
    });
  });

  describe('a bad signer fails cleanly', () => {
    it('reports a signer that throws, and sends no AUTH', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      const failures: string[] = [];
      const signer: RelayAuthSigner = {
        pubkey: keys.publicKey,
        signEvent: async () => { throw new Error('the signer is locked'); },
      };
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false, onAuthFailed: (r) => failures.push(r) });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result).toEqual({
        ok: false,
        message: 'auth-required: sign in to this relay first (AUTH failed: signer failed: the signer is locked)',
      });
      expect(ws.kinds('AUTH')).toHaveLength(0);
      expect(ws.kinds('EVENT')).toHaveLength(1);
      expect(failures).toEqual(['signer failed: the signer is locked']);
      client.disconnect();
    });

    it.each([
      ['a different pubkey', 'returned an event for a different pubkey', async (e: UnsignedEvent) => {
        const other = generateKeyPair();
        return signEvent({ ...e, pubkey: other.publicKey }, other.privateKey);
      }],
      ['another challenge', 'returned a different event from the AUTH event it was given', async (e: UnsignedEvent) =>
        signEvent({ ...e, tags: [['relay', RELAY_URL], ['challenge', 'not-the-challenge']] }, keys.privateKey)],
      ['another relay', 'returned a different event from the AUTH event it was given', async (e: UnsignedEvent) =>
        signEvent({ ...e, tags: [['relay', 'wss://elsewhere.example.com'], ['challenge', e.tags[1][1]]] }, keys.privateKey)],
      ['a bad signature', 'returned an event with an invalid id or signature', async (e: UnsignedEvent) => {
        const ev = await signEvent(e, keys.privateKey);
        return { ...ev, sig: '0'.repeat(128) };
      }],
    ])('refuses an event signed for %s', async (_label, reason, sign) => {
      MockSocket.behaviour.challengeOnOpen = false;
      const failures: string[] = [];
      const client = new RelayClient(RELAY_URL, {
        authSigner: { pubkey: keys.publicKey, signEvent: sign },
        autoReconnect: false,
        onAuthFailed: (r) => failures.push(r),
      });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result.ok).toBe(false);
      expect(result.message).toBe(`auth-required: sign in to this relay first (AUTH failed: signer ${reason})`);
      expect(ws.kinds('AUTH')).toHaveLength(0);
      expect(failures).toEqual([`signer ${reason}`]);
      client.disconnect();
    });

    it('gives up on a signer that never answers, then releases held frames', async () => {
      const failures: string[] = [];
      const signer: RelayAuthSigner = { pubkey: keys.publicKey, signEvent: () => new Promise<NostrEvent>(() => {}) };
      const client = new RelayClient(RELAY_URL, {
        authSigner: signer, authTimeout: 30, autoReconnect: false, onAuthFailed: (r) => failures.push(r),
      });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      // Held behind the AUTH, released when it timed out, refused, and not retried
      // with the same failed AUTH
      expect(result).toEqual({
        ok: false,
        message: 'auth-required: sign in to this relay first (AUTH failed: timed out after 30ms)',
      });
      expect(ws.kinds('AUTH')).toHaveLength(0);
      expect(ws.kinds('EVENT')).toHaveLength(1);
      expect(failures).toEqual(['timed out after 30ms']);
      client.disconnect();
    });

    it('reports a relay that refuses the AUTH', async () => {
      MockSocket.behaviour.refuseAuth = true;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const failures: string[] = [];
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false, onAuthFailed: (r) => failures.push(r) });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result).toEqual({
        ok: false,
        message: 'auth-required: sign in to this relay first (AUTH failed: relay refused it: auth-required: that AUTH does not match)',
      });
      expect(calls).toHaveLength(1);
      expect(ws.kinds('EVENT')).toHaveLength(1);
      client.disconnect();
    });
  });

  describe('bounds', () => {
    it('answers at most four distinct challenges on one connection', async () => {
      MockSocket.behaviour.autoAnswer = false;
      MockSocket.behaviour.challengeOnOpen = false;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);

      for (let i = 0; i < 8; i++) {
        ws.sendChallenge(`again-${i}`);
        await settle(2);
        const sent = ws.kinds('AUTH');
        if (sent.length) ws.reply(['OK', (sent[sent.length - 1][1] as NostrEvent).id, true, '']);
        await settle(2);
      }

      expect(calls).toHaveLength(4);
      client.disconnect();
    });

    it('answers the same challenge once', async () => {
      MockSocket.behaviour.autoAnswer = false;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const ws = await connected(client);
      ws.sendChallenge(ws.challenge);
      ws.sendChallenge(ws.challenge);
      await settle();
      expect(calls).toHaveLength(1);
      client.disconnect();
    });

    it('ignores a challenge from a socket the client has replaced', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      MockSocket.behaviour.autoAnswer = false;
      const { signer, calls } = keySigner(keys.privateKey, keys.publicKey);
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const first = await connected(client);
      first.onclose?.();
      const second = await connected(client);

      first.sendChallenge('stale-challenge');
      await settle();

      expect(calls).toHaveLength(0);
      expect(first.kinds('AUTH')).toHaveLength(0);
      expect(second.kinds('AUTH')).toHaveLength(0);
      client.disconnect();
    });

    it('drops an AUTH signed for a socket that closed meanwhile', async () => {
      MockSocket.behaviour.autoAnswer = false;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const signer: RelayAuthSigner = {
        pubkey: keys.publicKey,
        signEvent: async (event) => { await gate; return signEvent(event, keys.privateKey); },
      };
      const client = new RelayClient(RELAY_URL, { authSigner: signer, autoReconnect: false });
      const first = await connected(client); // challenges on open; signing waits on the gate
      first.onclose?.();
      MockSocket.behaviour.challengeOnOpen = false;
      const second = await connected(client);

      release();
      await settle();

      expect(first.kinds('AUTH')).toHaveLength(0);
      expect(second.kinds('AUTH')).toHaveLength(0);
      client.disconnect();
    });
  });

  describe('authPrivateKey', () => {
    it('still answers the challenge, now holding the EVENT until the relay accepts it', async () => {
      MockSocket.behaviour.autoAnswer = false;
      const client = new RelayClient(RELAY_URL, { authPrivateKey: keys.privateKey, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const publishing = client.publish(note);
      await until(() => ws.kinds('AUTH').length === 1, 'AUTH sent');
      await settle();
      expect(ws.frames.map((f) => f[0])).toEqual(['AUTH']);
      ws.reply(['OK', (ws.frames[0][1] as NostrEvent).id, true, '']);
      await until(() => ws.kinds('EVENT').length === 1, 'EVENT sent');
      ws.reply(['OK', note.id, true, '']);

      expect(await publishing).toEqual({ ok: true, message: '' });
      const auth = ws.frames[0][1] as NostrEvent;
      expect(auth.pubkey).toBe(keys.publicKey);
      expect(await verifyEvent(auth)).toBe(true);
      client.disconnect();
    });

    it('retries an EVENT refused before the challenge arrived', async () => {
      MockSocket.behaviour.challengeOnOpen = false;
      const client = new RelayClient(RELAY_URL, { authPrivateKey: keys.privateKey, autoReconnect: false });
      const ws = await connected(client);
      const note = await signedNote(keys.privateKey, keys.publicKey);

      const result = await client.publish(note);

      expect(result).toEqual({ ok: true, message: '' });
      expect(ws.frames.map((f) => f[0])).toEqual(['EVENT', 'AUTH', 'EVENT']);
      client.disconnect();
    });
  });
});
