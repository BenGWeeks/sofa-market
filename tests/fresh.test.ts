import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { GAPS_FOR_MS, QUICK_LOOKUP_MS, Catalog } from '../src/lib/market/catalog';
import { Faces, RETRY_MS, keyFragment, standInName, type AskProfiles } from '../src/lib/market/faces';
import { inStock } from '../src/lib/market/model';
import { isPublicHost, parseProduct, safeUrl } from '../src/lib/market/parse';
import { RelaysDownError, type Query } from '../src/lib/nostr/query';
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

  it('a newer version that closes or hides a listing beats an older one from another relay', async () => {
    for (const end of [['status', 'closed'], ['expiration', '1000'], ['visibility', 'hidden'], ['content-warning', 'x']]) {
      const c = catalog([listing('a'), listing('a', [end], NOW + 10)]);
      expect(await titles(c), end[0]).toEqual([]);
      expect(await c.product(address('a'))).toBeNull();
    }
    // Unreadable counts too: whatever the shop meant, the old version isn't it.
    expect(await titles(catalog([listing('a'), signed(MERCHANT_SK, 30402, [['d', 'a'], ['title', 'No price']], '', NOW + 10)]))).toEqual([]);
  });

  it('remembers that a listing was withdrawn when a relay with only the old version answers next', async () => {
    const events = [listing('a', [['status', 'closed']], NOW + 10)];
    const c = new Catalog({ relays: ['wss://r.example'], query: (...a) => fakeQuery(events)(...a) });
    await c.latest();
    events[0] = listing('a');
    expect(await titles(c)).toEqual([]);
    expect((await c.check(address('a'))).product).toBeNull();
  });

  it('an older copy holds back a withdrawal only in the check it came with', async () => {
    const events = [listing('a')];
    const c = new Catalog({ relays: ['wss://r.example'], query: (...a) => fakeQuery(events)(...a) });
    c.remember([parseProduct(listing('a', [], NOW + 10))!]);
    expect(await c.check(address('a'), Date.now(), 0)).toMatchObject({ product: { createdAt: NOW + 10 }, sure: false });
    events.length = 0; // and then nobody has it at all
    expect(await c.check(address('a'), Date.now(), 0)).toEqual({ product: null, sure: true });
    expect(c.withdrawn(address('a'))).toBe(true);
  });

  it('picks the same one of two versions made in the same second, whatever order they come in', async () => {
    const two = [listing('a', [['summary', 'one']]), listing('a', [['summary', 'two']])];
    const want = [...two].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!.tags.at(-1)![1];
    for (const events of [two, [...two].reverse()]) expect((await catalog(events).latest())[0]!.summary).toBe(want);
    const c = new Catalog({ relays: ['wss://r.example'], query: async (_r, f) => (f.kinds?.[0] === 30402 ? [two.shift() ?? listing('b')] : []) });
    await c.latest(); await c.latest();
    expect(c.cached(address('a'))!.summary).toBe(want);
  });

  it('stops showing a listing when its time runs out, even from memory', async () => {
    vi.useFakeTimers({ now: NOW * 1000 });
    const c = catalog([listing('a', [['expiration', String(NOW + 60)]]), listing('b')]);
    expect(await c.recent(100, 1e9)).toHaveLength(2);
    expect((await c.check(address('a'))).product).not.toBeNull();
    vi.setSystemTime((NOW + 61) * 1000);
    expect(c.cached(address('a'))).toBeUndefined();
    expect((await c.check(address('a'), NOW * 1000)).product).toBeNull(); // the last check still stands, the expiry doesn't wait for it
    expect((await c.recent(100, 1e9)).map((p) => p.d)).toEqual(['b']);
    vi.useRealTimers();
  });

  it('a stranger naming the same event can’t undo a shop’s deletion, whoever comes first', async () => {
    const a = listing('a'), stranger = generateSecretKey();
    const mine = signed(MERCHANT_SK, 5, [['e', a.id], ['k', '30402']], '', NOW + 1), theirs = signed(stranger, 5, [['e', a.id], ['k', '30402']], '', NOW + 2);
    for (const deletions of [[mine, theirs], [theirs, mine]]) expect(await titles(catalog([a, ...deletions]))).toEqual([]);
    expect(await titles(catalog([a, theirs]))).toEqual(['Item a']);
  });

  it('opening a listing finds a deletion by address or by event id, with no hint of what kind it was', async () => {
    for (const tag of [['a', address('a')], ['e', listing('a').id]]) {
      const c = catalog([listing('a'), signed(MERCHANT_SK, 5, [tag], '', NOW + 1)]);
      expect(await c.product(address('a')), tag[0]).toBeNull();
    }
  });

  it('a deletion that arrives late counts for lists already in memory', async () => {
    const events = [listing('a'), listing('b')];
    const c = new Catalog({ relays: ['wss://r.example'], query: (...a) => fakeQuery(events)(...a) });
    expect(await c.recent(100)).toHaveLength(2);
    events.push(signed(MERCHANT_SK, 5, [['a', address('a')]], '', NOW + 5));
    await c.check(address('a'));
    expect((await c.recent(100)).map((p) => p.d)).toEqual(['b']);
  });

  it('a listing it no longer has room to remember isn’t “withdrawn”; a closed or deleted one is', async () => {
    const x = listing('x');
    const many = [listing('closed', [['status', 'closed']]), listing('deleted'), ...Array.from({ length: 4001 }, (_, i) => ({ ...x, id: String(i), tags: [['d', `n${i}`], ['title', 'Mug'], ['price', '1', 'SATS']] }))];
    const c = new Catalog({ relays: ['wss://r.example'], query: async (_r, f, o) => { const r = f.kinds?.[0] === 30402 ? many.splice(0) : f['#k'] ? [signed(MERCHANT_SK, 5, [['a', address('deleted')]], '', NOW + 1)] : []; r.forEach((e) => o?.onEvent?.(e)); return r; } });
    await c.latest(5000);
    expect(c.cached(address('n0'))).toBeUndefined();
    expect(c.withdrawn(address('n0'))).toBe(false);
    expect(c.withdrawn(address('closed'))).toBe(true);
    expect(c.withdrawn(address('never-seen'))).toBe(false);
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
    expect(await c.check(address('a'))).toEqual({ product: null, sure: true });
    expect(c.cached(address('a'))).toBeUndefined();
  });

  it('shares one recent read between screens, for a few minutes, but not a failed one', async () => {
    let up = false;
    const query = vi.fn<Query>(async (...a) => { if (!up) throw new RelaysDownError(); return fakeQuery([listing('a'), listing('b')])(...a); });
    const c = new Catalog({ relays: ['wss://r.example'], query });
    const reads = () => query.mock.calls.filter(([, f]) => f.kinds?.[0] === 30402).length;
    await expect(c.recent(500, 1000, 0)).rejects.toThrow();
    up = true;
    await Promise.all([c.recent(500, 1000, 1), c.recent(500, 1000, 2)]);
    expect(await c.recent(120, 1000, 900)).toHaveLength(2);
    expect(reads()).toBe(2); // the failed one and one good one
    await c.recent(120, 1000, 2000);
    expect(reads()).toBe(3);
  });

  it('marks a list as partial when a marketplace’s relay didn’t answer, and asks again when told to, or soon', async () => {
    const market = 'wss://relay.plebeian.example';
    let down = true;
    const query = vi.fn<Query>(async (r, f, o) => { const o0 = o; if (down && f.kinds?.[0] === 30402) o = { ...o, onDone: (all) => o0?.onDone?.(all, [market], false) }; return fakeQuery([listing('a')])(r, f, o); });
    const c = new Catalog({ relays: [market, 'wss://general.example'], marketRelays: [market], query });
    for (const read of [() => c.recent(100), () => c.byTag('x'), () => c.search('item')]) expect(await (await read()).partial).toBe(true);
    // "Not found" isn't "taken down" while we can't ask everyone.
    await expect(c.product(address('nowhere'))).rejects.toThrow(RelaysDownError);
    const missing = vi.fn();
    expect(await c.shippingOptions([`30406:${MERCHANT}:s`], missing)).toEqual([]);
    expect(missing).not.toHaveBeenCalled(); // (this fake only fails for listings)
    down = false;
    // Good enough for the next screen, but not for long, and "Try again" really asks.
    const asked = () => query.mock.calls.filter(([, f]) => f.kinds?.[0] === 30402 && f.limit === 500).length;
    const before = asked(), now = Date.now();
    expect(await (await c.recent(500, 180_000, now + 1000)).partial).toBe(true);
    expect(asked()).toBe(before);
    await c.recent(500, 180_000, now + GAPS_FOR_MS + 1000);
    expect(asked()).toBe(before + 1);
    c.forgetGaps();
    expect(await (await c.recent(100)).partial).toBe(false);
    expect(await c.product(address('nowhere'))).toBeNull();
    expect(query.mock.calls.every(([, , o]) => o?.key?.[0] === market)).toBe(true);
  });

  it('shows the first answer at once, and gives the next screen everything', async () => {
    let finish!: () => void;
    const c = new Catalog({ relays: ['wss://r.example'], query: async (r, f, o) => {
      if (f.kinds?.[0] !== 30402) return [];
      finish = () => o?.onDone?.([listing('a'), listing('b')], [], true);
      return [listing('a')];
    } });
    expect((await c.recent(100)).map((p) => p.d)).toEqual(['a']);
    finish();
    await vi.waitFor(async () => expect((await c.recent(100)).map((p) => p.d).sort()).toEqual(['a', 'b']));
  });

  it('waits for every listing asked for, not just for enough events', async () => {
    let enough: boolean[] = [];
    const want = listing('want'), also = listing('also');
    const c = new Catalog({ relays: ['wss://r.example'], query: async (_r, f, o) => {
      if (f.kinds?.[0] !== 30402) return [];
      const sent = [want, listing('want', [], NOW - 5), listing('want', [], NOW - 9), listing('other'), also];
      enough = sent.map((e) => { o?.onEvent?.(e); return !!o?.enough?.(0); });
      return sent;
    } });
    expect((await c.byAddresses([address('want'), address('also')])).map((p) => p.d).sort()).toEqual(['also', 'want']);
    expect(enough).toEqual([false, false, false, false, true]);
  });

  it('groups sizes and colours in the featured list too', async () => {
    const curator = generateSecretKey();
    const size = (d: string) => listing(d, [['type', 'variation'], ['a', address('shoe')]]);
    const list = signed(curator, 30405, [['d', 'featured_products'], ...['s9', 's10', 'mug'].map((d) => ['a', address(d)])]);
    const c = new Catalog({ relays: ['wss://r.example'], query: fakeQuery([list, listing('shoe', [['type', 'variable']]), size('s9'), size('s10'), listing('mug')]), curatorPubkey: getPublicKey(curator) });
    expect((await c.featured()).map((p) => p.d)).toEqual(['shoe', 'mug']);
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

  it('doesn’t keep the first screen waiting for a main listing nobody has', async () => {
    const query = vi.fn<Query>(fakeQuery([size('s9', '9'), size('s10', '10')]));
    const c = new Catalog({ relays: ['wss://r.example'], query });
    const lookups = () => query.mock.calls.filter(([, f]) => f['#d']).map(([, , o]) => o?.maxWaitMs);
    expect(await c.recent(100)).toHaveLength(1);
    expect(lookups()).toContain(QUICK_LOOKUP_MS);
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

  it('reads a huge listing quickly, and no more of it than it shows', () => {
    const many = (n: number, f: (i: number) => string[]) => Array.from({ length: n }, (_, i) => f(i));
    const big = { ...listing('a'), tags: [['d', 'a'], ['title', 'T'], ['price', '1', 'SATS'], ...many(300, (i) => ['image', `https://img.example/${i}.png`]), ...many(300, (i) => ['spec', `k${i}`, 'v']), ...many(300, (i) => ['shipping_option', `30406:${MERCHANT}:${i}`])] };
    const p = parseProduct(big)!;
    expect([p.images.length, p.specs.length, p.shipping.length]).toEqual([24, 30, 30]);
    expect(parseProduct({ ...big, tags: [...big.tags, ...many(200, () => ['t', 'x'])] })).toBeNull();
  });

  it('drops marks that reorder or hide text', () => {
    expect(parseProduct(signed(MERCHANT_SK, 30402, [['d', 'a'], ['title', '\u202eMug\u200b \u2066Shop\ufeff'], ['price', '1', 'SATS']]))!.title).toBe('Mug Shop');
    expect(keyFragment(MERCHANT)).toMatch(/^npub1[0-9a-z]{5}…[0-9a-z]{6}$/);
  });

  it('knows rent from a price, and "not stated" from physical', () => {
    const p = (extra: string[][]) => parseProduct(signed(MERCHANT_SK, 30402, [['d', 'a'], ['title', 'T'], ...extra]))!;
    expect(p([['price', '1600', 'EUR', 'month']]).per).toBe('month');
    const per = (v: string) => p([['price', '5', 'EUR', v]]).per;
    expect(['D', 'W', 'M', 'Y', 'H'].map(per)).toEqual(['day', 'week', 'month', 'year', 'hour']); // the Gamma spec's units
    expect(['Hour', 'monthly', 'per year', 'request', '1,000 tokens', 'Per 1 minute ', 'per_unit'].map(per)).toEqual(['hour', 'month', 'year', 'request', '1,000 tokens', '1 minute', 'unit']);
    expect(['one_time', 'single', '', '1', 'sats', 'USDC', 'free with optional tip'].map(per).filter(Boolean)).toEqual([]);
    expect(['30d', 'fortnight', 'every full moon', 'constructor'].map(per)).toEqual(Array(4).fill('recurring'));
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
    expect(ask.mock.calls[0]![0]).toEqual([A, B].sort()); // in key order, whatever order they were seen in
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
    vi.useFakeTimers();
    faces.want([A]);
    await vi.advanceTimersByTimeAsync(50);
    expect(faces.get(A).status).toBe('none');
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]! + 100);
    expect(faces.get(A).name).toBe('Back');
    vi.useRealTimers();
  });

  it('asks again for a name one lookup missed, less and less often, and never for one it found', async () => {
    vi.useFakeTimers();
    const asked: string[][] = [];
    const faces = new Faces({ ask: async (p, f) => { asked.push(p); if (p.includes(A)) f({ pubkey: A, name: 'Bean Shop', picture: '' } as never, 1); } });
    faces.want([A, B]);
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]! - 100);
    faces.want([A, B]); // on another page meanwhile: too soon
    await vi.advanceTimersByTimeAsync(50);
    expect(asked).toEqual([[A, B].sort()]);
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]! + RETRY_MS[1]! + RETRY_MS[2]!);
    expect(asked.slice(1)).toEqual([[B], [B], [B]]);
    await vi.advanceTimersByTimeAsync(RETRY_MS[3]! * 3);
    expect(asked).toHaveLength(4); // no more by itself…
    faces.want([B]);
    await vi.advanceTimersByTimeAsync(50);
    expect(asked).toHaveLength(5); // …only when it is on screen again
    vi.useRealTimers();
  });

  it('keeps only so many in memory', async () => {
    const faces = new Faces({ ask: async (p, f) => p.forEach((pubkey) => f({ pubkey, name: 'x', picture: '' } as never, 1)) });
    const key = (n: number) => n.toString(16).padStart(64, '0');
    for (let n = 0; n < 4000; n++) faces.learn({ pubkey: key(n), name: `Shop ${n}`, picture: '' });
    expect(faces.get(key(0)).status).toBe('loading'); // forgotten, so it would be asked for again
    expect(faces.get(key(3999)).name).toBe('Shop 3999');
  });
});
