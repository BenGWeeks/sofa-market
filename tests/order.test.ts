import { describe, expect, it } from 'vitest';
import { Cart } from '../src/lib/market/cart';
import { buildDraft, commonShippingCoords, DraftError, validateDelivery } from '../src/lib/market/order';
import { MERCHANT, delivery, sampleProduct, ship } from './helpers/fakes';

const linesOf = (...ps: Parameters<typeof sampleProduct>[0][]) => { const c = new Cart(); ps.forEach((p) => c.add(sampleProduct(p))); return c.lines; };

describe('buildDraft', () => {
  it('totals in integer sats with shipping and per-option extra cost', () => {
    const lines = linesOf({ shipping: [{ coord: ship.coord, extraCost: 100 }] });
    lines[0]!.quantity = 2;
    const d = buildDraft({ orderId: 'o1', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, rates: {}, ratesAt: 1, delivery, now: 100 });
    expect(d.subtotalSats).toBe(2000);
    expect(d.shippingSats).toBe(2000 + 200);
    expect(d.totalSats).toBe(4200);
    expect(d.delivery.country).toBe('GB');
  });

  it('rounds a line once, not each item', () => {
    const lines = linesOf({ price: { amount: 0.00149, currency: 'USD' }, stock: null });
    const total = (quantity: number) => { lines[0]!.quantity = quantity; return buildDraft({ orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, rates: { USD: 100_000 }, ratesAt: 1, delivery, now: 1 }).subtotalSats; };
    expect(total(1)).toBe(1); // 1.49 sats
    expect(total(10)).toBe(15);
  });

  it('charges the extra shipping cost only for what is shipped', () => {
    const lines = linesOf({ shipping: [{ coord: ship.coord, extraCost: 100 }] }, { address: 'ebook', format: 'digital', shipping: [{ coord: ship.coord, extraCost: 7000 }] });
    expect(buildDraft({ orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, rates: {}, ratesAt: 1, delivery, now: 1 }).shippingSats).toBe(2100);
  });

  it('is only "at least" so much where this TV can’t tell the cost, or whether the shop delivers', () => {
    const quote = (over: object) => buildDraft({ orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines: linesOf({}), shippingOption: { ...ship, countries: ['GB'], ...over }, rates: {}, ratesAt: 1, delivery, now: 1 }).quote;
    expect(quote({})).toBe(false);
    expect(quote({ unsure: [] })).toBe(false);
    expect(quote({ unsure: ['It has a weight limit.'] })).toBe(true);
    expect(quote({ countries: [] })).toBe(true);
    expect(quote({ countries: ['UNITED KINGDOM'] })).toBe(true);
  });

  it('converts fiat listings with the rate, and refuses without one', () => {
    const lines = linesOf({ price: { amount: 10, currency: 'USD' } });
    const input = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, ratesAt: 1, delivery, now: 1 };
    expect(buildDraft({ ...input, rates: { USD: 100_000 } }).subtotalSats).toBe(10_000);
    expect(() => buildDraft({ ...input, rates: {} })).toThrow(DraftError);
  });

  it('needs shipping and a valid address for physical goods, but not for digital', () => {
    const base = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), rates: {}, ratesAt: 1, now: 1 };
    expect(() => buildDraft({ ...base, lines: linesOf({}), shippingOption: null, delivery })).toThrow(/have it delivered/);
    expect(() => buildDraft({ ...base, lines: linesOf({}), shippingOption: ship, delivery: { ...delivery, postcode: '' } })).toThrow(/Postcode/);
  });

  it('asks for an email, and only that, when everything is digital', () => {
    const base = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), rates: {}, ratesAt: 1, now: 1 };
    const lines = linesOf({ format: 'digital', shipping: [] });
    const d = buildDraft({ ...base, lines, shippingOption: null, delivery });
    expect(d).toMatchObject({ physical: false, shipping: null, shippingSats: 0 });
    expect(Object.entries(d.delivery).filter(([, v]) => v)).toEqual([['email', 'buyer@example.com']]);
    expect(() => buildDraft({ ...base, lines, shippingOption: null, delivery: { ...delivery, email: '' } })).toThrow(/email address is needed/);
    // Something digital beside a parcel needs one too.
    const both = linesOf({ address: 'd', format: 'digital', shipping: [] }, {});
    expect(() => buildDraft({ ...base, lines: both, shippingOption: ship, delivery: { ...delivery, email: '' } })).toThrow(/email address is needed/);
  });

  it('refuses a rate more than ten minutes old, unless everything is priced in bitcoin', () => {
    const input = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), shippingOption: ship, delivery, rates: { USD: 100_000 }, now: 10_000 };
    const usd = linesOf({ price: { amount: 10, currency: 'USD' } });
    expect(buildDraft({ ...input, lines: usd, ratesAt: 9_400 }).subtotalSats).toBe(10_000);
    expect(() => buildDraft({ ...input, lines: usd, ratesAt: 9_399 })).toThrow(/out of date/);
    expect(() => buildDraft({ ...input, lines: linesOf({}), shippingOption: { ...ship, price: { amount: 2, currency: 'USD' } }, ratesAt: 0 })).toThrow(/out of date/);
    expect(buildDraft({ ...input, lines: linesOf({}), ratesAt: 0 }).totalSats).toBe(3000);
  });

  it('checks that the shipping option covers the country, however it is written', () => {
    const input = { orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines: linesOf({}), rates: {}, ratesAt: 1, now: 1 };
    for (const countries of [['GB'], ['GBR'], ['DE', 'GB'], []]) expect(buildDraft({ ...input, shippingOption: { ...ship, countries }, delivery }).totalSats).toBe(3000);
    // A name isn't a code: we can't tell, so it is never read as a "no".
    for (const countries of [['UNITED KINGDOM'], ['DE', 'ITALIA'], ['UNI']]) expect(buildDraft({ ...input, shippingOption: { ...ship, countries }, delivery }).totalSats).toBe(3000);
    for (const countries of [['DE'], ['DEU', 'FRA']]) expect(() => buildDraft({ ...input, shippingOption: { ...ship, countries }, delivery })).toThrow(/doesn’t deliver to GB/);
    expect(() => buildDraft({ ...input, shippingOption: ship, delivery: { ...delivery, country: 'XX' } })).toThrow(/2-letter/);
  });

  it('refuses lines from two merchants', () => {
    const lines = linesOf({}, { address: 'x', pubkey: 'b'.repeat(64) });
    expect(() => buildDraft({ orderId: 'o', merchant: MERCHANT, buyer: 'a'.repeat(64), lines, shippingOption: ship, rates: {}, ratesAt: 1, delivery, now: 1 })).toThrow(/one shop/);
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
