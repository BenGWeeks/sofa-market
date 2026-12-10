/**
 * The only place that talks to real relays. Reads are short REQ subscriptions that close at
 * EOSE or after a timeout. Publishing is refused unless this build can order (../ordering), and
 * even then is only reachable from the order/share dispatcher. Tests inject fakes and never import the pool.
 */
import type { Filter } from 'nostr-tools/filter';
import type { NostrEvent, VerifiedEvent } from 'nostr-tools/core';
import { SimplePool } from 'nostr-tools/pool';
import { ORDERING, OrderingOffError } from '../ordering';

export type Query = (relays: string[], filter: Filter, maxWaitMs?: number) => Promise<NostrEvent[]>;
export type Publish = (relays: string[], event: VerifiedEvent | NostrEvent) => Promise<{ ok: number; failed: number }>;

let pool: SimplePool | undefined;
const getPool = (): SimplePool => (pool ??= new SimplePool());

export const queryRelays: Query = async (relays, filter, maxWaitMs = 4000) => {
  if (!relays.length) return [];
  return getPool().querySync(relays, filter, { maxWait: maxWaitMs });
};

export const publishToRelays: Publish = async (relays, event) => {
  if (!ORDERING) throw new OrderingOffError();
  const results = await Promise.allSettled(getPool().publish(relays, event));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  return { ok, failed: results.length - ok };
};

/** wss:// only, no credentials, de-duplicated, capped. */
export function parseRelays(value: string | string[], max = 8): string[] {
  const parts = Array.isArray(value) ? value : value.split(',');
  const out: string[] = [];
  for (const part of parts) {
    try {
      const url = new URL(part.trim());
      if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password) continue;
      const href = url.href.replace(/\/$/, '');
      if (!out.includes(href)) out.push(href);
    } catch { /* not a URL */ }
    if (out.length >= max) break;
  }
  return out;
}

/** Relay URLs from a kind 10050 (DM inbox, `relay` tags) or 10002 (NIP-65, `r` tags) event. */
export function relaysFromList(ev: NostrEvent | undefined, max = 3): string[] {
  if (!ev) return [];
  const tag = ev.kind === 10050 ? 'relay' : 'r';
  // In a NIP-65 list, a relay marked "write" only is not where the user reads.
  const urls = ev.tags.filter((t) => t[0] === tag && typeof t[1] === 'string' && !(ev.kind === 10002 && t[2] === 'write')).map((t) => t[1]!);
  return parseRelays(urls, max);
}
