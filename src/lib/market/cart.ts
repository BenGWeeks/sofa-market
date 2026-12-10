/**
 * The cart, kept per merchant: an order message goes to exactly one shop, so each shop's lines
 * check out separately.
 *
 * Only the one window that has the orders has the cart (see ./lock). A second one would write back
 * what the first has just ordered, or order it again.
 *
 * Persisted to local storage, but only catalogue facts (what, how many, at what listed price).
 * Shipping addresses are never part of the cart and never stored.
 */
import { OTHER_WINDOW } from './lock';
import type { Price, Product, ShippingRef } from './model';

export interface CartLine {
  address: string;
  merchant: string;
  title: string;
  image: string;
  price: Price;
  quantity: number;
  format: 'physical' | 'digital';
  shipping: ShippingRef[];
  /** null = the listing does not say. */
  stock: number | null;
  /**
   * Which version of this shop's cart this is: the same on all its lines, and new after every
   * real change, but not when pressing a button left all as it was. An order remembers the one it was made from, so the same cart can't be ordered twice.
   */
  rev: string;
}

export const MAX_QTY = 99;

export interface CartStore {
  load(): unknown;
  save(lines: CartLine[]): void;
}

export const localCartStore = (key = 'sofa-market:cart'): CartStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } },
  save: (lines) => localStorage.setItem(key, JSON.stringify(lines)),
});

const isLine = (v: unknown): v is CartLine => {
  const l = v as CartLine;
  return !!l && typeof l.address === 'string' && /^[0-9a-f]{64}$/.test(l.merchant) && typeof l.title === 'string'
    && !!l.price && typeof l.price.amount === 'number' && typeof l.price.currency === 'string'
    && Number.isInteger(l.quantity) && l.quantity > 0 && Array.isArray(l.shipping);
};

/** With a `store`: empty, and refusing every change, until `open` is called by the window that may have it. Without: just a list. */
export class Cart {
  lines: CartLine[] = [];
  private lock: { readonly held: boolean } | null = null;

  constructor(private readonly store?: CartStore) {}

  open(lock: { readonly held: boolean }): this {
    this.lock = lock;
    this.assertOpen();
    const loaded = this.store?.load();
    this.lines = Array.isArray(loaded) ? loaded.filter(isLine).map((l) => ({ ...l, quantity: Math.min(MAX_QTY, l.quantity) })) : [];
    // Saved by a version that didn't have them.
    for (const l of this.lines) if (typeof l.rev !== 'string' || !l.rev) this.renew(l.merchant);
    return this;
  }

  private assertOpen(): void { if (this.store && !this.lock?.held) throw new Error(OTHER_WINDOW); }

  revision(merchant: string): string {
    return this.lines.find((l) => l.merchant === merchant)?.rev ?? '';
  }

  private renew(merchant: string): void {
    const rev = crypto.randomUUID();
    for (const l of this.lines) if (l.merchant === merchant) l.rev = rev;
    this.persist();
  }
  /** Everything in this shop's cart but the version. */
  private contents(merchant: string): string {
    return JSON.stringify(this.forMerchant(merchant).map((l) => ({ ...l, rev: '' })));
  }
  private change(merchant: string, how: () => void): void {
    const before = this.contents(merchant);
    how();
    if (this.contents(merchant) !== before) this.renew(merchant);
  }

  /** Most you can buy: the listed stock, if any (pre-orders and unknown stock cap at MAX_QTY). */
  static cap(stock: number | null): number {
    return stock === null ? MAX_QTY : Math.max(0, Math.min(MAX_QTY, stock));
  }

  add(p: Product, quantity = 1): number {
    this.assertOpen();
    const cap = p.visibility === 'pre-order' ? MAX_QTY : Cart.cap(p.stock);
    this.change(p.pubkey, () => {
      const existing = this.lines.find((l) => l.address === p.address);
      if (existing && cap === 0) {
        this.lines = this.lines.filter((l) => l !== existing); // sold out since it was added
      } else if (existing) {
        existing.quantity = Math.min(cap, existing.quantity + quantity);
        existing.price = p.price;
        existing.shipping = p.shipping;
        existing.stock = p.visibility === 'pre-order' ? null : p.stock;
        existing.format = p.format;
      } else if (cap > 0) {
        this.lines.push({
          address: p.address, merchant: p.pubkey, title: p.title, image: p.images[0]?.url ?? '', price: p.price,
          quantity: Math.min(cap, quantity), format: p.format, shipping: p.shipping, stock: p.visibility === 'pre-order' ? null : p.stock, rev: '',
        });
      }
    });
    return this.lines.find((l) => l.address === p.address)?.quantity ?? 0;
  }

  /** "Buy now": make sure it is in the cart, without adding another one on every press. */
  ensure(p: Product): number {
    const has = this.lines.find((l) => l.address === p.address)?.quantity ?? 0;
    return this.add(p, has ? 0 : 1);
  }

  setQuantity(address: string, quantity: number): void {
    this.assertOpen();
    const line = this.lines.find((l) => l.address === address);
    if (!line) return;
    const most = Math.min(Cart.cap(line.stock), Math.floor(quantity));
    this.change(line.merchant, () => {
      if (most <= 0) this.lines = this.lines.filter((l) => l !== line);
      else line.quantity = most;
    });
  }

  remove(address: string): void {
    this.setQuantity(address, 0);
  }

  /** Lines grouped by merchant, in the order merchants were first added. */
  byMerchant(): Map<string, CartLine[]> {
    const groups = new Map<string, CartLine[]>();
    for (const l of this.lines) groups.set(l.merchant, [...(groups.get(l.merchant) ?? []), l]);
    return groups;
  }

  forMerchant(merchant: string): CartLine[] {
    return this.lines.filter((l) => l.merchant === merchant);
  }

  /** Empty this shop's cart after ordering version `rev` of it. False if it has changed since: then it stays. */
  clearOrdered(merchant: string, rev: string): boolean {
    this.assertOpen();
    if (this.revision(merchant) !== rev) return false;
    this.lines = this.lines.filter((l) => l.merchant !== merchant);
    this.persist();
    return true;
  }

  get count(): number {
    return this.lines.reduce((n, l) => n + l.quantity, 0);
  }

  private persist(): void {
    this.store?.save(this.lines);
  }
}
