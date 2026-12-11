/**
 * Home's rows: which listings, in what order. Pure, and driven by one seed per visit, so the same
 * visit always gives the same shelves and the next one gives different ones.
 *
 * Each listing's place comes from a hash of the seed, the row and its own address, never from the
 * order the relays sent things in. A listing that arrives late goes after those already on screen.
 */
import type { Product } from './model';

/** Fewer than this and the row isn't shown. */
export const MIN_ROW = 5;
export const ROW_LENGTH = 12;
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

/**
 * How much more often a shop the viewer follows on Nostr comes up in a shuffled row. A thumb on the
 * scale, like the one above: the caps on each shop still hold, so it never takes a row over.
 */
export const FOLLOWED_WEIGHT = 2;

export type Order = 'shuffle' | 'newest' | 'given';
export interface Shape {
  id: string;
  order?: Order;
  /** Of one shop, at most (default PER_SHOP). */
  perShop?: number;
  min?: number;
  /** Its cards were put aside with `hold`, so they are counted already. */
  held?: boolean;
}

const titleKey = (p: Product): string => p.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** One visit's bookkeeping across its rows. */
export class Arranger {
  #used = new Map<string, number>();
  #first = new Map<string, number>();
  /** `followed`: shops the signed-in viewer follows, whose listings come up a little more often. */
  constructor(readonly seed: string, private readonly now = Date.now() / 1000, private readonly followed: ReadonlySet<string> = new Set()) {}

  /** Put these aside for a row that comes later, so that no other row uses them up. */
  hold(list: readonly Product[]): void { for (const p of list) this.#used.set(p.address, (this.#used.get(p.address) ?? 0) + 1); }
  /** May it go in one more row? */
  room(p: Product): boolean { return (this.#used.get(p.address) ?? 0) < MAX_ROWS_EACH; }

  /** Everything that could go in the row, in its order for this visit: what no other row shows yet comes first. */
  order(pool: readonly Product[], shape: Shape): Product[] {
    if (shape.order === 'given') return [...pool];
    if (shape.order === 'newest') return [...pool].sort((a, b) => b.createdAt - a.createdAt || (a.address < b.address ? -1 : 1));
    return pool.map((p) => ({ p, again: this.#used.get(p.address) ?? 0, at: -Math.log(chance(`${this.seed}\n${shape.id}\n${p.address}`)) / (weight(p, this.now) * (this.followed.has(p.pubkey) ? FOLLOWED_WEIGHT : 1)) })).sort((a, b) => a.again - b.again || a.at - b.at).map((x) => x.p);
  }

  /**
   * What to put after the cards a row already has (none, for a new row). Empty if a new row would
   * have too few. What is returned is taken to be on screen, so it counts against the other rows.
   * `early`: one of the rows that are on screen first.
   */
  add(had: readonly Product[], pool: readonly Product[], shape: Shape, early = false): Product[] {
    const cap = shape.perShop ?? PER_SHOP, strict = early && cap <= PER_SHOP_FIRST;
    const shops = new Map<string, number>(), titles = new Set<string>(), have = new Set<string>(), out: Product[] = [];
    const note = (p: Product) => { shops.set(p.pubkey, (shops.get(p.pubkey) ?? 0) + 1); titles.add(`${p.pubkey} ${titleKey(p)}`); have.add(p.address); };
    had.forEach(note);
    for (const p of this.order(pool, shape)) {
      if (had.length + out.length >= ROW_LENGTH) break;
      if (have.has(p.address) || (shops.get(p.pubkey) ?? 0) >= cap || titles.has(`${p.pubkey} ${titleKey(p)}`) || (!shape.held && !this.room(p))) continue;
      if (strict && (this.#first.get(p.pubkey) ?? 0) + out.filter((o) => o.pubkey === p.pubkey).length >= PER_SHOP_FIRST) continue;
      note(p);
      out.push(p);
    }
    if (had.length + out.length < (shape.min ?? MIN_ROW)) return [];
    for (const p of out) {
      if (!shape.held) this.#used.set(p.address, (this.#used.get(p.address) ?? 0) + 1);
      if (early) this.#first.set(p.pubkey, (this.#first.get(p.pubkey) ?? 0) + 1);
    }
    return out;
  }
}

/** The rows after the first ones: categories in this visit's order, with the special ones spread among them. */
export function plan(seed: string, categories: readonly string[], specials: readonly string[]): string[] {
  const cats = shuffled(categories, `${seed}\ncategories`, (x) => x), extra = shuffled(specials, `${seed}\nspecials`, (x) => x);
  const out: string[] = [];
  cats.forEach((c, i) => { out.push(c); if (i % 2 === 0 && extra.length) out.push(extra.shift()!); });
  return [...out, ...extra];
}
