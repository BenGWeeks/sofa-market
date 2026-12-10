/**
 * Reading the shops' answers: gift wraps in the buyer's own inbox relays, opened by the phone.
 *
 * An inbox holds every private message the buyer gets, and a wrap doesn't say who sent it. So
 * only the outer layer is opened at first. It names the sender; unless that is a shop the buyer
 * has an order with, the message itself is never opened, and it isn't asked about again.
 *
 * One reader belongs to one buyer. Nothing in it is ever shown to, or used for, anybody else.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { expiryOf, GIFT_WRAP_KIND, openSeal, openWrap, UnwrapError } from '../nostr/giftwrap';
import { MAX_EVENTS, type Ear, type Mailbox, type OwnInbox } from '../nostr/mailbox';
import { isSignerTimeout, type RemoteSigner } from '../nostr/signer';
import { fromShop, parseMessage, type OrderMessage } from './gamma';

/** Wrap times are randomised up to two days into the past (NIP-17), plus some slack. */
export const WRAP_BACKDATE_S = 2 * 24 * 3600 + 3600;
/** Phone requests per check are capped; the rest is read next time. */
export const MAX_OPENED = 60;
/** More than one reading of an inbox can hold, or the oldest would be asked about for ever. */
const MAX_REMEMBERED = 2 * MAX_EVENTS;
/** Messages kept per shop: one talkative shop can't crowd out another, or fill the memory. */
export const MAX_PER_SHOP = 200;

/** Ids of wraps that are none of our business: ids only, so nothing about them is kept. */
export interface SkipStore { load(buyer: string): unknown; save(buyer: string, ids: string[]): void }
export const localSkipStore = (key = 'sofa-market:inbox-skip'): SkipStore => ({
  load: (buyer) => { try { return JSON.parse(localStorage.getItem(`${key}:${buyer}`) ?? '[]'); } catch { return []; } },
  save: (buyer, ids) => { try { localStorage.setItem(`${key}:${buyer}`, JSON.stringify(ids)); } catch { /* only costs time */ } },
});

export interface ReadResult {
  /** The buyer's inbox relays that didn't answer completely: only they may know of a cancellation. */
  missing: string[];
  /** The phone stopped answering part-way, or said no. */
  phoneSilent: boolean;
  phoneRefused: boolean;
  /** Wraps left for next time. */
  left: number;
  /** The inbox holds more than this TV will read. */
  cut: boolean;
}

/** Forget the oldest entries of a Set or Map beyond `max` (both keep the order things went in). */
const trim = (c: { size: number; keys(): IterableIterator<string>; delete(k: string): boolean }, max: number): void => {
  for (const k of c.keys()) { if (c.size <= max) break; c.delete(k); }
};

export class ReplyReader {
  /**
   * What each opened wrap said, or null if it said nothing usable (damaged, forged, not about
   * orders). In memory only: the shop's words are never written to storage.
   */
  private opened = new Map<string, OrderMessage | null>();
  private skip: Set<string>;
  /** Wraps the phone wouldn't open. Never taken for read: one of them may be the shop's. */
  private refused = new Set<string>();
  /** When each wrap was opened. */
  private seen = new Map<string, number>();

  readonly inbox: OwnInbox;

  constructor(mailbox: Mailbox, readonly buyer: string, private readonly store?: SkipStore) {
    this.inbox = mailbox.ownInbox();
    const ids = store?.load(buyer);
    this.skip = new Set(Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string').slice(-MAX_REMEMBERED) : []);
  }

  private wraps(o: { relays: string[]; signer: RemoteSigner; since: number }) {
    return this.inbox.read(o.relays, [{ kinds: [GIFT_WRAP_KIND], '#p': [this.buyer], since: Math.floor(o.since - WRAP_BACKDATE_S), limit: 500 }], (t) => o.signer.signEvent(t));
  }
  private isNew = (w: NostrEvent) => w.kind === GIFT_WRAP_KIND && w.tags.some((t) => t[0] === 'p' && t[1] === this.buyer) && !this.opened.has(w.id) && !this.skip.has(w.id);

  /**
   * `shops`: the shops the buyer has orders with. `since`: when the oldest of those was placed.
   * `clock`: now, asked as each message has been opened. `stop`: open nothing more.
   */
  async read(o: { relays: string[]; signer: RemoteSigner; shops: ReadonlySet<string>; since: number; clock: () => number; stop?: () => boolean }): Promise<ReadResult> {
    const answers = await this.wraps(o);
    // What was refused before goes last, so it can't keep the rest from being read.
    const waiting = answers.events.filter(this.isNew).sort((a, b) => Number(this.refused.has(a.id)) - Number(this.refused.has(b.id)) || b.created_at - a.created_at);
    let phoneSilent = false, phoneRefused = false, done = 0;
    for (const wrap of waiting.slice(0, MAX_OPENED)) {
      if (o.stop?.()) break;
      try {
        const seal = await openWrap(wrap, o.signer, o.clock());
        if (!o.shops.has(seal.pubkey)) this.skip.add(wrap.id);
        else {
          const message = parseMessage(await openSeal(seal, o.signer));
          // The envelope's own expiry counts for as long as we remember what was in it.
          const until = Math.min(expiryOf(wrap) ?? Infinity, message?.expiresAt ?? Infinity);
          this.opened.set(wrap.id, message?.to === this.buyer ? { ...message, expiresAt: Number.isFinite(until) ? until : null } : null);
          // Whether it had run out is judged now that it is open, not when the reading began.
          this.seen.set(wrap.id, o.clock());
        }
        this.refused.delete(wrap.id);
        done++;
      } catch (e) {
        // A silent phone says nothing about the message, and nor does one that says no.
        if (isSignerTimeout(e)) { phoneSilent = true; break; }
        if (e instanceof UnwrapError) { this.opened.set(wrap.id, null); done++; continue; }
        this.refused.add(wrap.id);
        phoneRefused = true;
      }
    }
    trim(this.skip, MAX_REMEMBERED);
    this.store?.save(this.buyer, [...this.skip]);
    return { missing: o.relays.filter((u) => !answers.answered.includes(u)), phoneSilent, phoneRefused, left: waiting.length - done, cut: answers.cut };
  }

  /** Listen for what comes in from now on. Only the relays are asked: the phone opens nothing for this. */
  listen(o: { relays: string[]; signer: RemoteSigner }): Promise<Ear> {
    return this.inbox.listen(o.relays, [{ kinds: [GIFT_WRAP_KIND], '#p': [this.buyer], limit: 0 }], (t) => o.signer.signEvent(t));
  }
  /** Which of these wraps haven't been opened. */
  unopened(ids: string[]): string[] { return ids.filter((id) => !this.opened.has(id) && !this.skip.has(id)); }

  /** Make room, once what was read has been noted down on the orders. Nothing about those in `unnoted` is dropped. */
  tidy(unnoted: ReadonlySet<string>): void {
    const count = new Map<string, number>();
    for (const [id, m] of [...this.opened].sort(([, a], [, b]) => (b?.at ?? 0) - (a?.at ?? 0))) {
      if (!m) continue;
      const n = (count.get(m.from) ?? 0) + 1;
      count.set(m.from, n);
      if (n > MAX_PER_SHOP && !unnoted.has(m.orderId)) this.opened.set(id, null); // its id stays, so it isn't opened again
    }
    trim(this.opened, MAX_REMEMBERED);
    trim(this.refused, MAX_REMEMBERED);
    for (const id of this.seen.keys()) if (!this.opened.get(id)) this.seen.delete(id);
  }

  /** What the shop has said about one order, oldest first, each message once however many copies arrived. */
  about(order: { orderId: string; merchant: string; buyer: string; createdAt: number }, now: number): OrderMessage[] {
    // What was still good when it was read counts for good: a cancellation stays one, and a newer
    // payment request still says that the one before it is over. One that had run out by then never counts.
    const byId = new Map<string, OrderMessage>();
    for (const [wrap, m] of this.opened) if (m && (fromShop(m, order, now) || fromShop(m, order, this.seen.get(wrap) ?? now))) byId.set(m.id, m);
    return [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }
}
