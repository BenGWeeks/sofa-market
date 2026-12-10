import { describe, expect, it } from 'vitest';
import { generateSecretKey } from 'nostr-tools/pure';
import { detectMarket, latestByAddress, matchesQuery, normaliseCurrency, parseProduct, parseProfile, parseShippingOption, safeUrl } from '../src/lib/market/parse';
import { MERCHANT, MERCHANT_SK, conduitListing, plebeianListing, signed } from './helpers/fakes';

describe('parseProduct', () => {
  it('reads a Plebeian-shaped listing', () => {
    const p = parseProduct(plebeianListing())!;
    expect(p.address).toBe(`30402:${MERCHANT}:product_1`);
    expect(p.title).toBe('Hand-thrown mug');
    expect(p.price).toEqual({ amount: 21000, currency: 'SATS' });
    expect(p.images.map((i) => i.url)).toEqual(['https://img.example/a.jpg', 'https://img.example/b.jpg']);
    expect(p.tags).toEqual(['pottery', 'kitchen']);
    expect(p.specs).toEqual([['Colour', 'Blue']]);
    expect(p.stock).toBe(3);
    expect(p.shipping).toEqual([{ coord: `30406:${MERCHANT}:ship1`, extraCost: 500 }]);
    expect(p.market).toBe('gamma');
    expect(p.description).toContain('Made by hand.');
  });

  it('reads a Conduit-shaped listing and detects its dialect', () => {
    const p = parseProduct(conduitListing())!;
    expect(p.price).toEqual({ amount: 12.5, currency: 'USD' });
    expect(p.images).toHaveLength(1);
    expect(p.market).toBe('conduit');
  });

  it('drops hidden, untitled, unpriced and malformed listings', () => {
    expect(parseProduct(plebeianListing(MERCHANT_SK, 'x', [['visibility', 'hidden']]))).toBeNull();
    expect(parseProduct(signed(MERCHANT_SK, 30402, [['d', 'x'], ['price', '1', 'SATS']]))).toBeNull();
    expect(parseProduct(signed(MERCHANT_SK, 30402, [['d', 'x'], ['title', 'T']]))).toBeNull();
    expect(parseProduct(signed(MERCHANT_SK, 30402, [['d', 'x'], ['title', 'T'], ['price', '-5', 'SATS']]))).toBeNull();
    expect(parseProduct(signed(MERCHANT_SK, 1, [['d', 'x'], ['title', 'T'], ['price', '5', 'SATS']]))).toBeNull();
  });

  it('keeps pre-orders, and treats a missing visibility as on sale', () => {
    expect(parseProduct(plebeianListing(MERCHANT_SK, 'x', [['visibility', 'pre-order']]))!.visibility).toBe('on-sale');
    const pre = signed(MERCHANT_SK, 30402, [['d', 'x'], ['title', 'T'], ['price', '5', 'sats'], ['visibility', 'pre-order']]);
    expect(parseProduct(pre)!.visibility).toBe('pre-order');
    expect(parseProduct(pre)!.price.currency).toBe('SATS');
  });

  it('refuses non-https and script image URLs', () => {
    const ev = signed(MERCHANT_SK, 30402, [['d', 'x'], ['title', 'T'], ['price', '5', 'SATS'], ['image', 'javascript:alert(1)'], ['image', 'http://a.example/x.jpg'], ['image', 'data:image/png;base64,AAAA']]);
    expect(parseProduct(ev)!.images).toEqual([]);
    expect(safeUrl('https://user:pw@a.example/')).toBe('');
  });

  it('strips control characters and caps titles', () => {
    const ev = signed(MERCHANT_SK, 30402, [['d', 'x'], ['title', `A\u0000B\nC${'x'.repeat(500)}`], ['price', '5', 'SATS']]);
    const t = parseProduct(ev)!.title;
    expect(t.startsWith('A B C')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(200);
  });
});

describe('helpers', () => {
  it('detects the order dialect from the client tag', () => {
    expect(detectMarket('Conduit Merchant Portal')).toBe('conduit');
    expect(detectMarket('Plebeian Market')).toBe('gamma');
    expect(detectMarket('')).toBe('gamma');
  });

  it('normalises currencies', () => {
    expect(normaliseCurrency('sat')).toBe('SATS');
    expect(normaliseCurrency('usd')).toBe('USD');
    expect(normaliseCurrency('<script>')).toBe('');
  });

  it('keeps only the newest version of each listing', () => {
    const a = { address: 'a', id: '1', createdAt: 1 }, b = { address: 'a', id: '2', createdAt: 2 }, c = { address: 'c', id: '3', createdAt: 3 };
    expect(latestByAddress([a, b, c])).toEqual([c, b]);
  });

  it('matches every word of a query', () => {
    const p = parseProduct(plebeianListing())!;
    expect(matchesQuery(p, 'mug pottery')).toBe(true);
    expect(matchesQuery(p, 'mug socks')).toBe(false);
  });
});

describe('parseShippingOption', () => {
  it('reads alpha-3 (Plebeian) and alpha-2 (Conduit) countries and a duration', () => {
    const o = parseShippingOption(signed(MERCHANT_SK, 30406, [['d', 'ship1'], ['title', 'Royal Mail'], ['price', '5', 'GBP'], ['country', 'GBR', 'DEU'], ['country', 'FR'], ['service', 'standard'], ['duration', '2', '5', 'D']]))!;
    expect(o.coord).toBe(`30406:${MERCHANT}:ship1`);
    expect(o.countries).toEqual(['GB', 'DE', 'FR']);
    expect(o.duration).toBe('2–5 days');
  });

  it('turns a whole country’s name into its code, but not a part of one', () => {
    const o = parseShippingOption(signed(MERCHANT_SK, 30406, [['d', 'ship1'], ['price', '5', 'GBP'], ['country', 'United Kingdom', 'uk', 'Scotland', 'Northern Ireland', 'Great Britain', 'Deutschland']]))!;
    expect(o.countries).toEqual(['GB', 'SCOTLAND', 'NORTHERN IRELAND', 'GREAT BRITAIN', 'DE']);
  });

  it('drops a Conduit table policy, which has no price tag', () => {
    expect(parseShippingOption(signed(MERCHANT_SK, 30406, [['d', 'conduit-shipping-policy'], ['conduit_shipping_table', '2', '{}']]))).toBeNull();
  });
});

describe('parseProfile', () => {
  it('reads shop metadata and a valid lightning address only', () => {
    const p = parseProfile(signed(MERCHANT_SK, 0, [], JSON.stringify({ name: 'Shop', picture: 'https://a.example/p.png', lud16: 'shop@wallet.example', banner: 'javascript:x' })))!;
    expect(p).toMatchObject({ name: 'Shop', picture: 'https://a.example/p.png', lud16: 'shop@wallet.example', banner: '' });
    expect(parseProfile(signed(generateSecretKey(), 0, [], JSON.stringify({ lud16: 'not an address' })))!.lud16).toBe('');
    expect(parseProfile(signed(MERCHANT_SK, 0, [], 'not json'))).toBeNull();
  });
});
