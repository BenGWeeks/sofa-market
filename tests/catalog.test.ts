import { describe, expect, it } from 'vitest';
import type { Filter } from 'nostr-tools/filter';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Catalog } from '../src/lib/market/catalog';
import { MERCHANT, MERCHANT_SK, conduitListing, fakeQuery, plebeianListing, signed } from './helpers/fakes';

const CURATOR_SK = generateSecretKey();
const CURATOR = getPublicKey(CURATOR_SK);
const OTHER_SK = generateSecretKey();

const events = [
  plebeianListing(),
  signed(MERCHANT_SK, 30402, [['d', 'product_1'], ['title', 'Old mug'], ['price', '1', 'SATS']], '', 1_000), // older version
  conduitListing(OTHER_SK),
  plebeianListing(OTHER_SK, 'nsfw', [['content-warning', 'nsfw']]),
  signed(MERCHANT_SK, 0, [], JSON.stringify({ name: 'Mug Shop', lud16: 'mugs@wallet.example' })),
  signed(MERCHANT_SK, 30406, [['d', 'ship1'], ['title', 'Post'], ['price', '500', 'SATS'], ['country', 'GBR']]),
  signed(CURATOR_SK, 30405, [['d', 'featured_products'], ['title', 'Featured'], ['a', `30402:${getPublicKey(OTHER_SK)}:c-1`], ['a', `30402:${MERCHANT}:product_1`]]),
];

describe('Catalog (fake relays)', () => {
  it('lists newest versions, hides sensitive listings', async () => {
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery(events) });
    const list = await c.latest();
    expect(list.map((p) => p.title).sort()).toEqual(['Hand-thrown mug', 'Wool socks']);
  });

  it('honours a curator featured list in its order, and its mute list', async () => {
    const muted = signed(CURATOR_SK, 10000, [['p', getPublicKey(OTHER_SK)]]);
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery([...events, muted]), curatorPubkey: CURATOR });
    expect((await c.featured()).map((p) => p.title)).toEqual(['Hand-thrown mug']);
    const c2 = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery(events), curatorPubkey: CURATOR });
    expect((await c2.featured()).map((p) => p.title)).toEqual(['Wool socks', 'Hand-thrown mug']);
  });

  it('derives shops and categories, searches, and reads profiles and shipping', async () => {
    const log: Filter[] = [];
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery(events, log) });
    const list = await c.latest();
    expect(Catalog.shops(list)).toHaveLength(2);
    expect(Catalog.categories(list).map((x) => x.tag)).toContain('pottery');
    expect((await c.search('wool')).map((p) => p.title)).toEqual(['Wool socks']);
    expect((await c.byTag('pottery')).map((p) => p.title)).toEqual(['Hand-thrown mug']);
    expect((await c.profile(MERCHANT))?.name).toBe('Mug Shop');
    expect(await c.freshLud16(MERCHANT)).toBe('mugs@wallet.example');
    expect((await c.shippingOptions([`30406:${MERCHANT}:ship1`]))[0]?.countries).toEqual(['GBR']);
    // Read-only: only REQ filters were issued (nothing here can publish).
    expect(log.length).toBeGreaterThan(0);
  });
});
