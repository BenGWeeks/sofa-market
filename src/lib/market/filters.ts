/**
 * "Delivers to UK" and "Shop in the UK": what the viewer asked for, and whether a listing fits.
 * What a shop doesn't say is never counted as yes. Those listings can be included on request, and
 * then say so on their card. The choice is remembered on this TV only.
 */
import { Bounded } from '../bounded';
import type { Product, ShippingOption } from './model';
import { countryCode, reach, shortCountry, type Reach } from './places';

export interface Filters {
  /** Delivered to the viewer's country (or digital). */
  to: boolean;
  /** Sold from the viewer's country. */
  from: boolean;
  /** Also those that don't say. */
  unsaid: boolean;
}
export const NO_FILTERS: Filters = { to: false, from: false, unsaid: false };
export const filtering = (f: Filters): boolean => f.to || f.from;

export interface Place { country: string; filters: Filters }
export interface PlaceStore { load(): unknown; save(p: Place): void }
export const localPlaceStore = (key = 'sofa-market:delivery'): PlaceStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  save: (p) => { try { localStorage.setItem(key, JSON.stringify(p)); } catch { /* not remembered, still works */ } },
});
export function readPlace(stored: unknown, fallback: string): Place {
  const s = stored as Partial<Place> | null, f = s?.filters as Partial<Filters> | undefined;
  return { country: (typeof s?.country === 'string' && countryCode(s.country)) || fallback, filters: { to: f?.to === true, from: f?.from === true, unsaid: f?.unsaid === true } };
}

/** Does it fit? 'unsaid' = it might, but the shop doesn't say. */
export function fits(r: Reach, f: Filters): 'yes' | 'unsaid' | 'no' {
  const to = !f.to || r.to === 'yes' || r.to === 'digital' ? 'yes' : r.to === 'no' ? 'no' : 'unsaid';
  const from = !f.from || r.from === 'yes' ? 'yes' : r.from === 'no' ? 'no' : 'unsaid';
  return to === 'no' || from === 'no' ? 'no' : to === 'yes' && from === 'yes' ? 'yes' : 'unsaid';
}

/** The small label on a card: only what is known, or what is missing when they asked to see those too. */
export function label(r: Reach, f: Filters, country: string): string {
  // Still there because it has the focus.
  if (fits(r, f) === 'no') return f.to && r.to === 'no' ? `Doesn’t deliver to ${shortCountry(country)}` : `Shop isn’t in ${shortCountry(country)}`;
  if (f.from && r.from === 'unknown' && (r.to !== 'unknown' || !f.to)) return 'Shop location not stated';
  if (r.to === 'digital') return 'Digital';
  if (r.to === 'yes') return `Delivers to ${shortCountry(country)}`;
  return r.to === 'unknown' && f.to ? 'Delivery not stated' : '';
}

/**
 * What is known about each shop's delivery. One shop saying "Bristol" on one listing is in Bristol
 * for all of them, unless another says it is somewhere else.
 *
 * Only what relays send changes it: listings as they arrive (`see`) and options. Reading it, to
 * draw a card or sort a list, changes nothing, so a card about the viewer can't change what is
 * asked of a relay later.
 */
type From = Reach['from'];
interface Said { from: From; listing: Product; rests: readonly string[] }

export class Delivery {
  #options = new Bounded<string, ShippingOption>(3000);
  /** Each shop's place, as each of its listings says it, and the options that listing has. */
  #shops = new Bounded<string, Map<string, Said>>(500);
  #known = new WeakMap<Product, Reach>();
  #old = new Set<string>();
  constructor(public country: string) {}

  learn(options: readonly ShippingOption[], old = false): void {
    const changed: string[] = [];
    for (const o of options) {
      if (old && this.fresh(o.coord)) continue;
      const had = this.#options.get(o.coord), was = this.#old.has(o.coord);
      this.#options.set(o.coord, o);
      if (old) this.#old.add(o.coord); else this.#old.delete(o.coord);
      if (!had || was !== old || JSON.stringify(had) !== JSON.stringify(o)) changed.push(o.coord);
    }
    if (changed.length) this.#forget(changed);
  }
  move(country: string): void {
    const seen = this.#shops.entries().flatMap(([, said]) => [...said.values()].map((s) => s.listing));
    this.country = country;
    this.#shops = new Bounded(500);
    this.#known = new WeakMap();
    this.see(seen);
  }
  /** Listings a relay has sent: what they say about where their shops are. True if that changed. */
  see(products: readonly Product[]): boolean {
    let changed = false;
    for (const p of products) {
      if (p.shelved) continue;
      const had = this.#shops.get(p.pubkey)?.get(p.address)?.from ?? 'unknown';
      if (this.#judge(p).from !== had) changed = true;
    }
    return changed;
  }
  options(products: readonly Product[]): ShippingOption[] {
    return [...new Set(products.flatMap((p) => p.shipping.map((s) => s.coord)))].map((c) => this.#options.get(c)).filter((o): o is ShippingOption => !!o);
  }
  /** A complete answer had none of these: what was remembered of them goes. True if anything did. */
  drop(coords: readonly string[]): boolean {
    const gone = coords.filter((c) => this.#old.has(c));
    for (const c of gone) { this.#options.delete(c); this.#old.delete(c); }
    if (gone.length) this.#forget(gone);
    return gone.length > 0;
  }
  /** What was worked out from these options, a shop's place included; what its listings say themselves stays. */
  #forget(coords: readonly string[]): void {
    this.#known = new WeakMap();
    const changed = new Set(coords);
    // Each listing that has one of them is judged again, whether or not it was on screen.
    const again = this.#shops.entries().flatMap(([, said]) => [...said.values()].filter((s) => s.rests.some((c) => changed.has(c))).map((s) => s.listing));
    for (const p of again) this.#judge(p);
  }
  /** Only an option a relay has sent this time is evidence; one remembered from another day isn't, yet. */
  #now(coord: string): ShippingOption | undefined { return this.#old.has(coord) ? undefined : this.#options.get(coord); }
  fresh(coord: string): boolean { return this.#options.has(coord) && !this.#old.has(coord); }
  /**
   * Shops with an option that covers the country: whose listings are worth asking for. In the order
   * of their keys, so that what was looked at, which may have been read from here, never changes
   * the request or who is in it.
   */
  shopsReaching(): string[] {
    const out = new Set<string>();
    for (const [, o] of this.#options.entries()) {
      if (this.#old.has(o.coord)) continue;
      const r = reach({ format: 'physical', formatStated: true, shipping: [] }, [o], this.country);
      if (r.to === 'yes' || r.from === 'yes') out.add(o.pubkey);
    }
    return [...out].sort();
  }
  /** Read only: worked out again if need be, but nothing is kept. */
  #reach(p: Product): Reach {
    if (p.shelved) return { to: 'unknown', from: 'unknown', by: [], collect: [] };
    return this.#known.get(p) ?? reach(p, p.shipping.map((s) => this.#now(s.coord)).filter((o): o is ShippingOption => !!o), this.country);
  }
  #judge(p: Product): Reach {
    const r = this.#reach(p);
    this.#known.set(p, r);
    const said = this.#shops.get(p.pubkey) ?? new Map<string, Said>();
    said.delete(p.address);
    // Kept if it says where the shop is, or might once its options are known.
    if (r.from !== 'unknown' || p.shipping.length) said.set(p.address, { from: r.from, listing: p, rests: p.shipping.map((s) => s.coord) });
    // Room for 200 a shop: what says nothing yet goes first.
    if (said.size > 200) { const quiet = [...said].find(([, s]) => s.from === 'unknown'); said.delete(quiet ? quiet[0] : said.keys().next().value!); }
    if (said.size) this.#shops.set(p.pubkey, said);
    return r;
  }
  /** Read only. */
  of(p: Product): Reach {
    const r = this.#reach(p);
    if (r.from !== 'unknown' || p.shelved) return r;
    const said = [...(this.#shops.get(p.pubkey)?.values() ?? [])], yes = said.some((s) => s.from === 'yes'), no = said.some((s) => s.from === 'no');
    return yes !== no ? { ...r, from: yes ? 'yes' : 'no' } : r;
  }

  /** The listings that fit, in the same order, and how many were left out only because they don't say. */
  pick(products: readonly Product[], f: Filters): { shown: Product[]; unsaid: number } {
    if (!filtering(f)) return { shown: [...products], unsaid: 0 };
    let unsaid = 0;
    const shown = products.filter((p) => {
      const is = fits(this.of(p), f);
      if (is === 'unsaid' && !f.unsaid) unsaid++;
      return is === 'yes' || (is === 'unsaid' && f.unsaid);
    });
    return { shown, unsaid };
  }
}
