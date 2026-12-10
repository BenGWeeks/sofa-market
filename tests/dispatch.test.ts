import { describe, expect, it, vi } from 'vitest';
import { decrypt, getConversationKey } from 'nostr-tools/nip44';
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools/core';
import { gammaAdapter, conduitAdapter } from '../src/lib/market/adapters';
import { Cart } from '../src/lib/market/cart';
import { Dispatcher, REDACTED, SafetyError, redact } from '../src/lib/market/dispatch';
import { buildDraft } from '../src/lib/market/order';
import { unwrap } from '../src/lib/nostr/giftwrap';
import { MERCHANT, MERCHANT_SK, delivery, fakeSigner, sampleProduct, ship } from './helpers/fakes';

const buyer = fakeSigner();
const draft = (market: 'gamma' | 'conduit') => {
  const c = new Cart();
  c.add(sampleProduct({ market }));
  return buildDraft({ orderId: 'o1', merchant: MERCHANT, buyer: buyer.pubkey, lines: c.lines, shippingOption: ship, rates: {}, delivery, now: 1_765_000_000 });
};

describe('Dispatcher in DRY RUN (the default)', () => {
  it('starts in dry run and never touches the signer or a relay', async () => {
    const d = new Dispatcher(true);
    expect(d.mode).toBe('dry-run');
    const signer = fakeSigner();
    const publish = vi.fn();
    const out = await d.send(gammaAdapter.orderEvents(draft('gamma'), 'shop@wallet.example'), { signer, buyer: signer.pubkey, publish, relaysFor: () => ['wss://relay.invalid'] });
    expect(out.every((o) => o.mode === 'dry-run')).toBe(true);
    expect(signer.calls).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('redacts delivery details in what it shows', async () => {
    const out = await new Dispatcher(true).send(gammaAdapter.orderEvents(draft('gamma'), ''), { signer: null, buyer: buyer.pubkey, publish: vi.fn(), relaysFor: () => [] });
    const shown = JSON.stringify(out.map((o) => o.preview));
    expect(shown).not.toContain('1 Test Street');
    expect(shown).not.toContain('buyer@example.com');
    expect(shown).toContain(REDACTED);
    const conduit = redact(conduitAdapter.orderEvents(draft('conduit'), '')[0]!.template);
    expect(conduit.content).not.toContain('Testville');
  });

  it('only goes live on an explicit true', () => {
    const d = new Dispatcher(true);
    expect(d.goLive(false)).toBe(false);
    expect(d.goLive('yes' as unknown as boolean)).toBe(false);
    expect(d.goLive(true)).toBe(true);
    d.goDryRun();
    expect(d.mode).toBe('dry-run');
  });
});

describe('Dispatcher in LIVE (with fakes only)', () => {
  it('refuses to publish personal data publicly, before anything is signed', async () => {
    const d = new Dispatcher(true);
    d.goLive(true);
    const signer = fakeSigner();
    const bad = { label: 'oops', audience: 'public' as const, template: { kind: 16, created_at: 1, content: '', tags: [['address', 'x']] }, personal: false };
    await expect(d.send([bad], { signer, buyer: signer.pubkey, publish: vi.fn(), relaysFor: () => ['wss://r.invalid'] })).rejects.toThrow(SafetyError);
    expect(signer.calls).toEqual([]);
  });

  it('gift-wraps the delivery details so only the merchant can read them', async () => {
    const d = new Dispatcher(true);
    d.goLive(true);
    const published: NostrEvent[] = [];
    const publish = async (_r: string[], ev: NostrEvent) => { published.push(ev); return { ok: 1, failed: 0 }; };
    const out = await d.send(gammaAdapter.orderEvents(draft('gamma'), 'shop@wallet.example'), { signer: buyer, buyer: buyer.pubkey, publish, relaysFor: () => ['wss://r.invalid'] });
    expect(out.every((o) => o.mode === 'live' && !o.error)).toBe(true);
    const [wrap, order, payReq] = published;
    expect(wrap!.kind).toBe(1059);
    expect(wrap!.pubkey).not.toBe(buyer.pubkey); // one-off wrap key, not the buyer's
    expect(wrap!.tags).toEqual([['p', MERCHANT]]);
    expect(JSON.stringify(wrap)).not.toContain('Test Street');
    // The merchant opens it with their own key: outer layer, then seal.
    const seal = JSON.parse(decrypt(wrap!.content, getConversationKey(MERCHANT_SK, wrap!.pubkey)));
    expect(seal.kind).toBe(13);
    expect(seal.pubkey).toBe(buyer.pubkey);
    expect(verifyEvent(seal)).toBe(true);
    const rumor = JSON.parse(decrypt(seal.content, getConversationKey(MERCHANT_SK, buyer.pubkey)));
    expect(rumor.tags).toContainEqual(['address', '1 Test Street\n\nTestville\nTE1 1ST\nGB']);
    expect(order!.kind).toBe(16);
    expect(verifyEvent(order!)).toBe(true);
    expect(payReq!.tags).toContainEqual(['type', '2']);
  });

  it('stops at the first failure (no public order if the private details failed)', async () => {
    const d = new Dispatcher(true);
    d.goLive(true);
    const publish = vi.fn(async () => ({ ok: 0, failed: 2 }));
    const out = await d.send(gammaAdapter.orderEvents(draft('gamma'), ''), { signer: buyer, buyer: buyer.pubkey, publish, relaysFor: () => ['wss://r.invalid'] });
    expect(out).toHaveLength(1);
    expect(out[0]!.error).toMatch(/No relay/);
  });

  it('needs a signer', async () => {
    const d = new Dispatcher(true);
    d.goLive(true);
    const out = await d.send(conduitAdapter.orderEvents(draft('conduit'), ''), { signer: null, buyer: buyer.pubkey, publish: vi.fn(), relaysFor: () => ['wss://r.invalid'] });
    expect(out[0]!.error).toMatch(/Sign in/);
  });
});

describe('gift wrap round trip through a remote-style signer', () => {
  it('unwraps what the merchant sends back, and rejects a forged author', async () => {
    const merchant = fakeSigner(MERCHANT_SK);
    const { createRumor, giftWrap } = await import('../src/lib/nostr/giftwrap');
    const reply = createRumor({ kind: 16, created_at: 5, content: '{}', tags: [['type', 'status_update'], ['order', 'o1'], ['status', 'accepted']] }, MERCHANT);
    const wrap = await giftWrap(reply, buyer.pubkey, merchant);
    expect((await unwrap(wrap, buyer)).tags).toContainEqual(['status', 'accepted']);

    const forged = createRumor({ kind: 16, created_at: 5, content: '{}', tags: [] }, getPublicKey(generateSecretKey()));
    await expect(unwrap(await giftWrap(forged, buyer.pubkey, merchant), buyer)).rejects.toThrow(/does not match/);
  });
});
