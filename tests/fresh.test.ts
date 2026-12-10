import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Catalog } from '../src/lib/market/catalog';
import { Faces, standInName, type AskProfiles } from '../src/lib/market/faces';
import { inStock } from '../src/lib/market/model';
import { isPublicHost, parseProduct, safeUrl } from '../src/lib/market/parse';
import { RelaysDownError } from '../src/lib/nostr/query';
import { lnurlEndpoint } from '../src/lib/pay/lnurl';
import { MERCHANT, MERCHANT_SK, fakeQuery, signed } from './helpers/fakes';

const NOW = 1_765_000_000;
const listing = (d: string, extra: string[][] = [], at = NOW, sk = MERCHANT_SK) => signed(sk, 30402, [['d', d], ['title', `Item ${d}`], ['price', '10', 'SATS'], ...extra], '', at);
const catalog = (events: Parameters<typeof fakeQuery>[0]) => new Catalog({ relays: ['wss://r.example'], query: fakeQuery(events) });
const titles = async (c: Catalog) => (await c.latest()).map((p) => p.title).sort();
const address = (d: string) => `30402:${MERCHANT}:${d}`;

describe('listing freshness', () => {
  it('drops what has expired or the shop has closed, and marks what is sold', () => {
    const status = (s: string) => parseProduct(listing('a', [['status', s]]), NOW);
    for (const s of ['deleted', 'Inactive', 'closed', 'COMPLETED', 'hidden']) expect(status(s), s).toBeNull();
    for (const s of ['sold', 'taken', 'reserved']) expect(inStock(status(s)!), s).toBe(false);
    for (const s of ['active', 'OPEN', '', 'available']) expect(inStock(status(s)!), s).toBe(true);
    expect(parseProduct(listing('a', [['expiration', String(NOW - 1)]]), NOW)).toBeNull();
    expect(parseProduct(listing('a', [['expiration', String(NOW + 60)]]), NOW)).not.toBeNull();
    expect(parseProduct(listing('a', [['expiration', 'soon']]), NOW)).not.toBeNull();
  });

  it('honours a shop’s own deletions only, and a listing put back later', async () => {
    const stranger = generateSecretKey();
    const gone = listing('gone'), byId = listing('by-id');
    expect(await titles(catalog([
      gone, byId, listing('kept'), listing('back', [], NOW + 100),
      signed(MERCHANT_SK, 5, [['a', address('gone')], ['k', '30402']], '', NOW + 1),
      signed(MERCHANT_SK, 5, [['e', byId.id], ['k', '30402']], '', NOW + 1),
      signed(MERCHANT_SK, 5, [['a', address('back')], ['k', '30402']], '', NOW + 1),
      signed(stranger, 5, [['a', address('kept')], ['e', listing('kept').id], ['k', '30402']], '', NOW + 1),
    ]))).toEqual(['Item back', 'Item kept']);
  });

  it('never goes back to an older version than one it has seen', async () => {
    const events = [listing('a', [['summary', 'new']], NOW + 10)];
    const c = new Catalog({ relays: ['wss://r.example'], query: (...a) => fakeQuery(events)(...a) });
    expect((await c.latest())[0]!.summary).toBe('new');
    events[0] = listing('a', [['summary', 'old']], NOW);
    expect((await c.latest())[0]!.summary).toBe('new');
  });

  it('notices when a listing on screen has since been taken down', async () => {
    const events = [listing('a')];
    const c = new Catalog({ relays: ['wss://r.example'], query: (...a) => fakeQuery(events)(...a) });
    await c.latest();
    events.push(signed(MERCHANT_SK, 5, [['a', address('a')]], '', NOW + 5));
    expect(await c.product(address('a'))).not.toBeNull(); // from memory, at once
    expect(await c.product(address('a'), true)).toBeNull();
    expect(c.cached(address('a'))).toBeUndefined();
  });

  it('shares one recent read between screens, for a few minutes, but not a failed one', async () => {
    const query = vi.fn(fakeQuery([listing('a'), listing('b')]));
    const c = new Catalog({ relays: ['wss://r.example'], query });
    const reads = () => query.mock.calls.filter(([, f]) => f.kinds?.[0] === 30402).length;
    query.mockRejectedValueOnce(new RelaysDownError());
    await expect(c.recent(500, 1000, 0)).rejects.toThrow();
    await Promise.all([c.recent(500, 1000, 1), c.recent(500, 1000, 2)]);
    expect(await c.recent(120, 1000, 900)).toHaveLength(2);
    expect(reads()).toBe(2); // the failed one and one good one
    await c.recent(120, 1000, 2000);
    expect(reads()).toBe(3);
  });

  it('says when the relays are down instead of looking empty, and can try again', async () => {
    let up = false;
    const query = fakeQuery([listing('a')]);
    const c = new Catalog({ relays: ['wss://r.example'], query: async (...a) => { if (!up) throw new RelaysDownError(); return query(...a); }, curatorPubkey: 'c'.repeat(64) });
    await expect(c.latest()).rejects.toThrow(RelaysDownError);
    await expect(c.product(address('a'))).rejects.toThrow(RelaysDownError);
    up = true;
    expect(await titles(c)).toEqual(['Item a']);
  });
});

describe('sizes and colours', () => {
  const size = (d: string, label: string, extra: string[][] = []) => listing(d, [['type', 'variation', 'physical'], ['a', address('shoe')], ['spec', 'Size', label], ...extra]);
  const shoe = listing('shoe', [['type', 'variable', 'physical']]);

  it('shows one card for a thing and its options', async () => {
    const c = catalog([shoe, size('s9', '9'), size('s10', '10'), listing('mug')]);
    expect(await titles(c)).toEqual(['Item mug', 'Item shoe']);
    const main = await c.product(address('shoe'));
    expect(main!.hasOptions).toBe(true);
    expect((await c.optionsOf(main!)).map((o) => o.specs[0]![1]).sort()).toEqual(['10', '9']);
  });

  it('fetches the main listing when only options were found, or shows one option if it is gone', async () => {
    const all = [shoe, size('s9', '9'), size('s10', '10')];
    const onlyOptions = (events: typeof all) => new Catalog({ relays: ['wss://r.example'], query: async (r, f, o) => (await fakeQuery(events)(r, f, o)).filter((e) => f['#d'] || e !== shoe) });
    expect((await onlyOptions(all).latest()).map((p) => p.title)).toEqual(['Item shoe']);
    expect(await onlyOptions(all.slice(1)).latest()).toHaveLength(1);
  });

  it('ignores a claim to belong to another shop’s listing', () => {
    expect(parseProduct(listing('x', [['type', 'variation'], ['a', `30402:${'b'.repeat(64)}:shoe`]]))!.parent).toBe('');
  });

  it('drops repeated specs and shipping references, which would break the page', () => {
    const ship = `30406:${MERCHANT}:s`;
    const p = parseProduct(listing('a', [['spec', 'Size', 'L'], ['spec', 'Size', 'L'], ['spec', 'Size', 'M'], ['shipping_option', ship], ['shipping_option', ship, '5']]))!;
    expect(p.specs).toEqual([['Size', 'L'], ['Size', 'M']]);
    expect(p.shipping).toEqual([{ coord: ship, extraCost: 0 }]);
  });

  it('knows rent from a price, and "not stated" from physical', () => {
    const p = (extra: string[][]) => parseProduct(signed(MERCHANT_SK, 30402, [['d', 'a'], ['title', 'T'], ...extra]))!;
    expect(p([['price', '1600', 'EUR', 'month']]).per).toBe('month');
    expect(p([['price', '5', 'EUR', 'one_time']]).per).toBe('');
    expect(p([['price', '5', 'EUR']]).formatStated).toBe(false);
    expect(p([['price', '5', 'EUR'], ['type', 'simple', 'digital']])).toMatchObject({ format: 'digital', formatStated: true });
  });
});

describe('addresses from strangers', () => {
  it('only ever point at the public internet', () => {
    for (const bad of ['192.168.1.1', '127.0.0.1', '8.8.8.8', '[::1]', '[fd00::1]', 'localhost', 'router', 'nas.local', 'printer.lan', 'fritz.home', 'a.internal', 'x.localhost', 'nas.local.', '192.168.1.1.nip.io', '10-0-0-1.sslip.io']) {
      expect(isPublicHost(bad), bad).toBe(false);
      expect(safeUrl(`https://${bad}/a.jpg`), bad).toBe('');
    }
    // However the number is written: the browser would read these as 127.0.0.1 and 192.168.0.1.
    for (const odd of ['https://2130706433/', 'https://0x7f.1/', 'https://0300.0250.1/']) expect(safeUrl(odd), odd).toBe('');
    expect(safeUrl('https://cdn.nostrcheck.me/a.png')).toBe('https://cdn.nostrcheck.me/a.png');
    expect(safeUrl('https://1and1.com/a.png')).not.toBe('');
  });
  it('goes for lightning addresses too', () => {
    expect(() => lnurlEndpoint('pay@nas.local')).toThrow();
    expect(() => lnurlEndpoint('pay@192.168.1.10')).toThrow();
    expect(lnurlEndpoint('pay@wallet.example')).toBe('https://wallet.example/.well-known/lnurlp/pay');
  });
});

describe('shop names', () => {
  const A = getPublicKey(generateSecretKey()), B = getPublicKey(generateSecretKey());
  const store = (initial: unknown = {}) => { const s = { data: initial, load: () => s.data, save: (f: unknown) => { s.data = f; } }; return s; };
  const wait = () => new Promise((r) => setTimeout(r, 45));

  it('is "loading", never nameless, until the lookup ends; then gets a stand-in', async () => {
    let end!: () => void, found!: Parameters<AskProfiles>[1];
    const faces = new Faces({ ask: (_p, f) => { found = f; return new Promise((r) => { end = r; }); } });
    expect(faces.get(A)).toMatchObject({ status: 'loading', name: '' });
    faces.want([A, B]);
    await wait();
    found({ pubkey: A, name: 'Bean Shop', picture: '' } as never, 5); // shown before the lookup ends
    expect(faces.get(A)).toMatchObject({ status: 'known', name: 'Bean Shop' });
    expect(faces.get(B).status).toBe('loading');
    end();
    await wait();
    expect(faces.get(B)).toMatchObject({ status: 'none', name: standInName(B) });
    expect(standInName(B)).toMatch(/^Shop npub1[0-9a-z]{4}…$/);
  });

  it('asks for everyone on screen together, once', async () => {
    const ask = vi.fn<AskProfiles>(async () => {});
    const faces = new Faces({ ask });
    faces.want([A]); faces.want([B]); faces.want([A, B]);
    await wait();
    faces.want([A, B]);
    await wait();
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0]![0]).toEqual([A, B]);
  });

  it('remembers names between visits, shows them at once and still refreshes them', async () => {
    vi.useFakeTimers();
    const s = store();
    const first = new Faces({ ask: async (_p, f) => f({ pubkey: A, name: 'Bean Shop', picture: 'https://img.example/a.png' } as never, 5), store: s });
    first.want([A]);
    await vi.advanceTimersByTimeAsync(2000);
    const ask = vi.fn<AskProfiles>(async (_p, f) => f({ pubkey: A, name: 'New Bean Shop', picture: '' } as never, 9));
    const next = new Faces({ ask, store: s });
    expect(next.get(A)).toMatchObject({ status: 'known', name: 'Bean Shop' });
    next.want([A]);
    await vi.advanceTimersByTimeAsync(100);
    expect(next.get(A).name).toBe('New Bean Shop');
    next.learn({ pubkey: A, name: 'Older', picture: '' }, 7);
    expect(next.get(A).name).toBe('New Bean Shop');
    vi.useRealTimers();
  });

  it('copes with a spoiled store, and asks again after a failed lookup', async () => {
    const faces = new Faces({ ask: vi.fn<AskProfiles>().mockRejectedValueOnce(new Error('down')).mockImplementation(async (_p, f) => f({ pubkey: A, name: 'Back', picture: '' } as never, 1)), store: store({ nope: { name: 'x' }, [B]: { name: 'B', picture: 'http://192.168.0.1/x.png' }, [A]: null }) });
    expect(faces.get(B)).toEqual({ status: 'known', name: 'B', picture: '' });
    faces.want([A]);
    await wait();
    expect(faces.get(A).status).toBe('none');
    faces.want([A]);
    await wait();
    expect(faces.get(A).name).toBe('Back');
  });
});
