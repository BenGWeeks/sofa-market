import { describe, expect, it, vi } from 'vitest';
import { bech32 } from '@scure/base';
import { LnurlError, checkSettled, lnurlEndpoint, parseInvoice, parsePayParams, requestInvoice } from '../src/lib/pay/lnurl';
import { fakeInvoice } from './helpers/fakes';

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

describe('LNURL-pay', () => {
  it('maps a lightning address and an lnurl to an https endpoint', () => {
    expect(lnurlEndpoint('Shop@Wallet.Example')).toBe('https://wallet.example/.well-known/lnurlp/shop');
    const lnurl = bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode('https://wallet.example/lnurlp/x')), 2000);
    expect(lnurlEndpoint(lnurl)).toBe('https://wallet.example/lnurlp/x');
    expect(() => lnurlEndpoint('nope')).toThrow(LnurlError);
  });

  it('only follows an https callback on the same domain', () => {
    const ok = { tag: 'payRequest', callback: 'https://wallet.example/cb', minSendable: 1000, maxSendable: 1e9 };
    expect(parsePayParams(ok, 'https://wallet.example/.well-known/lnurlp/shop').callback).toBe('https://wallet.example/cb');
    expect(() => parsePayParams({ ...ok, callback: 'https://evil.example/cb' }, 'https://wallet.example/x')).toThrow(/same domain/);
    expect(() => parsePayParams({ ...ok, callback: 'http://wallet.example/cb' }, 'https://wallet.example/x')).toThrow();
  });

  it('refuses an invoice for a different amount', () => {
    expect(parseInvoice({ pr: fakeInvoice(4000) }, 4_000_000, 'https://w.example/cb').pr).toBe(fakeInvoice(4000));
    expect(() => parseInvoice({ pr: fakeInvoice(5000) }, 4_000_000, 'https://w.example/cb')).toThrow(/does not match/);
  });

  it('requests exactly the order total, with the LUD-21 verify URL (fake fetch)', async () => {
    const fetchFn = vi.fn(async (url: string) => (url.includes('.well-known')
      ? json({ tag: 'payRequest', callback: 'https://wallet.example/cb', minSendable: 1000, maxSendable: 1e10, commentAllowed: 50 })
      : json({ pr: fakeInvoice(4000), verify: 'https://wallet.example/verify/1' })));
    const inv = await requestInvoice('shop@wallet.example', 4000, 'Order o1', { fetch: fetchFn as unknown as typeof fetch });
    expect(inv.verify).toBe('https://wallet.example/verify/1');
    const cb = new URL(fetchFn.mock.calls[1]![0] as string);
    expect(cb.searchParams.get('amount')).toBe('4000000');
    expect(cb.searchParams.get('comment')).toBe('Order o1');
  });

  it('reads LUD-21 settlement', async () => {
    const f = vi.fn(async () => json({ status: 'OK', settled: true, preimage: 'A'.repeat(64) })) as unknown as typeof fetch;
    expect(await checkSettled('https://w.example/v', { fetch: f })).toEqual({ settled: true, preimage: 'a'.repeat(64) });
  });
});
