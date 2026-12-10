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

export class LiveList {
  products = $state.raw<Product[]>([]);
  /** How many of them were there at first. */
  first = $state(0);
  loading = $state(true);
  /** Every relay has answered or run out of time. */
  ended = $state(false);
  down = $state(false);
  partial = $state.raw<Promise<boolean>>();
  /** Those that fit the delivery filters. The same rule: what is on screen stays, new ones go after. */
  shown = $state.raw<Product[]>([]);
  /** How many were left out only because they don't say. */
  unsaid = $state(0);
  #fitted = '';
  /** Anything else the screen shows from the same read, such as Featured. */
  featured = $state.raw<Product[]>([]);
  /** What `inOrder` has put on screen, for as long as this read lasts. */
  placed = new Map<string, string[]>();
  #run = 0;
  #at = 0;
  #about = '';

  /** Call from an effect: it looks again whenever there are more listings, or more is known about them. */
  fit(place: Place): void {
    const { shown, unsaid } = place.pick(this.products), about = `${this.#run}\n${place.about}`, products = this.products;
    untrack(() => {
      const here = new Set(products.map((p) => p.address));
      const next = about === this.#fitted ? extend(this.shown.filter((p) => here.has(p.address)), shown) : shown;
      this.#fitted = about;
      if (next.length !== this.shown.length || next.some((p, i) => p !== this.shown[i])) this.shown = next;
      this.unsaid = Math.max(0, unsaid);
    });
  }

  /** For a screen as it opens: the list it had, if it had one about the same thing, or a new read. */
  async open(ask: () => Promise<Listings>, still: (shown: Product[]) => Product[], about = '', now = Date.now()): Promise<void> {
    if (!this.#run || this.down || this.#about !== about || now - this.#at > KEEP_MS) return this.read(ask, about, now);
    this.first = still(this.products.slice(0, this.first)).length;
    this.products = still(this.products);
    this.featured = still(this.featured);
  }

  /** Start over with this read. A newer one makes an older one stop counting. */
  async read(ask: () => Promise<Listings>, about = this.#about, now = Date.now()): Promise<void> {
    const mine = ++this.#run;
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
      for (;;) {
        if (this.products.length) this.products = extend(this.products, list);
        else { this.products = [...list]; this.first = list.length; }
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
}

const kept = new WeakMap<object, LiveList>();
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
