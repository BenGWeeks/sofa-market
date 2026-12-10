/** Test doubles. The "phone" here is a local key made per test: real code never has one. */
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Product } from '../../src/lib/market/model';
import type { Query } from '../../src/lib/nostr/relays';
import type { RemoteSigner } from '../../src/lib/nostr/signer';

export interface FakeSigner extends RemoteSigner { pubkey: string; calls: string[] }

export function fakeSigner(sk: Uint8Array = generateSecretKey()): FakeSigner {
  const calls: string[] = [];
  const pubkey = getPublicKey(sk);
  return {
    pubkey,
    calls,
    getPublicKey: async () => { calls.push('getPublicKey'); return pubkey; },
    signEvent: async (t: EventTemplate) => { calls.push(`sign:${t.kind}`); return finalizeEvent(t, sk); },
    nip44Encrypt: async (peer, pt) => { calls.push('nip44Encrypt'); return encrypt(pt, getConversationKey(sk, peer)); },
    nip44Decrypt: async (peer, ct) => { calls.push('nip44Decrypt'); return decrypt(ct, getConversationKey(sk, peer)); },
  };
}

/** A relay double: returns stored events matching a filter's kinds, authors, every #x tag and limit (newest first), as relays do. */
export function fakeQuery(events: NostrEvent[], log: Filter[] = []): Query {
  return async (_relays, f, options) => {
    log.push(f);
    const found = events.filter((e) =>
      (!f.kinds || f.kinds.includes(e.kind))
      && (!f.authors || f.authors.includes(e.pubkey))
      && Object.entries(f).filter(([k]) => k.startsWith('#')).every(([k, want]) => e.tags.some((t) => t[0] === k[1] && (want as string[]).includes(t[1]!))))
      .sort((a, b) => b.created_at - a.created_at).slice(0, f.limit);
    for (const e of found) options?.onEvent?.(e);
    options?.onDone?.(found, [], true);
    return found;
  };
}

export const MERCHANT_SK = generateSecretKey();
export const MERCHANT = getPublicKey(MERCHANT_SK);

export function signed(sk: Uint8Array, kind: number, tags: string[][], content = '', created_at = 1_765_000_000): NostrEvent {
  return finalizeEvent({ kind, tags, content, created_at }, sk);
}

/** A listing shaped like Plebeian Market writes them (src/publish/products.tsx). */
export function plebeianListing(sk = MERCHANT_SK, d = 'product_1', extra: string[][] = []): NostrEvent {
  return signed(sk, 30402, [
    ['d', d], ['title', 'Hand-thrown mug'], ['price', '21000', 'SATS'], ['type', 'simple', 'physical'],
    ['visibility', 'on-sale'], ['stock', '3'], ['summary', 'A mug'],
    ['image', 'https://img.example/b.jpg', '800x600', '1'], ['image', 'https://img.example/a.jpg', '800x600', '0'],
    ['t', 'Pottery'], ['t', 'kitchen'], ['spec', 'Colour', 'Blue'],
    ['shipping_option', `30406:${getPublicKey(sk)}:ship1`, '500'],
    ['client', 'Plebeian Market', '31990:abc:def', 'wss://relay.example'], ...extra,
  ], '# A mug\nMade by hand.');
}

/** A listing shaped like Conduit writes them (product-event-drafts.ts): URL-only images, lowercase t. */
export function conduitListing(sk = MERCHANT_SK, d = 'c-1'): NostrEvent {
  return signed(sk, 30402, [
    ['d', d], ['title', 'Wool socks'], ['price', '12.5', 'USD'], ['type', 'simple', 'physical'],
    ['summary', 'Warm socks'], ['stock', '10'], ['image', 'https://img.example/socks.jpg'], ['t', 'clothing'],
    ['shipping_option', `30406:${getPublicKey(sk)}:conduit-default`],
    ['client', 'Conduit Merchant Portal', '31990:abc:merchant', 'wss://relay.example'],
  ], 'Warm socks');
}

export const sampleProduct = (over: Partial<Product> = {}): Product => ({
  address: `30402:${MERCHANT}:p1`, id: 'e'.repeat(64), pubkey: MERCHANT, d: 'p1', createdAt: 1, title: 'Mug', summary: '', description: '',
  images: [], price: { amount: 1000, currency: 'SATS' }, per: '', tags: [], specs: [], stock: 5, sold: false, expires: 0, formatStated: true, hasOptions: false, parent: '', visibility: 'on-sale', format: 'physical',
  shipping: [{ coord: `30406:${MERCHANT}:ship1`, extraCost: 0 }], client: 'Plebeian Market', market: 'gamma', contentWarning: false, test: false, ...over,
});

/** A BOLT11-looking string whose HRP says `sats` (enough for the amount check; never a real invoice). */
export const fakeInvoice = (sats: number): string => `lnbc${sats * 10}n1pfaketestinvoiceqqqq`;

import { emptyDelivery, type Delivery } from '../../src/lib/market/order';
import type { ShippingOption } from '../../src/lib/market/model';

/** Made-up delivery details for tests (no real person or place). */
export const delivery: Delivery = { ...emptyDelivery(), name: 'Test Buyer', street: '1 Test Street', city: 'Testville', postcode: 'TE1 1ST', country: 'gb', email: 'buyer@example.com' };
export const ship: ShippingOption = { coord: `30406:${MERCHANT}:ship1`, pubkey: MERCHANT, d: 'ship1', title: 'Post', price: { amount: 2000, currency: 'SATS' }, countries: [], service: 'standard', duration: '' };
