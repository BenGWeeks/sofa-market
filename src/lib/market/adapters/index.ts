import type { Market } from '../model';
import { conduitAdapter } from './conduit';
import { gammaAdapter } from './gamma';
import type { MarketAdapter, OrderUpdate } from './types';

export * from './types';
export { conduitAdapter, gammaAdapter };

export const adapterFor = (market: Market): MarketAdapter => (market === 'conduit' ? conduitAdapter : gammaAdapter);

/** Read a message in whichever dialect it is in (numeric types = Gamma, string types = Conduit). */
export function parseOrderMessage(ev: Parameters<MarketAdapter['parse']>[0]): OrderUpdate | null {
  return gammaAdapter.parse(ev) ?? conduitAdapter.parse(ev);
}

/** Both dialects' status words, mapped to what the TV shows. */
const LABELS: Record<string, string> = {
  pending: 'Waiting for the shop',
  invoiced: 'Invoice sent',
  confirmed: 'Confirmed by the shop',
  accepted: 'Confirmed by the shop',
  paid: 'Paid',
  processing: 'Being prepared',
  shipped: 'Shipped',
  delivered: 'Delivered',
  completed: 'Completed',
  complete: 'Completed',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
  exception: 'Delivery problem',
  refund_requested: 'Refund requested',
};

export const statusLabel = (status: string): string => LABELS[status.toLowerCase()] ?? status;

export interface OrderSummary {
  status: string;
  paid: boolean;
  invoice?: string;
  tracking?: string;
  carrier?: string;
  lastNote?: string;
}

/**
 * Fold an order's messages (any order, any dialect) into what to show. Only messages from the
 * merchant or the buyer count; the newest status/shipping message decides the status.
 */
export function summarise(updates: OrderUpdate[], merchant: string, buyer: string): OrderSummary {
  const ours = updates.filter((u) => u.from === merchant || u.from === buyer).sort((a, b) => a.at - b.at);
  const out: OrderSummary = { status: 'pending', paid: false };
  for (const u of ours) {
    if ((u.type === 'status' || u.type === 'shipping') && u.status) out.status = u.status.toLowerCase();
    if (u.type === 'shipping' && !u.status) out.status = 'shipped';
    if (u.type === 'receipt' && u.from === buyer) out.paid = true;
    if (u.type === 'status' && u.status && ['paid', 'shipped', 'delivered', 'completed', 'complete'].includes(u.status.toLowerCase())) out.paid = true;
    if (u.type === 'payment_request' && u.from === merchant && u.invoice) out.invoice = u.invoice;
    if (u.tracking) out.tracking = u.tracking;
    if (u.carrier) out.carrier = u.carrier;
    if (u.note && u.from === merchant) out.lastNote = u.note;
  }
  return out;
}
