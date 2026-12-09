/**
 * "Buy again": put the items of an earlier order back into that shop's cart, using each
 * listing's LATEST version (so today's price, stock and shipping), and say plainly what has
 * changed: gone, out of stock, fewer left, or a new price. It only fills the cart; nothing is
 * ever ordered from here. The buyer still goes through checkout and its confirmations.
 */
import { Cart, MAX_QTY } from './cart';
import type { OrderRecord } from './history';
import { inStock, type Price, type Product } from './model';
import { formatListed } from './price';

export type ReorderIssue =
  | { kind: 'gone'; title: string }
  | { kind: 'out-of-stock'; title: string }
  | { kind: 'fewer'; title: string; wanted: number; available: number }
  | { kind: 'price'; title: string; was: Price; now: Price };

export interface ReorderPlan {
  merchant: string;
  /** What goes back into the cart, at the latest listing's price. */
  add: { product: Product; quantity: number }[];
  issues: ReorderIssue[];
}

const samePrice = (a: Price, b: Price) => a.currency === b.currency && a.amount === b.amount;

/** Compare an order's lines with the latest listings (already fetched fresh from relays). */
export function planReorder(record: Pick<OrderRecord, 'merchant' | 'lines'>, latest: Product[]): ReorderPlan {
  // Only this shop's own listings count: a coordinate names its author, but check anyway.
  const byAddress = new Map(latest.filter((p) => p.pubkey === record.merchant).map((p) => [p.address, p]));
  const plan: ReorderPlan = { merchant: record.merchant, add: [], issues: [] };
  for (const line of record.lines) {
    const p = byAddress.get(line.address);
    if (!p) { plan.issues.push({ kind: 'gone', title: line.title }); continue; }
    if (!inStock(p)) { plan.issues.push({ kind: 'out-of-stock', title: p.title }); continue; }
    const cap = p.visibility === 'pre-order' ? MAX_QTY : Cart.cap(p.stock);
    const quantity = Math.min(line.quantity, cap);
    if (quantity < line.quantity) plan.issues.push({ kind: 'fewer', title: p.title, wanted: line.quantity, available: quantity });
    if (line.listed && !samePrice(line.listed, p.price)) plan.issues.push({ kind: 'price', title: p.title, was: { ...line.listed }, now: { ...p.price } });
    plan.add.push({ product: p, quantity });
  }
  return plan;
}

/**
 * Fill the cart. An item already in the cart is brought up to the ordered quantity (not
 * doubled) and refreshed to the latest listing. Returns how many units are now in the cart
 * for the items of this order.
 */
export function applyReorder(cart: Cart, plan: ReorderPlan): number {
  let n = 0;
  for (const { product, quantity } of plan.add) {
    const existing = cart.lines.find((l) => l.address === product.address)?.quantity ?? 0;
    n += cart.add(product, Math.max(0, quantity - existing));
  }
  return n;
}

export function describeIssue(i: ReorderIssue): string {
  switch (i.kind) {
    case 'gone': return `“${i.title}” is no longer listed by the shop.`;
    case 'out-of-stock': return `“${i.title}” is out of stock.`;
    case 'fewer': return `“${i.title}”: only ${i.available} left, so ${i.available} instead of ${i.wanted}.`;
    case 'price': return `“${i.title}” now costs ${formatListed(i.now)} (it was ${formatListed(i.was)}).`;
  }
}

/** Fetch the latest listings for an order's items and plan the cart. Never places an order. */
export async function prepareReorder(record: OrderRecord, fetchLatest: (addresses: string[]) => Promise<Product[]>): Promise<ReorderPlan> {
  const addresses = [...new Set(record.lines.map((l) => l.address))];
  return planReorder(record, addresses.length ? await fetchLatest(addresses) : []);
}
