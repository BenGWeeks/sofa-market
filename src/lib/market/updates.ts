/**
 * Following up orders. Two sources, because the two dialects differ:
 *  - Gamma/Plebeian merchants answer with PUBLIC kind 16/17 events tagged to the buyer, which
 *    anyone can read: no decryption needed.
 *  - Conduit merchants answer with gift wraps (kind 1059) to the buyer: each must be opened by
 *    the phone (two NIP-44 decryptions), so this runs only when the user asks, and is capped.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { unwrap } from '../nostr/giftwrap';
import type { Query } from '../nostr/relays';
import type { RemoteSigner } from '../nostr/signer';
import { parseOrderMessage, type OrderUpdate } from './adapters';
import { KIND } from './model';

export async function publicUpdates(query: Query, relays: string[], buyer: string): Promise<OrderUpdate[]> {
  const [toMe, fromMe] = await Promise.all([
    query(relays, { kinds: [KIND.ORDER, KIND.RECEIPT], '#p': [buyer], limit: 300 }),
    query(relays, { kinds: [KIND.ORDER, KIND.RECEIPT], authors: [buyer], limit: 300 }),
  ]);
  return dedupe([...toMe, ...fromMe]).map(parseOrderMessage).filter((u): u is OrderUpdate => !!u);
}

export async function privateUpdates(query: Query, relays: string[], buyer: string, signer: RemoteSigner, max = 25): Promise<OrderUpdate[]> {
  const wraps = (await query(relays, { kinds: [KIND.GIFT_WRAP], '#p': [buyer], limit: max }))
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, max);
  const out: OrderUpdate[] = [];
  for (const w of dedupe(wraps)) {
    try {
      const rumor = await unwrap(w, signer);
      const u = parseOrderMessage(rumor);
      if (u) out.push(u);
    } catch { /* not for us, or not an order message */ }
  }
  return out;
}

function dedupe(events: NostrEvent[]): NostrEvent[] {
  const seen = new Set<string>();
  return events.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
}

export function groupByOrder(updates: OrderUpdate[]): Map<string, OrderUpdate[]> {
  const m = new Map<string, OrderUpdate[]>();
  for (const u of updates) m.set(u.orderId, [...(m.get(u.orderId) ?? []), u]);
  return m;
}
