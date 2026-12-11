/**
 * Where the viewer is and what they asked for ("Delivers to UK"), and what is known about who
 * delivers there. Shared by every screen. Facts about delivery live in shipping options, separate
 * from the listings, so they are read when needed and may arrive after the listing is on screen.
 */
import { Bounded } from '../bounded';
import { listed, type Catalog, type Listings } from './catalog';
import { Delivery, filtering, label, readPlace, type Filters, type PlaceStore } from './filters';
import type { Product, ShippingOption } from './model';
import { countryCode, type Reach } from './places';

const KEEP_MS = 10 * 60_000;
/** Shipping options asked for at once, and how long to gather them first. */
const BATCH = 80, GATHER_MS = 60;

export class Place {
  country = $state('GB');
  filters = $state.raw<Filters>({ to: false, from: false, unsaid: false });
  /** Bumped when more is known about delivery. */
  tick = $state(0);
  /** Shipping options still being looked up for what is on screen. */
  asking = $state(0);
  readonly on = $derived(filtering(this.filters));
  /** What was asked for, in one word: a list made for another one has to be read again. */
  readonly about = $derived(this.on ? `${this.country} ${this.filters.to} ${this.filters.from} ${this.filters.unsaid}` : '');
  #delivery: Delivery;
  /** Options asked for, found or not. */
  #asked = new Bounded<string, number>(4000);
  #queue = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #reaching: { at: number; country: string; list: Promise<Listings> } | null = null;

  /** Bumped by `forget`. */
  #era = 0;
  /** What was known, and asked, as of now: work begun before `forget` (or the follows epoch changing, in any window) asks nothing more. */
  #still(): () => boolean { const era = this.#era, epoch = this.epoch?.(); return () => era === this.#era && epoch === this.epoch?.(); }

  constructor(private readonly catalog: Pick<Catalog, 'allShipping' | 'shippingOptions' | 'byShops'> & Partial<Pick<Catalog, 'cached' | 'arrived' | 'held'>>, private readonly store: PlaceStore, fallback: string, private readonly epoch?: () => unknown) {
    const saved = readPlace(store.load(), fallback);
    this.country = saved.country;
    this.filters = saved.filters;
    this.#delivery = new Delivery(saved.country);
    // Where shops are is learnt from every listing a relay sends, not from what is drawn.
    catalog.arrived?.((products) => this.see(products));
  }
  /**
   * Forget all that is known about delivery, and all still to be asked: some of it may have come from
   * listings read only for the shops someone followed. What is needed is asked for again.
   */
  forget(): void {
    this.#era++;
    this.#delivery = new Delivery(this.country);
    this.#asked = new Bounded(4000);
    this.#queue.clear();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#reaching = null;
    this.#survey = null;
    this.#changed();
  }

  /** Listings a relay has sent. */
  see(products: readonly Product[]): void { if (this.#delivery.see(products)) this.#changed(); }

  set(change: Partial<Filters>): void {
    this.filters = { ...this.filters, ...change };
    if (!filtering(this.filters)) this.filters = { ...this.filters, unsaid: false };
    this.store.save({ country: this.country, filters: this.filters });
  }
  move(country: string): void {
    const code = countryCode(country);
    if (!code || code === this.country) return;
    this.country = code;
    this.#delivery.move(code, this.catalog.held?.() ?? []);
    this.#changed();
    this.store.save({ country: code, filters: this.filters });
  }

  /** `old`: remembered from another day, so good for a first look and still asked for. */
  learn(options: readonly ShippingOption[], old = false): void {
    if (!options.length) return;
    this.#delivery.learn(options, old);
    this.#changed();
  }
  #listeners = new Set<() => void>();
  /** Called whenever more is known about delivery. Returns how to stop. */
  listen(heard: () => void): () => void { this.#listeners.add(heard); return () => { this.#listeners.delete(heard); }; }
  #changed(): void { this.tick++; this.#listeners.forEach((l) => l()); }
  /** Look up the shipping options these listings refer to, if we haven't yet. Never throws. */
  want(products: readonly Product[]): void {
    const now = Date.now();
    for (const p of products) for (const { coord } of p.shipping) {
      if (this.#delivery.fresh(coord) || now - (this.#asked.get(coord) ?? -Infinity) < KEEP_MS || this.#queue.has(coord)) continue;
      if (this.#queue.size < 1000) this.#queue.add(coord);
    }
    if (this.#queue.size) this.#timer ??= setTimeout(() => { this.#timer = undefined; void this.#ask(); }, GATHER_MS);
  }
  async #ask(): Promise<void> {
    const coords = [...this.#queue].sort().slice(0, BATCH), still = this.#still();
    if (!coords.length) return;
    for (const c of coords) { this.#queue.delete(c); this.#asked.set(c, Date.now()); }
    this.asking++;
    // A failed read may be tried again the next time one of them is on screen.
    let partial = false;
    const forget = () => { partial = true; for (const c of coords) if (!this.#delivery.fresh(c)) this.#asked.delete(c); };
    try {
      const got = await this.catalog.shippingOptions(coords, forget), have = new Set(got.map((o) => o.coord));
      if (!still()) return;
      this.learn(got);
      // Everybody answered and some weren't there: a shop has retired them.
      if (!partial && this.#delivery.drop(coords.filter((c) => !have.has(c)))) this.#changed();
    } catch { forget(); } finally { this.asking--; }
    if (still()) await this.#ask();
  }

  #survey: { at: number; done: Promise<void> } | null = null;
  /** Who delivers where, as far as the relays have it: one question for everybody, good for a while. */
  #everyone(now = Date.now()): Promise<void> {
    if (this.#survey && now - this.#survey.at < KEEP_MS) return this.#survey.done;
    const still = this.#still();
    const mine = this.#survey = { at: now, done: this.catalog.allShipping().then((all) => { if (still()) this.learn(all); }) };
    mine.done.catch(() => { if (this.#survey === mine) this.#survey = null; });
    return mine.done;
  }
  /** The same as `want` for a great many: what everybody's options don't have is looked up after that. */
  all(products: readonly Product[]): void {
    const still = this.#still();
    // Forgotten meanwhile (signed out, say): these listings, which may have been read for the shops followed, are asked about no more.
    void this.#everyone().catch(() => {}).then(() => { if (still()) this.want(products); });
  }

  reach(p: Product): Reach { void this.tick; return this.#delivery.of(p); }
  label(p: Product): string { return label(this.reach(p), this.filters, this.country); }
  /** The listings that fit what was asked for. */
  pick(products: readonly Product[]): { shown: Product[]; unsaid: number } {
    void this.tick;
    // Judged by the newest version we know, which is the one its card shows: a slow relay may send an old one.
    const of = new Map(products.map((p) => { const now = this.catalog.cached?.(p.address); return [now && now.createdAt > p.createdAt ? now : p, p]; }));
    const { shown, unsaid } = this.#delivery.pick([...of.keys()], this.filters);
    return { shown: shown.map((p) => of.get(p)!), unsaid };
  }
  /** What we know of their shipping options, to keep beside them. */
  optionsFor(products: readonly Product[]): ShippingOption[] { return this.#delivery.options(products); }
  fits(p: Product): boolean { return !this.on || this.pick([p]).shown.length > 0; }

  /**
   * With a filter on, the newest listings hold few that fit. So read who delivers where first, then
   * what those shops sell. Shared between screens for a while.
   */
  reaching(): Promise<Listings> {
    const now = Date.now(), had = this.#reaching;
    if (had && had.country === this.country && now - had.at < KEEP_MS) return had.list;
    const list = (async () => {
      const still = this.#still();
      await this.#everyone();
      if (!still()) return listed([]);
      const shops = this.#delivery.shopsReaching();
      return shops.length ? this.catalog.byShops(shops, 500) : listed([]);
    })();
    const mine = this.#reaching = { at: now, country: this.country, list };
    list.catch(() => { if (this.#reaching === mine) this.#reaching = null; });
    return list;
  }
}
