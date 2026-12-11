/**
 * Shops saved on this TV by an older build ("Save shop"), before shops were followed on Nostr.
 * Nothing new is ever saved here: a shop is followed now (signed in, see ../follow/change.ts). What
 * was saved is never published by itself either: signed in, it shows as "Saved on this TV" in the
 * Favourite shops row, each with Follow, until it is followed (then it goes from here) or "Forget
 * these" clears them all. Signed out, it isn't shown.
 *
 * A favourite is a seller's public key, with the name and picture it was saved with, so it shows at
 * once and a shop that can't be reached right now still has its name.
 */
import type { Market, MerchantProfile } from './model';
import { safeUrl } from './parse';

export interface Favourite {
  pubkey: string;
  /** Where it was saved from. */
  market: Market;
  name: string;
  picture: string;
  addedAt: number;
}

export interface FavouriteStore { load(): unknown; save(shops: Favourite[]): void; clear?(): void }

export const FAVOURITES_KEY = 'sofa-market:favourite-shops';
export const localFavouriteStore = (key = FAVOURITES_KEY): FavouriteStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } },
  save: (shops) => localStorage.setItem(key, JSON.stringify(shops)),
  clear: () => localStorage.removeItem(key),
});

export const MAX_FAVOURITES = 200;

const clean = (v: unknown): Favourite | null => {
  const f = v as Favourite;
  if (!f || typeof f.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(f.pubkey) || (f.market !== 'gamma' && f.market !== 'conduit')) return null;
  return {
    pubkey: f.pubkey,
    market: f.market,
    name: typeof f.name === 'string' ? f.name.slice(0, 60) : '',
    picture: safeUrl(f.picture),
    addedAt: Number.isFinite(f.addedAt) ? f.addedAt : 0,
  };
};

export class Favourites {
  /** In the order they were added, so a shop keeps its place in the row. */
  shops: Favourite[] = [];

  constructor(private readonly store?: FavouriteStore) {
    const loaded = store?.load();
    for (const f of (Array.isArray(loaded) ? loaded : []).map(clean)) {
      if (f && !this.has(f.pubkey) && this.shops.length < MAX_FAVOURITES) this.shops.push(f);
    }
  }

  has(pubkey: string): boolean {
    return this.shops.some((f) => f.pubkey === pubkey);
  }

  find(pubkey: string): Favourite | undefined {
    return this.shops.find((f) => f.pubkey === pubkey);
  }

  /** Followed now: it goes from here. False if there was none, or storage wouldn't take it (then it stays). */
  remove(pubkeys: Iterable<string>): boolean {
    const gone = new Set(pubkeys), next = this.shops.filter((f) => !gone.has(f.pubkey));
    if (next.length === this.shops.length) return false;
    try { if (next.length) this.replace(next); else this.clear(); } catch { return false; }
    return true;
  }

  /** "Forget these": none is kept from now on. Throws if storage won't forget them. */
  clear(): void {
    if (this.store?.clear) this.store.clear(); else this.store?.save([]);
    this.shops = [];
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
