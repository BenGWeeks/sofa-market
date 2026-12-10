/** Invoices and lightning addresses: the checks between a wrong invoice and the buyer's wallet. */
import { describe, expect, it } from 'vitest';
import { bech32 } from '@scure/base';
import { checkInvoice, decodeInvoice, InvoiceError, looksLikeInvoice, preimageMatches, tidyInvoice } from '../src/lib/pay/bolt11';
import { checkSettled, lnurlEndpoint, LnurlError, parsePayParams, payParams, readMetadata, requestInvoice, SIZE_LIMIT } from '../src/lib/pay/lnurl';
import { makeInvoice, NODE_KEY, nodeId, sha256 } from './helpers/invoice';
import { LocalNet } from './helpers/servers';

const NOW = 1_765_000_000, METADATA = '[["text/plain","Café"]]';
const rules = { sats: 1000, now: NOW };

/** The first example in BOLT 11 itself ("Please make a donation of any amount"): our reader against somebody else's invoice. */
const SPEC_EXAMPLE = 'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql';

describe('reading an invoice', () => {
  it('agrees with the example in BOLT 11', () => {
    expect(decodeInvoice(SPEC_EXAMPLE)).toMatchObject({ network: 'bc', amountMsats: null, createdAt: 1496314658, paymentHash: '0001020304050607080900010203040506070809000102030405060708090102', descriptionHash: '',
      // The node key BOLT 11 gives for all its examples.
      payee: '03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad' });
  });
  it('takes the amount in every unit, and the expiry', () => {
    const d = decodeInvoice(makeInvoice({ sats: 21, expiry: 600, at: NOW }));
    expect(d).toMatchObject({ amountMsats: 21_000, createdAt: NOW, expiresAt: NOW + 600, paymentHash: sha256(Uint8Array.from({ length: 32 }, () => 0x11)) });
  });
  it('accepts it in capitals or with a lightning: prefix', () => {
    const inv = makeInvoice();
    expect(tidyInvoice(` LIGHTNING:${inv.toUpperCase()} `)).toBe(inv);
    expect(looksLikeInvoice(inv)).toBe(true);
    expect(looksLikeInvoice('shop@wallet.example')).toBe(false);
  });
});

describe('an invoice is refused when', () => {
  const refuse = (inv: string, why: RegExp, over: Partial<Parameters<typeof checkInvoice>[1]> = {}) => { expect(() => checkInvoice(inv, { ...rules, ...over })).toThrow(InvoiceError); expect(() => checkInvoice(inv, { ...rules, ...over })).toThrow(why); };
  it('one character is wrong', () => {
    const inv = makeInvoice();
    for (const i of [10, 60, inv.length - 3]) refuse(inv.slice(0, i) + (inv[i] === 'q' ? 'p' : 'q') + inv.slice(i + 1), /damaged/);
  });
  it('it is for another network', () => { for (const network of ['tb', 'bcrt', 'tbs', 'sb']) refuse(makeInvoice({ network }), /test network/); });
  it('it names no amount, or another one', () => { refuse(makeInvoice({ sats: null }), /how much/); refuse(makeInvoice({ sats: 1001 }), /1,001 sats, not 1,000/); });
  it('it has expired, or is about to', () => { refuse(makeInvoice({ at: NOW - 3600 }), /expired/); refuse(makeInvoice({ at: NOW - 3580 }), /expired/); });
  it('something wallets need is missing or doubled', () => {
    for (const bad of [{ without: ['p' as const] }, { without: ['s' as const] }, { twice: ['p' as const] }, { twice: ['s' as const] }]) refuse(makeInvoice(bad), /missing/);
    refuse(makeInvoice({ without: ['d'] }), /description/);
  });
  it('it belongs to somebody else’s lightning address', () => {
    refuse(makeInvoice({ metadata: METADATA }), /lightning address/, { metadataHash: sha256('[["text/plain","Other"]]') });
    expect(checkInvoice(makeInvoice({ metadata: METADATA }), { ...rules, metadataHash: sha256(METADATA) }).descriptionHash).toBe(sha256(METADATA));
  });
  it('its signature isn’t the named node’s, or isn’t one at all', () => {
    expect(checkInvoice(makeInvoice({ names: nodeId() }), rules).payee).toBe(nodeId(NODE_KEY));
    refuse(makeInvoice({ names: nodeId(), node: '55'.repeat(32) }), /signature/);
    // The right shape and checksum, with the signature blanked out or an amount changed after signing.
    const { prefix, words } = bech32.decode(makeInvoice() as `${string}1${string}`, false);
    refuse(bech32.encode(prefix, [...words.slice(0, -104), ...new Array<number>(104).fill(0)], false), /signature/);
    const named = bech32.decode(makeInvoice({ names: nodeId(), sats: 1 }) as `${string}1${string}`, false);
    refuse(bech32.encode('lnbc10000n', named.words, false), /signature/);
  });
  it('it isn’t one', () => { for (const bad of ['', 'lnbc1', 'shop@wallet.example', bech32.encode('lnbc10n', [1, 2, 3], false)]) expect(() => checkInvoice(bad, rules)).toThrow(InvoiceError); });
});

describe('proof of payment', () => {
  it('must hash to the invoice’s payment hash', async () => {
    const { paymentHash } = decodeInvoice(makeInvoice({ preimage: 'ab'.repeat(32) }));
    expect(await preimageMatches('ab'.repeat(32), paymentHash)).toBe(true);
    expect(await preimageMatches('AB'.repeat(32), paymentHash)).toBe(true);
    for (const bad of ['', 'cd'.repeat(32), 'ab', 'zz'.repeat(32)]) expect(await preimageMatches(bad, paymentHash)).toBe(false);
  });
});

describe('a lightning address', () => {
  const params = { tag: 'payRequest', callback: 'https://pay.provider.example/cb?x=1', minSendable: 1000, maxSendable: 10_000_000, metadata: METADATA, commentAllowed: 200 };
  const server = (over: object = {}, pay: object = {}) => {
    const seen: string[] = [];
    const fetch = (async (url: string) => {
      seen.push(url);
      const body = url.includes('.well-known') ? { ...params, ...over } : { pr: makeInvoice({ sats: 1000, metadata: METADATA, at: NOW }), verify: 'https://pay.provider.example/v', ...pay };
      return new Response(JSON.stringify(body));
    }) as unknown as typeof globalThis.fetch;
    return { seen, deps: { fetch, now: () => NOW } };
  };

  it('becomes an https address; so does an lnurl', () => {
    const lnurl = (url: string) => bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2000);
    expect(lnurlEndpoint('Shop@Wallet.Example')).toBe('https://wallet.example/.well-known/lnurlp/shop');
    expect(lnurlEndpoint(lnurl('https://wallet.example/lnurlp/x'))).toBe('https://wallet.example/lnurlp/x');
    for (const bad of ['nope', 'a@localhost', 'a@10.0.0.1', 'a@router.local', lnurl('http://wallet.example/x'), lnurl('https://127.0.0.1/x'), 'lnurl1qqqq']) expect(() => lnurlEndpoint(bad)).toThrow(LnurlError);
  });

  it('may have its callback on another public https host, but never at home or by number', () => {
    expect(parsePayParams(params).callback).toBe(params.callback);
    for (const callback of ['http://pay.provider.example/cb', 'https://localhost/cb', 'https://127.0.0.1/cb', 'https://[::1]/cb', 'https://192.168.1.1/cb', 'https://2130706433/cb', 'https://0x7f.1/cb', 'https://nas.local/cb', 'https://router/cb', 'https://u:p@pay.provider.example/cb', 'ftp://pay.provider.example']) {
      expect(() => parsePayParams({ ...params, callback }), callback).toThrow(LnurlError);
    }
  });

  it('is asked for exactly the total, and told nothing about the order', async () => {
    const { seen, deps } = server();
    const i = await requestInvoice('shop@wallet.example', 1000, deps);
    expect(seen).toEqual(['https://wallet.example/.well-known/lnurlp/shop', 'https://pay.provider.example/cb?x=1&amount=1000000']);
    expect(i).toMatchObject({ host: 'wallet.example', description: 'Café', verify: 'https://pay.provider.example/v', expiresAt: NOW + 3600 });
  });

  it('is turned down for any invoice that fails a check', async () => {
    const pay = (over: object, p: object = {}) => requestInvoice('shop@wallet.example', 1000, server(p, over).deps);
    await expect(pay({ pr: makeInvoice({ sats: 999, metadata: METADATA, at: NOW }) })).rejects.toThrow(/not 1,000/);
    await expect(pay({ pr: makeInvoice({ metadata: 'other', at: NOW }) })).rejects.toThrow(/lightning address/);
    await expect(pay({ pr: undefined, reason: 'No route' })).rejects.toThrow('didn’t give an invoice'); // in our words: theirs could say anything
    await expect(pay({}, { maxSendable: 500_000 })).rejects.toThrow(/1 to 500 sats/);
    const text = ['text/plain', 'Café'], png = ['image/png;base64', 'AA'];
    for (const metadata of [undefined, 'junk', '{}', '[]', JSON.stringify([png]), JSON.stringify([text, text]), JSON.stringify([text, png, ['image/jpeg;base64', 'AA']]), JSON.stringify([['text/plain', 5]])]) await expect(pay({}, { metadata }), metadata).rejects.toThrow(/incomplete/);
    const long = JSON.stringify([['text/plain', 'x'.repeat(300)], png]);
    expect((await pay({ pr: makeInvoice({ metadata: long, at: NOW }) }, { metadata: long })).description).toBe(`${'x'.repeat(119)}…`);
    // A provider that puts a plain description in its invoices is let through: the LUDs no longer ask for the hash.
    expect((await pay({ pr: makeInvoice({ at: NOW }) })).paymentHash).toHaveLength(64);
  });

  it('must describe the payment as LUD-06 says: one text/plain entry in an array of arrays', () => {
    expect(readMetadata('[["text/plain","A\\nshop"],["image/png;base64","x"],["text/long-desc","y"]]')).toBe('A shop');
    for (const bad of [undefined, 7, '', 'A shop', '{}', '[]', '["text/plain","x"]', '[["text/plain"]]', '[["text/plain",1]]', '[["text/plain","a"],["text/plain","b"]]', '[["image/png;base64","x"]]']) expect(() => readMetadata(bad), String(bad)).toThrow(/incomplete/);
  });

  it('is not followed anywhere else, not waited for, and not listened to for ever', async () => {
    const net = new LocalNet();
    try {
      const provider = await net.provider('wallet.example', 'elsewhere.example');
      const deps = { fetch: net.fetch, now: () => NOW, timeLimitMs: 1000 };
      expect((await payParams('shop@wallet.example', 1000, deps)).description).toBe('A shop');
      provider.requests.length = 0;
      // A real redirect, to a page that writes down every visit: it never gets one.
      provider.answer = (res) => res.writeHead(302, { Location: `http://127.0.0.1:${provider.port}/private` }).end();
      await expect(payParams('shop@wallet.example', 1000, deps)).rejects.toThrow(/Couldn’t reach/);
      expect(provider.requests).toEqual([expect.stringMatching(/^GET \/\.well-known\/lnurlp\/shop /)]);
      provider.answer = () => {};
      await expect(payParams('shop@wallet.example', 1000, deps)).rejects.toThrow(/in time/);
      provider.answer = (res) => { res.writeHead(200); res.write('['); }; // starts, and never finishes
      await expect(payParams('shop@wallet.example', 1000, deps)).rejects.toThrow(/in time/);
      provider.answer = (res) => res.writeHead(200).end(`"${'x'.repeat(SIZE_LIMIT)}"`);
      await expect(payParams('shop@wallet.example', 1000, deps)).rejects.toThrow(/too long/);
      provider.answer = (res) => res.writeHead(500).end('lnurl says <b>hello</b>');
      await expect(payParams('shop@wallet.example', 1000, deps)).rejects.toThrow(/error \(500\)/);
    } finally { net.close(); }
  });

  it('a verify address it wouldn’t open is dropped, and a preflight makes no invoice', async () => {
    expect((await requestInvoice('shop@wallet.example', 1000, server({}, { verify: 'https://localhost/v' }).deps)).verify).toBeUndefined();
    const { seen, deps } = server();
    await payParams('shop@wallet.example', 1000, deps);
    expect(seen).toHaveLength(1);
  });

  it('says whether it was paid (LUD-21)', async () => {
    const says = (body: unknown) => ({ fetch: (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch });
    expect(await checkSettled('https://p.example.com/v', says({ status: 'OK', settled: true, preimage: 'AB' }))).toEqual({ settled: true, preimage: 'ab' });
    for (const no of [{ status: 'OK', settled: false, preimage: 'ab' }, { settled: true }, { status: 'ERROR', settled: true }, null, { status: 'OK', settled: 'true' }]) expect(await checkSettled('https://p.example.com/v', says(no))).toEqual({ settled: false });
    expect(await checkSettled('https://localhost/v', says({ status: 'OK', settled: true }))).toEqual({ settled: false });
  });
});
