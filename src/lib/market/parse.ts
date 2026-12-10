/**
 * Event -> model. Pure and defensive: everything here comes from strangers on public relays, so
 * every field is length-capped, URLs must be https, and anything malformed is dropped rather
 * than guessed. Read-side rules follow what the two marketplaces actually do:
 *
 *  - required: d, title (Plebeian shows "Untitled" without one; we drop it), one valid price;
 *  - `visibility` hidden is dropped; missing = on-sale (both apps);
 *  - images sorted by the 4th element when present (Plebeian writes it; Conduit writes URL only);
 *  - collections may be linked by `a` 30405 coordinates (Conduit, spec) or a bare `collection`
 *    d-tag (Plebeian);
 *  - the NIP-89 `client` tag only labels where a listing came from (see detectMarket).
 */
import type { NostrEvent } from 'nostr-tools/core';
import { KIND, type Collection, type Market, type MerchantProfile, type Price, type Product, type ProductImage, type ShippingOption } from './model';

const MAX_TEXT = 200;
const MAX_DESC = 8000;

/** One line, no control characters, capped. */
export function clean(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const oneLine = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Multi-line text (descriptions): keep newlines, drop other control characters. */
export function cleanBlock(value: unknown, max = MAX_DESC): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * A name on the public internet. Listings and profiles come from strangers, and the TV fetches
 * the addresses in them, so one must not point at the router, a NAS or the TV itself: no IP
 * addresses (of any kind), no single-word names, no names that only exist on a home network.
 */
export function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.startsWith('[') || /^[\d.]+$/.test(h)) return false;
  // Services whose names spell out any address you like, home ones included.
  if (/(^|\.)((nip|sslip|xip)\.io|(localtest|lvh)\.me)$/.test(h)) return false;
  return !/\.(local|localhost|lan|home|internal|intranet|private|corp|arpa|test|invalid|onion)$/.test(h);
}

/** https only (no data:, javascript:, http: mixed content, credentials), on a public host. */
export function safeUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) return '';
  try {
    const u = new URL(value.trim());
    if (u.protocol !== 'https:' || u.username || u.password || !isPublicHost(u.hostname)) return '';
    return u.href;
  } catch {
    return '';
  }
}

const tagValue = (ev: NostrEvent, name: string): string | undefined => ev.tags.find((t) => t[0] === name)?.[1];
const tagsNamed = (ev: NostrEvent, name: string): string[][] => ev.tags.filter((t) => t[0] === name);

/** "SATS", "sat", "sats", "BTC", "usd" -> canonical upper case; junk -> ''. */
export function normaliseCurrency(value: unknown): string {
  if (typeof value !== 'string') return '';
  const c = value.trim().toUpperCase();
  if (c === 'SAT' || c === 'SATS' || c === 'SATOSHI' || c === 'SATOSHIS') return 'SATS';
  return /^[A-Z]{3,4}$/.test(c) ? c : '';
}

export function parsePrice(tag: string[] | undefined): Price | null {
  if (!tag) return null;
  const amount = Number(tag[1]);
  const currency = normaliseCurrency(tag[2]);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e12 || !currency) return null;
  return { amount, currency };
}

/** The app that published the listing. For browsing only: ordering ignores it. */
export function detectMarket(client: string): Market {
  return /conduit/i.test(client) ? 'conduit' : 'gamma';
}

/** Listings their own shop has marked as over, in the words seen on real ones (NIP-99 `status`). */
const GONE = /^(deleted|inactive|hidden|closed|completed|expired|archived|removed|draft)$/i;
const SOLD = /^(sold|sold[ -]out|taken|reserved)$/i;
const PER: Record<string, string> = { hour: 'hour', day: 'day', daily: 'day', week: 'week', weekly: 'week', month: 'month', monthly: 'month', year: 'year', yearly: 'year', annually: 'year' };

export function parseProduct(ev: NostrEvent, now = Date.now() / 1000): Product | null {
  if (ev.kind !== KIND.PRODUCT || !/^[0-9a-f]{64}$/.test(ev.pubkey)) return null;
  const d = tagValue(ev, 'd');
  const title = clean(tagValue(ev, 'title'));
  const price = parsePrice(ev.tags.find((t) => t[0] === 'price'));
  if (!d || d.length > 256 || !title || !price) return null;
  const status = (tagValue(ev, 'status') ?? '').trim();
  if (GONE.test(status)) return null;
  // NIP-40: the shop set a date after which this shouldn't be shown.
  const expires = Number(tagValue(ev, 'expiration') ?? NaN);
  if (expires > 0 && expires <= now) return null;

  // Hidden if any visibility tag says so (fail closed); otherwise the first one counts.
  const visibilities = tagsNamed(ev, 'visibility').map((t) => (t[1] ?? '').toLowerCase());
  if (visibilities.some((v) => v === 'hidden' || v === 'private')) return null;
  const visibilityRaw = visibilities[0] ?? 'on-sale';
  const visibility = visibilityRaw === 'pre-order' ? 'pre-order' : 'on-sale';

  const images: ProductImage[] = [];
  tagsNamed(ev, 'image').forEach((t, i) => {
    const url = safeUrl(t[1]);
    if (!url || images.some((im) => im.url === url)) return;
    const order = Number(t[3]);
    images.push({ url, order: Number.isFinite(order) ? order : 1000 + i });
  });
  images.sort((a, b) => a.order - b.order);

  const tags = [...new Set(tagsNamed(ev, 't').map((t) => clean(t[1], 40).toLowerCase()).filter(Boolean))].slice(0, 20);
  const specs = tagsNamed(ev, 'spec')
    .map((t) => [clean(t[1], 60), clean(t[2], 120)] as [string, string])
    .filter(([k, v], i, all) => k && v && all.findIndex((o) => o[0] === k && o[1] === v) === i)
    .slice(0, 30);
  const stockRaw = tagValue(ev, 'stock');
  const stockNum = stockRaw === undefined ? NaN : Number(stockRaw);
  const type = (ev.tags.find((t) => t[0] === 'type') ?? []).slice(1).map((t) => String(t).toLowerCase());
  const format = type.includes('digital') ? 'digital' : 'physical';
  // One size or colour of something: the Gamma spec links it to the main listing.
  const parent = type[0] === 'variation' ? tagsNamed(ev, 'a').map((t) => t[1] ?? '').find((a) => a.startsWith(`${KIND.PRODUCT}:${ev.pubkey}:`)) ?? '' : '';
  const shipping = tagsNamed(ev, 'shipping_option')
    .filter((t) => typeof t[1] === 'string' && /^3040[56]:[0-9a-f]{64}:.+/.test(t[1]))
    .filter((t, i, all) => all.findIndex((o) => o[1] === t[1]) === i)
    .map((t) => ({ coord: t[1]!, extraCost: Math.max(0, Number(t[2]) || 0) }));
  const client = clean(ev.tags.find((t) => t[0] === 'client')?.[1], 80);

  return {
    address: `${KIND.PRODUCT}:${ev.pubkey}:${d}`,
    id: ev.id,
    pubkey: ev.pubkey,
    d,
    createdAt: ev.created_at,
    title,
    summary: clean(tagValue(ev, 'summary'), 300),
    description: cleanBlock(ev.content),
    images,
    price,
    per: PER[(ev.tags.find((t) => t[0] === 'price')?.[3] ?? '').trim().toLowerCase()] ?? '',
    tags,
    specs,
    stock: Number.isFinite(stockNum) && stockNum >= 0 ? Math.floor(stockNum) : null,
    sold: SOLD.test(status),
    visibility,
    format,
    formatStated: type.includes('digital') || type.includes('physical'),
    hasOptions: type[0] === 'variable',
    parent,
    shipping,
    client,
    market: detectMarket(client),
    contentWarning: ev.tags.some((t) => t[0] === 'content-warning'),
  };
}

export function parseShippingOption(ev: NostrEvent): ShippingOption | null {
  if (ev.kind !== KIND.SHIPPING) return null;
  const d = tagValue(ev, 'd');
  const price = parsePrice(ev.tags.find((t) => t[0] === 'price'));
  if (!d || !price) return null;
  const countries = tagsNamed(ev, 'country').flatMap((t) => t.slice(1)).map((c) => clean(c, 40).toUpperCase()).filter(Boolean);
  const duration = ev.tags.find((t) => t[0] === 'duration');
  const unit: Record<string, string> = { H: 'hours', D: 'days', W: 'weeks', M: 'months', Y: 'years' };
  return {
    coord: `${KIND.SHIPPING}:${ev.pubkey}:${d}`,
    pubkey: ev.pubkey,
    d,
    title: clean(tagValue(ev, 'title'), 80) || 'Shipping',
    price,
    countries: [...new Set(countries)],
    service: clean(tagValue(ev, 'service'), 20).toLowerCase(),
    location: clean(tagValue(ev, 'location'), 120),
    duration: duration && duration[1] && duration[2] && unit[duration[3] ?? ''] ? `${clean(duration[1], 4)}–${clean(duration[2], 4)} ${unit[duration[3]!]}` : '',
  };
}

export function parseProfile(ev: NostrEvent): MerchantProfile | null {
  if (ev.kind !== KIND.PROFILE || ev.content.length > 64_000) return null;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(ev.content) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!meta || typeof meta !== 'object') return null;
  const lud16 = clean(meta.lud16, 120);
  return {
    pubkey: ev.pubkey,
    name: clean(meta.display_name, 60) || clean(meta.name, 60),
    picture: safeUrl(meta.picture),
    banner: safeUrl(meta.banner),
    about: cleanBlock(meta.about, 1000),
    lud16: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lud16) ? lud16 : '',
    lud06: /^lnurl1[02-9ac-hj-np-z]+$/i.test(clean(meta.lud06, 1000)) ? clean(meta.lud06, 1000).toLowerCase() : '',
  };
}

export function parseCollection(ev: NostrEvent): Collection | null {
  if (ev.kind !== KIND.COLLECTION) return null;
  const d = tagValue(ev, 'd');
  if (!d) return null;
  return {
    address: `${KIND.COLLECTION}:${ev.pubkey}:${d}`,
    pubkey: ev.pubkey,
    d,
    title: clean(tagValue(ev, 'title'), 80),
    summary: clean(tagValue(ev, 'summary'), 300),
    image: safeUrl(tagValue(ev, 'image')),
    products: tagsNamed(ev, 'a').map((t) => t[1] ?? '').filter((a) => /^30402:[0-9a-f]{64}:.+/.test(a)),
  };
}

/** Newest version of each addressable listing wins (relays may return several). */
export function latestByAddress<T extends { address: string; createdAt: number }>(items: T[]): T[] {
  const best = new Map<string, T>();
  for (const it of items) {
    const prev = best.get(it.address);
    if (!prev || it.createdAt > prev.createdAt) best.set(it.address, it);
  }
  return [...best.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * NIP-09 deletions. Only a shop's own deletion counts, and a newer version of the listing
 * outlives an older deletion of its address.
 */
export class Deletions {
  #addresses = new Map<string, number>();
  #ids = new Map<string, string>();
  add(ev: NostrEvent): void {
    if (ev.kind !== KIND.DELETION) return;
    for (const [name, value] of ev.tags) {
      if (name === 'e' && value) this.#ids.set(value, ev.pubkey);
      else if (name === 'a' && value?.startsWith(`${KIND.PRODUCT}:${ev.pubkey}:`)) this.#addresses.set(value, Math.max(ev.created_at, this.#addresses.get(value) ?? 0));
    }
  }
  has(p: Pick<Product, 'address' | 'id' | 'pubkey' | 'createdAt'>): boolean {
    return this.#ids.get(p.id) === p.pubkey || (this.#addresses.get(p.address) ?? -1) >= p.createdAt;
  }
}

/** Addresses and pubkeys named in a NIP-51 mute list (Plebeian's blacklist is kind 10000). */
export function parseMuteList(ev: NostrEvent): { pubkeys: Set<string>; addresses: Set<string> } {
  return {
    pubkeys: new Set(tagsNamed(ev, 'p').map((t) => t[1] ?? '').filter((p) => /^[0-9a-f]{64}$/.test(p))),
    addresses: new Set(tagsNamed(ev, 'a').map((t) => t[1] ?? '').filter(Boolean)),
  };
}

/** Case-insensitive match on title, summary and tags, every word must appear. */
export function matchesQuery(p: Product, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  const hay = `${p.title} ${p.summary} ${p.tags.join(' ')}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}
