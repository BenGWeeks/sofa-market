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
import { COMMENT_BUDGET, MAX_COMMENTS, MAX_REVIEWS, COMMENT_KIND, REVIEW_BUDGET, REVIEW_KIND, type Found, newestComments, newestPerAuthor, parseComment, parseReview, reviewTag, type Comment, type Review } from './reviews';
import { addressOf, Deletions, latestByAddress, matchesQuery, parseCollection, parseMuteList, parseProduct, parseProfile, parseShippingOption, supersedes } from './parse';

export interface CatalogOptions {
  relays: string[];
  /** Those of them that a marketplace runs. */
  marketRelays?: string[];
  query: Query;
  curatorPubkey?: string;
  /** Hide listings flagged content-warning (default true). */
  hideSensitive?: boolean;
  /**
   * The follows epoch, as this TV's storage says now (see the app's purgeFollowData): bumped whenever
   * what was read for the shops someone followed is to be forgotten, in any window. An answer to a
   * question asked before it changed is dropped, and nothing more is asked on the strength of one.
   */
  epoch?: () => unknown;
}

/** How long listings wait for news of deletions. */
export const DELETIONS_WAIT_MS = 1300;
const DELETIONS_FRESH_MS = 60_000;

/** How often a listing whose phone code is on screen is checked again. */
export const WATCH_MS = 20_000;
/** How long a listing that was just checked is taken to be still for sale. */
export const CHECKED_FOR_MS = 60_000;
/** How long a list that a marketplace is missing from is good enough for the next screen. */
export const GAPS_FOR_MS = 30_000;
/** How long the first screen waits for the main listings its sizes and colours belong to. */
export const QUICK_LOOKUP_MS = 1000;

/**
 * A list as it first shows, with what is known a little later: `later`, the same list once more
 * relays have answered (which may have its own), and `partial`, whether a marketplace's relay never
 * did, so there may be more. An empty list that still has a `later` doesn't mean there is nothing.
 */
export type Listings = Product[] & { partial?: Promise<boolean>; later?: Promise<Listings> };
export const listed = (list: Product[], partial: Promise<boolean> = Promise.resolve(false), later?: Promise<Listings>): Listings => Object.assign(list, { partial, ...(later ? { later } : {}) });

/** Not other people's test listings. A shop's own page still shows all it has. */
const real = (p: Product): boolean => !p.test;

/**
 * What is on screen, plus what came later, at the end: nothing shown moves or goes away. (One size
 * or colour of something already there isn't new.)
 */
export function extend(shown: readonly Product[], later: readonly Product[]): Product[] {
  const have = new Set(shown.flatMap((p) => (p.parent ? [p.address, p.parent] : [p.address])));
  return [...shown, ...later.filter((p) => !have.has(p.address) && !(p.parent && have.has(p.parent)))];
}

/** Several lists as one, which shows as soon as any of them has something for it. Fails only if they all do. */
export async function merged(reads: Promise<Listings>[], pick: (parts: Product[][]) => Product[]): Promise<Listings> {
  const parts = reads.map((): Product[] => []);
  const firsts = reads.map((r, i) => r.then((l) => { parts[i] = l; }));
  const ends = reads.map((r, i) => r.then((l) => l.later).then((l) => { if (l) parts[i] = l; }));
  const partial = Promise.all(reads.map((r) => r.then((l) => l.partial, () => true))).then((p) => p.some(Boolean));
  const all = Promise.allSettled(ends).then((done) => {
    if (done.every((d) => d.status === 'rejected')) throw new RelaysDownError();
    return listed(pick(parts), partial);
  });
  const some = await Promise.any(firsts.map((f) => f.then(() => { const now = pick(parts); if (!now.length) throw new Error('nothing yet'); return now; }))).catch(() => null);
  return some ? listed(some, partial, Promise.allSettled(firsts).then(() => listed(pick(parts), partial, all))) : all;
}

/** Whether it is still for sale. `sure`: every marketplace's relay answered, about the listing and about deletions. */
export interface Checked { product: Product | null; sure: boolean }

export interface Category { tag: string; count: number }
/** `market` is that of the shop's newest listing. */
export interface Shop { pubkey: string; market: Market; count: number; latest: number; profile?: MerchantProfile }

/** Shops asked about in one question: more are left out (and asked about in the next, by whoever needs them). */
export const SHOPS_PER_QUESTION = 150;
/** A question about followed shops asked again, without those found, when so many came back that some may have been crowded out: at most this often. */
const MAX_SELLER_ROUNDS = 6;

/** A shop's reviews are asked for its first this-many listings: one question, of a bounded size. */
export const MAX_REVIEWED = 60;

export class Catalog {
  private products = new Bounded<string, Product>(4000);
  /** The newest version seen of every listing, including ones that are closed, hidden or can't be read. */
  private versions = new Bounded<string, { at: number; id: string; gone?: boolean }>(10_000);
  /** From an earlier day, by address: the newest version this TV has seen, until a relay sends it again or a newer one. */
  private remembered = new Bounded<string, Product>(1000);
  /** Of those: where a relay only had an older version, which proves nothing either way. */
  private behind = new Bounded<string, true>(1000);
  private deletions = new Deletions();
  private profiles = new Bounded<string, MerchantProfile>(500);
  private checks = new Bounded<string, { at: number; now: Promise<Checked> }>(200);
  private watchers = new Set<() => void>();
  private arrivals = new Set<(products: readonly Product[]) => void>();
  private muted: { pubkeys: Set<string>; addresses: Set<string> } = { pubkeys: new Set(), addresses: new Set() };
  private mutedLoaded = false;
  private recents = new Map<number, { at: number; gaps: boolean; list: Promise<Listings> }>();

  constructor(private readonly opts: CatalogOptions) {}

  /** True for as long as the follows epoch is what it was when this was called. */
  private live(): () => boolean { const at = this.opts.epoch?.() ?? 0; return () => (this.opts.epoch?.() ?? 0) === at; }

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
        const p = this.products.get(address)?.id === ev.id ? this.products.get(address) : parseProduct(ev);
        this.versions.set(address, p ? version : { ...version, gone: true });
        if (p) this.products.set(address, p); else this.products.delete(address);
      } else if (this.remembered.get(address)?.id === seen.id) this.behind.set(address, true);
      const p = this.current(address);
      if (p) out.push(p);
    }
    this.arrivals.forEach((hear) => hear(out));
    this.watchers.forEach((look) => look());
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** What was kept from an earlier day. A relay that still has an older version than that can't bring it back. */
  remember(products: readonly Product[]): void {
    for (const p of products) {
      const seen = this.versions.get(p.address), version = { at: p.createdAt, id: p.id };
      if (seen && !supersedes(version, seen)) continue;
      this.versions.set(p.address, version);
      this.remembered.set(p.address, p);
    }
  }
  /** The kept version, while no relay has sent that one or a newer one. */
  private kept(address: string): Product | undefined {
    const p = this.remembered.get(address), v = this.versions.get(address);
    return p && v?.id === p.id && !v.gone && !this.products.has(address) ? p : undefined;
  }

  /** May this version be shown right now? (`deletions`: those to go by, all known by default.) */
  private showable(p: Product, deletions = this.deletions): boolean {
    if ((p.expires && p.expires <= Date.now() / 1000) || deletions.has(p)) return false;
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
    return listed(this.standing(list), list.partial, list.later?.then((l) => this.still(l)));
  }

  /** The same for cards a page has been showing. */
  standing(list: readonly Product[]): Product[] {
    const now = list.map((p) => ((this.versions.get(p.address)?.id ?? p.id) === p.id ? p : this.current(p.address)));
    return now.filter((p): p is Product => !!p && this.showable(p));
  }

  /**
   * Listings for a list screen: what can be shown as soon as one relay has sent some, and the rest
   * as `later`. A deletion that reached one relay may not have reached the others, so recent
   * deletions are read alongside; without an answer the listings still show.
   */
  private async listings(filter: Parameters<Query>[1], keep: (p: Product) => boolean = () => true): Promise<Listings> {
    const live = this.live();
    await this.loadMuted().catch(() => {});
    if (!live()) return listed([]);
    const deletions = filter.authors ? this.learnDeletions([{ authors: filter.authors, '#k': [String(KIND.PRODUCT)], limit: 300 }]) : this.recentDeletions();
    const shown = (events: NostrEvent[]) => (live() ? this.accept(events).filter(keep) : []);
    let end!: (done: { all: NostrEvent[]; missing: string[] }) => void;
    const ended = new Promise<{ all: NostrEvent[]; missing: string[] }>((r) => { end = r; });
    const events = await this.q({ kinds: [KIND.PRODUCT], ...filter }, { first: (found) => shown(found).length > 0, onDone: (all, missing) => end({ all, missing }) });
    await deletions.soon;
    const partial = ended.then((e) => e.missing.length > 0);
    const later = ended.then(async ({ all }) => { await deletions.all; return this.collapse(listed(shown(all), partial), false, live); });
    return this.collapse(listed(shown(events), partial, later), true, live);
  }

  #lately: { at: number; read: { soon: Promise<void>; all: Promise<boolean> } } | null = null;
  /** The latest deletions by anyone: one read serves every list that opens within a minute. */
  private recentDeletions(now = Date.now()): { soon: Promise<void>; all: Promise<boolean> } {
    if (!this.#lately || now - this.#lately.at > DELETIONS_FRESH_MS) this.#lately = { at: now, read: this.learnDeletions([{ '#k': [String(KIND.PRODUCT)], limit: 300 }]) };
    return this.#lately.read;
  }

  /** `soon`: after a moment, not the slowest relay; later ones still count from then on. `all`: how it went, `sure` if every marketplace's relay answered. */
  private learnDeletions(filters: Parameters<Query>[1][], options?: QueryOptions): { soon: Promise<void>; all: Promise<boolean> } {
    const add = (ev: NostrEvent) => { this.deletions.add(ev); this.watchers.forEach((look) => look()); };
    const all = Promise.all(filters.map(async (filter) => {
      let sure = true;
      try { await this.q({ kinds: [KIND.DELETION], ...filter }, { ...options, onEvent: add, onDone: (found, missing, complete, everyone) => { sure = !missing.length; options?.onDone?.(found, missing, complete, everyone); } }); } catch { sure = false; /* show what we have */ }
      return sure;
    })).then((r) => r.every(Boolean));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = Promise.race([all, new Promise<void>((r) => { timer = setTimeout(r, DELETIONS_WAIT_MS); })]).then(() => clearTimeout(timer));
    return { soon, all };
  }

  /**
   * One card per thing for sale: sizes and colours published as listings of their own are
   * replaced by the main listing they belong to (or, if that can't be found, by one of them).
   * `quick`: a first screen is waiting, so don't look for long.
   */
  private async collapse(products: Listings, quick = false, live = this.live()): Promise<Listings> {
    const have = new Set(products.map((p) => p.address));
    // (Not for listings from before the follows epoch changed: they may have been read only for those shops.)
    const missing = live() ? [...new Set(products.filter((p) => p.parent && !have.has(p.parent)).map((p) => p.parent))].sort().slice(0, 100) : [];
    const parents = new Map((missing.length ? await this.byAddresses(missing, undefined, { key: [], ...(quick ? { maxWaitMs: QUICK_LOOKUP_MS } : {}) }).catch(() => []) : []).map((p) => [p.address, p]));
    const shown = new Set<string>(), out: Product[] = [];
    for (const p of products) {
      const main = (p.parent && parents.get(p.parent)) || p;
      const key = p.parent && !have.has(p.parent) ? p.parent : main.address;
      if ((p.parent && have.has(p.parent)) || shown.has(key)) continue;
      shown.add(key);
      out.push(main);
    }
    return listed(out, products.partial, products.later);
  }

  latest(limit = 120): Promise<Listings> {
    return this.listings({ limit }, real);
  }

  /** The newest listings, shared: Home, Shops and Categories all start from them. */
  recent(limit: number, maxAgeMs = 180_000, now = Date.now()): Promise<Listings> {
    const had = [...this.recents].find(([n, r]) => n >= limit && now - r.at < (r.gaps ? Math.min(maxAgeMs, GAPS_FOR_MS) : maxAgeMs))?.[1];
    if (had) return had.list.then((l) => this.still(l));
    const entry: { at: number; gaps: boolean; list: Promise<Listings> } = { at: now, gaps: false, list: this.latest(limit) };
    this.recents.set(limit, entry);
    entry.list.then((l) => {
      void l.partial?.then((gaps) => { entry.gaps = gaps; });
      // The next screen starts with everything, once that is ready.
      void l.later?.then((all) => { entry.list = Promise.resolve(all); });
    }, () => { if (this.recents.get(limit) === entry) this.recents.delete(limit); });
    return entry.list;
  }

  /** "Try again" on a list with gaps: ask the relays, don't show the same list. */
  forgetGaps(): void {
    this.#lately = null;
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

  async byAddresses(addresses: string[], onMissing?: () => void, options?: QueryOptions, enough?: (open: number) => boolean): Promise<Product[]> {
    const wanted = new Set(addresses.filter((a) => parseAddress(a)?.kind === KIND.PRODUCT));
    if (!wanted.size) return [];
    const parts = [...wanted].map((a) => parseAddress(a)!);
    // Count the listings asked for: old versions, and other shops' ids that happen to match, don't help.
    const waiting = new Set(wanted), live = this.live();
    const events = await this.q({ kinds: [KIND.PRODUCT], authors: [...new Set(parts.map((p) => p.pubkey))], '#d': [...new Set(parts.map((p) => p.d))] }, { ...options, onEvent: (ev) => { waiting.delete(addressOf(ev)); }, enough: (open) => !waiting.size && (enough?.(open) ?? true), onDone: (_all, missing) => { if (missing.length) onMissing?.(); } });
    return live() ? this.accept(events.filter((ev) => wanted.has(addressOf(ev)))) : [];
  }

  /** One listing, from memory if we have it, else as `check` finds it. */
  async product(address: string): Promise<Product | null> {
    return this.current(address) ?? (await this.check(address)).product;
  }

  /**
   * Is it still for sale, and is this the newest version? Waits for the marketplaces' own relays, as
   * one that has the old version proves nothing. Remembered for a minute if they all answered, but
   * what is known locally always counts. Throws if it wasn't found and one of them didn't answer.
   */
  async check(address: string, now = Date.now(), maxAgeMs = CHECKED_FOR_MS): Promise<Checked> {
    let c = this.checks.get(address);
    if (!c || now - c.at >= maxAgeMs) {
      c = { at: now, now: this.look(address) };
      this.checks.set(address, c);
      const mine = c, forget = () => { if (this.checks.get(address) === mine) this.checks.delete(address); };
      mine.now.then((r) => { if (!r.sure) forget(); }, forget);
    }
    const { product, sure } = await c.now;
    return { product: product && (this.current(address) ?? (this.kept(address) === product && this.showable(product) ? product : null)), sure };
  }

  private async look(address: string): Promise<Checked> {
    const pubkey = parseAddress(address)?.pubkey ?? '', answered: QueryOptions = this.opts.marketRelays?.length ? { enough: (open) => open === 0, patient: true } : {};
    // A shop may have deleted the listing by its address or by this version's id.
    const byId = (id: string) => this.learnDeletions([{ authors: [pubkey], '#e': [id] }], answered).all, known = this.versions.get(address)?.id;
    const deletions = [this.learnDeletions([{ authors: [pubkey], '#a': [address] }], answered).all, ...(known ? [byId(known)] : [])];
    let sure = true;
    // Only an older copy sent for this check holds back a withdrawal; one from earlier doesn't.
    this.behind.delete(address);
    const found = (await this.byAddresses([address], () => { sure = false; }, { patient: true }, answered.enough))[0];
    const kept = this.kept(address);
    if (!found && kept && this.behind.has(address)) {
      await Promise.all(deletions);
      return this.showable(kept) ? { product: kept, sure: false } : { product: null, sure: true };
    }
    if (!found) {
      if (!sure && !this.withdrawn(address)) throw new RelaysDownError();
      // Cards that still show it must know. The same version coming back, or a newer one, undoes this.
      this.versions.set(address, { at: 0, id: '', ...this.versions.get(address), gone: true });
      this.products.delete(address);
      return { product: null, sure: true };
    }
    if (found.id !== known) deletions.push(byId(found.id));
    const all = await Promise.all(deletions);
    const product = this.current(address) ?? null;
    return { product, sure: !product || (sure && all.every(Boolean)) };
  }

  /**
   * For listings remembered from an earlier day: which of them are no longer for sale. One that
   * can't be found only counts if every marketplace's relay answered.
   */
  async confirm(listings: readonly Pick<Product, 'address' | 'id' | 'pubkey'>[]): Promise<string[]> {
    if (!listings.length) return [];
    const authors = [...new Set(listings.map((p) => p.pubkey))], addresses = listings.map((p) => p.address);
    const patient: QueryOptions = this.opts.marketRelays?.length ? { enough: (open) => open === 0, patient: true } : {};
    const deletions = this.learnDeletions([{ authors, '#a': addresses }, { authors, '#e': listings.map((p) => p.id) }], patient);
    let sure = true;
    for (const a of addresses) this.behind.delete(a);
    await this.byAddresses(addresses, () => { sure = false; }, patient, (open) => !this.opts.marketRelays?.length || open === 0).catch(() => { sure = false; });
    await deletions.all;
    return addresses.filter((a) => this.withdrawn(a) || (sure && !this.current(a) && !this.behind.has(a)));
  }

  /** Called whenever there is news of a listing or a deletion. Returns how to stop. */
  listen(look: () => void): () => void {
    this.watchers.add(look);
    return () => { this.watchers.delete(look); };
  }

  /** We have heard that it is closed, deleted or past its time. Not just that we no longer remember it. */
  withdrawn(address: string): boolean {
    const p = this.products.get(address) ?? this.kept(address);
    return p ? !this.showable(p) : !!this.versions.get(address)?.gone;
  }

  /**
   * Keeps an eye on a listing while something about it is on screen. `tell` gets each new finding:
   * at once if word of a withdrawal comes in, and from asking again every so often. Null: nobody
   * could say this time.
   */
  watch(address: string, tell: (c: Checked | null) => void): () => void {
    let over = false;
    const look = () => { if (!over && this.withdrawn(address)) tell({ product: null, sure: true }); };
    const ask = () => void this.check(address, Date.now(), WATCH_MS / 2).then((c) => { if (!over) tell(c); }, () => { if (!over) tell(null); });
    this.watchers.add(look);
    const timer = setInterval(ask, WATCH_MS);
    ask();
    return () => { over = true; clearInterval(timer); this.watchers.delete(look); };
  }

  /** The sizes or colours of a listing that comes in several. */
  async optionsOf(p: Product): Promise<Product[]> {
    const events = await this.q({ kinds: [KIND.PRODUCT], authors: [p.pubkey], '#a': [p.address], limit: 200 });
    return this.accept(events).filter((o) => o.parent === p.address);
  }

  /** The listings held now that may be shown, newest version of each: what `arrived` would have been told. */
  held(): Product[] { return this.products.entries().map(([, p]) => p).filter((p) => this.showable(p)); }
  /** Listings as relays send them, whoever asked: for what is learnt from all of them. Returns how to stop. */
  arrived(hear: (products: readonly Product[]) => void): () => void { this.arrivals.add(hear); return () => { this.arrivals.delete(hear); }; }

  cached(address: string): Product | undefined {
    return this.current(address);
  }

  byMerchant(pubkey: string, limit = 200): Promise<Listings> {
    return this.listings({ authors: [pubkey], limit });
  }

  byShops(pubkeys: readonly string[], limit = 300): Promise<Listings> {
    return this.listings({ authors: [...new Set(pubkeys)].sort().slice(0, SHOPS_PER_QUESTION), limit }, real);
  }

  /**
   * Which of these shops (the first SHOPS_PER_QUESTION, in order) have a listing that would be shown:
   * for finding the sellers among someone's follows. Lighter than `byShops`: it looks nothing else up
   * (no sizes or colours), and keeps none of it, so a big search can't push out what is on screen, nor
   * tell the rest of the app it saw anything. It waits for every relay (up to the usual limit), so a
   * slow one's answer counts, and it goes by what this question was sent alone: what was opened on
   * this TV before (a newer version seen on a shop's page, or a deletion learnt there) makes no
   * difference: deletions by the same shops are read alongside, and only those count. If `limit` came
   * back, a quiet shop may have been crowded out by a busy one: the question is asked again without the
   * shops already found (a few times at most). `complete`: every relay answered every question in full,
   * for the listings and the deletions, and nobody can have been crowded out.
   */
  async sellers(pubkeys: readonly string[], limit = 300, alive: () => boolean = () => true): Promise<{ found: Product[]; complete: boolean }> {
    const authors = [...new Set(pubkeys)].sort().slice(0, SHOPS_PER_QUESTION), live = this.live();
    if (!authors.length) return { found: [], complete: true };
    await this.loadMuted().catch(() => {});
    // `first` that never says yes: no early answer, and no leaving a slow relay behind.
    const everyone: QueryOptions = { first: () => false };
    // Only these questions' own deletions count: none learnt while browsing.
    const deletions = new Deletions(), newest = new Map<string, NostrEvent>(), found = new Map<string, Product>();
    let left = authors, complete = true;
    for (let round = 0; left.length; round++) {
      // Signed out, or switched off, meanwhile (while the curator's list was read, say): nothing more is asked about them.
      if (!live() || !alive()) return { found: [], complete: false };
      if (round === MAX_SELLER_ROUNDS) { complete = false; break; }
      let listed = false, deleted = false, gone = 0;
      const asking = this.q({ kinds: [KIND.DELETION], authors: left, '#k': [String(KIND.PRODUCT)], limit: 300 }, {
        ...everyone, onEvent: (ev) => { deletions.add(ev); this.deletions.add(ev); gone++; }, onDone: (_all, missing, _complete, all) => { deleted = !!all && !missing.length; },
      }).catch(() => []);
      const events = await this.q({ kinds: [KIND.PRODUCT], authors: left, limit }, { ...everyone, onDone: (_all, _missing, _complete, all) => { listed = !!all; } });
      await asking;
      if (!listed || !deleted || gone >= 300) complete = false;
      for (const ev of events) {
        const address = addressOf(ev), had = address ? newest.get(address) : undefined;
        if (address && (!had || supersedes({ at: ev.created_at, id: ev.id }, { at: had.created_at, id: had.id }))) newest.set(address, ev);
      }
      found.clear();
      for (const ev of newest.values()) {
        const p = parseProduct(ev);
        if (p && real(p) && this.showable(p, deletions)) found.set(p.address, p);
      }
      if (events.length < limit) break;
      // So many came back that a quiet shop may have been crowded out: asked again without those already found.
      const selling = new Set([...found.values()].map((p) => p.pubkey)), rest = left.filter((a) => !selling.has(a));
      if (rest.length === left.length) { complete = false; break; }
      left = rest;
    }
    return { found: [...found.values()], complete };
  }

  /** `tags` exactly as they might be written: relays match them letter for letter. */
  byTags(tags: readonly string[], limit = 200): Promise<Listings> {
    return this.listings({ '#t': [...new Set(tags)].sort().slice(0, 100), limit }, real);
  }

  byTag(tag: string, limit = 120): Promise<Listings> {
    const t = tag.toLowerCase();
    // Tags are matched exactly by relays; Conduit lower-cases them, others may not.
    const variants = [...new Set([t, tag, t.charAt(0).toUpperCase() + t.slice(1)])];
    return this.listings({ '#t': variants, limit }, real);
  }

  /**
   * Search: there is no common full-text index, so we combine a tag lookup for each word with
   * the recent listings and match title, summary and tags locally.
   */
  async search(query: string): Promise<Listings> {
    const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 5);
    if (!words.length) return [];
    return merged([this.listings({ '#t': words, limit: 200 }, real), this.recent(500)], ([tagged, newest]) => {
      const found = latestByAddress([...tagged!, ...newest!.filter((p) => matchesQuery(p, query))]), have = new Set(found.map((p) => p.address));
      return found.filter((p) => !p.parent || !have.has(p.parent));
    });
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
    const missing = [...new Set(pubkeys)].filter((p) => !this.profiles.has(p)).sort();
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

  /**
   * Reviews of these listings (by address), one per author and listing. Asked for by the listings
   * alone; at most MAX_REVIEWED listings at once. Authors the curator has muted are left out.
   */
  async reviewsOf(addresses: readonly string[]): Promise<Found<Review>> {
    const listings = new Set(addresses.slice(0, MAX_REVIEWED));
    if (!listings.size) return { items: [], partial: false };
    await this.loadMuted();
    let complete = false;
    const found = await this.q({ kinds: [REVIEW_KIND], '#d': [...listings].map(reviewTag), limit: MAX_REVIEWS }, { budget: REVIEW_BUDGET, onDone: (_all, _missing, all) => { complete = all; } });
    // Everything that came (bounded per relay and in all) is weighed: the newest per author wins
    // wherever it arrived, and only then is the list cut to length.
    return { items: newestPerAuthor(found.flatMap((ev) => (this.muted.pubkeys.has(ev.pubkey) ? [] : parseReview(ev, listings) ?? []))), partial: !complete };
  }

  /** NIP-22 comments whose root is this listing. */
  async commentsOn(address: string): Promise<Found<Comment>> {
    await this.loadMuted();
    let complete = false;
    const found = await this.q({ kinds: [COMMENT_KIND], '#A': [address], limit: MAX_COMMENTS }, { budget: COMMENT_BUDGET, onDone: (_all, _missing, all) => { complete = all; } });
    return { items: newestComments(found.flatMap((ev) => (this.muted.pubkeys.has(ev.pubkey) ? [] : parseComment(ev, address) ?? []))), partial: !complete };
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

  /** Every shop's shipping options, as far as the relays have them: who delivers where. */
  async allShipping(limit = 1000): Promise<ShippingOption[]> {
    const best = new Map<string, { at: number; opt: ShippingOption }>();
    for (const ev of await this.q({ kinds: [KIND.SHIPPING], limit })) {
      const opt = parseShippingOption(ev);
      if (opt && (best.get(opt.coord)?.at ?? -1) < ev.created_at) best.set(opt.coord, { at: ev.created_at, opt });
    }
    return [...best.values()].map((b) => b.opt);
  }

  /** Where a Conduit merchant reads private messages: kind 10050, else NIP-65 read relays. */
  async inboxRelayEvents(pubkey: string): Promise<{ dm?: NostrEvent; nip65?: NostrEvent }> {
    const events = await this.q({ kinds: [KIND.DM_RELAYS, KIND.RELAY_LIST], authors: [pubkey] });
    const newest = (k: number) => events.filter((e) => e.kind === k).sort((a, b) => b.created_at - a.created_at)[0];
    const dm = newest(KIND.DM_RELAYS), nip65 = newest(KIND.RELAY_LIST);
    return { ...(dm ? { dm } : {}), ...(nip65 ? { nip65 } : {}) };
  }
}
