import { describe, expect, it } from 'vitest';
import { OrderHistory } from '../src/lib/market/history';
import { readConfig } from '../src/lib/config';
import { shareNote } from '../src/lib/market/share';
import { sampleProduct } from './helpers/fakes';

describe('test environment', () => {
  it('blocks network access', async () => {
    await expect(fetch('https://example.com')).rejects.toThrow(/Test tried to fetch/);
    expect(() => new WebSocket('wss://relay.damus.io')).toThrow(/Test tried to open a WebSocket/);
  });
});

describe('history', () => {
  it('refuses a record carrying delivery details', () => {
    const h = new OrderHistory();
    const r = { orderId: 'o', merchant: 'm', buyer: 'b', market: 'gamma' as const, createdAt: 1, totalSats: 1, lines: [], mode: 'live' as const, address: 'x' };
    expect(() => h.add(r)).toThrow(/must not store address/);
  });
});

describe('config', () => {
  it('defaults to both marketplaces\' relays and keeps only wss URLs', () => {
    const c = readConfig({ VITE_SIGNER_RELAYS: 'ws://insecure.example, wss://ok.example, junk' });
    expect(c.readRelays).toContain('wss://relay.plebeian.market');
    expect(c.readRelays).toContain('wss://relay.conduit.market');
    expect(c.signerRelays).toEqual(['wss://ok.example']);
    expect(c.fiatCurrency).toBe('GBP');
    expect(readConfig({ VITE_FIAT_CURRENCY: 'off' }).fiatCurrency).toBe('');
  });
});

describe('share', () => {
  it('builds a kind 1 note with an naddr and an a-tag', () => {
    const n = shareNote(sampleProduct(), '1,000 sats', 100);
    expect(n.kind).toBe(1);
    expect(n.content).toMatch(/nostr:naddr1/);
    expect(n.tags).toEqual([['a', sampleProduct().address]]);
  });
});
