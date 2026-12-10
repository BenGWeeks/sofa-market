/**
 * The only place that talks to real relays. Reads are short REQ subscriptions (see ./query) that
 * close once the relays have answered or after a timeout. Publishing is refused unless this build can order (../ordering), and
 * even then is only reachable from the order/share dispatcher. Tests inject fakes and never import the pool.
 */
import type { NostrEvent, VerifiedEvent } from 'nostr-tools/core';
import { SimplePool } from 'nostr-tools/pool';
import { verifyEvent } from 'nostr-tools/pure';
import { ORDERING, OrderingOffError } from '../ordering';
import { makeQuery, sizeOf } from './query';
import { checkedOnce } from './verify';

export type { Query } from './query';
export type Publish = (relays: string[], event: VerifiedEvent | NostrEvent) => Promise<{ ok: number; failed: number }>;

let pool: SimplePool | undefined;
const getPool = (): SimplePool => {
  if (!pool) {
    pool = new SimplePool();
    // An absurdly big event is dropped before the slow part, checking its signature.
    pool.verifyEvent = checkedOnce((ev) => sizeOf(ev) !== Infinity && verifyEvent(ev)) as typeof verifyEvent;
  }
  return pool;
};

export const queryRelays = makeQuery((url, connectionTimeout) => getPool().ensureRelay(url, { connectionTimeout }));

/** Start connecting before the first question, so the answer comes sooner. */
export function warmUp(relays: string[]): void {
  for (const url of relays) getPool().ensureRelay(url, { connectionTimeout: 10_000 }).catch(() => { /* the query will say */ });
}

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
