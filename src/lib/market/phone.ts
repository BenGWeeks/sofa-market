/**
 * "Buy on your phone": the QR code that opens a listing where it can be bought.
 *
 * Each address pattern below was checked against the live site with real listings (10 Dec 2026)
 * and against the marketplace's own source. A shop only sees orders made in its own
 * marketplace's way, so we name a marketplace only when the listing shows where it came from:
 *  - the app that published it (the NIP-89 `client` tag), or
 *  - an id only Plebeian's editor writes (`product_<ms>_<random>`), or Shopstr's own `shopstr` tag.
 * Everything else gets a plain Nostr link, which any app that shows Nostr listings can open.
 *
 * The shop chooses a listing's id, and not every id survives being put in a link: the format takes
 * up to 255 bytes, and a reader may drop an invisible mark at the start, which would open some
 * other listing. So a link by id is offered only if reading it back gives exactly the same id;
 * otherwise it is a link to this exact event.
 */
import { decode, naddrEncode, neventEncode } from 'nostr-tools/nip19';
import { KIND, type Product } from './model';

export type Marketplace = 'plebeian' | 'conduit' | 'shopstr';

export const MARKETPLACES: Record<Marketplace, { label: string; url: (p: Pick<Product, 'id' | 'pubkey' | 'd'>) => string | null }> = {
  // Plebeian's product pages take the event id, so it must be the newest version's.
  plebeian: { label: 'Plebeian Market', url: (p) => `https://plebeian.market/products/${p.id}` },
  conduit: { label: 'Conduit Market', url: (p) => under('https://shop.conduit.market/products/', naddr(p)) },
  shopstr: { label: 'Shopstr', url: (p) => under('https://shopstr.market/listing/', naddr(p)) },
};

const under = (base: string, code: string | null): string | null => code && base + code;

/** A link to the listing's address, or null if it wouldn't lead back to exactly this one. */
export function naddr(p: Pick<Product, 'pubkey' | 'd'>, relays: string[] = []): string | null {
  try {
    const code = naddrEncode({ kind: KIND.PRODUCT, pubkey: p.pubkey, identifier: p.d, relays });
    const back = decode(code);
    return back.type === 'naddr' && back.data.identifier === p.d && back.data.pubkey === p.pubkey && back.data.kind === KIND.PRODUCT ? code : null;
  } catch {
    return null;
  }
}

export function marketplaceOf(p: Pick<Product, 'client' | 'd' | 'tags'>): Marketplace | null {
  if (p.client) {
    if (/^plebeian(\s+market)?$/i.test(p.client)) return 'plebeian';
    if (/^conduit\b/i.test(p.client)) return 'conduit';
    return /^shopstr$/i.test(p.client) ? 'shopstr' : null;
  }
  if (/^product_\d{13}_[0-9a-z]{1,8}$/.test(p.d)) return 'plebeian';
  return p.tags.includes('shopstr') ? 'shopstr' : null;
}

/** What the QR code says. `marketplace` is null for a plain Nostr link, which needs a Nostr app. */
export function phoneLink(p: Product, relays: string[] = []): { text: string; marketplace: string | null } {
  const m = marketplaceOf(p), url = m && MARKETPLACES[m].url(p);
  if (m && url) return { text: url, marketplace: MARKETPLACES[m].label };
  const near = relays.slice(0, 2);
  return { text: `nostr:${naddr(p, near) ?? neventEncode({ id: p.id, relays: near, author: p.pubkey, kind: KIND.PRODUCT })}`, marketplace: null };
}
