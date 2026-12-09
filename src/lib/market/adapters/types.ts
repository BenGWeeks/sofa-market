/**
 * One adapter per order dialect. The catalogue is shared; orders are not:
 *
 *  - gamma   (Plebeian Market): numeric `type` tags, data in tags, the order itself and the
 *            payment request/receipt are PUBLIC signed events; only the delivery details travel
 *            in a NIP-59 gift wrap to the merchant.
 *  - conduit (Conduit Market): string `type` tags, data in JSON content, every message is a
 *            NIP-17 gift wrap; payment proof is a kind 16, not a kind 17 receipt.
 */
import type { EventTemplate } from 'nostr-tools/core';
import type { Market } from '../model';
import type { OrderDraft } from '../order';

export type Audience =
  /** Signed by the buyer's phone and published as is: anyone can read it. */
  | 'public'
  /** A rumor, sealed by the phone and gift-wrapped to `recipient`: only they can read it. */
  | 'private';

export interface PlannedEvent {
  label: string;
  audience: Audience;
  /** For private events: who it is wrapped to (merchant, or the buyer's own copy). */
  recipient?: string;
  template: EventTemplate;
  /** True if it carries the delivery address or contact details (must never be public). */
  personal: boolean;
}

export interface PaymentProof {
  invoice: string;
  preimage: string;
  amountSats: number;
}

export type UpdateType = 'order' | 'payment_request' | 'status' | 'shipping' | 'receipt' | 'message';

/** A message about an order, from either side, in either dialect. */
export interface OrderUpdate {
  orderId: string;
  type: UpdateType;
  from: string;
  at: number;
  status?: string;
  invoice?: string;
  lightningAddress?: string;
  amountSats?: number;
  tracking?: string;
  carrier?: string;
  note?: string;
}

export interface MarketAdapter {
  market: Market;
  /** Human name of the dialect, for the UI. */
  label: string;
  /** Events to send when the order is placed, in order. */
  orderEvents(draft: OrderDraft, merchantLud16: string): PlannedEvent[];
  /** Events to send once the buyer's wallet has paid. */
  paymentEvents(draft: OrderDraft, proof: PaymentProof): PlannedEvent[];
  /** Read one (public or unwrapped) kind 14/16/17 message, or null if it isn't this dialect's. */
  parse(ev: { kind: number; pubkey: string; created_at: number; tags: string[][]; content: string }): OrderUpdate | null;
}
