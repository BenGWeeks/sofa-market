/**
 * A list on screen that fills in while slow relays catch up. What is shown keeps its place, and
 * later arrivals go after it. It is only ever "empty" once every relay has answered or run out of
 * time; until then it is loading.
 */
import { extend, type Listings } from './catalog';
import type { Product } from './model';

export class LiveList {
  products = $state.raw<Product[]>([]);
  /** How many of them were there at first. */
  first = $state(0);
  loading = $state(true);
  /** Every relay has answered or run out of time. */
  ended = $state(false);
  down = $state(false);
  partial = $state.raw<Promise<boolean>>();
  #run = 0;

  /** Start over with this read. A newer one makes an older one stop counting. */
  async read(ask: () => Promise<Listings>): Promise<void> {
    const mine = ++this.#run;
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

/** The same for things worked out from the listings (shops, categories): those on screen first stay first, in their order. */
export function inOrder<T>(live: LiveList, work: (products: Product[]) => T[], key: (item: T) => string, max: number): T[] {
  const now = work(live.products), by = new Map(now.map((x) => [key(x), x]));
  const first = work(live.products.slice(0, live.first)).slice(0, max).map(key), had = new Set(first);
  return [...first.map((k) => by.get(k)!).filter(Boolean), ...now.filter((x) => !had.has(key(x))).slice(0, max)];
}
