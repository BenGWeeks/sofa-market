/**
 * Read-only catalogue queries over the shared Gamma listing format. One instance serves both
 * marketplaces: it reads the union of their relays and parses every listing the same way.
 * A small in-memory cache keeps the remote snappy when going back and forth.
 */
import type { NostrEvent } from 'nostr-tools/core';
import type { Query } from '../nostr/relays';
import { KIND, parseAddress, type Collection, type Market, type MerchantProfile, type Product, type ShippingOption } from './model';
import { latestByAddress, matchesQuery, parseCollection, parseMuteList, parseProduct, parseProfile, parseShippingOption } from './parse';

export interface CatalogOptions {
  relays: string[];
  query: Query;
  curatorPubkey?: string;
  /** Hide listings flagged content-warning (default true). */
  hideSensitive?: boolean;
}

export interface Category { tag: string; count: number }
/** `market` is that of the shop's newest listing. */
export interface Shop { pubkey: string; market: Market; count: number; latest: number; profile?: MerchantProfile }

export class Catalog {
  private products = new Map<string, Product>();
  private profiles = new Map<string, MerchantProfile>();
  private muted: { pubkeys: Set<string>; addresses: Set<string> } = { pubkeys: new Set(), addresses: new Set() };
  private mutedLoaded = false;

  constructor(private readonly opts: CatalogOptions) {}

  private async q(filter: Parameters<Query>[1], wait?: number): Promise<NostrEvent[]> {
    return this.opts.query(this.opts.relays, filter, wait);
  }

  private async loadMuted(): Promise<void> {
    if (this.mutedLoaded || !this.opts.curatorPubkey) return;
    this.mutedLoaded = true;
    const [list] = (await this.q({ kinds: [KIND.MUTE_LIST], authors: [this.opts.curatorPubkey], limit: 1 })).sort((a, b) => b.created_at - a.created_at);
    if (list) this.muted = parseMuteList(list);
  }

  private keep(products: Product[]): Product[] {
    const hide = this.opts.hideSensitive ?? true;
    const out = latestByAddress(products).filter((p) => !this.muted.pubkeys.has(p.pubkey) && !this.muted.addresses.has(p.address) && !(hide && p.contentWarning));
    for (const p of out) this.products.set(p.address, p);
    return out;
  }

  private parseAll(events: NostrEvent[]): Product[] {
    return events.map(parseProduct).filter((p): p is Product => p !== null);
  }

  async latest(limit = 120): Promise<Product[]> {
    await this.loadMuted();
    return this.keep(this.parseAll(await this.q({ kinds: [KIND.PRODUCT], limit })));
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
    return wanted.map((a) => byAddr.get(a)).filter((p): p is Product => !!p);
  }

  async byAddresses(addresses: string[]): Promise<Product[]> {
    const parts = addresses.map(parseAddress).filter((a): a is NonNullable<ReturnType<typeof parseAddress>> => !!a && a.kind === KIND.PRODUCT);
    if (!parts.length) return [];
    const events = await this.q({ kinds: [KIND.PRODUCT], authors: [...new Set(parts.map((p) => p.pubkey))], '#d': [...new Set(parts.map((p) => p.d))] });
    const want = new Set(addresses);
    return this.keep(this.parseAll(events).filter((p) => want.has(p.address)));
  }

  async product(address: string): Promise<Product | null> {
    const cached = this.products.get(address);
    if (cached) return cached;
    return (await this.byAddresses([address]))[0] ?? null;
  }

  cached(address: string): Product | undefined {
    return this.products.get(address);
  }

  async byMerchant(pubkey: string, limit = 200): Promise<Product[]> {
    await this.loadMuted();
    return this.keep(this.parseAll(await this.q({ kinds: [KIND.PRODUCT], authors: [pubkey], limit })));
  }

  async byTag(tag: string, limit = 120): Promise<Product[]> {
    await this.loadMuted();
    const t = tag.toLowerCase();
    // Tags are matched exactly by relays; Conduit lower-cases them, others may not.
    const variants = [...new Set([t, tag, t.charAt(0).toUpperCase() + t.slice(1)])];
    return this.keep(this.parseAll(await this.q({ kinds: [KIND.PRODUCT], '#t': variants, limit })));
  }

  /**
   * Search: there is no common full-text index, so we combine a tag lookup for each word with
   * the recent listings and match title, summary and tags locally.
   */
  async search(query: string): Promise<Product[]> {
    const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 5);
    if (!words.length) return [];
    await this.loadMuted();
    const [byTags, recent] = await Promise.all([
      this.q({ kinds: [KIND.PRODUCT], '#t': words, limit: 200 }),
      this.q({ kinds: [KIND.PRODUCT], limit: 500 }),
    ]);
    const all = this.keep(this.parseAll([...byTags, ...recent]));
    const tagHits = new Set(this.parseAll(byTags).map((p) => p.address));
    return all.filter((p) => tagHits.has(p.address) || matchesQuery(p, query));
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

  async shippingOptions(coords: string[]): Promise<ShippingOption[]> {
    const parts = coords.map(parseAddress).filter((a): a is NonNullable<ReturnType<typeof parseAddress>> => !!a && a.kind === KIND.SHIPPING);
    if (!parts.length) return [];
    const events = await this.q({ kinds: [KIND.SHIPPING], authors: [...new Set(parts.map((p) => p.pubkey))], '#d': [...new Set(parts.map((p) => p.d))] });
    const want = new Set(coords);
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
