/**
 * NIP-59 gift wrap / NIP-17 private messages, done through a REMOTE signer. nostr-tools' own
 * nip59 helpers want the sender's private key; we never have it, so:
 *
 *   rumor  (unsigned, the actual order message, pubkey = the buyer)
 *   seal   kind 13: content = NIP-44(buyer -> recipient, rumor), SIGNED BY THE PHONE
 *   wrap   kind 1059: content = NIP-44(one-off key -> recipient, seal), p = recipient,
 *          signed by a throwaway key made here for this one wrap and then dropped.
 *
 * The phone does both the seal encryption and the seal signature, so the buyer's key never
 * leaves it. The one-off wrap key is not the user's and protects nothing but metadata.
 * Unwrapping is the reverse, with the phone decrypting both layers.
 */
import type { EventTemplate, NostrEvent, UnsignedEvent } from 'nostr-tools/core';
import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, generateSecretKey, getEventHash, verifyEvent } from 'nostr-tools/pure';
import type { RemoteSigner } from './signer';

export const SEAL_KIND = 13;
export const GIFT_WRAP_KIND = 1059;
const TWO_DAYS = 2 * 24 * 60 * 60;

export type Rumor = UnsignedEvent & { id: string };

export function createRumor(template: EventTemplate, senderPubkey: string): Rumor {
  const unsigned: UnsignedEvent = { ...template, pubkey: senderPubkey };
  return { ...unsigned, id: getEventHash(unsigned) };
}

/** NIP-59: seal and wrap timestamps are randomised into the past so they leak less. */
export const fuzzedTime = (nowSec: number, random: () => number = Math.random): number =>
  Math.floor(nowSec - random() * TWO_DAYS);

export interface WrapDeps {
  now?: () => number;
  random?: () => number;
  /** The one-off wrap key; tests pass a fixed one. */
  ephemeralKey?: () => Uint8Array;
}

/** Seal `rumor` for `recipient` (phone encrypts + signs), then wrap it with a one-off key. */
export async function giftWrap(rumor: Rumor, recipient: string, signer: RemoteSigner, deps: WrapDeps = {}): Promise<NostrEvent> {
  const now = deps.now?.() ?? Date.now() / 1000;
  const random = deps.random ?? Math.random;
  const sealContent = await signer.nip44Encrypt(recipient, JSON.stringify(rumor));
  const seal = await signer.signEvent({ kind: SEAL_KIND, content: sealContent, tags: [], created_at: fuzzedTime(now, random) });
  const sk = (deps.ephemeralKey ?? generateSecretKey)();
  const wrapContent = encrypt(JSON.stringify(seal), getConversationKey(sk, recipient));
  return finalizeEvent({ kind: GIFT_WRAP_KIND, content: wrapContent, tags: [['p', recipient]], created_at: fuzzedTime(now, random) }, sk);
}

export class UnwrapError extends Error {}

/** Open a gift wrap addressed to the signed-in user. Throws if any layer is forged. */
export async function unwrap(wrap: NostrEvent, signer: RemoteSigner): Promise<Rumor> {
  if (wrap.kind !== GIFT_WRAP_KIND) throw new UnwrapError('Not a gift wrap');
  if (wrap.content.length > 256_000) throw new UnwrapError('Gift wrap too large');
  const seal = JSON.parse(await signer.nip44Decrypt(wrap.pubkey, wrap.content)) as NostrEvent;
  if (seal.kind !== SEAL_KIND || !verifyEvent(seal)) throw new UnwrapError('Bad seal');
  const rumor = JSON.parse(await signer.nip44Decrypt(seal.pubkey, seal.content)) as Rumor;
  // The rumor must claim the same author as the signed seal, or anyone could impersonate.
  if (rumor.pubkey !== seal.pubkey) throw new UnwrapError('Rumor author does not match the seal');
  if (getEventHash(rumor) !== rumor.id) throw new UnwrapError('Rumor id mismatch');
  return rumor;
}
