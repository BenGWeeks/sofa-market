import { describe, expect, it } from 'vitest';
import { Cart } from '../src/lib/market/cart';
import { buildDraft, commonShippingCoords, DraftError, validateDelivery } from '../src/lib/market/order';
import { MERCHANT, delivery, sampleProduct, ship } from './helpers/fakes';

const linesOf = (...ps: Parameters<typeof sampleProduct>[0][]) => { const c = new Cart(); ps.forEach((p) => c.add(sampleProduct(p))); return c.lines; };

describe('buildDraft', () => {
  it('totals in integer sats with shipping and per-option extra cost', () => {
    const lines = linesOf({ shipping: [{ coord: ship.coord, extraCost: 100 }] });
    lines[0]!.quantity = 2;
    const d = buildDraft({ orderId: 'o1', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, rates: {}, delivery, now: 100 });
    expect(d.subtotalSats).toBe(2000);
    expect(d.shippingSats).toBe(2000 + 200);
    expect(d.totalSats).toBe(4200);
    expect(d.delivery!.country).toBe('GB');
  });

  it('converts fiat listings with the rate, and refuses without one', () => {
    const lines = linesOf({ price: { amount: 10, currency: 'USD' } });
    const input = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, delivery, now: 1 };
    expect(buildDraft({ ...input, rates: { USD: 100_000 } }).subtotalSats).toBe(10_000);
    expect(() => buildDraft({ ...input, rates: {} })).toThrow(DraftError);
  });

  it('needs shipping and a valid address for physical goods, but not for digital', () => {
    const base = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), rates: {}, now: 1 };
    expect(() => buildDraft({ ...base, lines: linesOf({}), shippingOption: null, delivery })).toThrow(/shipping/);
    expect(() => buildDraft({ ...base, lines: linesOf({}), shippingOption: ship, delivery: { ...delivery, postcode: '' } })).toThrow(/Postcode/);
    const digital = buildDraft({ ...base, lines: linesOf({ format: 'digital', shipping: [] }), shippingOption: null, delivery: null });
    expect(digital.delivery).toBeNull();
    expect(digital.shippingSats).toBe(0);
  });

  it('refuses lines from two merchants', () => {
    const lines = linesOf({}, { address: 'x', pubkey: 'b'.repeat(64) });
    expect(() => buildDraft({ orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, rates: {}, delivery, now: 1 })).toThrow(/one shop/);
  });
});

describe('delivery details', () => {
  it('requires a 2-letter country (Conduit needs alpha-2)', () => {
    expect(validateDelivery({ ...delivery, country: 'GBR' })).toContain('Country must be a 2-letter code, e.g. GB');
    expect(validateDelivery(delivery)).toEqual([]);
  });

  it('offers only shipping options every physical line supports', () => {
    const a = `30406:${MERCHANT}:a`, b = `30406:${MERCHANT}:b`;
    const lines = linesOf({ address: '1', shipping: [{ coord: a, extraCost: 0 }, { coord: b, extraCost: 0 }] }, { address: '2', shipping: [{ coord: b, extraCost: 0 }] });
    expect(commonShippingCoords(lines)).toEqual([b]);
  });
});
