import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { isPublicKey } from '../src/lib/nostr/keys';
import { nsecEncode } from 'nostr-tools/nip19';
import { bytesToHex } from 'nostr-tools/utils';
import { IDENTITY_PERMISSIONS, PERMISSIONS, PairingAttempt, SignerInputError, connectBunker, isSavedSession, looksLikePrivateKey, startPairing, type SignerDeps } from '../src/lib/nostr/signer';
import { fakeSigner } from './helpers/fakes';

const deps = (over: Partial<SignerDeps> = {}): SignerDeps => ({
  generateSecretKey,
  newPool: () => ({ destroy: () => {} }),
  fromURI: vi.fn(async () => Object.assign(fakeSigner(), { bp: { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: null } })),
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

  it('makes a nostrconnect:// pairing URI asking only for what orders and sharing need, never to sign an order in the open', async () => {
    const p = startPairing({ relays: ['wss://r.invalid'] }, deps());
    expect(p.uri.startsWith('nostrconnect://')).toBe(true);
    const perms = decodeURIComponent(new URL(p.uri).searchParams.get('perms') ?? '');
    expect(perms.split(',')).toEqual(PERMISSIONS);
    expect(PERMISSIONS.filter((x) => x.startsWith('sign_event:'))).toEqual(['sign_event:13', 'sign_event:22242', 'sign_event:1']);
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
      const pool = { destroy: vi.fn() }, closed = vi.fn(async () => {});
      const gate = <T>() => { let ok!: (v: T) => void, no!: (e: Error) => void; const p = new Promise<T>((a, b) => { ok = a; no = b; }); return { p, ok, no }; };
      const scan = gate<void>(), connect = gate<void>(), key = gate<string>();
      const signer = Object.assign(fakeSigner(), { close: closed, bp: { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: null }, connect: () => connect.p, getPublicKey: () => key.p });
      let signal!: AbortSignal, opts!: { skipSwitchRelays: boolean };
      const d = deps({
        newPool: () => pool,
        fromURI: vi.fn(async (_sk, _uri, s, o) => { signal = s; opts = o; s.addEventListener('abort', () => scan.no(new Error('aborted'))); await scan.p; return signer; }),
        fromBunker: vi.fn(() => signer),
      });
      const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
      return { d, pool, closed, signer, scan, connect, key, tick, signal: () => signal, opts: () => opts };
    }
    const link = 'bunker://' + 'b'.repeat(64) + '?relay=wss://r.invalid';
    const shut = (h: ReturnType<typeof phone>) => [h.closed.mock.calls.length > 0, h.pool.destroy.mock.calls.length > 0];

    it('ordering off: asks for the key only, skips switch_relays, and lets everything go once it has it', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: true }, h.d);
      expect(decodeURIComponent(new URL(a.uri).searchParams.get('perms') ?? '').split(',')).toEqual(IDENTITY_PERMISSIONS);
      expect(IDENTITY_PERMISSIONS).toEqual(['get_public_key']);
      await h.tick();
      expect(h.opts().skipSwitchRelays).toBe(true);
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
      expect(h.pool.destroy).toHaveBeenCalledOnce();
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
        expect(h.pool.destroy).toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it('ordering on: the signer is kept once taken, and letting the attempt go then closes nothing', async () => {
      const h = phone(), a = PairingAttempt.qr({ relays: ['wss://r.invalid'], identityOnly: false }, h.d);
      expect(decodeURIComponent(new URL(a.uri).searchParams.get('perms') ?? '').split(',')).toEqual(PERMISSIONS);
      h.scan.ok(); await h.tick(); h.key.ok(h.signer.pubkey);
      await a.result;
      expect(a.keep()).toBe(h.signer);
      await a.release();
      expect(shut(h)).toEqual([false, false]);
    });
  });
});
