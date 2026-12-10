/**
 * The last visit's shelves, kept on this TV, so Home has something to show the moment it opens.
 *
 * They are only ever a first look. What is kept is trimmed, a fortnight old at most, and never
 * taken as proof that something is still for sale: the marketplaces are asked about every one that
 * is shown, and its page says it is being checked until they have answered.
 */
import type { Price, Product, ShippingOption } from './model';
import { safeUrl } from './parse';
import { sensitive } from './unfit';

export const MAX_SAVED = 300;
export const MAX_SAVED_OPTIONS = 400;
const MAX_AGE_MS = 14 * 86_400_000;
const addressRe = /^30402:([0-9a-f]{64}):(.{1,256})$/s;

export interface Shelves { products: Product[]; options: ShippingOption[] }
export interface ShelfStore { load(): unknown; save(json: string): void; clear(): void }
export const localShelfStore = (key = 'sofa-market:last-visit'): ShelfStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  save: (json) => { try { localStorage.setItem(key, json); } catch { /* no room: Home just starts empty next time */ } },
  clear: () => { try { localStorage.removeItem(key); } catch { /* nothing to clear */ } },
});

/** Its description goes, but not what that said about it: see ./unfit. */
const trimmed = (p: Product): Product => ({ ...p, ...(sensitive(p) ? { delicate: true } : {}), summary: p.summary.slice(0, 160), description: '', images: p.images.slice(0, 1), specs: [], tags: p.tags.slice(0, 12), shipping: p.shipping.slice(0, 8) });

/**
 * 3: what the earlier ones kept could depend on what was looked at (version 1 put it first; version 2,
 * from builds before round B was finished, through withdrawals and the like), so they are thrown away unread.
 */
const SHELF_VERSION = 3;
export function pack(products: readonly Product[], options: readonly ShippingOption[], now = Date.now()): string {
  const kept = products.slice(0, MAX_SAVED).map(trimmed), used = new Set(kept.flatMap((p) => p.shipping.map((s) => s.coord)));
  return JSON.stringify({ v: SHELF_VERSION, at: now, products: kept, options: options.filter((o) => used.has(o.coord)).slice(0, MAX_SAVED_OPTIONS) });
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const price = (v: unknown): Price | null => { const p = v as Price | null; return p && /^[A-Z]{3,5}$/.test(str(p.currency, 5)) && num(p.amount, -1) >= 0 ? { amount: p.amount, currency: p.currency } : null; };

function product(v: unknown, now: number): Product | null {
  const p = v as Product, cost = price(p?.price), at = addressRe.exec(str(p?.address, 400));
  if (!p || !cost || !at || !/^[0-9a-f]{64}$/.test(str(p.id, 64)) || (num(p.expires) && p.expires <= now / 1000) || p.contentWarning) return null;
  return {
    address: at[0], id: p.id, pubkey: at[1]!, d: at[2]!, createdAt: num(p.createdAt), title: str(p.title, 200), summary: str(p.summary, 160), description: '',
    images: list(p.images).slice(0, 1).map((i) => ({ url: safeUrl((i as { url?: unknown } | null)?.url), order: 0 })).filter((i) => i.url),
    price: cost, per: str(p.per, 20), tags: list(p.tags).slice(0, 12).map((t) => str(t, 60)).filter(Boolean), specs: [],
    stock: p.stock === null ? null : num(p.stock), sold: p.sold === true, expires: num(p.expires), visibility: p.visibility === 'pre-order' ? 'pre-order' : 'on-sale',
    format: p.format === 'digital' ? 'digital' : 'physical', formatStated: p.formatStated === true, hasOptions: p.hasOptions === true, parent: '',
    shipping: list(p.shipping).slice(0, 8).map((s) => ({ coord: str((s as { coord?: unknown } | null)?.coord, 300), extraCost: num((s as { extraCost?: unknown } | null)?.extraCost) })).filter((s) => s.coord),
    client: str(p.client, 80), market: p.market === 'conduit' ? 'conduit' : 'gamma', contentWarning: false, test: p.test === true, where: str(p.where, 200), handover: str(p.handover, 300),
    ...(p.delicate === true ? { delicate: true } : {}),
    shelved: true,
  };
}

function option(v: unknown): ShippingOption | null {
  const o = v as ShippingOption, cost = price(o?.price);
  if (!o || !cost || !/^\d+:[0-9a-f]{64}:/.test(str(o.coord, 300))) return null;
  return { coord: o.coord, pubkey: o.coord.split(':')[1]!, d: str(o.d, 200), title: str(o.title, 200), price: cost, countries: list(o.countries).slice(0, 300).map((c) => str(c, 60)), service: str(o.service, 60), duration: str(o.duration, 60), from: str(o.from, 2), place: str(o.place, 200) };
}

/** Whatever is in storage, read as if a stranger had written it. */
export function unpack(stored: unknown, now = Date.now()): Shelves {
  const s = stored as { v?: unknown; at?: unknown; products?: unknown; options?: unknown } | null, age = now - num(s?.at, -Infinity);
  if (s?.v !== SHELF_VERSION || !(age >= 0 && age < MAX_AGE_MS)) return { products: [], options: [] };
  return {
    products: list(s.products).slice(0, MAX_SAVED).map((p) => product(p, now)).filter((p): p is Product => !!p),
    options: list(s.options).slice(0, MAX_SAVED_OPTIONS).map(option).filter((o): o is ShippingOption => !!o),
  };
}
