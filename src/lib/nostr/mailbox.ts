/**
 * How order messages travel: the one place that writes them to a relay, and that reads the
 * buyer's own inbox. It is separate from the shared browsing pool (./relays) on purpose:
 *
 *  - Every call opens its own connections and closes them after. The buyer may have to log in
 *    (NIP-42) to read their own inbox; a shop's inbox on the same relay must not be written to
 *    over that logged-in connection, or the relay would know who the order came from.
 *  - If a shop's inbox relay wants a login before it takes a message, we log in with a throwaway
 *    key. NIP-59 suggests (SHOULD) the user's real key; that would tell the relay who is ordering.
 *    The price: a relay that takes messages from its own members only won't take the order.
 *  - It says which relays answered, so "there is none" is never confused with "nobody answered".
 *
 * Writing is refused unless this build can order, and for anything but a kind 1059 gift wrap.
 */
import type { EventTemplate, NostrEvent, VerifiedEvent } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { AbstractRelay as Relay } from 'nostr-tools/abstract-relay';
import { finalizeEvent, generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import { ORDERING, OrderingOffError } from '../ordering';
import { GIFT_WRAP_KIND, SafetyError } from './giftwrap';

export interface Answers {
  events: NostrEvent[];
  asked: number;
  /** Relays that gave a complete answer, even an empty one. */
  answered: string[];
  failed: { url: string; reason: string }[];
  /** A relay had more than this TV is willing to read, so there may be older ones. */
  cut: boolean;
}
export interface Delivery {
  accepted: string[];
  refused: { url: string; reason: string }[];
}
export type SignLogin = (template: EventTemplate) => Promise<VerifiedEvent>;

export interface Mailbox {
  /**
   * Ask every relay at once. Once more than half have answered, the rest get a moment longer.
   * With `login` (your own inbox) everything is read, page by page: relays cap what one answer holds.
   */
  ask(relays: string[], filters: Filter[], login?: SignLogin): Promise<Answers>;
  /** Give one gift wrap to every relay. */
  put(relays: string[], wrap: NostrEvent): Promise<Delivery>;
}

/** Enough relays answered to believe that something isn't there. */
export const believable = (a: Answers): boolean => a.answered.length * 2 >= a.asked && a.answered.length > 0;

export interface MailboxOptions {
  ordering?: boolean;
  webSocket?: typeof WebSocket;
  waitMs?: number;
  graceMs?: number;
  maxEvents?: number;
}

/** Per question and relay. An inbox is anybody's to write to, so reading one has to end somewhere. */
export const MAX_EVENTS = 4000, MAX_PAGES = 40, MAX_CHARS = 16_000_000;
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export function makeMailbox({ ordering = ORDERING, webSocket, waitMs = 10_000, graceMs = 2500, maxEvents = MAX_EVENTS }: MailboxOptions = {}): Mailbox {
  async function withRelay<T>(url: string, use: (relay: Relay) => Promise<T>): Promise<T> {
    const relay = new Relay(url, { verifyEvent, websocketImplementation: webSocket ?? WebSocket });
    relay.onnotice = () => {}; // never log what a relay says
    relay.publishTimeout = waitMs;
    await relay.connect({ timeout: waitMs });
    try { return await use(relay); } finally { relay.close(); }
  }

  const collect = (relay: Relay, filters: Filter[], take: (ev: NostrEvent) => void) =>
    new Promise<{ done: boolean; reason: string }>((resolve) => {
      const finish = (done: boolean, reason = '') => { clearTimeout(timer); resolve({ done, reason }); sub.close(); };
      const timer = setTimeout(() => finish(false, 'no answer in time'), waitMs);
      const sub = relay.subscribe(filters, {
        onevent: take,
        oneose: () => finish(true),
        onclose: (reason) => { clearTimeout(timer); resolve({ done: false, reason }); },
        // The library would otherwise call a silent relay "finished" after its own timeout.
        eoseTimeout: waitMs + 60_000,
      });
    });

  /** One relay's answer, newest first; `all` goes back page by page until there is nothing older. */
  async function read(relay: Relay, filters: Filter[], into: Map<string, NostrEvent>, all: boolean): Promise<{ done: boolean; reason: string; cut: boolean }> {
    const here = new Set<string>();
    let chars = 0, until = Infinity;
    for (let page = 0; page < MAX_PAGES; page++) {
      let oldest = Infinity, news = 0, got = 0;
      const r = await collect(relay, until === Infinity ? filters : filters.map((f) => ({ ...f, until })), (ev) => {
        got++;
        oldest = Math.min(oldest, ev.created_at);
        if (here.has(ev.id) || here.size >= maxEvents || chars >= MAX_CHARS) return;
        here.add(ev.id);
        chars += ev.content.length;
        news++;
        into.set(ev.id, ev);
      });
      if (!r.done) return { ...r, cut: false };
      if (here.size >= maxEvents || chars >= MAX_CHARS) return { ...r, cut: true };
      if (!all || !got) return { ...r, cut: false };
      // The same second again, as a page may have ended in the middle of it; then before it.
      until = news && oldest < until ? oldest : oldest - 1;
    }
    return { done: true, reason: '', cut: true };
  }

  return {
    async ask(relays, filters, login) {
      const found = new Map<string, NostrEvent>();
      const out: Answers = { events: [], asked: relays.length, answered: [], failed: [], cut: false };
      let over = false, enough = () => {};
      const grace = new Promise<void>((resolve) => { enough = () => setTimeout(resolve, graceMs); });
      const all = Promise.all(relays.map((url) => withRelay(url, async (relay) => {
        let r = await read(relay, filters, found, !!login);
        if (!r.done && login && /^(auth-required|restricted)/.test(r.reason)) {
          await relay.auth(login);
          r = await read(relay, filters, found, true);
        }
        if (!r.done) throw new Error(r.reason);
        if (r.cut && !over) out.cut = true;
      }).then(() => {
        if (over) return;
        out.answered.push(url);
        // Your own inbox (`login`) is worth the wait: an answer may be on the slowest relay only.
        if (!login && out.answered.length * 2 > relays.length) enough();
      }, (e) => { if (!over) out.failed.push({ url, reason: reasonOf(e) }); })));
      await Promise.race([all, grace]);
      over = true;
      out.events = [...found.values()];
      return out;
    },

    async put(relays, wrap) {
      if (!ordering) throw new OrderingOffError();
      if (wrap.kind !== GIFT_WRAP_KIND) throw new SafetyError('Only kind 1059 gift wraps are sent from here.');
      const out: Delivery = { accepted: [], refused: [] };
      await Promise.all(relays.map((url) => withRelay(url, async (relay) => {
        // "duplicate": it already has this very message, so an earlier try did arrive.
        const give = () => relay.publish(wrap).catch((e: unknown) => { if (!/^duplicate/.test(reasonOf(e))) throw e; });
        try {
          await give();
        } catch (e) {
          if (!/^auth-required/.test(reasonOf(e))) throw e;
          const key = generateSecretKey();
          await relay.auth(async (t) => finalizeEvent(t, key));
          await give();
        }
      }).then(() => { out.accepted.push(url); }, (e) => { out.refused.push({ url, reason: reasonOf(e) }); })));
      return out;
    },
  };
}
