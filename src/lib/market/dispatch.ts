/**
 * The gate everything goes through before it leaves the TV. Unless this is a build with ordering
 * switched on (../ordering), it refuses to do anything at all.
 *
 * It starts in DRY RUN every time the app starts: a new order is built and shown, but nothing is
 * signed (so the phone is never prompted) and nothing reaches a relay. Going LIVE needs an
 * explicit, confirmed action. Follow-ups (a receipt, a cancellation) belong to an order, so they
 * follow that order's own mode: a practice order never sends anything, and a real one can still
 * finish after a restart.
 *
 * Two things can leave, by two separate ways:
 *  - an order message, only ever as a kind 1059 gift wrap (`wrap`, then `deliver`);
 *  - a product the user chose to share, as a public kind 1 note (`shareNote`).
 */
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { assertGiftWrap, createRumor, giftWrap, SafetyError, signAs, type WrapDeps } from '../nostr/giftwrap';
import type { Delivery, Mailbox } from '../nostr/mailbox';
import type { Publish } from '../nostr/relays';
import type { RemoteSigner } from '../nostr/signer';
import { ORDERING, OrderingOffError } from '../ordering';
import { KIND } from './model';

export { SafetyError };
export type Mode = 'dry-run' | 'live';

/** The only kinds an order message can have inside its wrap. */
const ORDER_KINDS: ReadonlySet<number> = new Set([KIND.DM_CHAT, KIND.ORDER, KIND.RECEIPT]);

export interface Parties { buyer: string; shop: string }

export class Dispatcher {
  mode: Mode = 'dry-run';

  constructor(private readonly ordering: boolean = ORDERING, private readonly wrapDeps: WrapDeps = {}) {}

  /** Switch to LIVE. `confirmed` must come from the user answering a confirmation dialog. */
  goLive(confirmed: boolean): boolean {
    if (this.ordering && confirmed === true) this.mode = 'live';
    return this.mode === 'live';
  }

  goDryRun(): void {
    this.mode = 'dry-run';
  }

  private assertReal(mode: Mode): void {
    if (!this.ordering) throw new OrderingOffError();
    if (mode !== 'live') throw new SafetyError('This is a practice order: nothing is sent for it.');
  }

  /**
   * Seal and wrap one order message twice: for the shop, and for the buyer's own inbox (NIP-17:
   * "to each receiver and the sender individually"). Asks the phone; sends nothing.
   */
  async wrap(template: EventTemplate, parties: Parties, signer: RemoteSigner, mode: Mode): Promise<{ shop: NostrEvent; me: NostrEvent }> {
    return { shop: await this.wrapFor('shop', template, parties, signer, mode), me: await this.wrapFor('me', template, parties, signer, mode) };
  }

  /** The same message for one of the two (the same template makes the same rumor): each can be saved as soon as it is signed. */
  async wrapFor(to: 'shop' | 'me', template: EventTemplate, parties: Parties, signer: RemoteSigner, mode: Mode): Promise<NostrEvent> {
    this.assertReal(mode);
    if (!ORDER_KINDS.has(template.kind)) throw new SafetyError(`Kind ${template.kind} is not an order message.`);
    if (parties.buyer === parties.shop) throw new SafetyError('This is your own shop.');
    return giftWrap(createRumor(template, parties.buyer), to === 'shop' ? parties.shop : parties.buyer, signer, this.wrapDeps);
  }

  /** Put one wrap in its recipient's inbox relays. Anything but a kind 1059 wrap is refused. `ready`: see `Mailbox.put`. */
  async deliver(wrap: NostrEvent, to: { recipient: string; buyer: string; relays: string[] }, mailbox: Mailbox, mode: Mode, ready?: () => boolean): Promise<Delivery> {
    this.assertReal(mode);
    assertGiftWrap(wrap, to);
    return mailbox.put(to.relays, wrap, ready);
  }

  /** "Share": a public note about a product. Nothing about an order can go this way. */
  async shareNote(template: EventTemplate, signer: RemoteSigner | null, publish: Publish, relays: string[], pubkey = ''): Promise<{ mode: Mode; ok: number }> {
    if (!this.ordering) throw new OrderingOffError();
    if (template.kind !== KIND.NOTE) throw new SafetyError('Only a kind 1 note can be shared.');
    if (this.mode !== 'live') return { mode: 'dry-run', ok: 0 };
    if (!signer || !pubkey) throw new Error('Sign in with your phone first.');
    // Published only as the very note asked for, signed by the signed-in account.
    const { ok } = await publish(relays, await signAs(signer, template, pubkey));
    if (!ok) throw new Error('No relay accepted it.');
    return { mode: 'live', ok };
  }
}
