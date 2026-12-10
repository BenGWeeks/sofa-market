/**
 * Favourite shops, kept only on this TV. Works without signing in, and nothing is published: a
 * Nostr follow list is public, so it would tell everyone where you shop.
 *
 * A favourite is a shop's pubkey on one marketplace. Its name and picture are remembered too,
 * so the row shows at once and a shop that can't be reached right now still has its name.
 */
import type { Market, MerchantProfile } from './model';

export interface Favourite {
  pubkey: string;
  market: Market;
  name: string;
  picture: string;
  addedAt: number;
}

export interface FavouriteStore { load(): unknown; save(shops: Favourite[]): void }

export const localFavouriteStore = (key = 'sofa-market:favourite-shops'): FavouriteStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } },
  save: (shops) => localStorage.setItem(key, JSON.stringify(shops)),
});

export const MAX_FAVOURITES = 200;

const clean = (v: unknown): Favourite | null => {
  const f = v as Favourite;
  if (!f || typeof f.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(f.pubkey) || (f.market !== 'gamma' && f.market !== 'conduit')) return null;
  return {
    pubkey: f.pubkey,
    market: f.market,
    name: typeof f.name === 'string' ? f.name.slice(0, 60) : '',
    picture: typeof f.picture === 'string' && f.picture.startsWith('https://') ? f.picture : '',
    addedAt: Number.isFinite(f.addedAt) ? f.addedAt : 0,
  };
};

export class Favourites {
  /** In the order they were added, so a shop keeps its place in the row. */
  shops: Favourite[] = [];

  constructor(private readonly store?: FavouriteStore) {
    const loaded = store?.load();
    for (const f of (Array.isArray(loaded) ? loaded : []).map(clean)) {
      if (f && !this.has(f.pubkey, f.market)) this.shops.push(f);
    }
  }

  has(pubkey: string, market: Market): boolean {
    return this.shops.some((f) => f.pubkey === pubkey && f.market === market);
  }

  /** This seller's favourite on any marketplace, if there is one. */
  find(pubkey: string): Favourite | undefined {
    return this.shops.find((f) => f.pubkey === pubkey);
  }

  /** Add or remove. Returns whether the shop is a favourite now. Throws if it can't be stored. */
  toggle(shop: { pubkey: string; market: Market; name?: string; picture?: string }, now = Date.now()): boolean {
    const had = this.has(shop.pubkey, shop.market);
    const entry = had ? null : clean({ ...shop, addedAt: now });
    if (!had && !entry) throw new Error('Not a shop');
    if (!had && this.shops.length >= MAX_FAVOURITES) throw new Error(`Up to ${MAX_FAVOURITES} favourite shops fit. Remove one first.`);
    this.replace(had ? this.shops.filter((f) => !(f.pubkey === shop.pubkey && f.market === shop.market)) : [...this.shops, entry!]);
    return !had;
  }

  /**
   * Take newer names and pictures from the relays. A missing name or picture never wipes what
   * is remembered: the profile may simply not have arrived. Returns whether anything changed.
   */
  refresh(profiles: ReadonlyMap<string, Pick<MerchantProfile, 'name' | 'picture'>>): boolean {
    let changed = false;
    const next = this.shops.map((f) => {
      const p = profiles.get(f.pubkey);
      const updated = clean({ ...f, name: p?.name || f.name, picture: p?.picture || f.picture })!;
      if (updated.name === f.name && updated.picture === f.picture) return f;
      changed = true;
      return updated;
    });
    if (changed) this.replace(next);
    return changed;
  }

  /** Store first: if that fails, what's on screen still matches what's kept. */
  private replace(shops: Favourite[]): void {
    this.store?.save(shops);
    this.shops = shops;
  }
}
