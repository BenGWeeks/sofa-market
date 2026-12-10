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
  /** `unclear`: it was sent there, and no clear no came back (no answer in time, a cut line): the relay may have it. */
  refused: { url: string; reason: string; unclear?: true }[];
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
  /**
   * Give one gift wrap to every relay. `ready` is asked once a relay is connected, right before each
   * try (a login and a retry too): no, and it isn't sent there.
   */
  put(relays: string[], wrap: NostrEvent, ready?: () => boolean): Promise<Delivery>;
}

export interface OwnInbox {
  /**
   * Everything, page by page, as relays cap what one answer holds. Each relay is logged in to once,
   * for as long as its connection lasts.
   */
  read(relays: string[], filters: Filter[], login: SignLogin): Promise<Answers>;
  /**
   * Listen on every relay for what comes in until `close`. Over connections of their own, kept for
   * the next listener: some relays allow one subscription per connection, and the reading needs its own.
   */
  listen(relays: string[], filters: Filter[], login: SignLogin): Promise<Ear>;
  /** Not needed for now: closes the connections, once nothing is being read. The next read opens new ones. */
  rest(): void;
  /** For good, and at once: somebody signed out. */
  close(): void;
}

export interface Ear {
  /** The ids of what the relays sent since they started listening. */
  heard(): string[];
  /** A relay didn't start listening, or stopped: something may have come in unheard. */
  broken(): boolean;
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
}

/** Per question and relay. An inbox is anybody's to write to, so reading one has to end somewhere. */
export const MAX_EVENTS = 4000, MAX_PAGES = 40, MAX_CHARS = 16_000_000;
const LOGIN_FIRST = /^(auth-required|restricted)/;
/** A relay's own clear no (NIP-01 "OK" false, by its machine-readable prefix): it didn't keep the event. */
const SAID_NO = /^(blocked|invalid|pow|rate-limited|restricted|error|mute|auth-required):/;
/** "Log in first", in the same exact form. */
const AUTH_FIRST = /^auth-required:/;
/** It already has this very event (NIP-01 "duplicate:"), so an earlier try did arrive. Not "duplicate content…". */
const ALREADY = /^duplicate:/;
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export function makeMailbox({ ordering = ORDERING, webSocket, waitMs = 10_000, graceMs = 2500, maxEvents = MAX_EVENTS }: MailboxOptions = {}): Mailbox {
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
    let chars = 0, until = Infinity, biggest = 0, skipped = false;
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
      // A page of nothing but that one second, as big as any page this relay gave: it may hold more than a page
      // does, and those would be stepped over. A relay's page size isn't known, so this counts as not read to the end.
      if (oldest === until && got >= Math.max(biggest, 2)) skipped = true;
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
      const lines = new Map<string, { relay: Relay | null }>(), ears = new Map<string, { relay: Relay | null }>();
      const open = new Set<Relay>();
      let reading = 0, listening = 0, resting = true, closed = false;
      const hangUp = (relay: Relay) => { open.delete(relay); relay.close(); };
      const tidy = () => {
        if (!closed && (reading || listening || !resting)) return;
        for (const relay of [...open]) hangUp(relay);
        for (const line of [...lines.values(), ...ears.values()]) line.relay = null;
      };
      return {
        async read(relays, filters, login) {
          reading++;
          resting = false;
          try {
            // Your own inbox is worth the wait: an answer may be on the slowest relay only.
            return await gather(relays, relays, async (url, found) => {
              const before = lines.get(url);
              if (before?.relay) {
                const r = before.relay.connected ? await read(before.relay, filters, found, true) : null;
                if (r?.done) return r;
                hangUp(before.relay);
                before.relay = null;
              }
              const relay = await connect(url);
              open.add(relay);
              try {
                let r = await read(relay, filters, found, true);
                if (!r.done && !closed && LOGIN_FIRST.test(r.reason)) {
                  await relay.auth(login);
                  r = await read(relay, filters, found, true);
                }
                if (!r.done) throw new Error(r.reason);
                lines.set(url, { relay });
                return r;
              } catch (e) { hangUp(relay); throw e; }
            });
          } finally { reading--; tidy(); }
        },
        async listen(relays, filters, login) {
          const heard = new Set<string>(), subs: { close(): void }[] = [];
          let broken = false, over = false;
          listening++;
          resting = false;
          const one = async (url: string) => {
            let relay = ears.get(url)?.relay;
            if (!relay?.connected) {
              relay = await connect(url);
              open.add(relay);
              ears.set(url, { relay });
            }
            for (let again = true; ; again = false) {
              const r = await new Promise<{ done: boolean; reason: string }>((resolve) => {
                let started = false;
                const timer = setTimeout(() => resolve({ done: false, reason: 'no answer in time' }), waitMs);
                subs.push(relay.subscribe(filters, {
                  // What a relay holds already is for the reading: only what comes after that counts here.
                  onevent: (e) => { if (started) heard.add(e.id); },
                  oneose: () => { started = true; clearTimeout(timer); resolve({ done: true, reason: '' }); },
                  // Stopped after it had started: from then on nothing more is heard.
                  onclose: (reason) => { clearTimeout(timer); if (started && !over) broken = true; resolve({ done: false, reason }); },
                  eoseTimeout: waitMs + 60_000,
                }));
              });
              if (r.done) return;
              if (!again || closed || !LOGIN_FIRST.test(r.reason)) throw new Error(r.reason);
              await relay.auth(login);
            }
          };
          const started = await Promise.allSettled(relays.map(one));
          if (started.some((s) => s.status === 'rejected')) broken = true;
          return {
            heard: () => [...heard],
            broken: () => broken,
            close() {
              if (over) return;
              over = true;
              for (const s of subs) s.close();
              listening--;
              tidy();
            },
          };
        },
        rest() { resting = true; tidy(); },
        close() { closed = true; tidy(); },
      };
    },

    async put(relays, wrap, ready = () => true) {
      if (!ordering) throw new OrderingOffError();
      if (wrap.kind !== GIFT_WRAP_KIND) throw new SafetyError('Only kind 1059 gift wraps are sent from here.');
      const out: Delivery = { accepted: [], refused: [] };
      await Promise.all(relays.map((url) => {
        // Once any try here went without a clear answer, the relay may have it, whatever comes after.
        let unclear = false;
        return withRelay(url, async (relay) => {
          const give = async () => {
            if (!ready()) throw new Error('stopped: not to be sent any more');
            try {
              await relay.publish(wrap);
            } catch (e) {
              if (ALREADY.test(reasonOf(e))) return;
              if (!SAID_NO.test(reasonOf(e))) unclear = true;
              throw e;
            }
          };
          try {
            await give();
          } catch (e) {
            if (!AUTH_FIRST.test(reasonOf(e))) throw e;
            const key = generateSecretKey();
            await relay.auth(async (t) => finalizeEvent(t, key));
            await give();
          }
        }).then(() => { out.accepted.push(url); }, (e) => { out.refused.push({ url, reason: reasonOf(e), ...(unclear ? { unclear: true as const } : {}) }); });
      }));
      return out;
    },
  };
}
