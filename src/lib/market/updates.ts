/**
 * Reading the shops' answers: gift wraps in the buyer's own inbox relays, opened by the phone.
 *
 * An inbox holds every private message the buyer gets, and a wrap doesn't say who sent it. So
 * only the outer layer is opened at first. It names the sender; unless that is a shop the buyer
 * has an order with, the message itself is never opened, and it isn't asked about again.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { GIFT_WRAP_KIND, openSeal, openWrap } from '../nostr/giftwrap';
import { believable, type Mailbox } from '../nostr/mailbox';
import { isSignerTimeout, type RemoteSigner } from '../nostr/signer';
import { parseMessage, type OrderMessage } from './gamma';

/** Wrap times are randomised up to two days into the past (NIP-17), plus some slack. */
export const WRAP_BACKDATE_S = 2 * 24 * 3600 + 3600;
/** Phone requests per check are capped; the rest is read next time. */
export const MAX_OPENED = 60;
const MAX_REMEMBERED = 3000;

/** Ids of wraps that are none of our business: ids only, so nothing about them is kept. */
export interface SkipStore { load(): unknown; save(ids: string[]): void }
export const localSkipStore = (key = 'sofa-market:inbox-skip'): SkipStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } },
  save: (ids) => { try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* only costs time */ } },
});

export interface ReadResult {
  messages: OrderMessage[];
  /** Too few of the buyer's inbox relays answered to know whether there is anything new. */
  unreachable: boolean;
  /** The phone stopped answering part-way. */
  phoneSilent: boolean;
  /** Wraps left for next time. */
  left: number;
}

export class ReplyReader {
  /** Opened messages, in memory only: the shop's words are never written to storage. */
  private opened = new Map<string, OrderMessage>();
  private skip: Set<string>;
  /** Damaged or forged ones, for this session. */
  private bad = new Set<string>();

  constructor(private readonly mailbox: Mailbox, private readonly store?: SkipStore) {
    const ids = store?.load();
    this.skip = new Set(Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : []);
  }

  /** `shops`: the shops the buyer has orders with. `since`: when the oldest of those was placed. */
  async read(o: { relays: string[]; buyer: string; signer: RemoteSigner; shops: ReadonlySet<string>; since: number; now: number }): Promise<ReadResult> {
    const answers = await this.mailbox.ask(
      o.relays,
      [{ kinds: [GIFT_WRAP_KIND], '#p': [o.buyer], since: Math.floor(o.since - WRAP_BACKDATE_S), limit: 1000 }],
      (t) => o.signer.signEvent(t),
    );
    const isNew = (w: NostrEvent) => w.kind === GIFT_WRAP_KIND && w.tags.some((t) => t[0] === 'p' && t[1] === o.buyer) && !this.opened.has(w.id) && !this.skip.has(w.id) && !this.bad.has(w.id);
    const waiting = answers.events.filter(isNew).sort((a, b) => b.created_at - a.created_at);
    let phoneSilent = false, done = 0;
    for (const wrap of waiting.slice(0, MAX_OPENED)) {
      try {
        const seal = await openWrap(wrap, o.signer, o.now);
        if (!o.shops.has(seal.pubkey)) { this.skip.add(wrap.id); done++; continue; }
        const message = parseMessage(await openSeal(seal, o.signer));
        if (message && message.to === o.buyer) this.opened.set(wrap.id, message); else this.bad.add(wrap.id);
      } catch (e) {
        // A silent phone says nothing about the message. Anything else: damaged, forged or refused.
        if (isSignerTimeout(e)) { phoneSilent = true; break; }
        this.bad.add(wrap.id);
      }
      done++;
    }
    this.store?.save([...this.skip].slice(-MAX_REMEMBERED));
    return { messages: this.messages(), unreachable: !believable(answers), phoneSilent, left: waiting.length - done };
  }

  /** Everything opened this session, oldest first, each message once however many copies arrived. */
  messages(): OrderMessage[] {
    const byId = new Map([...this.opened.values()].map((m) => [m.id, m]));
    return [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  /** The shop's side of one order's conversation (with any message of the shop's that names no order). */
  about(order: { orderId: string; merchant: string; createdAt: number }): OrderMessage[] {
    return this.messages().filter((m) => m.from === order.merchant && (m.orderId === order.orderId || (m.type === 'message' && !m.orderId && m.at >= order.createdAt)));
  }
}
