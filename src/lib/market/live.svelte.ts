/**
 * A list on screen that fills in while slow relays catch up. What is shown keeps its place, and
 * later arrivals go after it. It is only ever "empty" once every relay has answered or run out of
 * time; until then it is loading. It stays with its page, so Back shows the same cards in the same
 * places, without any that have been withdrawn since.
 */
import { untrack } from 'svelte';
import { extend, type Listings } from './catalog';
import type { Product } from './model';
import type { Place } from './place.svelte';

/** Come back later than this and the page starts afresh. */
export const KEEP_MS = 30 * 60_000;
/** Bumped by `forgetLists`: a list read before then is read again when its page shows. */
let generation = 0;

export class LiveList {
  products = $state.raw<Product[]>([]);
  /** How many of them were there at first. */
  first = $state(0);
  loading = $state(true);
  /** Every relay has answered or run out of time. */
  ended = $state(false);
  down = $state(false);
  partial = $state.raw<Promise<boolean>>();
  /** Those that fit the delivery filters, the same way: new ones go after. One that turns out not to fit leaves, unless it has the focus. */
  shown = $state.raw<Product[]>([]);
  /** How many were left out only because they don't say. */
  unsaid = $state(0);
  #fitted = '';
  /** What `inOrder` has put on screen, for as long as this read lasts. */
  placed = new Map<string, string[]>();
  #run = 0;
  #at = 0;
  #about = '';
  #generation = generation;
  #ask: (() => Promise<Listings>) | null = null;
  /**
   * Those that go first, whenever they come (Search: the shops you follow). A late one joins the end of
   * that group, so the cards after it move along one; the card that has the focus keeps it.
   */
  lead: ((p: Product) => boolean) | null = null;
  #first<T extends Product>(list: T[]): T[] {
    const lead = this.lead;
    return lead ? [...list.filter(lead), ...list.filter((p) => !lead(p))] : list;
  }

  /** Call from an effect: it looks again whenever there are more listings, or more is known about them. */
  fit(place: Place, focused = ''): void {
    const { shown, unsaid } = place.pick(this.products), about = `${this.#run}\n${place.about}`, products = this.products;
    untrack(() => {
      const here = new Set(products.map((p) => p.address)), fits = new Set(shown.map((p) => p.address));
      const next = this.#first(about === this.#fitted ? extend(this.shown.filter((p) => here.has(p.address) && (fits.has(p.address) || focused.endsWith(p.address))), shown) : shown);
      this.#fitted = about;
      if (next.length !== this.shown.length || next.some((p, i) => p !== this.shown[i])) this.shown = next;
      this.unsaid = Math.max(0, unsaid);
    });
  }

  /** For a screen as it opens: the list it had, if it had one about the same thing, or a new read. */
  async open(ask: () => Promise<Listings>, still: (shown: Product[]) => Product[], about = '', now = Date.now()): Promise<void> {
    if (!this.#run || this.down || this.#about !== about || now - this.#at > KEEP_MS || this.#generation !== generation) return this.read(ask, about, now);
    this.first = still(this.products.slice(0, this.first)).length;
    this.products = still(this.products);
  }

  /** Start over with this read. A newer one makes an older one stop counting. */
  async read(ask: () => Promise<Listings>, about = this.#about, now = Date.now()): Promise<void> {
    const mine = ++this.#run;
    this.#ask = ask;
    this.#generation = generation;
    this.#about = about;
    this.#at = now;
    this.placed = new Map();
    this.loading = true;
    this.ended = this.down = false;
    try {
      let list: Listings | undefined = await ask();
      if (mine !== this.#run) return;
      this.partial = list.partial;
      this.products = [];
      this.first = 0;
      // What was fitted meanwhile was the last read's: this one is laid out afresh.
      this.#fitted = '';
      for (;;) {
        if (this.products.length) this.products = this.#first(extend(this.products, list));
        else { this.products = this.#first([...list]); this.first = list.length; }
        if (this.products.length) this.loading = false;
        if (!list.later) break;
        list = await list.later;
        if (mine !== this.#run) return;
      }
    } catch {
      if (mine === this.#run) this.down = true;
    } finally {
      if (mine === this.#run) { this.loading = false; this.ended = true; }
    }
  }

  /** Read again, the same way, now. */
  again(): void { if (this.#ask) void this.read(this.#ask); }
}

const kept = new WeakMap<object, LiveList>();

/**
 * What every list held may have been read for the shops someone followed, who has signed out: the
 * one on screen (`current`, a page) is read again now, and the rest when they show again.
 */
export function forgetLists(current?: object): void {
  generation++;
  const live = current && kept.get(current);
  live?.again();
}

/** Read this page's list again now, if it has one. */
export function readAgain(page: object): void { kept.get(page)?.again(); }

/** The list of this page in the history. Goes when the page does. */
export function listOf(page: object): LiveList {
  let live = kept.get(page);
  if (!live) kept.set(page, (live = new LiveList()));
  return live;
}

/**
 * The same for things worked out from the listings (shops, categories): whatever has been on screen
 * stays, in its order, and new ones go after it. `max` to begin with, and as many again for late ones.
 */
export function inOrder<T>(live: Pick<LiveList, 'products' | 'placed'>, name: string, work: (products: Product[]) => T[], key: (item: T) => string, max: number): T[] {
  const now = work(live.products), by = new Map(now.map((x) => [key(x), x]));
  const had = (live.placed.get(name) ?? []).filter((k) => by.has(k)), have = new Set(had);
  const keys = [...had, ...now.map(key).filter((k) => !have.has(k)).slice(0, had.length ? Math.max(0, 2 * max - had.length) : max)];
  live.placed.set(name, keys);
  return keys.map((k) => by.get(k)!);
}
