/**
 * Checkout, end to end, with every side effect injected:
 *
 *   1. send the order (dialect from the merchant's market; see adapters)
 *   2. LIVE only: ask the merchant's own LNURL server for an invoice of exactly the total
 *   3. the TV shows the invoice as a QR code; the buyer pays it with their phone wallet
 *   4. LIVE only: poll LUD-21 `verify` (if offered) until settled, then send the dialect's
 *      payment proof (Plebeian: public kind 17 receipt; Conduit: wrapped kind 16 payment_proof)
 *
 * In DRY RUN, step 1 only builds and shows the events, and steps 2 and 4 never run: no
 * invoice is created anywhere and nothing is signed.
 */
import { adapterFor } from './adapters';
import type { PaymentProof } from './adapters/types';
import { allSent, type Dispatcher, type SendContext, type SentEvent } from './dispatch';
import { recordFromDraft, type OrderHistory, type OrderRecord } from './history';
import type { OrderDraft } from './order';
import type { Invoice } from '../pay/lnurl';

export interface CheckoutDeps {
  dispatcher: Dispatcher;
  ctx: SendContext;
  history: OrderHistory;
  freshLud16(merchant: string): Promise<string>;
  requestInvoice(address: string, sats: number, comment: string): Promise<Invoice>;
  checkSettled(verifyUrl: string): Promise<{ settled: boolean; preimage?: string }>;
}

export interface PlaceResult {
  mode: 'dry-run' | 'live';
  sent: SentEvent[];
  /** Live, and the merchant's LNURL server gave us an invoice. */
  invoice?: Invoice;
  /** Why there's no invoice (shown to the user). */
  notice?: string;
  error?: string;
}

export async function placeOrder(draft: OrderDraft, deps: CheckoutDeps): Promise<PlaceResult> {
  const adapter = adapterFor(draft.market);
  let lud16 = '';
  try { lud16 = await deps.freshLud16(draft.merchant); } catch { /* order can still go; merchant invoices later */ }
  const planned = adapter.orderEvents(draft, lud16.includes('@') ? lud16 : '');
  const sent = await deps.dispatcher.send(planned, deps.ctx);
  const mode = deps.dispatcher.mode;

  if (mode === 'dry-run') {
    deps.history.add(recordFromDraft(draft, 'dry-run'));
    return { mode, sent, notice: 'DRY RUN: nothing was signed or sent, and no invoice was created.' };
  }
  if (!allSent(sent, planned.length)) {
    return { mode, sent, error: sent.find((s) => s.error)?.error ?? 'The order was not sent.' };
  }
  deps.history.add(recordFromDraft(draft, 'live'));
  if (!lud16) return { mode, sent, notice: 'This shop has no lightning address. Its invoice will appear under Orders when the shop sends one.' };
  try {
    const invoice = await deps.requestInvoice(lud16, draft.totalSats, `Order ${draft.orderId}`);
    deps.history.update(draft.orderId, { invoice: invoice.pr, ...(invoice.verify ? { verifyUrl: invoice.verify } : {}) });
    return { mode, sent, invoice };
  } catch (e) {
    return { mode, sent, notice: `The order was sent, but the shop's wallet gave no invoice (${(e as Error).message}). Check Orders later.` };
  }
}

/** Minimal draft for follow-up messages about an existing order. */
export function draftFor(r: OrderRecord): OrderDraft {
  return {
    orderId: r.orderId, merchant: r.merchant, buyer: r.buyer, market: r.market, lines: [], shipping: null,
    subtotalSats: r.totalSats, shippingSats: 0, totalSats: r.totalSats, delivery: null, note: '', createdAt: r.createdAt,
  };
}

/** One poll of LUD-21 verify; on settlement sends the dialect's payment proof (once). */
export async function pollPayment(r: OrderRecord, deps: CheckoutDeps): Promise<{ paid: boolean; sent?: SentEvent[] }> {
  if (r.mode !== 'live' || !r.verifyUrl || !r.invoice) return { paid: !!r.paid };
  if (r.paid && r.receiptSent) return { paid: true };
  const { settled, preimage } = await deps.checkSettled(r.verifyUrl);
  if (!settled) return { paid: false };
  deps.history.update(r.orderId, { paid: true });
  if (!preimage || r.receiptSent) return { paid: true };
  const proof: PaymentProof = { invoice: r.invoice, preimage, amountSats: r.totalSats };
  const planned = adapterFor(r.market).paymentEvents(draftFor(r), proof);
  const sent = await deps.dispatcher.send(planned, deps.ctx);
  if (allSent(sent, planned.length)) deps.history.update(r.orderId, { receiptSent: true });
  return { paid: true, sent };
}
