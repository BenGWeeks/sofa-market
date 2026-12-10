/**
 * Read-only catalogue queries over the shared Gamma listing format. One instance serves both
 * marketplaces: it reads the union of their relays and parses every listing the same way.
 * A small in-memory cache keeps the remote snappy when going back and forth.
 *
 * A read throws RelaysDownError if too few relays answered, so a screen can say so (and offer a
 * retry) instead of showing an empty market. If only the marketplaces' own relays didn't, the list
 * is marked `partial`, because most of what they sell is nowhere else.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { Bounded } from '../bounded';
import { RelaysDownError, type Query, type QueryOptions } from '../nostr/query';
import { KIND, parseAddress, type Collection, type Market, type MerchantProfile, type Product, type ShippingOption } from './model';
import { addressOf, Deletions, latestByAddress, matchesQuery, parseCollection, parseMuteList, parseProduct, parseProfile, parseShippingOption, supersedes } from './parse';

export interface CatalogOptions {
  relays: string[];
  /** Those of them that a marketplace runs. */
  marketRelays?: string[];
  query: Query;
  curatorPubkey?: string;
  /** Hide listings flagged content-warning (default true). */
  hideSensitive?: boolean;
}

/** How long listings wait for news of deletions. */
export const DELETIONS_WAIT_MS = 1300;

/** How long a listing that was just checked is taken to be still for sale. */
export const CHECKED_FOR_MS = 60_000;
/** How long a list that a marketplace is missing from is good enough for the next screen. */
export const GAPS_FOR_MS = 30_000;
/** How long the first screen waits for the main listings its sizes and colours belong to. */
export const QUICK_LOOKUP_MS = 1000;

/** `partial`: whether a marketplace's relay failed to answer, so there may be more. Known a little after the list. */
export type Listings = Product[] & { partial?: Promise<boolean> };
const withPartial = (list: Product[], partial: Promise<boolean> = Promise.resolve(false)): Listings => Object.assign(list, { partial });

/** Without other people's test listings. A shop's own page still shows all it has. */
const real = (list: Listings): Listings => withPartial(list.filter((p) => !p.test), list.partial);

export interface Category { tag: string; count: number }
/** `market` is that of the shop's newest listing. */
export interface Shop { pubkey: string; market: Market; count: number; latest: number; profile?: MerchantProfile }

export class Catalog {
  private products = new Bounded<string, Product>(4000);
  /** The newest version seen of every listing, including ones that are closed, hidden or can't be read. */
  private versions = new Bounded<string, { at: number; id: string }>(10_000);
  private deletions = new Deletions();
  private profiles = new Bounded<string, MerchantProfile>(500);
  private checks = new Bounded<string, { at: number; now: Promise<Product | null> }>(200);
  private muted: { pubkeys: Set<string>; addresses: Set<string> } = { pubkeys: new Set(), addresses: new Set() };
  private mutedLoaded = false;
  private recents = new Map<number, { at: number; gaps: boolean; list: Promise<Listings> }>();

  constructor(private readonly opts: CatalogOptions) {}

  private async q(filter: Parameters<Query>[1], options?: QueryOptions): Promise<NostrEvent[]> {
    return this.opts.query(this.opts.relays, filter, { key: this.opts.marketRelays ?? [], ...options });
  }

  private async loadMuted(): Promise<void> {
    if (this.mutedLoaded || !this.opts.curatorPubkey) return;
    const [list] = (await this.q({ kinds: [KIND.MUTE_LIST], authors: [this.opts.curatorPubkey], limit: 1 })).sort((a, b) => b.created_at - a.created_at);
    this.mutedLoaded = true;
    if (list) this.muted = parseMuteList(list);
  }

  /**
   * Events -> listings to show. The newest signed version of each is picked first, and only then
   * asked whether it may be shown: otherwise a relay that still has the version from before a shop
   * closed or hid a listing would bring it back.
   */
  private accept(events: NostrEvent[]): Product[] {
    const newest = new Map<string, NostrEvent>();
    for (const ev of events) {
      const address = addressOf(ev);
      if (!address) continue;
      const had = newest.get(address);
      if (!had || supersedes({ at: ev.created_at, id: ev.id }, { at: had.created_at, id: had.id })) newest.set(address, ev);
    }
    const out: Product[] = [];
    for (const [address, ev] of newest) {
      const version = { at: ev.created_at, id: ev.id }, seen = this.versions.get(address);
      if (!seen || !supersedes(seen, version)) {
        this.versions.set(address, version);
        const p = this.products.get(address)?.id === ev.id ? this.products.get(address) : parseProduct(ev);
        if (p) this.products.set(address, p); else this.products.delete(address);
      }
      const p = this.current(address);
      if (p) out.push(p);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** May this version be shown right now? */
  private showable(p: Product): boolean {
    if ((p.expires && p.expires <= Date.now() / 1000) || this.deletions.has(p)) return false;
    if (this.muted.pubkeys.has(p.pubkey) || this.muted.addresses.has(p.address)) return false;
    return !((this.opts.hideSensitive ?? true) && p.contentWarning);
  }

  /** The newest version we know of, if it may be shown. */
  private current(address: string): Product | undefined {
    const p = this.products.get(address);
    return p && this.showable(p) ? p : undefined;
  }

  /** A list from a while ago, with the newest versions and without what has been withdrawn since. */
  private still(list: Listings): Listings {
    const now = list.map((p) => ((this.versions.get(p.address)?.id ?? p.id) === p.id ? p : this.current(p.address)));
    return withPartial(now.filter((p): p is Product => !!p && this.showable(p)), list.partial);
  }

  /**
   * Listings for a list screen. A deletion that reached one relay may not have reached the
   * others, so recent deletions are read alongside; without an answer the listings still show.
   * `whole` gets the complete list, if reading goes on after a quick first answer.
   */
  private async listings(filter: Parameters<Query>[1], options?: QueryOptions, whole?: (list: Product[], partial: boolean) => void): Promise<Listings> {
    await this.loadMuted().catch(() => {});
    let know!: (partial: boolean) => void;
    const partial = new Promise<boolean>((r) => { know = r; });
    const [events] = await Promise.all([
      this.q({ kinds: [KIND.PRODUCT], ...filter }, { ...options, onDone: (all, missing) => { know(missing.length > 0); whole?.(this.accept(all), missing.length > 0); } }),
      this.learnDeletions([{ ...(filter.authors ? { authors: filter.authors } : {}), '#k': [String(KIND.PRODUCT)], limit: 300 }]),
    ]);
    return withPartial(this.accept(events), partial);
  }

  private async learnDeletions(filters: Parameters<Query>[1][]): Promise<void> {
    // Wait a moment, not for the slowest relay: later ones still count from the next look on.
    let enough: ReturnType<typeof setTimeout> | undefined;
    const all = Promise.all(filters.map((filter) => this.q({ kinds: [KIND.DELETION], ...filter }, { onEvent: (ev) => this.deletions.add(ev) }).then((evs) => evs.forEach((ev) => this.deletions.add(ev)), () => { /* show what we have */ })));
    await Promise.race([all, new Promise((r) => { enough = setTimeout(r, DELETIONS_WAIT_MS); })]);
    clearTimeout(enough);
  }

  /**
   * One card per thing for sale: sizes and colours published as listings of their own are
   * replaced by the main listing they belong to (or, if that can't be found, by one of them).
   * `quick`: a first screen is waiting, so don't look for long.
   */
  private async collapse(products: Listings, quick = false): Promise<Listings> {
    const have = new Set(products.map((p) => p.address));
    const missing = [...new Set(products.filter((p) => p.parent && !have.has(p.parent)).map((p) => p.parent))].slice(0, 100);
    const parents = new Map((missing.length ? await this.byAddresses(missing, undefined, { key: [], ...(quick ? { quick, maxWaitMs: QUICK_LOOKUP_MS } : {}) }).catch(() => []) : []).map((p) => [p.address, p]));
    const shown = new Set<string>(), out: Product[] = [];
    for (const p of products) {
      const main = (p.parent && parents.get(p.parent)) || p;
      const key = p.parent && !have.has(p.parent) ? p.parent : main.address;
      if ((p.parent && have.has(p.parent)) || shown.has(key)) continue;
      shown.add(key);
      out.push(main);
    }
    return withPartial(out, products.partial);
  }

  /** The newest listings, as soon as one relay has sent its own; then, through `whole`, all of them. */
  async latest(limit = 120, whole?: (list: Product[], partial: boolean) => void): Promise<Listings> {
    return this.collapse(real(await this.listings({ limit }, { quick: true }, whole)), true);
  }

  /** The same, shared: Home, Shops and Categories all start from the newest listings. */
  recent(limit: number, maxAgeMs = 180_000, now = Date.now()): Promise<Listings> {
    const had = [...this.recents].find(([n, r]) => n >= limit && now - r.at < (r.gaps ? Math.min(maxAgeMs, GAPS_FOR_MS) : maxAgeMs))?.[1];
    if (had) return had.list.then((l) => this.still(l));
    const entry: { at: number; gaps: boolean; list: Promise<Listings> } = { at: now, gaps: false, list: this.latest(limit, (all, gaps) => {
      entry.gaps = gaps;
      // The next screen gets everything, once that is ready; until then, the first answer.
      void this.collapse(real(withPartial(all, Promise.resolve(gaps)))).then((l) => { entry.list = Promise.resolve(l); });
    }) };
    this.recents.set(limit, entry);
    entry.list.catch(() => { if (this.recents.get(limit) === entry) this.recents.delete(limit); });
    return entry.list;
  }

  /** "Try again" on a list with gaps: ask the relays, don't show the same list. */
  forgetGaps(): void {
    for (const [limit, r] of this.recents) if (r.gaps) this.recents.delete(limit);
  }

  /** The curator's featured list (kind 30405, d=featured_products), in its order; else []. */
  async featured(): Promise<Product[]> {
    if (!this.opts.curatorPubkey) return [];
    await this.loadMuted();
    const lists = await this.q({ kinds: [KIND.COLLECTION], authors: [this.opts.curatorPubkey], '#d': ['featured_products'], limit: 1 });
    const list = lists.map(parseCollection).filter((c): c is Collection => !!c)[0];
    if (!list?.products.length) return [];
    const wanted = list.products.slice(0, 60);
    const found = await this.byAddresses(wanted);
    const byAddr = new Map(found.map((p) => [p.address, p]));
    return this.collapse(wanted.map((a) => byAddr.get(a)).filter((p): p is Product => !!p));
  }

  async byAddresses(addresses: string[], onMissing?: () => void, options?: QueryOptions): Promise<Product[]> {
    const wanted = new Set(addresses.filter((a) => parseAddress(a)?.kind === KIND.PRODUCT));
    if (!wanted.size) return [];
    const parts = [...wanted].map((a) => parseAddress(a)!);
    // Count the listings asked for: old versions, and other shops' ids that happen to match, don't help.
    const waiting = new Set(wanted);
    const events = await this.q({ kinds: [KIND.PRODUCT], authors: [...new Set(parts.map((p) => p.pubkey))], '#d': [...new Set(parts.map((p) => p.d))] }, { ...options, onEvent: (ev) => { waiting.delete(addressOf(ev)); }, enough: () => !waiting.size, onDone: (_all, missing) => { if (missing.length) onMissing?.(); } });
    return this.accept(events.filter((ev) => wanted.has(addressOf(ev))));
  }

  /**
   * One listing, from memory if we have it; `fresh` asks the relays first. null = it isn't for sale
   * any more. Throws if it wasn't found but a marketplace's relay didn't answer, so we can't say.
   */
  async product(address: string, fresh = false): Promise<Product | null> {
    const cached = this.current(address);
    if (cached && !fresh) return cached;
    let missing = false;
    const found = (await this.byAddresses([address], () => { missing = true; }))[0];
    if (!found) {
      const withdrawn = this.versions.has(address) && !this.current(address);
      if (missing && !withdrawn) throw new RelaysDownError();
      this.products.delete(address);
      return null;
    }
    // A shop may have deleted the listing by its address or by this version's id.
    await this.learnDeletions([{ authors: [found.pubkey], '#a': [address] }, { authors: [found.pubkey], '#e': [found.id] }]);
    return this.current(address) ?? null;
  }

  /** Is it still for sale, and is this the newest version? Remembered for a minute, but what is known locally always counts. */
  async check(address: string, now = Date.now()): Promise<Product | null> {
    let c = this.checks.get(address);
    if (!c || now - c.at >= CHECKED_FOR_MS) {
      c = { at: now, now: this.product(address, true) };
      this.checks.set(address, c);
      const mine = c;
      mine.now.catch(() => { if (this.checks.get(address) === mine) this.checks.delete(address); });
    }
    return (await c.now) && (this.current(address) ?? null);
  }

  /** The sizes or colours of a listing that comes in several. */
  async optionsOf(p: Product): Promise<Product[]> {
    const events = await this.q({ kinds: [KIND.PRODUCT], authors: [p.pubkey], '#a': [p.address], limit: 200 });
    return this.accept(events).filter((o) => o.parent === p.address);
  }

  cached(address: string): Product | undefined {
    return this.current(address);
  }

  async byMerchant(pubkey: string, limit = 200): Promise<Listings> {
    return this.collapse(await this.listings({ authors: [pubkey], limit }));
  }

  async byTag(tag: string, limit = 120): Promise<Listings> {
    const t = tag.toLowerCase();
    // Tags are matched exactly by relays; Conduit lower-cases them, others may not.
    const variants = [...new Set([t, tag, t.charAt(0).toUpperCase() + t.slice(1)])];
    return this.collapse(real(await this.listings({ '#t': variants, limit })));
  }

  /**
   * Search: there is no common full-text index, so we combine a tag lookup for each word with
   * the recent listings and match title, summary and tags locally.
   */
  async search(query: string): Promise<Listings> {
    const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 5);
    if (!words.length) return [];
    const [byTags, recent] = await Promise.all([this.listings({ '#t': words, limit: 200 }).then(real), this.recent(500)]);
    const tagHits = new Set(byTags.map((p) => p.address));
    const found = latestByAddress([...byTags, ...recent]).filter((p) => tagHits.has(p.address) || matchesQuery(p, query));
    return this.collapse(withPartial(found, Promise.all([byTags.partial, recent.partial]).then((p) => p.some(Boolean))));
  }

  /** Category tags across recent listings, most used first. */
  static categories(products: Product[], max = 40): Category[] {
    const counts = new Map<string, number>();
    for (const p of products) for (const t of p.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).slice(0, max);
  }

  /** Shops (merchants) seen in recent listings, busiest first. */
  static shops(products: Product[]): Shop[] {
    const by = new Map<string, Shop>();
    for (const p of products) {
      const s = by.get(p.pubkey) ?? { pubkey: p.pubkey, market: p.market, count: 0, latest: 0 };
      s.count++;
      if (p.createdAt > s.latest) { s.latest = p.createdAt; s.market = p.market; }
      by.set(p.pubkey, s);
    }
    return [...by.values()].sort((a, b) => b.count - a.count || b.latest - a.latest);
  }

  async profilesFor(pubkeys: string[]): Promise<Map<string, MerchantProfile>> {
    const missing = [...new Set(pubkeys)].filter((p) => !this.profiles.has(p));
    if (missing.length) {
      const events = await this.q({ kinds: [KIND.PROFILE], authors: missing.slice(0, 150) });
      const newest = new Map<string, NostrEvent>();
      for (const ev of events) if (!newest.has(ev.pubkey) || newest.get(ev.pubkey)!.created_at < ev.created_at) newest.set(ev.pubkey, ev);
      for (const ev of newest.values()) {
        const prof = parseProfile(ev);
        if (prof) this.profiles.set(ev.pubkey, prof);
      }
    }
    return new Map(pubkeys.filter((p) => this.profiles.has(p)).map((p) => [p, this.profiles.get(p)!]));
  }

  async profile(pubkey: string): Promise<MerchantProfile | undefined> {
    return (await this.profilesFor([pubkey])).get(pubkey);
  }

  /** Read a merchant's lightning address fresh (just before asking for an invoice). */
  async freshLud16(pubkey: string): Promise<string> {
    this.profiles.delete(pubkey);
    const p = await this.profile(pubkey);
    return p?.lud16 || p?.lud06 || '';
  }

  /** `onMissing`: a marketplace's relay didn't answer, so one that isn't here may still exist. */
  async shippingOptions(coords: string[], onMissing?: () => void): Promise<ShippingOption[]> {
    const parts = coords.map(parseAddress).filter((a): a is NonNullable<ReturnType<typeof parseAddress>> => !!a && a.kind === KIND.SHIPPING);
    if (!parts.length) return [];
    const want = new Set(coords), waiting = new Set(parts.map((p) => `${p.kind}:${p.pubkey}:${p.d}`));
    const events = await this.q({ kinds: [KIND.SHIPPING], authors: [...new Set(parts.map((p) => p.pubkey))], '#d': [...new Set(parts.map((p) => p.d))] }, {
      onEvent: (ev) => { waiting.delete(`${ev.kind}:${ev.pubkey}:${ev.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`); }, enough: () => !waiting.size, onDone: (_all, missing) => { if (waiting.size && missing.length) onMissing?.(); },
    });
    const best = new Map<string, { ev: NostrEvent; opt: ShippingOption }>();
    for (const ev of events) {
      const opt = parseShippingOption(ev);
      if (!opt || !want.has(opt.coord)) continue;
      const prev = best.get(opt.coord);
      if (!prev || prev.ev.created_at < ev.created_at) best.set(opt.coord, { ev, opt });
    }
    return coords.map((c) => best.get(c)?.opt).filter((o): o is ShippingOption => !!o);
  }

  /** Where a Conduit merchant reads private messages: kind 10050, else NIP-65 read relays. */
  async inboxRelayEvents(pubkey: string): Promise<{ dm?: NostrEvent; nip65?: NostrEvent }> {
    const events = await this.q({ kinds: [KIND.DM_RELAYS, KIND.RELAY_LIST], authors: [pubkey] });
    const newest = (k: number) => events.filter((e) => e.kind === k).sort((a, b) => b.created_at - a.created_at)[0];
    const dm = newest(KIND.DM_RELAYS), nip65 = newest(KIND.RELAY_LIST);
    return { ...(dm ? { dm } : {}), ...(nip65 ? { nip65 } : {}) };
  }
}
