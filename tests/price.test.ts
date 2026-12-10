import { describe, expect, it } from 'vitest';
import { approxFiat, formatSats, parseYadioRates, satsToFiat, toSats } from '../src/lib/market/price';

describe('prices', () => {
  it('converts SATS, BTC and fiat to integer sats', () => {
    expect(toSats({ amount: 21000, currency: 'SATS' })).toBe(21000);
    expect(toSats({ amount: 0.001, currency: 'BTC' })).toBe(100000);
    expect(toSats({ amount: 50, currency: 'USD' }, { USD: 100000 })).toBe(50000);
    expect(toSats({ amount: 50, currency: 'USDT' }, { USD: 100000 })).toBe(50000);
  });

  it('refuses to guess without a rate', () => {
    expect(toSats({ amount: 50, currency: 'EUR' }, { USD: 100000 })).toBeNull();
    expect(satsToFiat(1000, 'EUR', {})).toBeNull();
  });

  it('parses yadio rates and ignores junk', () => {
    expect(parseYadioRates({ BTC: { USD: 100000, GBP: 80000, bad: 1, EUR: 'x', JPY: -1 } })).toEqual({ USD: 100000, GBP: 80000 });
    expect(parseYadioRates(null)).toEqual({});
  });

  it('formats sats', () => {
    expect(formatSats(21000)).toBe('21,000 sats');
  });

  it('never shows a fiat equivalent of £0.00', () => {
    expect(approxFiat(4.2, 'GBP')).toBe('≈ £4.20');
    expect(approxFiat(0.01, 'GBP')).toBe('≈ £0.01');
    expect(approxFiat(0.004, 'GBP')).toBe('< £0.01');
    expect(approxFiat(0, 'GBP')).toBe('');
    expect(approxFiat(Number.NaN, 'GBP')).toBe('');
  });
});
