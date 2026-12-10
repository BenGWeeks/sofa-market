import { describe, expect, it } from 'vitest';
import { Favourites, MAX_FAVOURITES, type Favourite, type FavouriteStore } from '../src/lib/market/favourites';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
function memory(initial: unknown = []) {
  let kept = JSON.stringify(initial);
  const store: FavouriteStore = { load: () => JSON.parse(kept) as unknown, save: (s) => { kept = JSON.stringify(s); } };
  return { store, kept: () => JSON.parse(kept) as Favourite[] };
}
const shop = { pubkey: A, market: 'gamma' as const, name: 'Mug Shop', picture: 'https://img.example/mug.png' };

describe('favourite shops', () => {
  it('saves and removes, and survives a restart', () => {
    const m = memory();
    expect(new Favourites(m.store).toggle(shop, 5)).toBe(true);
    const again = new Favourites(m.store);
    expect(again.shops).toEqual([{ ...shop, addedAt: 5 }]);
    expect(again.toggle(shop)).toBe(false);
    expect(m.kept()).toEqual([]);
  });

  it('is one seller, whichever marketplace it was saved from', () => {
    const m = memory();
    const f = new Favourites(m.store);
    f.toggle(shop);
    expect(f.has(A)).toBe(true);
    expect(f.toggle({ ...shop, market: 'conduit' })).toBe(false);
    expect(f.shops).toEqual([]);
    // Saved twice by an older version: shown once, and one press removes it.
    const old = new Favourites(memory([shop, { ...shop, market: 'conduit' }]).store);
    expect(old.shops).toHaveLength(1);
    old.toggle(shop);
    expect(old.shops).toEqual([]);
  });

  it('checks picture addresses again when it loads them', () => {
    for (const picture of ['https://192.168.1.1/x.png', 'https://nas.local/x.png', 'https://user:pw@img.example/x.png', 'http://img.example/x.png']) {
      expect(new Favourites(memory([{ ...shop, picture }]).store).shops[0]!.picture, picture).toBe('');
    }
  });

  it('takes newer names and pictures, but a shop that can\'t be reached keeps what it had', () => {
    const m = memory();
    const f = new Favourites(m.store);
    f.toggle(shop);
    f.toggle({ pubkey: B, market: 'conduit', name: 'Quiet Shop' });
    expect(f.refresh(new Map([[A, { name: 'Mugs & More', picture: '' }]]))).toBe(true);
    expect(m.kept().map((s) => [s.name, s.picture])).toEqual([['Mugs & More', shop.picture], ['Quiet Shop', '']]);
    expect(f.refresh(new Map())).toBe(false);
  });

  it('keeps the order they were added in', () => {
    const f = new Favourites(memory().store);
    f.toggle({ ...shop, pubkey: B });
    f.toggle(shop);
    f.refresh(new Map([[B, { name: 'Zed', picture: '' }]]));
    expect(f.shops.map((s) => s.pubkey)).toEqual([B, A]);
  });

  it('ignores junk and duplicates in storage, and unsafe picture links', () => {
    const f = new Favourites(memory([null, 'x', { pubkey: 'short', market: 'gamma' }, { pubkey: A, market: 'ebay' }, { ...shop, picture: 'javascript:alert(1)' }, shop]).store);
    expect(f.shops).toHaveLength(1);
    expect(f.shops[0]!.picture).toBe('');
    expect(new Favourites({ load: () => ({ not: 'a list' }), save: () => {} }).shops).toEqual([]);
  });

  it('says so when it can\'t be stored, and doesn\'t pretend it was', () => {
    const f = new Favourites({ load: () => [], save: () => { throw new Error('QuotaExceededError'); } });
    expect(() => f.toggle(shop)).toThrow();
    expect(f.has(A)).toBe(false);
  });

  it('has a limit', () => {
    const f = new Favourites(memory().store);
    for (let i = 0; i < MAX_FAVOURITES; i++) f.toggle({ ...shop, pubkey: i.toString(16).padStart(64, '0') });
    expect(() => f.toggle(shop)).toThrow(/Remove one/);
  });
});
