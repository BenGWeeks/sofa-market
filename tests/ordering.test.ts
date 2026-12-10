import { nip19 } from 'nostr-tools';
import { describe, expect, it, vi } from 'vitest';
import { gammaAdapter } from '../src/lib/market/adapters';
import { Cart } from '../src/lib/market/cart';
import { placeOrder } from '../src/lib/market/checkout';
import { Dispatcher } from '../src/lib/market/dispatch';
import { OrderHistory } from '../src/lib/market/history';
import { buildDraft } from '../src/lib/market/order';
import { marketplaceOf, phoneLink } from '../src/lib/market/phone';
import { publishToRelays } from '../src/lib/nostr/relays';
import { ORDERING, OrderingOffError } from '../src/lib/ordering';
import { MERCHANT, delivery, fakeSigner, sampleProduct, ship, signed, MERCHANT_SK } from './helpers/fakes';

describe('ordering is switched off', () => {
  const signer = fakeSigner();
  const draft = () => {
    const cart = new Cart();
    cart.add(sampleProduct());
    return buildDraft({ orderId: 'o1', merchant: MERCHANT, buyer: signer.pubkey, lines: cart.lines, shippingOption: ship, rates: {}, delivery, now: 1_765_000_000 });
  };

  it('is off in a normal build', () => {
    expect(ORDERING).toBe(false);
  });

  it('cannot be switched to live, and refuses to send: nothing is signed or published', async () => {
    const d = new Dispatcher();
    const publish = vi.fn();
    expect(d.goLive(true)).toBe(false);
    const ctx = { signer, buyer: signer.pubkey, publish, relaysFor: () => ['wss://r.invalid'] };
    await expect(d.send(gammaAdapter.orderEvents(draft(), 'shop@wallet.example'), ctx)).rejects.toThrow(OrderingOffError);
    d.mode = 'live'; // even if something forced it
    await expect(d.send(gammaAdapter.orderEvents(draft(), 'shop@wallet.example'), ctx)).rejects.toThrow(OrderingOffError);
    expect(signer.calls).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses a whole checkout before an invoice or an order record exists', async () => {
    const dispatcher = new Dispatcher(), history = new OrderHistory(), requestInvoice = vi.fn();
    const deps = { dispatcher, ctx: { signer, buyer: signer.pubkey, publish: vi.fn(), relaysFor: () => ['wss://r.invalid'] }, history, freshLud16: async () => 'shop@wallet.example', requestInvoice, checkSettled: vi.fn() };
    await expect(placeOrder(draft(), deps)).rejects.toThrow(OrderingOffError);
    expect(requestInvoice).not.toHaveBeenCalled();
    expect(history.records).toEqual([]);
  });

  it('will not publish to a relay, whoever asks', async () => {
    await expect(publishToRelays(['wss://relay.damus.io'], signed(MERCHANT_SK, 1, []))).rejects.toThrow(OrderingOffError);
  });
});

describe('buy on your phone', () => {
  const p = (over = {}) => sampleProduct({ client: '', d: 'p1', tags: [], ...over });

  it('names a marketplace only when the listing shows where it came from', () => {
    expect(marketplaceOf(p({ d: 'product_1796847330321_tdmco' }))).toBe('plebeian');
    expect(marketplaceOf(p({ client: 'Plebeian Market' }))).toBe('plebeian');
    expect(marketplaceOf(p({ client: 'Conduit Merchant Portal' }))).toBe('conduit');
    expect(marketplaceOf(p({ client: 'Shopstr' }))).toBe('shopstr');
    expect(marketplaceOf(p({ tags: ['mugs', 'shopstr'] }))).toBe('shopstr');
    // Another app's listing, even one copying an id or a tag, isn't theirs.
    for (const no of [p(), p({ client: 'Barattolo', tags: ['shopstr'] }), p({ client: 'Postilla', d: 'product_1796847330321_tdmco' }), p({ client: 'not plebeian market' }), p({ d: 'product_1' }), p({ client: 'Conduits' })]) expect(marketplaceOf(no)).toBeNull();
  });

  it('opens the listing on that marketplace’s own site', () => {
    const open = (over = {}) => phoneLink(p(over));
    expect(open({ client: 'Plebeian Market' })).toEqual({ text: `https://plebeian.market/products/${'e'.repeat(64)}`, marketplace: 'Plebeian Market' });
    for (const [client, start] of [['Conduit Merchant', 'https://shop.conduit.market/products/'], ['Shopstr', 'https://shopstr.market/listing/']] as const) {
      const { text } = open({ client });
      expect(text.startsWith(start)).toBe(true);
      expect(nip19.decode(text.slice(start.length)).data).toMatchObject({ kind: 30402, pubkey: MERCHANT, identifier: 'p1' });
    }
  });

  it('otherwise gives a plain Nostr link, with relays to find it on', () => {
    const link = phoneLink(p(), ['wss://a.example', 'wss://b.example', 'wss://c.example']);
    expect(link.marketplace).toBeNull();
    expect(link.text).toMatch(/^nostr:naddr1[0-9a-z]+$/);
    expect(nip19.decode(link.text.slice(6)).data).toEqual({ kind: 30402, pubkey: MERCHANT, identifier: 'p1', relays: ['wss://a.example', 'wss://b.example'] });
  });

  it('gives a link by id only if it reads back as exactly that id; otherwise a link to the exact event', () => {
    const exact = (d: string) => {
      for (const client of ['', 'Shopstr', 'Conduit Merchant']) {
        const link = phoneLink(p({ d, client }), ['wss://a.example']);
        expect(link.marketplace).toBeNull();
        expect(nip19.decode(link.text.slice(6))).toMatchObject({ type: 'nevent', data: { id: 'e'.repeat(64), author: MERCHANT, kind: 30402, relays: ['wss://a.example'] } });
      }
    };
    exact('é'.repeat(128)); // 128 characters, but 256 bytes: one too many for the format
    exact('x'.repeat(256));
    exact('\ufeffp1'); // read back, this would be "p1": another listing
    exact('p1\ud800'); // half a character
    for (const d of ['é'.repeat(127), 'x'.repeat(255), 'p1\ufeff', ' p1 ', '品物']) {
      const { data } = nip19.decode(phoneLink(p({ d })).text.slice(6));
      expect((data as { identifier: string }).identifier, d).toBe(d);
    }
    // Plebeian's pages go by event id, so any listing id will do.
    expect(phoneLink(p({ d: '\ufeffp1', client: 'Plebeian' })).marketplace).toBe('Plebeian Market');
  });

  it('cannot be broken out of by a strange id', () => {
    const d = '"><script>/../?x#y';
    const { text } = phoneLink(p({ client: 'Shopstr', d }));
    expect(text).toMatch(/^https:\/\/shopstr\.market\/listing\/naddr1[0-9a-z]+$/);
  });
});
