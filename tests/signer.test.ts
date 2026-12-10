import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey } from 'nostr-tools/pure';
import { nsecEncode } from 'nostr-tools/nip19';
import { bytesToHex } from 'nostr-tools/utils';
import { IDENTITY_PERMISSIONS, PERMISSIONS, SignerInputError, bunkerIdentity, connectBunker, isSavedSession, looksLikePrivateKey, pairIdentity, startPairing, type SignerDeps } from '../src/lib/nostr/signer';
import { fakeSigner } from './helpers/fakes';

const deps = (over: Partial<SignerDeps> = {}): SignerDeps => ({
  generateSecretKey,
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

  it('makes a nostrconnect:// pairing URI asking only for what orders and sharing need', async () => {
    const p = startPairing({ relays: ['wss://r.invalid'] }, deps());
    expect(p.uri.startsWith('nostrconnect://')).toBe(true);
    const perms = decodeURIComponent(new URL(p.uri).searchParams.get('perms') ?? '');
    expect(perms.split(',')).toEqual(PERMISSIONS);
    expect(PERMISSIONS.filter((x) => x.startsWith('sign_event:'))).toEqual(['sign_event:16', 'sign_event:17', 'sign_event:13', 'sign_event:1']);
    expect(PERMISSIONS).toEqual(expect.arrayContaining(['nip44_encrypt', 'nip44_decrypt'])); // gift wraps and saved addresses
    const { saved } = await p.session;
    expect(isSavedSession(saved)).toBe(true);
    p.cancel();
  });

  it('needs signer relays', () => {
    expect(() => startPairing({ relays: [] }, deps())).toThrow(SignerInputError);
  });

  describe('signing in only to say who you are (ordering off)', () => {
    /** A signer that answers getPublicKey when told to, and notes being let go. */
    function held() {
      const signer = fakeSigner(), closed = vi.fn(async () => {}), destroy = vi.fn();
      let answer!: () => void;
      const asked = new Promise<void>((r) => { answer = r; });
      return { signer: Object.assign(signer, { close: closed, pool: { destroy }, bp: { pubkey: 'b'.repeat(64), relays: ['wss://r.invalid'], secret: null }, getPublicKey: async () => { await asked; return signer.pubkey; } }), closed, destroy, answer: () => answer() };
    }

    it('asks for the public key and nothing else, skips switch_relays, then lets the signer go', async () => {
      const h = held(), d = deps({ fromURI: vi.fn(async () => h.signer) });
      const p = pairIdentity({ relays: ['wss://r.invalid'] }, d);
      expect(decodeURIComponent(new URL(p.uri).searchParams.get('perms') ?? '').split(',')).toEqual(IDENTITY_PERMISSIONS);
      expect(IDENTITY_PERMISSIONS).toEqual(['get_public_key']);
      expect((d.fromURI as ReturnType<typeof vi.fn>).mock.calls[0]![3]).toBe(true); // no switch_relays
      h.answer();
      expect(await p.pubkey).toBe(h.signer.pubkey);
      expect([h.closed.mock.calls.length, h.destroy.mock.calls.length]).toEqual([1, 1]);
      expect(h.signer.calls).toEqual([]); // nothing signed, encrypted or decrypted
    });

    it('lets the signer go even when the answer comes after Cancel', async () => {
      const h = held(), d = deps({ fromURI: vi.fn(async () => h.signer) });
      const p = pairIdentity({ relays: ['wss://r.invalid'] }, d);
      await Promise.resolve(); await Promise.resolve();
      p.cancel(); // while getPublicKey is still waiting
      h.answer();
      await p.pubkey; // (the dialog throws this away: see account.test)
      expect(h.closed).toHaveBeenCalledOnce();
      expect(h.destroy).toHaveBeenCalledOnce();
    });

    it('with a bunker:// link, keeps only the key and lets the signer go', async () => {
      const signer = fakeSigner(), closed = vi.fn(async () => {});
      const d = deps({ fromBunker: vi.fn(() => Object.assign(signer, { connect: async () => {}, close: closed })) });
      expect(await bunkerIdentity('bunker://' + 'b'.repeat(64) + '?relay=wss://r.invalid', d)).toBe(signer.pubkey);
      expect(closed).toHaveBeenCalledOnce();
    });
  });
});
