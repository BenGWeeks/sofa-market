/**
 * How order messages travel: the one place that writes them to a relay, and that reads the
 * buyer's own inbox. It is separate from the shared browsing pool (./relays) on purpose:
 *
 *  - Every call opens its own connections and closes them after. The buyer may have to log in
 *    (NIP-42) to read their own inbox; a shop's inbox on the same relay must not be written to
 *    over that logged-in connection, or the relay would know who the order came from.
 *  - If a shop's inbox relay wants a login before it takes a message, we log in with a throwaway
 *    key. NIP-59 suggests the user's real key; that would tell the relay who is ordering.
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
}
export interface Delivery {
  accepted: string[];
  refused: { url: string; reason: string }[];
}
export type SignLogin = (template: EventTemplate) => Promise<VerifiedEvent>;

export interface Mailbox {
  /** Ask every relay at once. Once more than half have answered, the rest get a moment longer. */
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
}

const MAX_EVENTS = 2000;
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export function makeMailbox({ ordering = ORDERING, webSocket, waitMs = 10_000, graceMs = 2500 }: MailboxOptions = {}): Mailbox {
  async function withRelay<T>(url: string, use: (relay: Relay) => Promise<T>): Promise<T> {
    const relay = new Relay(url, { verifyEvent, websocketImplementation: webSocket ?? WebSocket });
    relay.onnotice = () => {}; // never log what a relay says
    relay.publishTimeout = waitMs;
    await relay.connect({ timeout: waitMs });
    try { return await use(relay); } finally { relay.close(); }
  }

  const collect = (relay: Relay, filters: Filter[], into: Map<string, NostrEvent>) =>
    new Promise<{ done: boolean; reason: string }>((resolve) => {
      const finish = (done: boolean, reason = '') => { clearTimeout(timer); resolve({ done, reason }); sub.close(); };
      const timer = setTimeout(() => finish(false, 'no answer in time'), waitMs);
      const sub = relay.subscribe(filters, {
        onevent: (ev) => { if (into.size < MAX_EVENTS) into.set(ev.id, ev); },
        oneose: () => finish(true),
        onclose: (reason) => { clearTimeout(timer); resolve({ done: false, reason }); },
        // The library would otherwise call a silent relay "finished" after its own timeout.
        eoseTimeout: waitMs + 60_000,
      });
    });

  return {
    async ask(relays, filters, login) {
      const found = new Map<string, NostrEvent>();
      const out: Answers = { events: [], asked: relays.length, answered: [], failed: [] };
      let over = false, enough = () => {};
      const grace = new Promise<void>((resolve) => { enough = () => setTimeout(resolve, graceMs); });
      const all = Promise.all(relays.map((url) => withRelay(url, async (relay) => {
        let r = await collect(relay, filters, found);
        if (!r.done && login && /^(auth-required|restricted)/.test(r.reason)) {
          await relay.auth(login);
          r = await collect(relay, filters, found);
        }
        if (!r.done) throw new Error(r.reason);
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
        try {
          await relay.publish(wrap);
        } catch (e) {
          const reason = reasonOf(e);
          if (/^duplicate/.test(reason)) return; // it already has this very message
          if (!/^auth-required/.test(reason)) throw e;
          const key = generateSecretKey();
          await relay.auth(async (t) => finalizeEvent(t, key));
          await relay.publish(wrap);
        }
      }).then(() => { out.accepted.push(url); }, (e) => { out.refused.push({ url, reason: reasonOf(e) }); })));
      return out;
    },
  };
}
