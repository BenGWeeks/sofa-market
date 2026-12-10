import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey } from 'nostr-tools/pure';
import { nsecEncode } from 'nostr-tools/nip19';
import { bytesToHex } from 'nostr-tools/utils';
import { PERMISSIONS, SignerInputError, connectBunker, isSavedSession, looksLikePrivateKey, startPairing, type SignerDeps } from '../src/lib/nostr/signer';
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
});
