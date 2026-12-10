import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { isPublicKey } from '../src/lib/nostr/keys';
import { nsecEncode } from 'nostr-tools/nip19';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';
import { BoundSigner, defaultSignerDeps, IDENTITY_PERMISSIONS, PERMISSIONS, PairingAttempt, SWITCH_WAIT_MS, SignerInputError, cleanSession, isSavedSession, looksLikePrivateKey, needsCleaning, resumeSession, sameRelays, type SignerDeps } from '../src/lib/nostr/signer';
import { parseRelays } from '../src/lib/nostr/relays';
import { inboxRelays } from '../src/lib/nostr/inbox';
import { readConfig } from '../src/lib/config';

/** A relay served at a path with a trailing slash, with a query: to be handed on exactly as written. */
const TENANT = 'wss://relay.example/inbox/?tenant=shop';

/** Developer pairing, signer kept: what the ordering-on dialog does. (There is no helper for this in the app, so nothing can reach it without saying which sign-in it is.) */
const connectBunker = async (input: string, d: SignerDeps) => { const a = PairingAttempt.bunker(input, false, d); const { saved } = await a.result; return { signer: a.keep(), saved }; };
const startPairing = (options: { relays: string[] }, d: SignerDeps) => { const a = PairingAttempt.qr({ ...options, identityOnly: false }, d); return { uri: a.uri, session: a.result.then(({ saved }) => ({ signer: a.keep(), saved })), cancel: () => a.cancel() }; };
import { discoverSigner } from '../src/lib/nostr/discover';
import { signAs } from '../src/lib/nostr/giftwrap';
import { BunkerSigner } from 'nostr-tools/nip46';
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import { fakeSigner } from './helpers/fakes';

const deps = (over: Partial<SignerDeps> = {}): SignerDeps => ({
  generateSecretKey,
  newPool: () => ({ destroy: () => {} }),
  discover: vi.fn(async () => 'b'.repeat(64)),
  fromBunker: vi.fn(() => Object.assign(fakeSigner(), { connect: async () => {} })),
  parseBunkerInput: vi.fn(async () => ({ pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: null })),
  ...over,
});

describe('NIP-46 signer', () => {
  it('refuses an nsec, an ncryptsec or a raw hex key in any form', async () => {
    const sk = generateSecretKey();
    for (const bad of [nsecEncode(sk), `nostr:${nsecEncode(sk)}`, bytesToHex(sk), '  NSEC1abc ', 'ncryptsec1qqq']) {
      expect(looksLikePrivateKey(bad)).toBe(true);
      const d = deps();
      await expect(connectBunker(bad, d)).rejects.toThrow(SignerInputError);
      expect(d.parseBunkerInput).not.toHaveBeenCalled();
    }
  });

  it('accepts only bunker:// links', async () => {
    await expect(connectBunker('https://example.com', deps())).rejects.toThrow(/bunker/);
    const { saved } = await connectBunker('bunker://' + 'b'.repeat(64) + '?relay=wss://r.invalid', deps());
    expect(isSavedSession(saved)).toBe(true);
    expect(JSON.stringify(saved)).not.toMatch(/nsec/);
  });

  it('makes a nostrconnect:// pairing URI asking only for what orders need: never to sign an order in the open, nor a public note', async () => {
    const p = startPairing({ relays: ['wss://r.invalid'] }, deps());
    expect(p.uri.startsWith('nostrconnect://')).toBe(true);
    const perms = decodeURIComponent(new URL(p.uri).searchParams.get('perms') ?? '');
    expect(perms.split(',')).toEqual(PERMISSIONS);
    expect(PERMISSIONS.filter((x) => x.startsWith('sign_event:'))).toEqual(['sign_event:13', 'sign_event:22242']);
    expect(PERMISSIONS).toEqual(expect.arrayContaining(['nip44_encrypt', 'nip44_decrypt'])); // gift wraps and saved addresses
    const { saved } = await p.session;
    expect(isSavedSession(saved)).toBe(true);
    p.cancel();
  });

  it('needs signer relays', () => {
    expect(() => startPairing({ relays: [] }, deps())).toThrow(SignerInputError);
  });

  it('believes only a key that is a point on the curve', () => {
    expect(isPublicKey(getPublicKey(generateSecretKey()))).toBe(true);
    for (const bad of ['f'.repeat(64), '0'.repeat(64), 'zz', 'F'.repeat(64), getPublicKey(generateSecretKey()).toUpperCase(), 'a'.repeat(63), 5]) expect(isPublicKey(bad), String(bad)).toBe(false);
  });

  describe('a pairing attempt owns everything it opens', () => {
    /** Each stage answers only when told: the scan, the connect, the key. */
    function phone() {
      // Every pool the attempt opens: the QR's listening one, then the signer's own.
      const pools: { destroy: ReturnType<typeof vi.fn> }[] = [], closed = vi.fn(async () => {});
      const gate = <T>() => { let ok!: (v: T) => void, no!: (e: Error) => void; const p = new Promise<T>((a, b) => { ok = a; no = b; }); return { p, ok, no }; };
      const scan = gate<void>(), connect = gate<void>(), key = gate<string>();
      const signer = Object.assign(fakeSigner(), { close: closed, connect: () => connect.p, getPublicKey: () => key.p });
      let signal!: AbortSignal;
      const d = deps({
        newPool: () => { const p = { destroy: vi.fn() }; pools.push(p); return p; },
        discover: vi.fn(async (_sk, _secret, _relays, s) => { signal = s; s.addEventListener('abort', () => scan.no(new Error('aborted'))); await scan.p; return 'b'.repeat(64); }),
        fromBunker: vi.fn(() => signer),
      });
      const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
      return { d, pools, closed, signer, scan, connect, key, tick, signal: () => signal };
    }
    const link = 'bunker://' + 'b'.repeat(64) + '?relay=wss://r.invalid';
    /** The signer closed, and every pool it opened destroyed. */
    const shut = (h: ReturnType<typeof phone>) => [h.closed.mock.calls.length > 0, h.pools.length > 0 && h.pools.every((p) => p.destroy.mock.calls.length > 0)];

    it('ordering off: asks for the key only, and lets everything go once it has it', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: true }, h.d);
      expect(decodeURIComponent(new URL(a.uri).searchParams.get('perms') ?? '').split(',')).toEqual(IDENTITY_PERMISSIONS);
      expect(IDENTITY_PERMISSIONS).toEqual(['get_public_key']);
      await h.tick();
      h.scan.ok(); await h.tick(); h.key.ok(h.signer.pubkey);
      expect((await a.result).pubkey).toBe(h.signer.pubkey);
      expect(shut(h)).toEqual([true, true]);
      expect(h.signer.calls).toEqual([]); // nothing signed, encrypted or decrypted
    });

    it('Cancel before the scan closes its subscriptions (its own pool) at once', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: true }, h.d);
      await h.tick();
      a.cancel();
      expect(h.signal().aborted).toBe(true);
      expect(h.pools.map((p) => p.destroy.mock.calls.length)).toEqual([1]);
      await expect(a.result).rejects.toThrow();
    });

    it('Cancel with the key still to come: the late key doesn’t count, and the signer is closed', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: true }, h.d);
      h.scan.ok(); await h.tick();
      a.cancel();
      h.key.ok(h.signer.pubkey);
      await expect(a.result).rejects.toThrow(/Cancelled/);
      expect(shut(h)).toEqual([true, true]);
    });

    it('a bunker link whose connect, or whose key request, is refused closes its socket', async () => {
      for (const refuse of ['connect', 'key'] as const) {
        const h = phone(), a = PairingAttempt.bunker(link, true, h.d);
        if (refuse === 'connect') h.connect.no(new Error('refused'));
        else { h.connect.ok(); await h.tick(); h.key.no(new Error('refused')); }
        await expect(a.result, refuse).rejects.toThrow('refused');
        expect(shut(h), refuse).toEqual([true, true]);
      }
    });

    it('refuses a key that isn’t one, and lets go', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: true }, h.d);
      h.scan.ok(); await h.tick(); h.key.ok('not-a-key');
      await expect(a.result).rejects.toThrow('That signer sent an invalid key.');
      expect(shut(h)).toEqual([true, true]);
    });

    it('times out as no answer, not as a cancel, and closes everything', async () => {
      vi.useFakeTimers();
      try {
        const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: true, timeoutMs: 1000 }, h.d);
        await h.tick(); await vi.advanceTimersByTimeAsync(1001);
        await expect(a.result).rejects.toThrow();
        expect(a.cancelled).toBe(false);
        expect(h.pools[0]!.destroy).toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it('ordering on: the signer is kept once taken, and letting the attempt go then closes nothing', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: false }, h.d);
      expect(decodeURIComponent(new URL(a.uri).searchParams.get('perms') ?? '').split(',')).toEqual(PERMISSIONS);
      h.scan.ok(); await h.tick(); h.key.ok(h.signer.pubkey);
      const { saved } = await a.result;
      const kept = a.keep();
      await a.release();
      // The listening pool went as soon as the phone answered; the signer and its own pool are the app's now.
      expect([h.pools.map((p) => p.destroy.mock.calls.length), h.closed.mock.calls.length]).toEqual([[1, 0], 0]);
      // Pinned to the phone that answered, from the start, with no pairing secret anywhere.
      expect(h.d.fromBunker).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: null }, h.pools[1]);
      expect(saved).toEqual({ clientSecret: expect.stringMatching(/^[0-9a-f]{64}$/), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'] }, userPubkey: h.signer.pubkey });
      // One way to let it go: the signer closed and its pool destroyed.
      await kept.close!();
      expect([h.closed.mock.calls.length, h.pools[1]!.destroy.mock.calls.length]).toEqual([1, 1]);
    });
  });
});

describe('pairing by QR: one answer, and only the first, counts', () => {
  const client = generateSecretKey(), me = getPublicKey(client), secret = 'a1b2c3d4e5f60718';
  /** A phone's answer to the QR: its secret, sealed to this client, signed by `sk`. */
  const answer = (sk: Uint8Array, result = secret, to = me) => finalizeEvent({ kind: 24133, created_at: 100, tags: [['p', to]], content: encrypt(JSON.stringify({ id: 'x', result }), getConversationKey(sk, me)) }, sk);
  const listening = () => {
    let params!: { onevent(ev: NostrEvent): void; onclose?(r: string[]): void };
    const close = vi.fn(), destroy = vi.fn();
    const subscribe = vi.fn((_r: string[], _f: unknown, p: typeof params) => { params = p; return { close }; });
    return { pool: { subscribe, destroy }, close, destroy, deliver: (ev: NostrEvent) => params.onevent(ev) };
  };

  it('takes the first valid answer; a second, also valid, arriving before the listening has closed, changes nothing', async () => {
    const l = listening(), first = generateSecretKey(), second = generateSecretKey();
    const found = discoverSigner(client, secret, ['wss://r.invalid'], new AbortController().signal, l.pool);
    expect(l.pool.subscribe).toHaveBeenCalledExactlyOnceWith(['wss://r.invalid'], { kinds: [24133], '#p': [me], limit: 0 }, expect.anything());
    // Not counted: the wrong secret, a broken signature, someone else's answer.
    l.deliver(answer(generateSecretKey(), 'not-the-secret'));
    l.deliver({ ...answer(generateSecretKey()), content: answer(generateSecretKey()).content });
    l.deliver(answer(generateSecretKey(), secret, getPublicKey(generateSecretKey())));
    expect(l.close).not.toHaveBeenCalled();
    l.deliver(answer(first));
    l.deliver(answer(second)); // in the same moment, before anything has awaited
    expect(await found).toBe(getPublicKey(first));
    expect(l.close).toHaveBeenCalledOnce();
  });

  it('the attempt then talks only to that phone, pinned to its key, on a pool of its own; the listening pool is gone', async () => {
    const l = listening(), first = generateSecretKey(), second = generateSecretKey(), phone = fakeSigner();
    const pools: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const d = deps({
      generateSecretKey: vi.fn().mockReturnValueOnce(client).mockReturnValueOnce(hexToBytes(secret.padEnd(64, '0'))),
      newPool: () => { const p = pools.length ? { destroy: vi.fn() } : l.pool; pools.push(p); return p; },
      discover: (sk, s, relays, signal, pool) => discoverSigner(sk, s, relays, signal, pool as never),
      fromBunker: vi.fn(() => Object.assign(phone, { connect: async () => {} })),
    });
    const a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: false }, d);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    l.deliver(answer(first));
    l.deliver(answer(second));
    const { saved } = await a.result;
    expect(d.fromBunker).toHaveBeenCalledExactlyOnceWith(client, { pubkey: getPublicKey(first), relays: ['wss://r.invalid'], secret: null }, pools[1]);
    expect([l.destroy.mock.calls.length, saved.bunker]).toEqual([1, { pubkey: getPublicKey(first), relays: ['wss://r.invalid'] }]);
  });
});

describe('a kept signer is bound to its account', () => {
  const saved = (user: string) => ({ clientSecret: 'ab'.repeat(32), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'] }, userPubkey: user });
  const note = { kind: 1, created_at: 1, content: 'A mug', tags: [] };

  it('resumed from storage, asks the phone which account it signs for before the first signature, and signs nothing for another', async () => {
    const mine = generateSecretKey(), phone = fakeSigner(mine), pool = { destroy: vi.fn() };
    const d = deps({ newPool: () => pool, fromBunker: vi.fn(() => Object.assign(phone, { connect: async () => {} })) });
    const resumed = resumeSession(saved(phone.pubkey), d);
    expect(d.fromBunker).toHaveBeenCalledWith(expect.any(Uint8Array), { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: null }, pool);
    expect((await resumed.signEvent(note)).pubkey).toBe(phone.pubkey);
    await resumed.signEvent(note);
    expect(phone.calls).toEqual(['getPublicKey', 'sign:1', 'sign:1']); // asked once, first
    // The phone now signs for someone else: nothing is signed, encrypted or decrypted.
    const other = fakeSigner(), elsewhere = resumeSession(saved(phone.pubkey), deps({ fromBunker: () => Object.assign(other, { connect: async () => {} }) }));
    await expect(elsewhere.signEvent(note)).rejects.toThrow(/another account/);
    await expect(elsewhere.nip44Encrypt(other.pubkey, 'x')).rejects.toThrow(/another account/);
    expect(other.calls.filter((c) => c !== 'getPublicKey')).toEqual([]);
  });

  it('refuses a signature by another author, or of a changed event, even when it checks out on its own', async () => {
    const mine = generateSecretKey(), user = getPublicKey(mine);
    for (const sign of [(t: EventTemplate) => finalizeEvent(t, generateSecretKey()), (t: EventTemplate) => finalizeEvent({ ...t, content: 'Buy this instead' }, mine), (t: EventTemplate) => finalizeEvent({ ...t, tags: [['t', 'x']] }, mine)]) {
      const bound = new BoundSigner({ ...fakeSigner(mine), signEvent: async (t) => sign(t) }, user, { destroy: () => {} }, false);
      await expect(bound.signEvent(note)).rejects.toThrow(/other than what it was asked to sign/);
    }
    expect((await new BoundSigner(fakeSigner(mine), user, { destroy: () => {} }, false).signEvent(note)).pubkey).toBe(user);
  });

  it('keeps only the client key, the phone’s key and relays, and the account; never a pairing secret, also from an older record', () => {
    const legacy = { ...saved('c'.repeat(64)), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: 'a1b2c3d4e5f60718' }, extra: 1 };
    expect(isSavedSession(legacy)).toBe(true);
    expect(needsCleaning(legacy)).toBe(true);
    expect(cleanSession(legacy)).toEqual(saved('c'.repeat(64)));
    expect(needsCleaning(cleanSession(legacy))).toBe(false);
    expect(needsCleaning({ ...saved('c'.repeat(64)), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null } as never })).toBe(false);
  });
});

describe('what pairing asks for, and where the phone is found afterwards', () => {
  const link = 'bunker://' + 'b'.repeat(64) + '?relay=wss://r.invalid';
  const phoneWith = (over: object = {}) => Object.assign(fakeSigner(), { connect: vi.fn(async (_perms: string[]) => {}), ...over });

  it('a pasted bunker link asks for exactly this build’s permissions: the key only, or what orders need', async () => {
    for (const identityOnly of [true, false]) {
      const phone = phoneWith(), a = PairingAttempt.bunker(link, identityOnly, deps({ fromBunker: () => phone }));
      await a.result;
      expect(phone.connect).toHaveBeenCalledExactlyOnceWith(identityOnly ? IDENTITY_PERMISSIONS : PERMISSIONS);
    }
  });

  it('nostr-tools’ connect is replaced by one that sends the permission list as NIP-46 says', async () => {
    const send = vi.spyOn(BunkerSigner.prototype, 'sendRequest').mockResolvedValue('ack');
    try {
      const pool = { subscribe: () => ({ close() {} }), destroy() {} }, remote = getPublicKey(generateSecretKey());
      const s = defaultSignerDeps.fromBunker(generateSecretKey(), { pubkey: remote, relays: ['wss://r.invalid'], secret: 'pairing-secret' }, pool);
      await s.connect(['get_public_key']);
      expect(send).toHaveBeenCalledExactlyOnceWith('connect', [remote, 'pairing-secret', 'get_public_key']);
    } finally { send.mockRestore(); }
  });

  /** A phone that answers switch_relays with `answer` after `ms`; every link made to it is noted, with its relays. */
  const handoff = (answer: unknown, ms = 0) => {
    const links: { relays: string[]; closed: ReturnType<typeof vi.fn>; pool: unknown }[] = [];
    const send = vi.fn((method: string) => (method === 'switch_relays' ? new Promise<string>((r) => setTimeout(() => r(JSON.stringify(answer)), ms)) : Promise.reject(new Error(method))));
    const d = deps({
      newPool: () => ({ destroy: vi.fn() }),
      fromBunker: vi.fn((_sk, bp, pool) => { const closed = vi.fn(async () => {}); links.push({ relays: [...bp.relays], closed, pool }); return Object.assign(fakeSigner(), { connect: async () => {}, sendRequest: send, close: closed }); }),
    });
    return { d, links, send };
  };
  const QR = ['wss://r.invalid'];
  const settled = async (a: PairingAttempt) => { await vi.advanceTimersByTimeAsync(5000); return (await a.result).saved.bunker.relays; };

  it('ordering on: the phone’s relays, if it names usable ones in time, are the ones the signer uses and the ones saved', async () => {
    vi.useFakeTimers();
    try {
      const nine = Array.from({ length: 9 }, (_, i) => `wss://relay${i}.example`);
      for (const [answer, want] of [
        [nine, nine.slice(0, 8)], // capped at eight, the same eight for both
        [['wss://phone.example'], ['wss://phone.example']],
        [['ws://plain.example', 'wss://user:pass@creds.example', 'wss://phone.example'], ['wss://phone.example']], // plain ws and credentials refused
        [['ws://plain.example', 'wss://user:pass@creds.example', 'not a relay'], QR], // nothing usable: the QR's stay
        [QR, QR], // the same list: nothing changes
        [null, QR],
      ] as const) {
        const h = handoff(answer), a = PairingAttempt.qr({ relays: QR, identityOnly: false }, h.d);
        const saved = await settled(a);
        expect([saved, h.links.at(-1)!.relays], JSON.stringify(answer)).toEqual([want, want]);
        // Moved: the first link is let go, and the phone is talked to on a new one, on exactly the saved list.
        const moved = want !== QR;
        expect([h.links.length, h.links[0]!.closed.mock.calls.length], JSON.stringify(answer)).toEqual(moved ? [2, 1] : [1, 0]);
      }
    } finally { vi.useRealTimers(); }
  });

  it('a relay is read whole: a query keeps its slash, and a comma inside one URL doesn’t make it two', async () => {
    vi.useFakeTimers();
    try {
      const q = handoff(['wss://relay.example/?channel=orders/']), a = PairingAttempt.qr({ relays: QR, identityOnly: false }, q.d);
      expect([await settled(a), q.links.at(-1)!.relays]).toEqual([['wss://relay.example/?channel=orders/'], ['wss://relay.example/?channel=orders/']]);
      // Two QR relays, and the phone names one URL that, joined with commas, reads the same: it is a move.
      const two = ['wss://a.example/path', 'wss://b.example'], one = ['wss://a.example/path,wss://b.example'];
      expect(sameRelays(one, two)).toBe(false);
      expect(sameRelays(['wss://b.example', 'wss://a.example/path'], two)).toBe(true);
      const c = handoff(one), b = PairingAttempt.qr({ relays: two, identityOnly: false }, c.d);
      expect([await settled(b), c.links.map((l) => l.relays)]).toEqual([one, [two, one]]);
      expect(c.links[0]!.closed).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('an answer after the second counts for nothing, then or ever; the key-only sign-in never asks', async () => {
    vi.useFakeTimers();
    try {
      const late = handoff(['wss://phone.example'], 1200), a = PairingAttempt.qr({ relays: QR, identityOnly: false }, late.d);
      expect(await settled(a)).toEqual(QR);
      await vi.advanceTimersByTimeAsync(5000); // the answer has long arrived
      expect(late.links.map((l) => l.relays)).toEqual([QR]); // one link, on the QR's relays, never moved
      const keyOnly = handoff(['wss://phone.example']), b = PairingAttempt.qr({ relays: QR, identityOnly: true }, keyOnly.d);
      expect(await settled(b)).toEqual(QR);
      expect(keyOnly.send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('a signed event goes on with only its seven NIP-01 fields, whatever else the signer put on it', async () => {
    const mine = generateSecretKey(), user = getPublicKey(mine), note = { kind: 1, created_at: 1, content: 'A mug', tags: [] };
    const chatty = { ...fakeSigner(mine), signEvent: async (t: EventTemplate) => ({ ...finalizeEvent(t, mine), client: 'phone app 1.2', relays: ['wss://x.example'] }) };
    const seven = ['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags'];
    expect(Object.keys(await signAs(chatty, note, user)).sort()).toEqual(seven);
    expect(Object.keys(await new BoundSigner(chatty, user, { destroy: () => {} }, false).signEvent(note)).sort()).toEqual(seven);
  });
});

describe('reading a relay list (settings, shop hints, inbox lists, the phone’s answer)', () => {
  it('keeps wss:// only, without credentials, once each, at most as many as asked', () => {
    expect(parseRelays('wss://a.example, ws://plain.example, wss://u:p@creds.example, https://web.example, junk, wss://a.example/')).toEqual(['wss://a.example']);
    expect(parseRelays(Array.from({ length: 9 }, (_, i) => `wss://r${i}.example`)).length).toBe(8);
    expect(parseRelays(['wss://a.example', 'wss://b.example'], 1)).toEqual(['wss://a.example']);
  });

  it('a URL with a query or fragment, even an empty one, is kept exactly; only one with neither loses a trailing slash', () => {
    expect(parseRelays(['wss://relay.example/', 'wss://Relay.Example:443/inbox/', 'wss://relay.example/inbox'])).toEqual(['wss://relay.example', 'wss://relay.example/inbox']);
    for (const kept of [TENANT, 'wss://relay.example/?channel=orders/', 'wss://relay.example/inbox/?a=b/#c/', 'wss://relay.example/inbox/?', 'wss://relay.example/inbox/#', 'wss://relay.example/?']) expect(parseRelays([kept]), kept).toEqual([kept]);
    expect(parseRelays(['wss://relay.example?channel=orders/'])).toEqual(['wss://relay.example/?channel=orders/']); // as a URL is always written
  });

  it('every relay list the TV reads or hands on keeps such a URL exactly: settings, inbox lists, the pairing QR', () => {
    const c = readConfig({ VITE_READ_RELAYS: TENANT, VITE_PROFILE_RELAYS: TENANT, VITE_SIGNER_RELAYS: TENANT, VITE_NOTE_RELAYS: TENANT });
    expect([c.readRelays, c.profileRelays, c.signerRelays, c.noteRelays]).toEqual([[TENANT], [TENANT], [TENANT], [TENANT]]);
    expect(inboxRelays([TENANT, 'wss://relay.example/inbox/?'])).toEqual({ relays: [TENANT, 'wss://relay.example/inbox/?'], unread: [] }); // kind 10050
    for (const identityOnly of [true, false]) {
      const a = PairingAttempt.qr({ relays: c.signerRelays, identityOnly }, deps());
      expect(new URL(a.uri).searchParams.getAll('relay')).toEqual([TENANT]);
      a.cancel();
    }
  });
});
