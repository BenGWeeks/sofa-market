/** Every message of the Gamma spec's section 4, tag by tag: what we send, and what we read. */
import { describe, expect, it } from 'vitest';
import { cancelMessage, fromShop, generalMessage, MAX_AHEAD_S, MAX_BEFORE_S, orderMessage, paidMessage, parseMessage, paymentRequestMessage, receiptMessage, redact, statusLabel } from '../src/lib/market/gamma';
import { emptyDelivery, type OrderDraft } from '../src/lib/market/order';
import { createRumor } from '../src/lib/nostr/giftwrap';
import { MERCHANT } from './helpers/fakes';
import { chat, paymentRequest, shippingUpdate, statusUpdate } from './helpers/shop';

const BUYER = 'a'.repeat(64), ORDER = 'order-1', AT = 1_765_000_000;
const A = `30402:${MERCHANT}:mug`, B = `30402:${MERCHANT}:a:b`, SHIP = `30406:${MERCHANT}:post`;
const draft = (over: Partial<OrderDraft> = {}): OrderDraft => ({
  orderId: ORDER, merchant: MERCHANT, buyer: BUYER, physical: true, createdAt: AT, note: 'Blue, please', subtotalSats: 3000, shippingSats: 500, totalSats: 3500, quote: false,
  lines: [{ address: A, title: 'Mug', quantity: 2, sats: 2000, format: 'physical', listed: { amount: 1000, currency: 'SATS' }, shippingSats: 0 }, { address: B, title: 'Cup', quantity: 1, sats: 1000, format: 'physical', listed: { amount: 1000, currency: 'SATS' }, shippingSats: 0 }],
  shipping: { coord: SHIP, title: 'Post', sats: 500 },
  delivery: { ...emptyDelivery(), name: 'Test Buyer', street: '1 Test Street', city: 'Testville', postcode: 'TE1 1ST', country: 'GB', email: 'buyer@example.com', phone: '+44 20 0000 0000' },
  ...over,
});
const read = (t: Parameters<typeof createRumor>[0], from: string) => parseMessage(createRumor(t, from));

describe('1. order (kind 16, type 1), buyer to shop', () => {
  it('has exactly the spec’s tags, with the delivery details in address, email and phone', () => {
    const m = orderMessage(draft());
    expect(m).toEqual({
      kind: 16, created_at: AT, content: 'Blue, please',
      tags: [
        ['p', MERCHANT], ['subject', 'order-info'], ['type', '1'], ['order', ORDER], ['amount', '3500'],
        ['item', A, '2'], ['item', B, '1'],
        ['shipping', SHIP], ['address', 'Test Buyer\n1 Test Street\nTestville\nTE1 1ST\nGB'],
        ['email', 'buyer@example.com'], ['phone', '+44 20 0000 0000'],
      ],
    });
    expect(read(m, BUYER)).toMatchObject({ type: 'order', from: BUYER, to: MERCHANT, orderId: ORDER, amountSats: 3500, items: [{ address: A, quantity: 2 }, { address: B, quantity: 1 }], shipping: SHIP, email: 'buyer@example.com', phone: '+44 20 0000 0000', note: 'Blue, please' });
  });
  it('a digital order has an email, and no shipping or address', () => {
    const { tags } = orderMessage(draft({ physical: false, shipping: null, delivery: { ...emptyDelivery(), email: 'buyer@example.com' } }));
    expect(tags.slice(5)).toEqual([['item', A, '2'], ['item', B, '1'], ['email', 'buyer@example.com']]);
  });
  it('the preview hides personal details and keeps everything else', () => {
    const shown = JSON.stringify(redact(orderMessage(draft())));
    expect(shown).not.toContain('Blue, please'); // a note can have a phone number in it
    for (const s of ['Test Buyer', 'Testville', 'buyer@example.com', '+44']) expect(shown).not.toContain(s);
    expect(shown).toContain(A);
  });
});

describe('2. payment request (kind 16, type 2)', () => {
  it('shop to buyer: read with every payment option and its expiry', () => {
    const t = paymentRequest({ order: ORDER, to: BUYER, at: AT, sats: 3500, content: 'Thank you!', expiration: AT + 600, pay: [['payment', 'lightning', 'lnbc1'], ['payment', 'bitcoin', 'bc1q'], ['payment', 'ecash', 'creqA']] });
    expect(t.tags).toEqual([['p', BUYER], ['subject', 'order-payment'], ['type', '2'], ['order', ORDER], ['amount', '3500'], ['payment', 'lightning', 'lnbc1'], ['payment', 'bitcoin', 'bc1q'], ['payment', 'ecash', 'creqA'], ['expiration', String(AT + 600)]]);
    expect(read(t, MERCHANT)).toMatchObject({ type: 'payment-request', from: MERCHANT, to: BUYER, orderId: ORDER, amountSats: 3500, expiresAt: AT + 600, note: 'Thank you!', payments: [{ medium: 'lightning', reference: 'lnbc1' }, { medium: 'bitcoin', reference: 'bc1q' }, { medium: 'ecash', reference: 'creqA' }] });
  });
  it('buyer to shop (“automatic processing”): exactly the spec’s tags', () => {
    const m = paymentRequestMessage({ shop: MERCHANT, orderId: ORDER, amountSats: 3500, invoice: 'lnbc1', expiresAt: AT + 600, at: AT });
    expect(m).toEqual({ kind: 16, created_at: AT, content: '', tags: [['p', MERCHANT], ['subject', 'order-payment'], ['type', '2'], ['order', ORDER], ['amount', '3500'], ['payment', 'lightning', 'lnbc1'], ['expiration', String(AT + 600)]] });
    expect(read(m, BUYER)).toMatchObject({ type: 'payment-request', amountSats: 3500, expiresAt: AT + 600 });
  });
});

describe('3. status (kind 16, type 3)', () => {
  it('shop to buyer: every status the spec names, and no others', () => {
    for (const status of ['pending', 'confirmed', 'processing', 'completed', 'cancelled']) {
      const t = statusUpdate({ order: ORDER, to: BUYER, at: AT, status });
      expect(t.tags).toEqual([['p', BUYER], ['subject', 'order-info'], ['type', '3'], ['order', ORDER], ['status', status]]);
      const m = read(t, MERCHANT);
      expect(m).toMatchObject({ type: 'status', status, orderId: ORDER });
      expect(statusLabel(status as 'pending')).not.toBe('');
    }
    expect(read(statusUpdate({ order: ORDER, to: BUYER, at: AT, status: 'paid?' }), MERCHANT)).toBeNull();
  });
  it('buyer to shop: cancelling, with exactly the spec’s tags', () => {
    const m = cancelMessage({ shop: MERCHANT, orderId: ORDER, at: AT });
    expect(m).toMatchObject({ kind: 16, created_at: AT, tags: [['p', MERCHANT], ['subject', 'order-info'], ['type', '3'], ['order', ORDER], ['status', 'cancelled']] });
    expect(m.tags).toHaveLength(5);
    expect(read(m, BUYER)).toMatchObject({ type: 'status', status: 'cancelled' });
  });
});

describe('4. shipping (kind 16, type 4), shop to buyer', () => {
  it('is read with its tracking number, carrier and date', () => {
    const t = shippingUpdate({ order: ORDER, to: BUYER, at: AT, status: 'shipped', tracking: 'TRK1', carrier: 'Post', eta: AT + 86400 });
    expect(t.tags).toEqual([['p', BUYER], ['subject', 'shipping-info'], ['type', '4'], ['order', ORDER], ['status', 'shipped'], ['tracking', 'TRK1'], ['carrier', 'Post'], ['eta', String(AT + 86400)]]);
    expect(read(t, MERCHANT)).toMatchObject({ type: 'shipping', status: 'shipped', tracking: 'TRK1', carrier: 'Post', eta: AT + 86400 });
    for (const status of ['processing', 'delivered', 'exception']) expect(read(shippingUpdate({ order: ORDER, to: BUYER, at: AT, status }), MERCHANT)).toMatchObject({ status });
  });
});

describe('5. general message (kind 14)', () => {
  it('names the order in its subject, both ways', () => {
    const m = generalMessage({ shop: MERCHANT, orderId: ORDER, text: 'A new invoice, please', at: AT });
    expect(m).toEqual({ kind: 14, created_at: AT, content: 'A new invoice, please', tags: [['p', MERCHANT], ['subject', ORDER]] });
    expect(read(m, BUYER)).toMatchObject({ type: 'message', orderId: ORDER });
    expect(read(chat({ order: '', to: BUYER, at: AT }), MERCHANT)).toMatchObject({ type: 'message', orderId: '', note: 'Hello' });
  });
});

describe('6. receipt (kind 17), buyer to shop', () => {
  it('carries the invoice and the proof of payment, with exactly the spec’s tags', () => {
    const m = receiptMessage({ shop: MERCHANT, orderId: ORDER, amountSats: 3500, invoice: 'lnbc1', preimage: 'f'.repeat(64), at: AT });
    expect(m).toEqual({ kind: 17, created_at: AT, content: '', tags: [['p', MERCHANT], ['subject', 'order-receipt'], ['order', ORDER], ['payment', 'lightning', 'lnbc1', 'f'.repeat(64)], ['amount', '3500']] });
    expect(read(m, BUYER)).toMatchObject({ type: 'receipt', amountSats: 3500, payments: [{ medium: 'lightning', reference: 'lnbc1', proof: 'f'.repeat(64) }] });
  });
  it('without a proof it isn’t a receipt, but an ordinary message that says so', () => {
    const m = paidMessage({ shop: MERCHANT, orderId: ORDER, amountSats: 3500, paymentHash: 'e'.repeat(64), at: AT });
    expect(m).toMatchObject({ kind: 14, tags: [['p', MERCHANT], ['subject', ORDER]] });
    expect(m.content).toMatch(/3500 sats, payment hash e{64}\. I have no proof/);
  });
});

describe('what is not a message of the spec’s', () => {
  it('is ignored', () => {
    const order = orderMessage(draft());
    const swap = (name: string, ...value: string[]) => ({ ...order, tags: order.tags.map((t) => (t[0] === name ? [name, ...value] : t)) });
    for (const bad of [
      { ...order, kind: 1 }, swap('type', 'order'), swap('type', '9'), swap('amount', '1e9'), swap('amount', '-5'), swap('item', A, '0'), swap('item', 'mug', '1'), swap('p', 'shop'),
      { ...order, tags: order.tags.filter((t) => t[0] !== 'order') },
      paymentRequest({ order: ORDER, to: BUYER, at: AT, sats: 0 }),
      // Required by the spec, or only meaningful once.
      { ...order, tags: order.tags.filter((t) => t[0] !== 'subject') }, swap('subject', ' '),
      ...['p', 'order', 'type', 'amount', 'subject'].map((name) => ({ ...order, tags: [...order.tags, order.tags.find((t) => t[0] === name)!] })),
      ...['soon', '', '0', '-5'].map((at) => { const r = paymentRequest({ order: ORDER, to: BUYER, at: AT, sats: 5 }); return { ...r, tags: [...r.tags, ['expiration', at]] }; }),
      { ...receiptMessage({ shop: MERCHANT, orderId: ORDER, amountSats: 1, invoice: 'x', preimage: '', at: AT }), tags: [['p', MERCHANT], ['order', ORDER], ['amount', '1']] },
    ]) expect(read(bad, BUYER)).toBeNull();
  });
});

describe('what a shop may say about an order', () => {
  const placed = { orderId: ORDER, merchant: MERCHANT, buyer: BUYER, createdAt: AT };
  const ok = (t: Parameters<typeof createRumor>[0], from = MERCHANT, now = AT + 60) => fromShop(read(t, from)!, placed, now);
  const status = { order: ORDER, to: BUYER, at: AT + 30, status: 'confirmed' };
  it('only the shop, to this buyer, about this order by name', () => {
    expect(ok(statusUpdate(status))).toBe(true);
    expect(ok(chat({ order: ORDER, to: BUYER, at: AT + 30 }))).toBe(true);
    expect(ok(statusUpdate(status), BUYER)).toBe(false);
    expect(ok(statusUpdate({ ...status, to: 'b'.repeat(64) }))).toBe(false);
    expect(ok(statusUpdate({ ...status, order: 'order-2' }))).toBe(false);
    expect(ok(chat({ order: '', to: BUYER, at: AT + 30 }))).toBe(false); // names no order
  });
  it('nothing that only a buyer sends', () => {
    expect(ok({ ...orderMessage(draft()), tags: orderMessage(draft()).tags.map((t) => (t[0] === 'p' ? ['p', BUYER] : t)) })).toBe(false);
    expect(ok(receiptMessage({ shop: BUYER, orderId: ORDER, amountSats: 1, invoice: 'x', preimage: 'f'.repeat(64), at: AT }))).toBe(false);
  });
  it('not expired, not from the future, not from long before the order', () => {
    expect(ok(paymentRequest({ order: ORDER, to: BUYER, at: AT, sats: 5, expiration: AT + 60 }))).toBe(false);
    expect(ok(paymentRequest({ order: ORDER, to: BUYER, at: AT, sats: 5, expiration: AT + 61 }))).toBe(true);
    for (const [at, good] of [[AT + 60 + MAX_AHEAD_S, true], [AT + 61 + MAX_AHEAD_S, false], [AT - MAX_BEFORE_S, true], [AT - MAX_BEFORE_S - 1, false]] as const) expect(ok(statusUpdate({ ...status, at })), String(at - AT)).toBe(good);
  });
});
