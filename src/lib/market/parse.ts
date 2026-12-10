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
import { Bounded } from '../bounded';
import { KIND, type Collection, type Market, type MerchantProfile, type Price, type Product, type ProductImage, type ShippingOption } from './model';
import { countryCode, wholeCountry } from './places';
import { isTestListing } from './testing';

const MAX_TEXT = 200;
const MAX_DESC = 8000;
/** Per listing. Real ones have at most 60 tags and, bar a couple, 25 pictures. */
const MAX_TAGS = 1000;
const MAX_IMAGES = 24;
const MAX_LABELS = 20;
const MAX_SPECS = 30;
const MAX_SHIPPING = 30;

/** Marks that reorder or hide text, which could make one shop's name look like another's. */
const TRICKS = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** One line, no control characters, capped. */
export function clean(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const oneLine = value.slice(0, max * 20).replace(TRICKS, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Multi-line text (descriptions): keep newlines, drop other control characters. */
export function cleanBlock(value: unknown, max = MAX_DESC): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const text = value.slice(0, max * 4).replace(TRICKS, '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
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

/** The first `max` different values of a tag, skipping what `read` turns down. Reads no further than it needs. */
function collect<T>(ev: NostrEvent, name: string, max: number, read: (tag: string[], index: number) => [key: string, value: T] | null): Map<string, T> {
  const out = new Map<string, T>();
  let i = 0;
  for (const t of ev.tags) {
    if (t[0] !== name) continue;
    const got = read(t, i++);
    if (got && !out.has(got[0])) out.set(got[0], got[1]);
    if (out.size >= max) break;
  }
  return out;
}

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

const words = (t: string[]): [string, string] | null => { const v = clean(t[1], 80).toLowerCase(); return v ? [v, v] : null; };

/** Its `location` tag. On a photo that says where it was taken, not where the shop is; a geohash says nothing readable. */
function whereIs(ev: NostrEvent, tags: string[]): string {
  if (tags.some((t) => /^(photos?|photography|stock photos?|landscape)$/.test(t))) return '';
  const v = clean(tagValue(ev, 'location'), 120);
  return /^[0-9b-hjkmnp-z]{6,12}$/.test(v) && /\d/.test(v) ? '' : v;
}

/** The app that published the listing. For browsing only: ordering ignores it. */
export function detectMarket(client: string): Market {
  return /conduit/i.test(client) ? 'conduit' : 'gamma';
}

/** Listings their own shop has marked as over, in the words seen on real ones (NIP-99 `status`). */
const GONE = /^(deleted|inactive|hidden|closed|completed|expired|archived|removed|draft)$/i;
const SOLD = /^(sold|sold[ -]out|taken|reserved)$/i;
const PER: Record<string, string> = {
  // The Gamma spec's units, then NIP-99's words.
  h: 'hour', d: 'day', w: 'week', m: 'month', y: 'year',
  hour: 'hour', hourly: 'hour', day: 'day', daily: 'day', week: 'week', weekly: 'week', month: 'month', monthly: 'month', year: 'year', yearly: 'year', annually: 'year',
};
/** Not a period at all: seen on real listings in this place, along with bare numbers. */
const ONE_OFF = /^(one[ _-]?(time|off)|once|single|total|fixed|none|n\/a|m?sats?|btc|bitcoin|usd[ct]?|eur|base|starting from|free\b.*|[\d.,]+)$/;
/** Sold by the piece or the use: "per request", "per 1,000 tokens". */
const UNIT = /^([\d.,]+ )?(request|call|unit|slice|check|job|mib|gib|token|minute|item|piece|night|person|session|kg)s?$/;

/** How often a price is charged (NIP-99's 4th value). Anything we can't read still isn't a one-off price. */
export function parsePeriod(value: unknown): string {
  const v = clean(value, 40).toLowerCase().replace(/^per[ _]/, '');
  if (!v || ONE_OFF.test(v)) return '';
  return Object.hasOwn(PER, v) ? PER[v]! : UNIT.test(v) ? v : 'recurring';
}

/** The listing an event is a version of, or '' if it isn't one. */
export function addressOf(ev: NostrEvent): string {
  const d = tagValue(ev, 'd');
  return ev.kind === KIND.PRODUCT && /^[0-9a-f]{64}$/.test(ev.pubkey) && d && d.length <= 256 ? `${KIND.PRODUCT}:${ev.pubkey}:${d}` : '';
}

/** Which of two versions of the same listing counts: the later; if made in the same second, the lower id (NIP-01). */
export const supersedes = (a: { at: number; id: string }, b: { at: number; id: string }): boolean => a.at > b.at || (a.at === b.at && a.id < b.id);

export function parseProduct(ev: NostrEvent, now = Date.now() / 1000): Product | null {
  const address = addressOf(ev);
  if (!address || ev.tags.length > MAX_TAGS) return null;
  const d = tagValue(ev, 'd')!;
  const title = clean(tagValue(ev, 'title'));
  const price = parsePrice(ev.tags.find((t) => t[0] === 'price'));
  if (!title || !price) return null;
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

  const images = [...collect(ev, 'image', MAX_IMAGES, (t, i) => {
    const url = safeUrl(t[1]), order = t[3] === undefined || t[3] === '' ? NaN : Number(t[3]);
    return url ? [url, { url, order: Number.isFinite(order) ? order : 1000 + i }] : null;
  }).values()] satisfies ProductImage[];
  images.sort((a, b) => a.order - b.order);

  const tags = [...collect(ev, 't', MAX_LABELS, (t) => { const v = clean(t[1], 40).toLowerCase(); return v ? [v, v] : null; }).keys()];
  const specs = [...collect(ev, 'spec', MAX_SPECS, (t) => {
    const k = clean(t[1], 60), v = clean(t[2], 120);
    return k && v ? [`${k}\n${v}`, [k, v] as [string, string]] : null;
  }).values()];
  const stockRaw = tagValue(ev, 'stock');
  const stockNum = stockRaw === undefined ? NaN : Number(stockRaw);
  const type = (ev.tags.find((t) => t[0] === 'type') ?? []).slice(1).map((t) => String(t).toLowerCase());
  const format = type.includes('digital') ? 'digital' : 'physical';
  // One size or colour of something: the Gamma spec links it to the main listing.
  const parent = type[0] === 'variation' ? tagsNamed(ev, 'a').map((t) => t[1] ?? '').find((a) => a.startsWith(`${KIND.PRODUCT}:${ev.pubkey}:`)) ?? '' : '';
  const shipping = [...collect(ev, 'shipping_option', MAX_SHIPPING, (t) =>
    typeof t[1] === 'string' && t[1].length <= 400 && /^3040[56]:[0-9a-f]{64}:.+/.test(t[1]) ? [t[1], { coord: t[1], extraCost: Math.max(0, Number(t[2]) || 0) }] : null).values()];
  const client = clean(ev.tags.find((t) => t[0] === 'client')?.[1], 80);

  const summary = clean(tagValue(ev, 'summary'), 300), description = cleanBlock(ev.content);
  const marked = tagValue(ev, 'test') === 'true';

  return {
    address,
    id: ev.id,
    pubkey: ev.pubkey,
    d,
    createdAt: ev.created_at,
    title,
    summary,
    description,
    images,
    price,
    per: parsePeriod(ev.tags.find((t) => t[0] === 'price')?.[3]),
    tags,
    specs,
    stock: Number.isFinite(stockNum) && stockNum >= 0 ? Math.floor(stockNum) : null,
    sold: SOLD.test(status),
    expires: expires > 0 ? expires : 0,
    visibility,
    format,
    formatStated: type.includes('digital') || type.includes('physical'),
    hasOptions: type[0] === 'variable',
    parent,
    shipping,
    client,
    market: detectMarket(client),
    contentWarning: ev.tags.some((t) => t[0] === 'content-warning'),
    test: isTestListing({ title, summary, description, tags, marked, sats: price.currency === 'SATS' ? price.amount : null }),
    where: whereIs(ev, tags),
    handover: [...collect(ev, 'delivery', 4, words), ...collect(ev, 'shipping', 4, words)].map(([, v]) => v).join(' / '),
  };
}

/** Conduit's price table says which country it ships from. */
function originOf(table: string | undefined): string {
  return table && table.length < 20_000 ? countryCode(/"originCountry"\s*:\s*"([A-Za-z]{2,3})"/.exec(table)?.[1] ?? '') : '';
}

export function parseShippingOption(ev: NostrEvent): ShippingOption | null {
  if (ev.kind !== KIND.SHIPPING) return null;
  const d = tagValue(ev, 'd');
  const price = parsePrice(ev.tags.find((t) => t[0] === 'price'));
  if (!d || !price) return null;
  const countries = tagsNamed(ev, 'country').flatMap((t) => t.slice(1)).map((c) => clean(c, 60)).map((c) => wholeCountry(c) || c.toUpperCase()).filter(Boolean);
  const duration = ev.tags.find((t) => t[0] === 'duration');
  const town = clean(tagValue(ev, 'pickup-city'), 60), at = clean(tagValue(ev, 'pickup-address'), 120) || clean(tagValue(ev, 'location'), 120);
  const unit: Record<string, string> = { H: 'hours', D: 'days', W: 'weeks', M: 'months', Y: 'years' };
  return {
    coord: `${KIND.SHIPPING}:${ev.pubkey}:${d}`,
    pubkey: ev.pubkey,
    d,
    title: clean(tagValue(ev, 'title'), 80) || 'Shipping',
    price,
    countries: [...new Set(countries)],
    service: clean(tagValue(ev, 'service'), 20).toLowerCase(),
    duration: duration && duration[1] && duration[2] && unit[duration[3] ?? ''] ? `${clean(duration[1], 4)}–${clean(duration[2], 4)} ${unit[duration[3]!]}` : '',
    from: countryCode(tagValue(ev, 'pickup-country') ?? '') || originOf(tagValue(ev, 'conduit_shipping_table')),
    place: town || at,
    pickupAt: at && town && at.split(',').at(-1)!.trim().toLowerCase() !== town.toLowerCase() ? `${at}, ${town}` : at || town,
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
export function latestByAddress<T extends { address: string; createdAt: number; id: string }>(items: T[]): T[] {
  const best = new Map<string, T>();
  for (const it of items) {
    const prev = best.get(it.address);
    if (!prev || supersedes({ at: it.createdAt, id: it.id }, { at: prev.createdAt, id: prev.id })) best.set(it.address, it);
  }
  return [...best.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * NIP-09 deletions. Only a shop's own deletion counts, and a newer version of the listing
 * outlives an older deletion of its address.
 */
export class Deletions {
  #addresses = new Bounded<string, number>(5000);
  /** "author:event id": anyone may name any event, so who asked is part of the key. */
  #ids = new Bounded<string, true>(5000);
  add(ev: NostrEvent): void {
    if (ev.kind !== KIND.DELETION) return;
    for (const [name, value] of ev.tags.slice(0, MAX_TAGS)) {
      if (name === 'e' && value && /^[0-9a-f]{64}$/.test(value)) this.#ids.set(`${ev.pubkey}:${value}`, true);
      else if (name === 'a' && value?.startsWith(`${KIND.PRODUCT}:${ev.pubkey}:`)) this.#addresses.set(value, Math.max(ev.created_at, this.#addresses.get(value) ?? 0));
    }
  }
  has(p: Pick<Product, 'address' | 'id' | 'pubkey' | 'createdAt'>): boolean {
    return this.#ids.has(`${p.pubkey}:${p.id}`) || (this.#addresses.get(p.address) ?? -1) >= p.createdAt;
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
