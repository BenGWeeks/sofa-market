/**
 * Home's rows: which listings, in what order. Pure, and driven by one seed per visit, so the same
 * visit always gives the same shelves and the next one gives different ones.
 *
 * Each listing's place comes from a hash of the seed, the row and its own address, never from the
 * order the relays sent things in. So a listing that arrives late can't reorder the others.
 */
import type { Product } from './model';

/** Fewer than this and the row isn't shown. */
export const MIN_ROW = 5;
export const ROW_LENGTH = 12;
/** "See all" shows this many at most. */
export const MAX_POOL = 60;
export const PER_SHOP = 2;
/** At most this many of one shop in the rows that are on screen first, together. */
export const PER_SHOP_FIRST = 3;
export const FIRST_ROWS = 2;
/** A product is in at most this many rows in one visit. */
export const MAX_ROWS_EACH = 2;

/** A number in (0, 1) that depends only on the text (FNV-1a, then mixed). */
export function chance(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000 + 1e-10;
}

export const shuffled = <T>(items: readonly T[], seed: string, key: (item: T) => string): T[] =>
  items.map((item) => ({ item, at: chance(`${seed}\n${key(item)}`) })).sort((a, b) => a.at - b.at).map((x) => x.item);

const DAY = 86_400;
/** A light thumb on the scale: better pictures and fresher listings come up a little more often. */
export const weight = (p: Product, now: number): number =>
  (p.images.length > 1 ? 1.2 : 1) * (p.createdAt > now - 30 * DAY ? 1.5 : p.createdAt > now - 180 * DAY ? 1.2 : 1) * (p.stock === null ? 1 : 1.1);

export type Order = 'shuffle' | 'newest' | 'given';
export interface Shape {
  id: string;
  order?: Order;
  /** Of one shop, at most (default PER_SHOP). */
  perShop?: number;
  min?: number;
}

const titleKey = (p: Product): string => p.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** One visit's bookkeeping across its rows. */
export class Arranger {
  #used = new Map<string, number>();
  #first = new Map<string, number>();
  #rows = 0;
  constructor(readonly seed: string, private readonly now = Date.now() / 1000) {}

  /** Everything that could go in the row, in its order for this visit. */
  order(pool: readonly Product[], shape: Shape): Product[] {
    if (shape.order === 'given') return [...pool];
    if (shape.order === 'newest') return [...pool].sort((a, b) => b.createdAt - a.createdAt || (a.address < b.address ? -1 : 1));
    return pool.map((p) => ({ p, at: -Math.log(chance(`${this.seed}\n${shape.id}\n${p.address}`)) / weight(p, this.now) })).sort((a, b) => a.at - b.at).map((x) => x.p);
  }

  /**
   * The row's cards, or null if there are too few. Taking them counts: what is returned here is
   * taken to be on screen, so call it once per row, in the order they are shown.
   */
  take(pool: readonly Product[], shape: Shape): { cards: Product[]; all: Product[] } | null {
    const all = this.order(pool, shape), cap = shape.perShop ?? PER_SHOP, early = this.#rows < FIRST_ROWS && cap <= PER_SHOP_FIRST;
    const shops = new Map<string, number>(), titles = new Set<string>(), cards: Product[] = [];
    for (const p of all) {
      if (cards.length >= ROW_LENGTH) break;
      const mine = shops.get(p.pubkey) ?? 0, title = `${p.pubkey} ${titleKey(p)}`;
      if (mine >= cap || titles.has(title) || (this.#used.get(p.address) ?? 0) >= MAX_ROWS_EACH) continue;
      if (early && mine + (this.#first.get(p.pubkey) ?? 0) >= PER_SHOP_FIRST) continue;
      shops.set(p.pubkey, mine + 1);
      titles.add(title);
      cards.push(p);
    }
    if (cards.length < (shape.min ?? MIN_ROW)) return null;
    for (const p of cards) this.#used.set(p.address, (this.#used.get(p.address) ?? 0) + 1);
    if (this.#rows++ < FIRST_ROWS) for (const [shop, n] of shops) this.#first.set(shop, (this.#first.get(shop) ?? 0) + n);
    return { cards, all: all.slice(0, MAX_POOL) };
  }
}

/** The rows after the first ones: categories in this visit's order, with the special ones spread among them. */
export function plan(seed: string, categories: readonly string[], specials: readonly string[]): string[] {
  const cats = shuffled(categories, `${seed}\ncategories`, (x) => x), extra = shuffled(specials, `${seed}\nspecials`, (x) => x);
  const out: string[] = [];
  cats.forEach((c, i) => { out.push(c); if (i % 2 === 0 && extra.length) out.push(extra.shift()!); });
  return [...out, ...extra];
}
