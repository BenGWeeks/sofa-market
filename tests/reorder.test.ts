import { describe, expect, it, vi } from 'vitest';
import { Cart } from '../src/lib/market/cart';
import { Catalog } from '../src/lib/market/catalog';
import { OrderHistory, recordFromDraft, type OrderRecord } from '../src/lib/market/history';
import { buildDraft } from '../src/lib/market/order';
import { applyReorder, describeIssue, planReorder, prepareReorder } from '../src/lib/market/reorder';
import { MERCHANT, MERCHANT_SK, delivery, fakeQuery, fakeSigner, sampleProduct, ship, signed } from './helpers/fakes';

const addr = (d: string) => `30402:${MERCHANT}:${d}`;

/** A Gamma listing with a given price, stock and version time. */
const listing = (d: string, title: string, sats: number, stock: number, created_at: number) => signed(MERCHANT_SK, 30402, [
  ['d', d], ['title', title], ['price', String(sats), 'SATS'], ['type', 'simple', 'physical'], ['stock', String(stock)],
  ['shipping_option', `30406:${MERCHANT}:ship1`], ['client', 'Plebeian Market'],
], '', created_at);

const record = (lines: OrderRecord['lines']): OrderRecord => ({
  orderId: 'o1', merchant: MERCHANT, buyer: 'b'.repeat(64), createdAt: 1, totalSats: 1, lines, mode: 'live', stage: 'sent', pays: 'shop-request', outbox: [], attempts: [],
});

describe('buy again', () => {
  it('uses the latest listing version and its current price, fills that shop\'s cart, and orders nothing', async () => {
    const signer = fakeSigner();
    const catalog = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery([
      listing('mug', 'Mug', 1000, 5, 1_765_000_000),
      listing('mug', 'Mug (new glaze)', 1200, 5, 1_765_100_000),
    ]) });
    const history = new OrderHistory().open({ held: true });
    const r = record([{ address: addr('mug'), title: 'Mug', quantity: 2, listed: { amount: 1000, currency: 'SATS' } }]);
    history.add(r);
    const plan = await prepareReorder(r, (a) => catalog.byAddresses(a));
    expect(plan.add).toHaveLength(1);
    expect(plan.add[0]!.product.title).toBe('Mug (new glaze)');
    expect(plan.issues).toEqual([{ kind: 'price', title: 'Mug (new glaze)', was: { amount: 1000, currency: 'SATS' }, now: { amount: 1200, currency: 'SATS' } }]);
    expect(describeIssue(plan.issues[0]!)).toBe('“Mug (new glaze)” now costs 1,200 sats (it was 1,000 sats).');

    const cart = new Cart();
    expect(applyReorder(cart, plan)).toBe(2);
    expect(cart.forMerchant(MERCHANT)).toMatchObject([{ address: addr('mug'), quantity: 2, price: { amount: 1200, currency: 'SATS' } }]);
    // Nothing was signed, sent or recorded as a new order.
    expect(signer.calls).toEqual([]);
    expect(history.records).toHaveLength(1);
  });

  it('says clearly what is gone, out of stock or short, and still adds the rest', async () => {
    const catalog = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery([
      listing('ok', 'Bowl', 500, 9, 1), listing('sold', 'Plate', 700, 0, 1), listing('few', 'Cup', 300, 1, 1),
    ]) });
    const r = record([
      { address: addr('ok'), title: 'Bowl', quantity: 1, listed: { amount: 500, currency: 'SATS' } },
      { address: addr('gone'), title: 'Teapot', quantity: 1, listed: { amount: 900, currency: 'SATS' } },
      { address: addr('sold'), title: 'Plate', quantity: 1, listed: { amount: 700, currency: 'SATS' } },
      { address: addr('few'), title: 'Cup', quantity: 3, listed: { amount: 300, currency: 'SATS' } },
    ]);
    const plan = await prepareReorder(r, (a) => catalog.byAddresses(a));
    expect(plan.issues.map(describeIssue)).toEqual([
      '“Teapot” is no longer listed by the shop.',
      '“Plate” is out of stock.',
      '“Cup”: only 1 left, so 1 instead of 3.',
    ]);
    const cart = new Cart();
    applyReorder(cart, plan);
    expect(cart.lines.map((l) => [l.title, l.quantity])).toEqual([['Bowl', 1], ['Cup', 1]]);
  });

  it('nothing changed: no issues', () => {
    const p = sampleProduct();
    const plan = planReorder(record([{ address: p.address, title: p.title, quantity: 1, listed: { ...p.price } }]), [p]);
    expect(plan.issues).toEqual([]);
    expect(plan.add).toEqual([{ product: p, quantity: 1 }]);
  });

  it('an item already in the cart is brought up to the ordered quantity, not doubled', () => {
    const p = sampleProduct({ stock: 10 });
    const cart = new Cart();
    cart.add(p, 1);
    applyReorder(cart, planReorder(record([{ address: p.address, title: p.title, quantity: 3 }]), [p]));
    expect(cart.lines[0]!.quantity).toBe(3);
    applyReorder(cart, planReorder(record([{ address: p.address, title: p.title, quantity: 2 }]), [p]));
    expect(cart.lines[0]!.quantity).toBe(3);
  });

  it('older records without a stored price still work (no price comparison)', () => {
    const p = sampleProduct({ price: { amount: 5, currency: 'USD' } });
    const plan = planReorder(record([{ address: p.address, title: p.title, quantity: 1 }]), [p]);
    expect(plan.issues).toEqual([]);
    expect(plan.add).toHaveLength(1);
  });

  it('ignores a listing from any other author', () => {
    const p = sampleProduct({ pubkey: 'c'.repeat(64) });
    const plan = planReorder(record([{ address: p.address, title: 'Mug', quantity: 1 }]), [p]);
    expect(plan.add).toEqual([]);
    expect(plan.issues).toEqual([{ kind: 'gone', title: 'Mug' }]);
  });

  it('never fetches anything for an order with no lines', async () => {
    const fetchLatest = vi.fn(async () => []);
    expect(await prepareReorder(record([]), fetchLatest)).toEqual({ merchant: MERCHANT, add: [], issues: [] });
    expect(fetchLatest).not.toHaveBeenCalled();
  });

  it('order records keep the listed price, and still no delivery details', () => {
    const c = new Cart();
    c.add(sampleProduct());
    const d = buildDraft({ orderId: 'o9', merchant: MERCHANT, buyer: 'b'.repeat(64), lines: c.lines, shippingOption: ship, rates: {}, ratesAt: 0, delivery, now: 1 });
    const r = recordFromDraft(d, 'dry-run', 'shop-request', 'rev-1');
    expect(r.lines).toEqual([{ address: sampleProduct().address, title: 'Mug', quantity: 1, listed: { amount: 1000, currency: 'SATS' } }]);
    const h = new OrderHistory().open({ held: true });
    h.add(r);
    for (const s of ['Test Buyer', 'Test Street', 'TE1 1ST']) expect(JSON.stringify(h.records)).not.toContain(s);
  });
});
