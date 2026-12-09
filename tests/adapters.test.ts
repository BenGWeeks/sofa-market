import { describe, expect, it } from 'vitest';
import { adapterFor, conduitAdapter, gammaAdapter, parseOrderMessage, statusLabel, summarise } from '../src/lib/market/adapters';
import { serialiseAddress } from '../src/lib/market/adapters/gamma';
import { Cart } from '../src/lib/market/cart';
import { buildDraft } from '../src/lib/market/order';
import { MERCHANT, delivery, sampleProduct, ship } from './helpers/fakes';

const BUYER = 'a'.repeat(64);
const draftFor = (market: 'gamma' | 'conduit') => {
  const c = new Cart();
  c.add(sampleProduct({ market }), 2);
  return buildDraft({ orderId: 'order-1', merchant: MERCHANT, buyer: BUYER, lines: c.lines, shippingOption: ship, rates: {}, delivery, now: 1_765_000_000 });
};
const tagsOf = (t: { tags: string[][] }, name: string) => t.tags.filter((x) => x[0] === name);

describe('Gamma / Plebeian dialect', () => {
  const events = gammaAdapter.orderEvents(draftFor('gamma'), 'shop@wallet.example');

  it('sends the delivery details privately, then a public order and payment request', () => {
    expect(events.map((e) => [e.audience, e.template.kind])).toEqual([['private', 16], ['public', 16], ['public', 16]]);
    expect(events[0]!.recipient).toBe(MERCHANT);
    expect(events[0]!.personal).toBe(true);
  });

  it('writes the tags Plebeian reads (type "1", order, amount, item, shipping)', () => {
    const order = events[1]!.template;
    expect(order.tags).toEqual(expect.arrayContaining([['p', MERCHANT], ['subject', 'order-info'], ['type', '1'], ['order', 'order-1'], ['amount', '4000'], ['item', `30402:${MERCHANT}:p1`, '2'], ['shipping', ship.coord]]));
    expect(order.content).toBe('Order created');
    const pay = events[2]!.template;
    expect(pay.tags).toEqual(expect.arrayContaining([['p', BUYER], ['recipient', MERCHANT], ['type', '2'], ['payment', 'lightning', 'shop@wallet.example']]));
  });

  it('keeps every personal detail out of the public events', () => {
    for (const e of events.filter((x) => x.audience === 'public')) {
      const text = JSON.stringify(e.template);
      for (const secret of ['Test Buyer', '1 Test Street', 'Testville', 'TE1 1ST', 'buyer@example.com']) expect(text).not.toContain(secret);
    }
    const priv = events[0]!.template;
    expect(tagsOf(priv, 'address')[0]![1]).toBe(serialiseAddress(draftFor('gamma').delivery!));
    expect(tagsOf(priv, 'address')[0]![1]!.split('\n')).toEqual(['1 Test Street', '', 'Testville', 'TE1 1ST', 'GB']);
  });

  it('pays with a public kind 17 receipt carrying invoice and preimage', () => {
    const [r] = gammaAdapter.paymentEvents(draftFor('gamma'), { invoice: 'lnbc1', preimage: 'f'.repeat(64), amountSats: 4000 });
    expect(r!.template.kind).toBe(17);
    expect(r!.template.tags).toContainEqual(['payment', 'lightning', 'lnbc1', 'f'.repeat(64)]);
  });

  it('parses merchant status and shipping updates', () => {
    const u = parseOrderMessage({ kind: 16, pubkey: MERCHANT, created_at: 5, content: 'Shipped today', tags: [['type', '4'], ['order', 'order-1'], ['status', 'shipped'], ['tracking', 'TRK1']] })!;
    expect(u).toMatchObject({ type: 'shipping', status: 'shipped', tracking: 'TRK1', orderId: 'order-1' });
  });
});

describe('Conduit dialect', () => {
  const [ev] = conduitAdapter.orderEvents(draftFor('conduit'), '');

  it('sends a single private kind 16 with string type and JSON content', () => {
    expect(ev!.audience).toBe('private');
    expect(ev!.template.tags).toEqual(expect.arrayContaining([['type', 'order'], ['order', 'order-1'], ['amount', '4000'], ['currency', 'SATS'], ['item', `30402:${MERCHANT}:p1`, '2']]));
    expect(tagsOf(ev!.template, 'subject')).toEqual([]);
  });

  it('fills the JSON the way Conduit\'s order schema expects', () => {
    const json = JSON.parse(ev!.template.content);
    expect(json).toMatchObject({ id: 'order-1', merchantPubkey: MERCHANT, buyerPubkey: BUYER, subtotal: 4000, currency: 'SATS', shippingCostSats: 2000, shippingCostStatus: 'priced', createdAt: 1_765_000_000_000 });
    expect(json.items[0]).toMatchObject({ productId: `30402:${MERCHANT}:p1`, quantity: 2, priceAtPurchase: 1000, currency: 'SATS', format: 'physical', fulfillment: { type: 'shipping' } });
    expect(json.shippingAddress).toEqual({ name: 'Test Buyer', street: '1 Test Street', city: 'Testville', postalCode: 'TE1 1ST', country: 'GB' });
  });

  it('pays with a private kind 16 payment_proof, not a kind 17', () => {
    const [p] = conduitAdapter.paymentEvents(draftFor('conduit'), { invoice: 'lnbc1', preimage: 'f'.repeat(64), amountSats: 4000 });
    expect(p!.audience).toBe('private');
    expect(p!.template.kind).toBe(16);
    expect(p!.template.tags).toContainEqual(['type', 'payment_proof']);
    expect(JSON.parse(p!.template.content)).toMatchObject({ invoice: 'lnbc1', preimage: 'f'.repeat(64), rail: 'lightning' });
  });

  it('parses a merchant invoice from JSON content', () => {
    const u = parseOrderMessage({ kind: 16, pubkey: MERCHANT, created_at: 5, tags: [['type', 'payment_request'], ['order', 'order-1'], ['amount', '4000']], content: JSON.stringify({ invoice: 'LNBC40U1PTEST' }) })!;
    expect(u).toMatchObject({ type: 'payment_request', invoice: 'lnbc40u1ptest', amountSats: 4000 });
  });
});

describe('summaries', () => {
  it('folds updates from either dialect, ignoring strangers', () => {
    const s = summarise([
      { orderId: 'o', type: 'status', from: MERCHANT, at: 1, status: 'confirmed' },
      { orderId: 'o', type: 'status', from: 'c'.repeat(64), at: 9, status: 'cancelled' },
      { orderId: 'o', type: 'shipping', from: MERCHANT, at: 2, tracking: 'T1' },
      { orderId: 'o', type: 'receipt', from: BUYER, at: 3 },
    ], MERCHANT, BUYER);
    expect(s).toMatchObject({ status: 'shipped', paid: true, tracking: 'T1' });
    expect(statusLabel('accepted')).toBe('Confirmed by the shop');
    expect(adapterFor('conduit')).toBe(conduitAdapter);
  });
});
