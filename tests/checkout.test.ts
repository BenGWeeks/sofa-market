import { describe, expect, it, vi } from 'vitest';
import { Cart } from '../src/lib/market/cart';
import { placeOrder, pollPayment, type CheckoutDeps } from '../src/lib/market/checkout';
import { Dispatcher } from '../src/lib/market/dispatch';
import { OrderHistory } from '../src/lib/market/history';
import { buildDraft } from '../src/lib/market/order';
import { MERCHANT, delivery, fakeInvoice, fakeSigner, sampleProduct, ship } from './helpers/fakes';

const buyer = fakeSigner();
const draft = (market: 'gamma' | 'conduit' = 'gamma') => {
  const c = new Cart();
  c.add(sampleProduct({ market }));
  return buildDraft({ orderId: 'o1', merchant: MERCHANT, buyer: buyer.pubkey, lines: c.lines, shippingOption: ship, rates: {}, delivery, now: 1_765_000_000 });
};

function deps(live: boolean) {
  const dispatcher = new Dispatcher(true);
  if (live) dispatcher.goLive(true);
  const publish = vi.fn(async () => ({ ok: 1, failed: 0 }));
  const d: CheckoutDeps = {
    dispatcher,
    ctx: { signer: buyer, buyer: buyer.pubkey, publish, relaysFor: () => ['wss://r.invalid'] },
    history: new OrderHistory(),
    freshLud16: vi.fn(async () => 'shop@wallet.example'),
    requestInvoice: vi.fn(async () => ({ pr: fakeInvoice(3000), verify: 'https://wallet.example/v/1' })),
    checkSettled: vi.fn(async () => ({ settled: true, preimage: 'f'.repeat(64) })),
  };
  return { d, publish };
}

describe('checkout', () => {
  it('DRY RUN: builds the order, creates no invoice, signs and sends nothing', async () => {
    buyer.calls.length = 0;
    const { d, publish } = deps(false);
    const r = await placeOrder(draft(), d);
    expect(r.mode).toBe('dry-run');
    expect(r.invoice).toBeUndefined();
    expect(d.requestInvoice).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(buyer.calls).toEqual([]);
    expect(d.history.records[0]).toMatchObject({ orderId: 'o1', mode: 'dry-run' });
    expect(await pollPayment(d.history.records[0]!, d)).toEqual({ paid: false });
    expect(d.checkSettled).not.toHaveBeenCalled();
  });

  it('LIVE (fakes): sends the order, gets the exact-total invoice, then a receipt once paid', async () => {
    const { d, publish } = deps(true);
    const r = await placeOrder(draft(), d);
    expect(r.error).toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(3);
    expect(d.requestInvoice).toHaveBeenCalledWith('shop@wallet.example', 3000, 'Order o1');
    const rec = d.history.get('o1')!;
    expect(rec.invoice).toBe(fakeInvoice(3000));
    const paid = await pollPayment(rec, d);
    expect(paid.paid).toBe(true);
    expect(paid.sent?.[0]?.preview.kind).toBe(17);
    expect(d.history.get('o1')!.receiptSent).toBe(true);
    await pollPayment(d.history.get('o1')!, d);
    expect(publish).toHaveBeenCalledTimes(4); // receipt sent once only
  });

  it('LIVE Conduit: a wrapped payment_proof instead of a kind 17', async () => {
    const { d } = deps(true);
    await placeOrder(draft('conduit'), d);
    const paid = await pollPayment(d.history.get('o1')!, d);
    expect(paid.sent?.[0]?.audience).toBe('private');
    expect(paid.sent?.[0]?.preview.tags).toContainEqual(['type', 'payment_proof']);
  });

  it('never stores the delivery address in order history', async () => {
    const { d } = deps(true);
    await placeOrder(draft(), d);
    const stored = JSON.stringify(d.history.records);
    for (const s of ['Test Buyer', 'Test Street', 'Testville', 'TE1 1ST', 'buyer@example.com']) expect(stored).not.toContain(s);
  });
});
