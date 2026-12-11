/**
 * Shops saved on this TV by an older build ("Save shop"). Nothing new is ever saved: a shop is
 * followed on Nostr now. What was saved is read back strictly, goes once followed, and "Forget these"
 * clears it all.
 */
import { describe, expect, it } from 'vitest';
import { Favourites, MAX_FAVOURITES, type Favourite, type FavouriteStore } from '../src/lib/market/favourites';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
function memory(initial: unknown = []) {
  let kept: string | null = JSON.stringify(initial);
  const store: FavouriteStore = { load: () => JSON.parse(kept ?? '[]') as unknown, save: (s) => { kept = JSON.stringify(s); }, clear: () => { kept = null; } };
  return { store, kept: () => (kept === null ? null : JSON.parse(kept) as Favourite[]) };
}
const shop = { pubkey: A, market: 'gamma' as const, name: 'Mug Shop', picture: 'https://img.example/mug.png', addedAt: 5 };

describe('shops saved on this TV', () => {
  it('can no longer be saved: there is no way to add one', () => {
    expect(Object.getOwnPropertyNames(Favourites.prototype).sort()).toEqual(['clear', 'constructor', 'find', 'has', 'refresh', 'remove', 'replace']);
  });

  it('reads what an older build saved, once per seller, whichever marketplace it was saved from', () => {
    const f = new Favourites(memory([shop, { ...shop, market: 'conduit' }]).store);
    expect(f.shops).toEqual([shop]);
    expect(f.has(A)).toBe(true);
  });

  it('a shop followed now goes (only those), and the last one takes the key with it', () => {
    const m = memory([shop, { ...shop, pubkey: B, name: 'Quiet Shop' }]);
    const f = new Favourites(m.store);
    expect(f.remove(['c'.repeat(64)])).toBe(false);
    expect(f.remove([A])).toBe(true);
    expect(m.kept()!.map((s) => s.pubkey)).toEqual([B]);
    expect(new Favourites(m.store).shops.map((s) => s.pubkey)).toEqual([B]);
    expect(f.remove(new Set([B, 'c'.repeat(64)]))).toBe(true);
    expect(m.kept()).toBeNull();
  });

  it('"Forget these" clears them all', () => {
    const m = memory([shop]);
    const f = new Favourites(m.store);
    f.clear();
    expect(f.shops).toEqual([]);
    expect(m.kept()).toBeNull();
  });

  it('checks picture addresses again when it loads them', () => {
    for (const picture of ['https://192.168.1.1/x.png', 'https://nas.local/x.png', 'https://user:pw@img.example/x.png', 'http://img.example/x.png']) {
      expect(new Favourites(memory([{ ...shop, picture }]).store).shops[0]!.picture, picture).toBe('');
    }
  });

  it('takes newer names and pictures, but a shop that can\'t be reached keeps what it had; the order stays', () => {
    const m = memory([{ ...shop, pubkey: B, name: 'Quiet Shop', picture: '' }, shop]);
    const f = new Favourites(m.store);
    expect(f.refresh(new Map([[A, { name: 'Mugs & More', picture: '' }]]))).toBe(true);
    expect(m.kept()!.map((s) => [s.name, s.picture])).toEqual([['Quiet Shop', ''], ['Mugs & More', shop.picture]]);
    expect(f.refresh(new Map())).toBe(false);
    expect(f.shops.map((s) => s.pubkey)).toEqual([B, A]);
  });

  it('ignores junk and duplicates in storage, and unsafe picture links', () => {
    const f = new Favourites(memory([null, 'x', { pubkey: 'short', market: 'gamma' }, { pubkey: A, market: 'ebay' }, { ...shop, picture: 'javascript:alert(1)' }, shop]).store);
    expect(f.shops).toHaveLength(1);
    expect(f.shops[0]!.picture).toBe('');
    expect(new Favourites({ load: () => ({ not: 'a list' }), save: () => {} }).shops).toEqual([]);
  });

  it('storage that won\'t take a removal: it stays, and says so', () => {
    const f = new Favourites({ load: () => [shop, { ...shop, pubkey: B }], save: () => { throw new Error('QuotaExceededError'); } });
    expect(f.remove([A])).toBe(false);
    expect(f.has(A)).toBe(true);
  });

  it('reads at most as many as there ever could be', () => {
    const many = Array.from({ length: MAX_FAVOURITES + 5 }, (_, i) => ({ ...shop, pubkey: i.toString(16).padStart(64, '0') }));
    expect(new Favourites(memory(many).store).shops).toHaveLength(MAX_FAVOURITES);
  });
});
