/** The shop's side of the Gamma spec, as its software would do it: only ever needed by tests. */
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { createRumor, giftWrap, openSeal, openWrap, type Rumor } from '../../src/lib/nostr/giftwrap';
import { MERCHANT, MERCHANT_SK, fakeSigner } from './fakes';

const shop = fakeSigner(MERCHANT_SK);

type Extra = { order: string; to: string; at: number; content?: string };
const message = (type: string, subject: string, m: Extra, tags: string[][]): EventTemplate =>
  ({ kind: 16, created_at: m.at, content: m.content ?? '', tags: [['p', m.to], ['subject', subject], ['type', type], ['order', m.order], ...tags] });

export const paymentRequest = (m: Extra & { sats: number; pay?: string[][]; expiration?: number }): EventTemplate =>
  message('2', 'order-payment', m, [['amount', String(m.sats)], ...(m.pay ?? []), ...(m.expiration ? [['expiration', String(m.expiration)]] : [])]);
export const statusUpdate = (m: Extra & { status: string }): EventTemplate => message('3', 'order-info', m, [['status', m.status]]);
export const shippingUpdate = (m: Extra & { status: string; tracking?: string; carrier?: string; eta?: number }): EventTemplate =>
  message('4', 'shipping-info', m, [['status', m.status], ...(m.tracking ? [['tracking', m.tracking]] : []), ...(m.carrier ? [['carrier', m.carrier]] : []), ...(m.eta ? [['eta', String(m.eta)]] : [])]);
export const chat = (m: Extra): EventTemplate => ({ kind: 14, created_at: m.at, content: m.content ?? 'Hello', tags: [['p', m.to], ['subject', m.order]] });

/** Seal and wrap one message to somebody, as `from` (the shop unless a test forges one). */
export const wrapFrom = (t: EventTemplate, to: string, sk: Uint8Array = MERCHANT_SK, now = t.created_at): Promise<NostrEvent> => {
  const signer = fakeSigner(sk);
  return giftWrap(createRumor(t, signer.pubkey), to, signer, { now: () => now });
};

/** Open what arrived in the shop's inbox with the shop's own key: who sealed it, and what it says. */
export async function shopOpens(wrap: NostrEvent): Promise<{ from: string; rumor: Rumor }> {
  const seal = await openWrap(wrap, shop);
  return { from: seal.pubkey, rumor: await openSeal(seal, shop) };
}
export { MERCHANT };
