/**
 * How order messages travel: the one place that writes them to a relay, and that reads the
 * buyer's own inbox. It is separate from the shared browsing pool (./relays) on purpose:
 *
 *  - Every call opens its own connections and closes them after, except for the buyer's own inbox
 *    (`ownInbox`). That may need a login (NIP-42), which the phone has to approve, so its
 *    connections can stay open between reads. Nothing else ever goes over them: a shop's inbox on
 *    the same relay must not be written to over a logged-in connection, or the relay would know
 *    who the order came from.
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
   * Ask every relay at once. Once more than half have answered, the rest get a moment longer;
   * those in `must` get all the time there is.
   */
  ask(relays: string[], filters: Filter[], must?: readonly string[]): Promise<Answers>;
  /** To read the inbox of one buyer, for as long as they are signed in. */
  ownInbox(): OwnInbox;
  /** Give one gift wrap to every relay. */
  put(relays: string[], wrap: NostrEvent): Promise<Delivery>;
}

export interface OwnInbox {
  /**
   * Everything, page by page, as relays cap what one answer holds. Each relay is logged in to once,
   * for as long as its connection lasts. Without `login` nobody is asked to log in: what can't be
   * read over the connections there are isn't, and `loginNeeded` says so.
   */
  read(relays: string[], filters: Filter[], login: SignLogin | null): Promise<Answers & { loginNeeded: boolean }>;
  /** Not needed for now: closes the connections, once nothing is being read. The next read opens new ones. */
  rest(): void;
  /** For good, and at once: somebody signed out. */
  close(): void;
}

/** Enough relays answered to believe that something isn't there. */
export const believable = (a: Answers): boolean => a.answered.length * 2 >= a.asked && a.answered.length > 0;

export interface MailboxOptions {
  ordering?: boolean;
  webSocket?: typeof WebSocket;
  waitMs?: number;
  graceMs?: number;
  maxEvents?: number;
  smallestPage?: number;
}

/** No real relay sends fewer than this many at a time. */
const SMALLEST_PAGE = 20;
/** Per question and relay. An inbox is anybody's to write to, so reading one has to end somewhere. */
export const MAX_EVENTS = 4000, MAX_PAGES = 40, MAX_CHARS = 16_000_000;
const LOGIN_FIRST = /^(auth-required|restricted)/;
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export function makeMailbox({ ordering = ORDERING, webSocket, waitMs = 10_000, graceMs = 2500, maxEvents = MAX_EVENTS, smallestPage = SMALLEST_PAGE }: MailboxOptions = {}): Mailbox {
  async function connect(url: string): Promise<Relay> {
    const relay = new Relay(url, { verifyEvent, websocketImplementation: webSocket ?? WebSocket });
    relay.onnotice = () => {}; // never log what a relay says
    relay.publishTimeout = waitMs;
    await relay.connect({ timeout: waitMs });
    return relay;
  }
  async function withRelay<T>(url: string, use: (relay: Relay) => Promise<T>): Promise<T> {
    const relay = await connect(url);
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
    let chars = 0, until = Infinity, biggest = smallestPage, skipped = false;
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
      if (!all || !got) return { ...r, cut: skipped };
      // A whole page of nothing but that one second: it may hold more than a page does, and those are stepped over.
      if (oldest === until && got >= biggest) skipped = true;
      biggest = Math.max(biggest, got);
      // The same second again, as a page may have ended in the middle of it; then before it.
      until = news && oldest < until ? oldest : oldest - 1;
    }
    return { done: true, reason: '', cut: true };
  }

  /** Ask every relay at once with `one`, which throws if it got no complete answer. */
  async function gather(relays: string[], must: readonly string[], one: (url: string, found: Map<string, NostrEvent>) => Promise<{ cut: boolean }>): Promise<Answers> {
    const found = new Map<string, NostrEvent>();
    const out: Answers = { events: [], asked: relays.length, answered: [], failed: [], cut: false };
    const open = new Set(relays);
    let over = false, enough = () => {};
    const grace = new Promise<void>((resolve) => { enough = () => setTimeout(resolve, graceMs); });
    const all = Promise.all(relays.map((url) => one(url, found).then((r) => {
      if (over) return;
      out.answered.push(url);
      if (r.cut) out.cut = true;
    }, (e) => { if (!over) out.failed.push({ url, reason: reasonOf(e) }); }).then(() => {
      open.delete(url);
      if (out.answered.length * 2 > relays.length && !must.some((u) => open.has(u))) enough();
    })));
    await Promise.race([all, grace]);
    over = true;
    out.events = [...found.values()];
    return out;
  }

  return {
    ask: (relays, filters, must = []) => gather(relays, must, (url, found) => withRelay(url, async (relay) => {
      const r = await read(relay, filters, found, false);
      if (!r.done) throw new Error(r.reason);
      return r;
    })),

    ownInbox() {
      /** The relays that have answered before: the connection, if it is still there, and whether that took a login. */
      const lines = new Map<string, { relay: Relay | null; loggedIn: boolean }>();
      const open = new Set<Relay>();
      let reading = 0, resting = true, closed = false;
      const hangUp = (relay: Relay) => { open.delete(relay); relay.close(); };
      const tidy = () => {
        if (!closed && (reading || !resting)) return;
        for (const relay of [...open]) hangUp(relay);
        for (const line of lines.values()) line.relay = null;
      };
      return {
        async read(relays, filters, login) {
          let loginNeeded = false;
          reading++;
          resting = false;
          try {
            // Your own inbox is worth the wait: an answer may be on the slowest relay only.
            const answers = await gather(relays, relays, async (url, found) => {
              const before = lines.get(url);
              if (before?.relay) {
                const r = before.relay.connected ? await read(before.relay, filters, found, true) : null;
                if (r?.done) return r;
                hangUp(before.relay);
                before.relay = null;
              }
              try {
                // Not even tried: without the login, some relays just say that there is nothing.
                if (!login && before?.loggedIn) throw new Error('auth-required: the connection that was logged in is gone');
                const relay = await connect(url);
                open.add(relay);
                try {
                  let r = await read(relay, filters, found, true), loggedIn = false;
                  if (!r.done && login && !closed && LOGIN_FIRST.test(r.reason)) {
                    await relay.auth(login);
                    loggedIn = true;
                    r = await read(relay, filters, found, true);
                  }
                  if (!r.done) throw new Error(r.reason);
                  lines.set(url, { relay, loggedIn });
                  return r;
                } catch (e) { hangUp(relay); throw e; }
              } catch (e) {
                if (!login && before && LOGIN_FIRST.test(reasonOf(e))) loginNeeded = true;
                throw e;
              }
            });
            return { ...answers, loginNeeded };
          } finally { reading--; tidy(); }
        },
        rest() { resting = true; tidy(); },
        close() { closed = true; tidy(); },
      };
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
