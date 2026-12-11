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
 *  - What is asked of relays is the same whatever was looked at on this TV: last time's shelf, the
 *    newest listings, every category in this visit's order, and then who sells and who delivers all
 *    of those. "Recently viewed" and "Suggested for you" are picked from that here, and something
 *    looked at that isn't in it is simply not shown. So nothing about which rows are on screen may
 *    decide what is read.
 */
import { Bounded } from '../bounded';
import { extend, listed, merged, type Catalog, type Listings } from './catalog';
import { CATEGORIES, categoryLabel, categoryOf, homeworthy, tagsFor, type CategoryId } from './curate';
import { notForHome, unsuitableShops } from './unfit';
import type { Place } from './place.svelte';
import type { Product } from './model';
import { toSats, type Rates } from './price';
import { Arranger, chance, MIN_ROW, plan, ROW_LENGTH, shuffled, type Shape } from './rows';
import { MAX_SAVED, pack, unpack, type ShelfStore } from './saved';

/** Away from Home this long, and the next time is a new visit. */
export const VISIT_MS = 30 * 60_000;
/** Rows at first, and how many more each time the end comes near. */
export const ROWS_AT_FIRST = 4, ROWS_MORE = 3;
const LABELS: Record<string, string> = { viewed: 'Recently viewed', suggested: 'Suggested for you' };
/** A row about the viewer with nothing in it (yet): its place is kept. */
const empty = (id: string): Spec => ({ id, label: LABELS[id] ?? id, order: 'given', personal: true, fits: () => false, fed: 'yes' });
/** How long the favourites' row may hold up the ones below it. */
const FAVOURITES_FIRST_MS = 1200;
const READS_AT_ONCE = 2;
/** Asked of each relay for a category's row, which shows twelve. "See all" asks for more. */
const ROW_READ = 60;
const REST_AFTER_MS = 1500;
/** Remembered listings asked about at once. */
const SHELF_BATCH = 100;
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
  /** About the viewer: no "See all", and no pictures at all, so that no shop's server learns of it. */
  personal?: boolean;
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
  /** Somebody didn't answer, so there may be more. */
  gaps?: boolean;
  personal?: boolean;
  /** Only if nothing else is left to show. */
  last?: boolean;
  /** The followed row: whose listings it holds. */
  shops?: string[];
  /** Who it is about changed while it was being read: read it again once that is over. */
  again?: boolean;
}

export interface VisitDeps {
  catalog: Pick<Catalog, 'recent' | 'byTags' | 'byShops' | 'byMerchant' | 'cached' | 'confirm' | 'listen' | 'withdrawn' | 'forgetGaps' | 'remember'>;
  place: Place;
  store: ShelfStore;
  favourites: () => readonly string[];
  /**
   * Shops the signed-in viewer follows on Nostr that sell here, the most recently followed first
   * (none signed out, or with that switched off). They get a row of their own, after the favourites'.
   */
  followed?: () => readonly string[];
  /** Everyone they follow: those shops' listings come up a little more often in the shuffled rows. */
  following?: () => ReadonlySet<string>;
  /** Addresses of what was looked at lately on this TV, the latest first. */
  viewed: () => readonly string[];
  /** A curator's picks, in their order, if this TV has a curator. */
  featured?: () => Promise<Product[]>;
  /** Look up these shops' names and pictures. */
  names: (pubkeys: string[]) => void;
  /** The `data-key` of what has the focus. */
  focused: () => string;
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
  /** How many rows were above Home's closing buttons when they first showed: kept for Back. */
  footer = 0;

  #d: VisitDeps;
  #arranger: Arranger;
  #queue: Spec[] = [];
  #laid = new Map<string, Spec>();
  #pool = new Bounded<string, Product>(3500);
  /** The newest listings have begun to come in, or have had their chance. */
  #heard = false;
  /** The main read has had its turn: time for who sells and who delivers, and for last time's shelf. */
  #open = false;
  #whenRead: (() => void)[] = [];
  #saved = new Bounded<string, Product>(MAX_SAVED);
  #bad = { size: -1, shops: new Set<string>() };
  #wanted = ROWS_AT_FIRST;
  #reading = 0;
  #run = 0;
  /** In this order, whichever of them are on screen. */
  #reads: Spec[] = [];
  #shelfAsked = false;
  #over = false;
  /**
   * The two rows about this TV's viewer. They are always there, in the same place, empty or not, so
   * that nothing else on Home (rows, pictures, how soon more rows come) depends on what was looked at.
   */
  #slots: Spec[] = [];
  #slotted = false;
  #later: ReturnType<typeof setTimeout> | undefined;
  #saving: ReturnType<typeof setTimeout> | undefined;
  #stop: () => void;
  #favouritesUntil = 0;
  #extra: Spec[] = [];

  constructor(deps: VisitDeps, readonly seed: string, now = Date.now()) {
    this.#d = deps;
    this.#arranger = new Arranger(seed, now / 1000, deps.following?.());
    const last = unpack(deps.store.load(), now);
    for (const p of last.products) this.#saved.set(p.address, p);
    if (!last.products.length) deps.store.clear(); // too old, or kept in some earlier way
    deps.catalog.remember(last.products);
    deps.place.learn(last.options, true);
    const fromCatalog = deps.catalog.listen(() => this.#soon()), fromPlace = deps.place.listen(() => this.#soon());
    this.#stop = () => { fromCatalog(); fromPlace(); };
    this.#begin();
  }

  /** Stop listening: there is a newer visit. */
  end(): void {
    this.#run++;
    this.#over = true;
    this.#stop();
    this.#tellRead();
    clearTimeout(this.#later);
    clearTimeout(this.#saving);
  }

  /** They chose another filter or country: the same seed, over what now fits. */
  refilter(): void {
    this.#arranger = new Arranger(this.seed, Date.now() / 1000, this.#d.following?.());
    this.#begin();
  }

  /** Ask again for whatever didn't come: rows with gaps fill up where they are. */
  retry(): void {
    this.#d.catalog.forgetGaps();
    for (const s of this.#reads) if (s.read && s.gaps && s.fed === 'yes') s.fed = 'no';
    this.rows = this.rows.map((r) => (r.done && r.cards.length < ROW_LENGTH ? { ...r, done: false } : r));
    this.complete = this.#shelfAsked = false;
    this.#read();
    this.#lay();
  }

  /** The end of the page is coming near. This only shows more: everything is read for anyway. */
  more(): void {
    const n = this.#ordinary(this.rows);
    if (this.complete || n < this.#wanted) return;
    this.#wanted = n + ROWS_MORE;
    this.#lay();
  }

  /**
   * The shops followed on Nostr changed after this visit began. Known for the first time (signing in,
   * or the list's first read): their row comes next, below the rows on screen, and nothing there moves.
   * A newer list: the row (and its "See all") holds who is followed now, and goes if that is nobody.
   */
  follow(): void {
    if (this.#over) return;
    const spec = this.#laid.get('followed') ?? this.#reads.find((s) => s.id === 'followed'), shops = this.#followedShops();
    if (!spec) {
      const fresh = this.#followedSpec();
      if (!fresh) return;
      // Next to be laid, and next to be read: not after every category's read.
      this.#queue = [fresh, ...this.#queue];
      this.#reads = [fresh, ...this.#reads];
      // Room for it now, below the rows there: not only once the end of the page comes near.
      this.#wanted = Math.max(this.#wanted, this.#ordinary(this.rows) + 1);
      this.complete = false;
      this.#feed();
      this.#lay();
      return;
    }
    const before = new Set(spec.shops ?? []);
    if (shops.length === before.size && shops.every((k) => before.has(k))) return;
    if (!shops.length) {
      this.#queue = this.#queue.filter((s) => s !== spec);
      this.#reads = this.#reads.filter((s) => s !== spec);
      this.#laid.delete('followed');
      this.rows = this.rows.filter((r) => r.id !== 'followed');
      this.#lay();
      return;
    }
    this.#member(spec, shops);
    // Those followed now are read for, whenever this happens: a read under way asked about those before.
    if (spec.fed === 'reading') spec.again = true;
    else spec.fed = 'no';
    // Those no longer followed leave the row (unless one has the focus); those followed now fill it.
    const row = this.rows.find((r) => r.id === 'followed'), cards = row?.cards.filter((p) => spec.fits(p) || this.#holds(row, p)) ?? [];
    if (row && cards.length) this.rows = this.rows.map((r) => (r === row ? { ...r, cards, done: false } : r));
    else if (this.#laid.get('followed') === spec) {
      // Nothing left of it on screen: it comes again, next, once those followed now have enough to show.
      this.rows = this.rows.filter((r) => r !== row);
      this.#laid.delete('followed');
      this.#queue = [spec, ...this.#queue.filter((s) => s !== spec)];
      this.#wanted = Math.max(this.#wanted, this.#ordinary(this.rows) + 1);
    }
    this.complete = false;
    this.#feed();
    this.#lay();
  }

  /**
   * Start again from nothing but what is read for everybody (signed out, or follows switched off): the
   * same seed, but none of the listings this visit or the last one held, which may have been read only
   * for the shops followed.
   */
  reset(): void {
    // Last time's listings still being asked about stop here: they may have been read for the shops followed.
    this.#shelfEra++;
    this.#pool = new Bounded(3500);
    this.#saved = new Bounded(MAX_SAVED);
    this.#d.store.clear();
    this.gone = new Set();
    this.#unasked = [];
    this.#shelfAsked = false;
    this.refilter();
  }

  /** When every row's listings have been read for, so there is enough to suggest from. */
  whenRead(): Promise<void> {
    return new Promise((done) => { this.#whenRead.push(done); if (this.#allRead()) this.#tellRead(); });
  }
  #allRead(): boolean { return this.ended && !this.#reading && !this.#reads.some((s) => s.read && s.fed !== 'yes'); }
  #tellRead(): void { for (const done of this.#whenRead.splice(0)) done(); }

  /** Rates, names and the like came in. */
  changed(): void { this.#soon(); }

  /**
   * A row worked out elsewhere (suggestions): it fills its own place, and nothing else changes. The
   * other rows are brought up to date on their own schedule, so when that is can't tell whether
   * suggestions were worked out, or when.
   */
  offer(row: { id: string; label: string; products: readonly Product[] }): void {
    if (this.has(row.id) || !row.products.length) return;
    const is = new Map(row.products.map((p, i) => [p.address, i]));
    const spec: Spec = { id: row.id, label: row.label, order: 'given', personal: true, at: is, fits: (p) => is.has(p.address), fed: 'yes' };
    this.#extra = [...this.#extra.filter((s) => s.id !== row.id), spec];
    this.#only(spec);
  }

  /**
   * What was looked at has been read (after Home began: it never waits for it). "Recently viewed"
   * fills its place, and nothing else changes.
   */
  recall(): void {
    if (this.has('viewed')) return;
    const viewed = [...this.#d.viewed()].slice(0, ROW_LENGTH);
    if (viewed.length < MIN_ROW) return;
    const at = new Map(viewed.map((a, i) => [a, i]));
    this.#only({ id: 'viewed', label: 'Recently viewed', order: 'given', personal: true, at, fits: (p) => at.has(p.address), fed: 'yes' });
  }

  /** A row about the viewer, filled in its own place: the other rows are brought up to date on their own schedule. */
  #only(spec: Spec): void {
    this.#fill(spec);
    const at = this.rows.findIndex((r) => r.id === spec.id);
    if (at < 0) return; // its place isn't laid yet: it is filled when it is
    const cards = this.#mine(spec, [], this.#good([], false));
    if (cards.length) this.rows = this.rows.map((r, i) => (i === at ? { ...r, cards, done: cards.length >= ROW_LENGTH } : r));
  }

  /** Take such a row out of what is still to come. One with cards on screen stays until the rows start over. */
  withdraw(id: string): void { this.#extra = this.#extra.filter((s) => s.id !== id); if (!this.has(id)) this.#fill(empty(id)); }
  /** Is this row on screen with cards? */
  has(id: string): boolean { return this.rows.some((r) => r.id === id && r.cards.length > 0); }
  #fill(spec: Spec): void {
    this.#slots = this.#slots.map((s) => (s.id === spec.id ? spec : s));
    if (this.#laid.has(spec.id)) this.#laid.set(spec.id, spec);
  }

  /** What a card stands for now: the newest version we have, else what we remembered. */
  saved(address: string): Product | undefined { return this.#saved.get(address); }
  /** Everything good enough for Home that we hold, for suggestions. Rows about the viewer may repeat what the others show. */
  pool(): Product[] { return this.#good([], false); }

  // --- building -------------------------------------------------------------------------------

  #begin(): void {
    this.#run++;
    this.#reading = 0;
    this.#tellRead();
    this.#laid = new Map();
    this.#wanted = ROWS_AT_FIRST;
    this.complete = false;
    const just: Spec = { id: 'just', label: 'Just listed', order: 'newest', min: 1, fits: (p) => !!this.#d.catalog.cached(p.address), fed: 'yes' };
    this.#laid.set('just', just);
    this.rows = [{ id: 'just', label: just.label, cards: [], done: false, early: true }];
    const specs = this.#specs();
    this.#queue = specs.filter((s) => !s.personal);
    this.#slots = ['viewed', 'suggested'].map((id) => specs.find((s) => s.id === id) ?? this.#extra.find((s) => s.id === id) ?? empty(id));
    this.#slotted = false;
    this.#reads = [...this.#queue];
    this.#favouritesUntil = Date.now() + FAVOURITES_FIRST_MS;
    if (this.#queue.some((s) => s.id === 'favourites')) setTimeout(() => this.#lay(), FAVOURITES_FIRST_MS + 10);
    this.#read();
    const pool = this.#good();
    this.#choose(pool);
    this.#lay(pool);
  }

  #specs(): Spec[] {
    const d = this.#d, out: Spec[] = [], favourites = [...d.favourites()].slice(0, 60), viewed = [...d.viewed()].slice(0, ROW_LENGTH);
    if (favourites.length) {
      const own = new Set(favourites);
      out.push({ id: 'favourites', label: 'From your favourite shops', perShop: Math.max(3, Math.ceil(ROW_LENGTH / favourites.length)), fits: (p) => own.has(p.pubkey), read: () => d.catalog.byShops(favourites), fed: 'no' });
    }
    const followed = this.#followedSpec();
    if (followed) out.push(followed);
    // Only from what everybody's visit reads: asking for these would tell the relays what was looked at.
    if (viewed.length >= MIN_ROW) {
      const at = new Map(viewed.map((a, i) => [a, i]));
      out.push({ id: 'viewed', label: 'Recently viewed', order: 'given', personal: true, at, fits: (p) => at.has(p.address), fed: 'yes' });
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

  /** The shops followed on Nostr that aren't saved too (those have the row above). */
  #followedShops(): string[] {
    const saved = new Set(this.#d.favourites());
    return [...(this.#d.followed?.() ?? [])].filter((k) => !saved.has(k)).slice(0, 60);
  }
  #followedSpec(): Spec | null {
    const shops = this.#followedShops();
    if (!shops.length) return null;
    const spec: Spec = { id: 'followed', label: 'From shops you follow', fits: () => false, fed: 'no' };
    this.#member(spec, shops);
    return spec;
  }
  /** Who the followed row is about: what it fits, and what it (and its "See all") asks for. */
  #member(spec: Spec, shops: string[]): void {
    const own = new Set(shops), catalog = this.#d.catalog;
    spec.shops = shops;
    spec.perShop = Math.max(3, Math.ceil(ROW_LENGTH / shops.length));
    spec.fits = (p) => own.has(p.pubkey);
    spec.read = () => catalog.byShops(shops);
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
    }
  }

  /** The shop in the spotlight, as soon as one has enough. What it sells is read in its turn. */
  #choose(pool: readonly Product[]): void {
    const spec = this.#reads.find((s) => s.id === 'spotlight');
    if (!spec || spec.shop) return;
    const by = new Map<string, number>();
    for (const p of pool) by.set(p.pubkey, (by.get(p.pubkey) ?? 0) + 1);
    const shop = shuffled([...by].filter(([, n]) => n >= MIN_ROW + 1).map(([k]) => k), `${this.seed}\nspotlight`, (k) => k)[0];
    if (!shop) return;
    spec.shop = shop;
    spec.fits = (p) => p.pubkey === shop;
    spec.read = () => this.#d.catalog.byShops([shop]);
    spec.fed = 'no';
  }

  // --- reading --------------------------------------------------------------------------------

  #read(): void {
    const run = this.#run, d = this.#d;
    this.ended = this.down = this.#heard = this.#open = false;
    void (async () => {
      let failed = 0;
      const reads: (() => Promise<Listings>)[] = [() => d.catalog.recent(120), () => d.catalog.recent(500)];
      const follow = async (read: () => Promise<Listings>, first = false) => {
        try {
          let list: Listings | undefined = await read();
          if (first) this.partial = list.partial;
          for (; list; list = list.later ? await list.later : undefined) { if (run !== this.#run) return; if (list.length) this.#heard = true; if (!first) this.#open = true; this.#take(list); }
        } catch { failed++; }
      };
      // The small read first, so something shows soon; the big one once that has begun to answer, or has had its chance.
      const newest = reads[0]!();
      setTimeout(() => { if (run === this.#run && !this.#heard) { this.#heard = true; this.#feed(); } }, REST_AFTER_MS);
      const rest = Promise.race([newest.catch(() => {}), new Promise((r) => setTimeout(r, REST_AFTER_MS))]).then(() => follow(reads[1]!));
      await Promise.all([follow(() => newest, true), rest, ...(d.place.on ? [follow(() => d.place.reaching())] : [])]);
      if (run !== this.#run) return;
      this.down = failed >= 2 && !this.rows[0]!.cards.length;
      this.ended = this.#heard = this.#open = true;
      this.#take([]);
    })();
  }

  /** Read for every row, a few at a time and always in the same order: never by what is on screen. */
  #feed(): void {
    // The newest listings first: on the same connections, anything else asked now would slow them down.
    while (this.#heard && this.#reading < READS_AT_ONCE) {
      const spec = this.#reads.find((s) => s.read && s.fed === 'no'), run = this.#run;
      if (!spec) break;
      spec.fed = 'reading';
      spec.gaps = false;
      this.#reading++;
      void (async () => {
        try {
          for (let list: Listings | undefined = await spec.read!(); list && run === this.#run; list = list.later ? await list.later : undefined) {
            void list.partial?.then((gaps) => { if (gaps) spec.gaps = true; });
            this.#take(list);
          }
        } catch { spec.gaps = true; /* the row shows what there is, or not at all */ }
        if (run !== this.#run) return;
        spec.fed = spec.again ? 'no' : 'yes';
        spec.again = false;
        this.#reading--;
        this.#feed();
        this.#lay();
      })();
    }
    if (this.#allRead()) this.#tellRead();
  }

  #take(list: readonly Product[]): void {
    for (const p of list) this.#pool.set(p.address, p);
    const pool = this.#good();
    this.#choose(pool);
    this.#feed();
    this.#about(list);
    this.#lay(pool);
    this.#saving ??= setTimeout(() => { this.#saving = undefined; this.#save(); }, SAVE_AFTER_MS);
  }

  #unasked: Product[] = [];
  /** Bumped when last time's listings are let go: asking about them stops. */
  #shelfEra = 0;
  /** Who sells and who delivers these: asked for all that was read, so it can't tell what is on screen, or why. */
  #about(list: readonly Product[]): void {
    this.#d.names(list.map((p) => p.pubkey));
    this.#unasked.push(...list);
    if (!this.#open) return;
    if (!this.#shelfAsked) { this.#shelfAsked = true; this.#unasked.push(...this.#askShelf()); }
    this.#d.place.all(this.#unasked.splice(0));
  }

  /** Is what we remembered still for sale? All of it is asked about, shown or not. */
  #askShelf(): Product[] {
    const all = this.#saved.entries().map(([, p]) => p), ask = all.filter((p) => !this.#d.catalog.cached(p.address) && !this.#d.catalog.withdrawn(p.address));
    this.#d.names(all.map((p) => p.pubkey));
    const era = this.#shelfEra, over = () => this.#over || era !== this.#shelfEra;
    const next = async (): Promise<void> => {
      const some = ask.splice(0, SHELF_BATCH);
      if (!some.length || over()) return;
      const gone = await this.#d.catalog.confirm(some).catch(() => []);
      if (over()) return;
      if (gone.length) this.gone = new Set([...this.gone, ...gone]);
      this.#lay();
      return next();
    };
    void next(); void next();
    return all;
  }

  // --- laying out -----------------------------------------------------------------------------

  #soon(): void { this.#later ??= setTimeout(() => { this.#later = undefined; this.#lay(); }, 80); }

  /** Good enough for Home, and fitting the filters. This visit's, then what last time's adds. `more`: for one list only. */
  #good(more: readonly Product[] = [], keep = true): Product[] {
    const all = new Map<string, Product>();
    for (const [a, p] of this.#saved.entries()) if (!this.gone.has(a) && !this.#d.catalog.withdrawn(a)) all.set(a, this.#d.catalog.cached(a) ?? p);
    for (const a of [...this.#pool.entries().map(([x]) => x), ...more.map((p) => p.address)]) { const p = this.#d.catalog.cached(a); if (p) all.set(a, p); else all.delete(a); }
    const list = [...all.values()];
    // Kept only for the rows everybody gets: working out a row about the viewer changes nothing they use.
    const bad = this.#bad.size === list.length ? this.#bad : { size: list.length, shops: unsuitableShops(list) };
    if (keep) this.#bad = bad;
    const rates = this.#d.rates();
    return this.#d.place.pick(list.filter((p) => !bad.shops.has(p.pubkey) && homeworthy(p, rates))).shown;
  }

  #lay(pool: readonly Product[] = this.#good()): void {
    const rows = this.rows.map((r) => this.#refresh(r, pool)).filter((r) => r.cards.length || r.id === 'just' || this.#laid.get(r.id)?.personal);
    // The rows about the viewer go after the first few others, as soon as there are those (or all there will be),
    // empty or not: so where everything else is, and when, is the same whatever was looked at.
    const slot = () => {
      if (this.#slotted || (this.#ordinary(rows) < ROWS_AT_FIRST && !this.#allRead())) return;
      this.#slotted = true;
      for (const spec of this.#slots) {
        this.#laid.set(spec.id, spec);
        rows.push({ id: spec.id, label: spec.label, cards: this.#mine(spec, [], pool), done: false, early: false, personal: true });
      }
    };
    slot();
    while (this.#ordinary(rows) < this.#wanted) {
      const row = this.#next(this.#ordinary(rows), pool);
      if (!row) break;
      rows.push(row);
      slot();
    }
    slot();
    for (const [i, r] of rows.entries()) {
      const spec = this.#laid.get(r.id)!, done = r.cards.length >= ROW_LENGTH || (!spec.personal && this.ended && spec.fed === 'yes');
      if (done !== r.done && !r.done) rows[i] = { ...r, done };
    }
    if (rows.length !== this.rows.length || rows.some((r, i) => r !== this.rows[i])) this.rows = rows;
    this.complete = this.#allRead() && this.#ordinary(rows) < this.#wanted;
    // Only what the rows everybody gets show: a row about the viewer keeps its own, and tells nothing else.
    const news = rows.filter((r) => !this.#laid.get(r.id)?.personal).flatMap((r) => r.cards).filter((p) => !this.gone.has(p.address) && this.#d.catalog.withdrawn(p.address)).map((p) => p.address);
    if (news.length) this.gone = new Set([...this.gone, ...news]);
  }

  /**
   * A row's cards as they are now, each in its place, with any new ones at the end. One that turns
   * out not to fit the filters leaves, unless it has the focus: then it stays and its label says why.
   */
  #refresh(r: Row, pool: readonly Product[]): Row {
    const spec = this.#laid.get(r.id)!;
    let changed = false;
    // A newer version that isn't fit for Home stays as it was here, and its card says only that it isn't shown.
    const cards = r.cards.map((p) => { const now = this.#d.catalog.cached(p.address); if (now && now !== p && !notForHome(now)) { changed = true; return now; } return p; })
      // One that has gone keeps its place and says so: in a row about the viewer, without telling the others (see #lay).
      .filter((p) => { const stays = (spec.personal ? this.#d.catalog.withdrawn(p.address) : this.gone.has(p.address)) || this.#d.place.fits(p) || this.#holds(r, p); changed ||= !stays; return stays; });
    const extra = r.done || cards.length >= ROW_LENGTH ? [] : spec.personal ? this.#mine(spec, cards, pool) : this.#arranger.add(cards, this.#candidates(spec, pool), spec, r.early);
    return changed || extra.length ? { ...r, cards: [...cards, ...extra] } : r;
  }
  /**
   * Has this row's card of it, or something in its cell, the focus? Only this row's own: focus on the
   * same listing in another row, one about the viewer above all, keeps nothing here.
   */
  #holds(r: Row, p: Product): boolean {
    const key = this.#d.focused();
    return key === `${r.id}-p-${p.address}` || (r.id === 'suggested' && key === `no-${p.address}`);
  }
  #ordinary(rows: readonly Row[]): number { return rows.filter((r) => !this.#laid.get(r.id)?.personal).length; }
  /** A row about the viewer: in its own order, counted against no other row, so the others don't depend on it. */
  #mine(spec: Spec, had: readonly Product[], pool: readonly Product[]): Product[] {
    const have = new Set(had.map((p) => p.address)), out = this.#candidates(spec, pool).filter((p) => !have.has(p.address)).slice(0, ROW_LENGTH - had.length);
    return had.length + out.length < (spec.min ?? MIN_ROW) ? [] : out;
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

  /**
   * For the next visit: some of everything that was read. Neither what is kept nor its order has
   * anything to do with what was looked at, or suggested.
   */
  #save(): void {
    const by = new Map<string, number>();
    const keep = shuffled(this.#good().filter((p) => !!this.#d.catalog.cached(p.address)), `${this.seed}\nsave`, (p) => p.address)
      .filter((p) => { const k = categoryOf(p), n = by.get(k) ?? 0; by.set(k, n + 1); return n < 30; })
      .slice(0, MAX_SAVED).sort((a, b) => (a.address < b.address ? -1 : 1));
    if (keep.length) this.#d.store.save(pack(keep, this.#d.place.optionsFor(keep)));
  }

  // --- "See all" ------------------------------------------------------------------------------

  /** Everything a row stands for, its own cards first. Works for a category that has no row, too. */
  async all(id: string): Promise<Listings> {
    const d = this.#d, row = this.rows.find((r) => r.id === id);
    const spec = this.#laid.get(id) ?? [...this.#queue, ...this.#specs()].find((s) => s.id === id);
    if (!spec) return listed([]);
    this.#settle(spec, this.#good());
    const pick = (parts: Product[][]): Product[] => {
      // Only for this list: what somebody opens has no say in what Home reads or keeps.
      const rest = this.#arranger.order(this.#candidates(spec, this.#good(parts.flat())), spec);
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
