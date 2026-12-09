/**
 * "Share" builds a kind 1 note pointing at a listing. Only ever built from an explicit button
 * press, and sent through the Dispatcher (so DRY RUN applies to it too).
 */
import type { EventTemplate } from 'nostr-tools/core';
import { naddrEncode } from 'nostr-tools/nip19';
import { KIND, type Product } from './model';

export function productNaddr(p: Pick<Product, 'pubkey' | 'd'>, relays: string[] = []): string {
  return naddrEncode({ kind: KIND.PRODUCT, pubkey: p.pubkey, identifier: p.d, relays: relays.slice(0, 2) });
}

export function shareNote(p: Product, priceText: string, nowSec: number, relays: string[] = []): EventTemplate {
  return {
    kind: KIND.NOTE,
    created_at: Math.floor(nowSec),
    content: `${p.title} — ${priceText}\n\nnostr:${productNaddr(p, relays)}`,
    tags: [['a', p.address]],
  };
}
