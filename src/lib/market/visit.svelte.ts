/**
 * One visit to Home: which rows there are, what is in them, and when each appears.
 *
 *  - A row appears as soon as it has enough to show, below the rows already there. Nothing on
 *    screen moves, and nothing is swapped: later listings go at the end of a row that isn't full,
 *    and "See all" is put there only once no more can come.
 *  - The last visit's listings, kept on this TV, fill the first rows at once (in a new order).
 *    They are checked straight away, and one that has gone keeps its place and says so.
 *  - "Just listed" has its place from the start and only holds what a relay has sent this time,
 *    since an old list of new things would be wrong.
 *  - The order comes from one seed (see ./rows), so Back finds everything where it was. Half an
 *    hour away from Home, and it is a new visit.
 *  - Rows further down are only read for as they come near.
 */
import { Bounded } from '../bounded';
import { extend, listed, merged, type Catalog, type Listings } from './catalog';
import { CATEGORIES, categoryLabel, categoryOf, homeworthy, tagsFor, type CategoryId } from './curate';
import { unsuitableShops } from './unfit';
import type { Place } from './place.svelte';
import type { Product, ShippingOption } from './model';
import { toSats, type Rates } from './price';
import { Arranger, chance, MIN_ROW, plan, ROW_LENGTH, shuffled, type Shape } from './rows';
import { MAX_SAVED, pack, unpack, type ShelfStore } from './saved';

/** Away from Home this long, and the next time is a new visit. */
export const VISIT_MS = 30 * 60_000;
/** Rows at first, and how many more each time the end comes near. */
export const ROWS_AT_FIRST = 4, ROWS_MORE = 3;
/** How long the favourites' row may hold up the ones below it. */
const FAVOURITES_FIRST_MS = 1200;
const READS_AT_ONCE = 2;
/** Asked of each relay for a category's row, which shows twelve. "See all" asks for more. */
const ROW_READ = 60;
const REST_AFTER_MS = 1500;
const SAVE_AFTER_MS = 2500;
/** "See all" stops here. */
export const MAX_ALL = 120;

export interface Row {
  id: string;
  label: string;
  /** The shop it is all from. */
  shop?: string;
  cards: Product[];
  /** No more can come: time for "See all". */
  done: boolean;
  early: boolean;
}
interface Spec extends Shape {
  label: string;
  shop?: string;
  fits: (p: Product) => boolean;
  /** For a row with an order of its own: each one's place in it. */
  at?: ReadonlyMap<string, number>;
  /** More listings for it than the newest ones. */
  read?: (full?: boolean) => Promise<Listings>;
  fed: 'no' | 'reading' | 'yes';
  /** Only if nothing else is left to show. */
  last?: boolean;
}

export interface VisitDeps {
  catalog: Pick<Catalog, 'recent' | 'byTags' | 'byShops' | 'byMerchant' | 'cached' | 'confirm' | 'listen' | 'withdrawn' | 'forgetGaps'>;
  place: Place;
  store: ShelfStore;
  favourites: () => readonly string[];
  /** Addresses of what was looked at lately on this TV, the latest first. */
  viewed: () => readonly string[];
  /** A curator's picks, in their order, if this TV has a curator. */
  featured?: () => Promise<Product[]>;
  rates: () => Rates;
  fiat: () => string;
}

/** A round amount near ten pounds in their currency: "Under £10", "Under ¥2,000". */
export function underTen(fiat: string, rates: Rates): { amount: number; sats: number } | null {
  const gbp = rates['GBP'], mine = rates[fiat];
  if (!fiat || !gbp || !mine) return null;
  const about = (10 / gbp) * mine, ten = 10 ** Math.floor(Math.log10(about));
  const amount = [1, 2, 5, 10].map((n) => n * ten).sort((a, b) => Math.abs(Math.log(a / about)) - Math.abs(Math.log(b / about)))[0]!;
  const sats = toSats({ amount, currency: fiat }, rates);
  return sats ? { amount, sats } : null;
}
const money = (amount: number, currency: string): string => {
  try { return new Intl.NumberFormat('en', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount); } catch { return `${amount} ${currency}`; }
};

export class Visit {
  /** "Just listed" first (always there), then the others in the order they appeared. */
  rows = $state.raw<Row[]>([]);
  /** Every row there is to show is on screen. */
  complete = $state(false);
  /** The main read is over, for better or worse. */
  ended = $state(false);
  down = $state(false);
  partial = $state.raw<Promise<boolean>>();
  /** Were on a shelf from last time, and aren't for sale any more. */
  gone = $state.raw<ReadonlySet<string>>(new Set());
  leftAt = 0;

  #d: VisitDeps;
  #arranger: Arranger;
  #queue: Spec[] = [];
  #laid = new Map<string, Spec>();
  #pool = new Bounded<string, Product>(3500);
  #all = false;
  /** The newest listings have begun to come in, or have had their chance. */
  #heard = false;
  #whenAll: (() => void)[] = [];
  #saved = new Bounded<string, Product>(MAX_SAVED);
  #options: ShippingOption[] = [];
  #bad = { size: -1, shops: new Set<string>() };
  #wanted = ROWS_AT_FIRST;
  #reading = 0;
  #run = 0;
  #asked = new Bounded<string, true>(1000);
  #later: ReturnType<typeof setTimeout> | undefined;
  #saving: ReturnType<typeof setTimeout> | undefined;
  #stop: () => void;
  #favouritesUntil = 0;
  #extra: Spec[] = [];

  constructor(deps: VisitDeps, readonly seed: string, now = Date.now()) {
    this.#d = deps;
    this.#arranger = new Arranger(seed, now / 1000);
    const last = unpack(deps.store.load(), now);
    for (const p of last.products) this.#saved.set(p.address, p);
    this.#options = last.options;
    deps.place.learn(last.options);
    this.#stop = deps.catalog.listen(() => this.#soon());
    this.#begin();
  }

  /** Stop listening: there is a newer visit. */
  end(): void {
    this.#run++;
    this.#stop();
    clearTimeout(this.#later);
    clearTimeout(this.#saving);
  }

  /** They chose another filter or country: the same seed, over what now fits. */
  refilter(): void {
    this.#arranger = new Arranger(this.seed);
    this.#begin();
  }

  retry(): void {
    this.#d.catalog.forgetGaps();
    this.#read();
    this.#lay();
  }

  /** The end of the page is coming near. */
  more(): void {
    if (this.complete || this.rows.length < this.#wanted) return;
    this.#wanted = this.rows.length + ROWS_MORE;
    this.#lay();
  }

  /**
   * Read every row's listings now, not when it comes near, so there is enough to suggest from. It
   * asks for the same things whoever is watching: nobody can tell from it what they like.
   */
  readAll(): Promise<void> {
    this.#all = true;
    return new Promise((done) => { this.#whenAll.push(done); this.#lay(); });
  }

  /** Rates, names and the like came in. */
  changed(): void { this.#soon(); }

  /** A row worked out elsewhere (suggestions): it goes in the next free place, once it has enough. */
  offer(row: { id: string; label: string; products: readonly Product[] }): void {
    if (this.#laid.has(row.id) || !row.products.length) return;
    const is = new Map(row.products.map((p, i) => [p.address, i]));
    for (const p of row.products) this.#pool.set(p.address, p);
    this.#queue = this.#queue.filter((s) => s.id !== row.id);
    this.#extra = this.#extra.filter((s) => s.id !== row.id);
    const spec: Spec = { id: row.id, label: row.label, order: 'given', perShop: ROW_LENGTH, held: true, at: is, fits: (p) => is.has(p.address), fed: 'yes' };
    this.#arranger.hold(row.products);
    this.#extra.push(spec);
    this.#queue.unshift(spec);
    this.#lay();
  }

  /** Take such a row out of what is still to come. One on screen stays until the rows start over. */
  withdraw(id: string): void { this.#extra = this.#extra.filter((s) => s.id !== id); this.#queue = this.#queue.filter((s) => s.id !== id); }
  has(id: string): boolean { return this.#laid.has(id); }

  /** What a card stands for now: the newest version we have, else what we remembered. */
  saved(address: string): Product | undefined { return this.#saved.get(address); }
  /** Everything good enough for Home that we hold and that may go in one more row, for suggestions. */
  pool(): Product[] { return this.#good().filter((p) => this.#arranger.room(p)); }

  // --- building -------------------------------------------------------------------------------

  #begin(): void {
    this.#run++;
    this.#laid = new Map();
    this.#wanted = ROWS_AT_FIRST;
    this.complete = false;
    const just: Spec = { id: 'just', label: 'Just listed', order: 'newest', min: 1, fits: (p) => !!this.#d.catalog.cached(p.address), fed: 'yes' };
    this.#laid.set('just', just);
    this.rows = [{ id: 'just', label: just.label, cards: [], done: false, early: true }];
    this.#queue = [...this.#extra, ...this.#specs()];
    this.#favouritesUntil = Date.now() + FAVOURITES_FIRST_MS;
    if (this.#queue.some((s) => s.id === 'favourites')) setTimeout(() => this.#lay(), FAVOURITES_FIRST_MS + 10);
    this.#read();
    this.#lay();
  }

  #specs(): Spec[] {
    const d = this.#d, out: Spec[] = [], favourites = [...d.favourites()].slice(0, 60), viewed = [...d.viewed()].slice(0, ROW_LENGTH);
    if (favourites.length) {
      const own = new Set(favourites);
      out.push({ id: 'favourites', label: 'From your favourite shops', perShop: Math.max(3, Math.ceil(ROW_LENGTH / favourites.length)), fits: (p) => own.has(p.pubkey), read: () => d.catalog.byShops(favourites), fed: 'no' });
    }
    // Only from what this TV holds: asking for just these would tell the relays what was looked at.
    if (viewed.length >= MIN_ROW) {
      const at = new Map(viewed.map((a, i) => [a, i]));
      out.push({ id: 'viewed', label: 'Recently viewed', order: 'given', perShop: ROW_LENGTH, at, fits: (p) => at.has(p.address), fed: 'yes' });
    }
    if (d.featured) {
      const spec: Spec = { id: 'featured', label: 'Featured', order: 'given', min: 1, perShop: ROW_LENGTH, fits: () => false, fed: 'no', read: async () => {
        const list = await d.featured!(), at = (spec.at = new Map(list.map((p, i) => [p.address, i])));
        spec.fits = (p) => at.has(p.address);
        return listed(list);
      } };
      out.push(spec);
    }
    const kinds = CATEGORIES.map((c) => c.id).filter((id): id is CategoryId => id !== 'other');
    for (const id of plan(this.seed, kinds, ['spotlight', 'under', 'different'])) {
      if (id === 'spotlight') out.push({ id, label: 'Shop spotlight', perShop: ROW_LENGTH, fits: () => false, fed: 'yes' });
      else if (id === 'under') out.push({ id, label: 'Under', fits: () => false, fed: 'yes' });
      else if (id === 'different') out.push({ id, label: 'Something different', perShop: 1, fits: () => false, fed: 'yes' });
      else out.push({ id, label: categoryLabel(id), fits: (p) => categoryOf(p) === id, read: (full) => d.catalog.byTags(tagsFor(id as CategoryId), full ? 200 : ROW_READ), fed: 'no' });
    }
    if (d.place.on) out.push({ id: 'everything', label: 'More that fits', min: 1, perShop: 4, last: true, fits: () => true, fed: 'yes' });
    return out;
  }

  /** The rows that depend on what there is: worked out as late as possible, then kept. */
  #settle(spec: Spec, pool: readonly Product[]): void {
    if (spec.id === 'under') {
      const is = underTen(this.#d.fiat(), this.#d.rates());
      if (is) { spec.label = `Under ${money(is.amount, this.#d.fiat())}`; spec.fits = (p) => { const s = toSats(p.price, this.#d.rates()); return s !== null && s <= is.sats && !p.per; }; }
    } else if (spec.id === 'different') {
      const count = new Map<string, number>();
      for (const p of pool) count.set(categoryOf(p), (count.get(categoryOf(p)) ?? 0) + 1);
      // With only a few kinds of thing there is nothing different to show.
      if (count.size < 5) { spec.fits = () => false; return; }
      const rare = new Set([...count].filter(([id]) => id !== 'other').sort((a, b) => a[1] - b[1]).slice(0, Math.max(4, Math.floor(count.size / 2))).map(([id]) => id)).add('other');
      spec.fits = (p) => rare.has(categoryOf(p));
    } else if (spec.id === 'spotlight' && !spec.shop) {
      const by = new Map<string, number>();
      for (const p of pool) by.set(p.pubkey, (by.get(p.pubkey) ?? 0) + 1);
      const shop = shuffled([...by].filter(([, n]) => n >= MIN_ROW + 1).map(([k]) => k), `${this.seed}\nspotlight`, (k) => k)[0];
      if (!shop) return;
      spec.shop = shop;
      spec.fits = (p) => p.pubkey === shop;
      spec.read = () => this.#d.catalog.byShops([shop]);
      spec.fed = 'no';
    }
  }

  // --- reading --------------------------------------------------------------------------------

  #read(): void {
    const run = this.#run, d = this.#d;
    this.ended = this.down = false;
    void (async () => {
      let failed = 0;
      const reads: (() => Promise<Listings>)[] = [() => d.catalog.recent(120), () => d.catalog.recent(500)];
      const follow = async (read: () => Promise<Listings>, first = false) => {
        try {
          let list: Listings | undefined = await read();
          if (first) this.partial = list.partial;
          for (; list; list = list.later ? await list.later : undefined) { if (run !== this.#run) return; if (list.length) this.#heard = true; this.#take(list); }
        } catch { failed++; }
      };
      // The small read first, so something shows soon; the big one once that has begun to answer, or has had its chance.
      const newest = reads[0]!();
      setTimeout(() => { if (run === this.#run && !this.#heard) { this.#heard = true; this.#lay(); } }, REST_AFTER_MS);
      const rest = Promise.race([newest.catch(() => {}), new Promise((r) => setTimeout(r, REST_AFTER_MS))]).then(() => follow(reads[1]!));
      await Promise.all([follow(() => newest, true), rest, ...(d.place.on ? [follow(() => d.place.reaching())] : [])]);
      if (run !== this.#run) return;
      this.down = failed >= 2 && !this.rows[0]!.cards.length;
      this.ended = true;
      this.#lay();
    })();
  }

  #feed(spec: Spec): void {
    if (!spec.read || spec.fed !== 'no' || this.#reading >= (this.#all ? READS_AT_ONCE * 2 : READS_AT_ONCE)) return;
    const run = this.#run;
    spec.fed = 'reading';
    this.#reading++;
    void (async () => {
      try { for (let list: Listings | undefined = await spec.read!(); list && run === this.#run; list = list.later ? await list.later : undefined) this.#take(list); } catch { /* the row shows what there is, or not at all */ }
      spec.fed = 'yes';
      this.#reading--;
      if (run === this.#run) this.#lay(); else this.#soon();
    })();
  }

  #take(list: readonly Product[]): void {
    for (const p of list) this.#pool.set(p.address, p);
    if (this.#d.place.on) this.#d.place.want(list);
    this.#lay();
    this.#saving ??= setTimeout(() => { this.#saving = undefined; this.#save(); }, SAVE_AFTER_MS);
  }

  // --- laying out -----------------------------------------------------------------------------

  #soon(): void { this.#later ??= setTimeout(() => { this.#later = undefined; this.#lay(); }, 80); }

  /** Good enough for Home, and fitting the filters. This visit's, then what last time's adds. */
  #good(): Product[] {
    const all = new Map<string, Product>();
    for (const [a, p] of this.#saved.entries()) if (!this.gone.has(a) && !this.#d.catalog.withdrawn(a)) all.set(a, p);
    for (const [a] of this.#pool.entries()) { const p = this.#d.catalog.cached(a); if (p) all.set(a, p); else all.delete(a); }
    const list = [...all.values()];
    if (this.#bad.size !== list.length) this.#bad = { size: list.length, shops: unsuitableShops(list) };
    const rates = this.#d.rates();
    return this.#d.place.pick(list.filter((p) => !this.#bad.shops.has(p.pubkey) && homeworthy(p, rates))).shown;
  }

  #lay(): void {
    const pool = this.#good();
    const rows = this.rows.map((r) => this.#refresh(r, pool));
    while (rows.length < this.#wanted) {
      const row = this.#next(rows.length, pool);
      if (!row) break;
      rows.push(row);
    }
    this.#feedAhead(rows.length);
    for (const [i, r] of rows.entries()) {
      const spec = this.#laid.get(r.id)!, done = r.cards.length >= ROW_LENGTH || (this.ended && spec.fed === 'yes');
      if (done !== r.done && !r.done) rows[i] = { ...r, done };
    }
    if (rows.length !== this.rows.length || rows.some((r, i) => r !== this.rows[i])) this.rows = rows;
    this.complete = this.ended && rows.length < this.#wanted && !this.#reading && this.#queue.every((s) => s.fed === 'yes');
    this.#check();
  }

  /** A row's cards as they are now, each in its place, with any new ones at the end. */
  #refresh(r: Row, pool: readonly Product[]): Row {
    const spec = this.#laid.get(r.id)!;
    let changed = false;
    const cards = r.cards.map((p) => { const now = this.#d.catalog.cached(p.address); if (now && now !== p) { changed = true; return now; } return p; });
    const extra = r.done || cards.length >= ROW_LENGTH ? [] : this.#arranger.add(cards, this.#candidates(spec, pool), spec, r.early);
    return changed || extra.length ? { ...r, cards: [...cards, ...extra] } : r;
  }

  #candidates(spec: Spec, pool: readonly Product[]): Product[] {
    const list = pool.filter(spec.fits), at = spec.at;
    return at ? list.sort((a, b) => (at.get(a.address) ?? 0) - (at.get(b.address) ?? 0)) : list;
  }

  #next(index: number, pool: readonly Product[]): Row | null {
    const early = index < 2, waiting = this.#queue.find((s) => s.id === 'favourites' && s.fed !== 'yes');
    for (const spec of this.#queue) {
      if (waiting && spec !== waiting && Date.now() < this.#favouritesUntil) return null;
      if (spec.last && (this.#queue.length > 1 ? !this.ended || this.#queue.some((s) => !s.last && s.fed !== 'yes') : !this.ended)) continue;
      this.#settle(spec, pool);
      const cards = this.#arranger.add([], this.#candidates(spec, pool), spec, early);
      if (!cards.length) continue;
      this.#queue = this.#queue.filter((s) => s !== spec);
      this.#laid.set(spec.id, spec);
      return { id: spec.id, label: spec.label, ...(spec.shop ? { shop: spec.shop } : {}), cards, done: false, early };
    }
    return null;
  }

  /** Read for the rows on screen that aren't full, then for the next ones. */
  #feedAhead(shown: number): void {
    // The newest listings first: on the same connections, anything else asked now would slow them down.
    if (!this.#heard) return;
    const short = this.rows.filter((r) => r.cards.length < ROW_LENGTH).map((r) => this.#laid.get(r.id)).filter((s): s is Spec => !!s);
    const missing = Math.max(0, this.#wanted - shown) + 1;
    for (const spec of [...this.#queue.filter((s) => s.id === 'favourites' || s.id === 'viewed'), ...short, ...this.#queue.filter((s) => s.read && s.fed === 'no').slice(0, this.#all ? Infinity : missing)]) this.#feed(spec);
    if (this.#all && this.ended && !this.#reading && !this.#queue.some((s) => s.read && s.fed !== 'yes')) for (const done of this.#whenAll.splice(0)) done();
  }

  /** For what is on screen: who delivers it, and whether what we remembered is still for sale. */
  #check(): void {
    const cards = this.rows.flatMap((r) => r.cards);
    this.#d.place.want(cards);
    const news = cards.filter((p) => !this.gone.has(p.address) && this.#d.catalog.withdrawn(p.address)).map((p) => p.address);
    if (news.length) this.gone = new Set([...this.gone, ...news]);
    // Once the first answer is in, so it doesn't slow that down.
    if (!this.rows[0]?.cards.length && !this.ended) return;
    const unsure = cards.filter((p) => !this.#d.catalog.cached(p.address) && !this.gone.has(p.address) && !this.#asked.has(p.address)).slice(0, 80);
    if (!unsure.length) return;
    for (const p of unsure) this.#asked.set(p.address, true);
    const run = this.#run;
    void this.#d.catalog.confirm(unsure).then((gone) => {
      if (run !== this.#run) return;
      if (gone.length) this.gone = new Set([...this.gone, ...gone]);
      this.#lay();
    }, () => {});
  }

  /** For the next visit: what is on screen now, then some of everything else. */
  #save(): void {
    const sure = (p: Product) => !!this.#d.catalog.cached(p.address);
    const viewed = this.#d.viewed().slice(0, ROW_LENGTH * 2).map((a) => this.#d.catalog.cached(a)).filter((p): p is Product => !!p);
    const shown = [...viewed, ...this.rows.flatMap((r) => r.cards).filter(sure)], by = new Map<string, number>();
    const rest = shuffled(this.#good().filter(sure), `${this.seed}\nsave`, (p) => p.address).filter((p) => { const k = categoryOf(p), n = by.get(k) ?? 0; by.set(k, n + 1); return n < 30; });
    const keep = extend([...new Map(shown.map((p) => [p.address, p])).values()], rest);
    if (keep.length) this.#d.store.save(pack(keep, this.#options = this.#d.place.optionsFor(keep.slice(0, MAX_SAVED))));
  }

  // --- "See all" ------------------------------------------------------------------------------

  /** Everything a row stands for, its own cards first. Works for a category that has no row, too. */
  async all(id: string): Promise<Listings> {
    const d = this.#d, row = this.rows.find((r) => r.id === id);
    const spec = this.#laid.get(id) ?? [...this.#queue, ...this.#specs()].find((s) => s.id === id);
    if (!spec) return listed([]);
    this.#settle(spec, this.#good());
    const pick = (parts: Product[][]): Product[] => {
      for (const p of parts.flat()) this.#pool.set(p.address, p);
      const rest = this.#arranger.order(this.#candidates(spec, this.#good()), spec);
      return extend(row?.cards.filter((p) => !this.gone.has(p.address)) ?? [], rest).slice(0, MAX_ALL);
    };
    const now = pick([]), reads = [d.catalog.recent(500), ...(spec.read ? [spec.read(true)] : []), ...(d.place.on ? [d.place.reaching()] : [])];
    const rest = merged(reads, pick);
    return now.length ? listed(now, rest.then((l) => l.partial ?? false, () => true), rest.catch(() => listed(now))) : rest;
  }
  label(id: string): { label: string; shop?: string } {
    const s = this.#laid.get(id);
    return s ? { label: s.label, ...(s.shop ? { shop: s.shop } : {}) } : { label: categoryLabel(id) };
  }
}

/** A new seed every time: the order of things is for fun, so nothing about the viewer goes into it. */
export const newSeed = (): string => `${Date.now().toString(36)}${chance(String(Math.random())).toString(36).slice(2)}`;
