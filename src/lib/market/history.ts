/**
 * Orders placed from this TV, kept locally so the Orders screen can follow them up. What is
 * stored is what is already in the public order message (ids, items, sats): NEVER the
 * delivery name, address, email or phone.
 */
import type { Market, Price } from './model';
import type { OrderDraft } from './order';

export interface OrderRecord {
  orderId: string;
  merchant: string;
  buyer: string;
  market: Market;
  createdAt: number;
  totalSats: number;
  /** `listed` is the listing's own price when ordered (for "Buy again"; older records lack it). */
  lines: { address: string; title: string; quantity: number; listed?: Price }[];
  /** 'dry-run' records are kept so the flow can be practised; they were never sent. */
  mode: 'dry-run' | 'live';
  invoice?: string;
  verifyUrl?: string;
  paid?: boolean;
  receiptSent?: boolean;
  status?: string;
}

export interface HistoryStore { load(): unknown; save(records: OrderRecord[]): void }

export const localHistoryStore = (key = 'sofa-market:orders'): HistoryStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } },
  save: (r) => localStorage.setItem(key, JSON.stringify(r)),
});

const FORBIDDEN = ['delivery', 'address', 'name', 'email', 'phone', 'shippingAddress'];

export function recordFromDraft(d: OrderDraft, mode: OrderRecord['mode']): OrderRecord {
  return {
    orderId: d.orderId, merchant: d.merchant, buyer: d.buyer, market: d.market, createdAt: d.createdAt, totalSats: d.totalSats,
    lines: d.lines.map((l) => ({ address: l.address, title: l.title, quantity: l.quantity, listed: { amount: l.listed.amount, currency: l.listed.currency } })), mode,
  };
}

const isRecord = (v: unknown): v is OrderRecord => {
  const r = v as OrderRecord;
  return !!r && typeof r.orderId === 'string' && typeof r.merchant === 'string' && Array.isArray(r.lines) && typeof r.totalSats === 'number';
};

export class OrderHistory {
  records: OrderRecord[];

  constructor(private readonly store?: HistoryStore) {
    const loaded = store?.load();
    this.records = Array.isArray(loaded) ? loaded.filter(isRecord) : [];
  }

  get(orderId: string): OrderRecord | undefined {
    return this.records.find((r) => r.orderId === orderId);
  }

  add(r: OrderRecord): void {
    // Belt and braces: a record must never carry delivery details.
    for (const k of FORBIDDEN) if (k in r) throw new Error(`Order records must not store ${k}`);
    this.records = [r, ...this.records.filter((x) => x.orderId !== r.orderId)].slice(0, 200);
    this.store?.save(this.records);
  }

  update(orderId: string, patch: Partial<Pick<OrderRecord, 'invoice' | 'verifyUrl' | 'paid' | 'receiptSent' | 'status'>>): void {
    const r = this.get(orderId);
    if (!r) return;
    Object.assign(r, patch);
    this.store?.save(this.records);
  }

  remove(orderId: string): void {
    this.records = this.records.filter((r) => r.orderId !== orderId);
    this.store?.save(this.records);
  }
}
