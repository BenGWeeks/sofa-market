/**
 * The only place that talks to real relays. Reads are short REQ subscriptions (see ./query) that
 * close once the relays have answered or after a timeout. Publishing is refused unless this build can order (../ordering), and
 * even then is only reachable from the order/share dispatcher. Tests inject fakes and never import the pool.
 */
import type { NostrEvent, VerifiedEvent } from 'nostr-tools/core';
import { SimplePool } from 'nostr-tools/pool';
import { verifyEvent } from 'nostr-tools/pure';
import { ORDERING, OrderingOffError } from '../ordering';
import { makeQuery, sizeOf, type RelayLike } from './query';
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

type Relay = Awaited<ReturnType<SimplePool['ensureRelay']>>;
type Frame = (chars: number) => boolean;
/** Per connection: the subscriptions that want their messages charged before they are read. */
const taps = new WeakMap<Relay, Map<string, Frame>>();
const tappedSockets = new WeakSet<object>();
/** The subscription a message is for, from its first few characters: ["EVENT"|"EOSE"|"CLOSED", "<id>", … */
const FOR_SUB = /^\s*\[\s*"(?:EVENT|EOSE|CLOSED)"\s*,\s*"([^"\\]{1,100})"/;

/**
 * True if the library may read this message. Only subscriptions that asked (`onframe`) are charged,
 * so every other question is read as before. A message that can't be told apart by its start is
 * charged to all of them, and dropped if it is bigger than any of them allows.
 */
function admit(relay: Relay, data: unknown): boolean {
  const subs = taps.get(relay);
  if (!subs?.size || typeof data !== 'string') return true;
  const id = FOR_SUB.exec(data.slice(0, 160))?.[1];
  if (id !== undefined) { const charge = subs.get(id); return charge ? charge(data.length) : true; }
  let ok = true;
  for (const charge of [...subs.values()]) if (!charge(data.length)) ok = false;
  return ok;
}

/**
 * A relay connection whose messages pass `admit` first. The library reads every message as soon as
 * it comes, so this sits on the socket itself (nostr-tools 2.26 keeps it in `ws`, set on connecting).
 */
function tapped(relay: Relay): RelayLike {
  const ws = (relay as unknown as { ws?: { onmessage: ((ev: MessageEvent) => void) | null } }).ws;
  if (ws && !tappedSockets.has(ws)) {
    tappedSockets.add(ws);
    const read = ws.onmessage;
    ws.onmessage = (ev) => { if (admit(relay, ev.data)) read?.call(ws, ev); };
  }
  return {
    subscribe(filters, { onframe, ...on }) {
      const sub = relay.subscribe(filters, on);
      if (!onframe) return sub;
      const subs = taps.get(relay) ?? new Map<string, Frame>();
      taps.set(relay, subs);
      subs.set(sub.id, onframe);
      return { close: () => { subs.delete(sub.id); sub.close(); } };
    },
  };
}

export const queryRelays = makeQuery(async (url, connectionTimeout) => tapped(await getPool().ensureRelay(url, { connectionTimeout })));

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
