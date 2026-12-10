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
import type { EventTemplate, NostrEvent, UnsignedEvent, VerifiedEvent } from 'nostr-tools/core';
import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, generateSecretKey, getEventHash, verifyEvent } from 'nostr-tools/pure';
import type { RemoteSigner } from './signer';

export const SEAL_KIND = 13;
export const GIFT_WRAP_KIND = 1059;
const TWO_DAYS = 2 * 24 * 60 * 60;

export type Rumor = UnsignedEvent & { id: string };

/** Something that must never leave was about to. */
export class SafetyError extends Error {}

export function createRumor(template: EventTemplate, senderPubkey: string): Rumor {
  const unsigned: UnsignedEvent = { kind: template.kind, created_at: template.created_at, tags: template.tags, content: template.content, pubkey: senderPubkey };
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

/**
 * Does this look like a NIP-44 v2 payload (base64, version byte 2, at least the spec's minimum
 * length)? A signer that hands back plaintext can then never get it stored or sent.
 */
export function looksLikeNip44(ct: unknown, max = 256_000): ct is string {
  if (typeof ct !== 'string' || ct.length < 132 || ct.length > max || !/^[A-Za-z0-9+/]+={0,2}$/.test(ct)) return false;
  try { return atob(ct.slice(0, 4)).charCodeAt(0) === 2; } catch { return false; }
}

/** nostr-tools marks an event it has checked; a plain copy is always checked again. */
const verified = (ev: NostrEvent): boolean => verifyEvent(JSON.parse(JSON.stringify(ev)) as NostrEvent);

/**
 * Is `ev` exactly `template`, signed by `pubkey`? Its id must be the one the template and that key make, and
 * its signature must check: another account, or anything changed (kind, tags, content, time), is refused.
 */
export function signedAsAsked(template: EventTemplate, pubkey: string, ev: NostrEvent): boolean {
  try {
    const id = getEventHash({ kind: template.kind, tags: template.tags, content: template.content, created_at: template.created_at, pubkey });
    return ev.id === id && ev.pubkey === pubkey && verified(ev);
  } catch { return false; }
}
export const NOT_AS_ASKED = 'Your signer returned something other than what it was asked to sign. Nothing was sent.';
/** Only the seven NIP-01 fields, in a new object: nothing else a signer put on the event goes anywhere. */
export const wireOnly = (ev: NostrEvent): VerifiedEvent => {
  const { id, pubkey, created_at, kind, tags, content, sig } = ev;
  return { id, pubkey, created_at, kind, tags, content, sig } as VerifiedEvent;
};
/** Signed on the phone, and checked to be that very event, as that account, before anything uses it. */
export async function signAs(signer: RemoteSigner, template: EventTemplate, pubkey: string): Promise<VerifiedEvent> {
  const ev = await signer.signEvent(template);
  if (!signedAsAsked(template, pubkey, ev)) throw new SafetyError(NOT_AS_ASKED);
  return wireOnly(ev);
}

/** Seal `rumor` for `recipient` (phone encrypts + signs), then wrap it with a one-off key. */
export async function giftWrap(rumor: Rumor, recipient: string, signer: RemoteSigner, deps: WrapDeps = {}): Promise<NostrEvent> {
  const now = deps.now?.() ?? Date.now() / 1000;
  const random = deps.random ?? Math.random;
  const sealContent = await signer.nip44Encrypt(recipient, JSON.stringify(rumor));
  if (!looksLikeNip44(sealContent)) throw new SafetyError('Your signer did not return encrypted data, so nothing was sent.');
  const template = { kind: SEAL_KIND, content: sealContent, tags: [] as string[][], created_at: fuzzedTime(now, random) };
  // The phone must have signed this very seal, as the buyer: anything else is not our message.
  const seal = await signAs(signer, template, rumor.pubkey);
  const { id, pubkey, sig, kind, content, tags, created_at } = seal;
  const sk = (deps.ephemeralKey ?? generateSecretKey)();
  const wrapContent = encrypt(JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }), getConversationKey(sk, recipient));
  return finalizeEvent({ kind: GIFT_WRAP_KIND, content: wrapContent, tags: [['p', recipient]], created_at: fuzzedTime(now, random) }, sk);
}

/**
 * The last check before anything about an order goes out: a kind 1059 wrap, addressed with one
 * `p` tag and nothing else, not signed by either party, with encrypted content.
 */
export function assertGiftWrap(ev: NostrEvent, parties: { recipient: string; buyer: string }): void {
  const [p, ...others] = ev.tags;
  const ok = ev.kind === GIFT_WRAP_KIND && !others.length && p?.length === 2 && p[0] === 'p' && p[1] === parties.recipient
    && ev.pubkey !== parties.buyer && ev.pubkey !== parties.recipient && looksLikeNip44(ev.content) && verified(ev);
  if (!ok) throw new SafetyError('Refusing to send: order messages only ever leave this TV as encrypted gift wraps (kind 1059).');
}

export class UnwrapError extends Error {}

/** NIP-40: when an envelope stops counting, and with it what is inside (Unix seconds), or null. */
export const expiryOf = (ev: { tags: string[][] }): number | null => Number(ev.tags.find((t) => t[0] === 'expiration')?.[1]) || null;

/** Open the outer layer: says who sealed it, but not yet what it says. */
export async function openWrap(wrap: NostrEvent, signer: RemoteSigner, now = Date.now() / 1000): Promise<NostrEvent> {
  if (wrap.kind !== GIFT_WRAP_KIND) throw new UnwrapError('Not a gift wrap');
  if (!looksLikeNip44(wrap.content)) throw new UnwrapError('Not a NIP-44 message');
  if (!verified(wrap)) throw new UnwrapError('Bad signature');
  if ((expiryOf(wrap) ?? Infinity) <= now) throw new UnwrapError('Expired');
  const seal = parseJson(await signer.nip44Decrypt(wrap.pubkey, wrap.content)) as NostrEvent;
  if (seal?.kind !== SEAL_KIND || !Array.isArray(seal.tags) || typeof seal.content !== 'string' || !verifyEvent(seal)) throw new UnwrapError('Bad seal');
  // NIP-59: "Tags MUST always be empty in a kind:13."
  if (seal.tags.length) throw new UnwrapError('A seal with tags');
  return seal;
}

/** Open the seal. The rumor must claim the same author as the signed seal, or anyone could impersonate. */
export async function openSeal(seal: NostrEvent, signer: RemoteSigner): Promise<Rumor> {
  if (!looksLikeNip44(seal.content)) throw new UnwrapError('Not a NIP-44 message');
  const rumor = parseJson(await signer.nip44Decrypt(seal.pubkey, seal.content)) as Rumor;
  const shaped = !!rumor && typeof rumor.kind === 'number' && typeof rumor.created_at === 'number' && typeof rumor.content === 'string'
    && Array.isArray(rumor.tags) && rumor.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'));
  if (!shaped) throw new UnwrapError('Not an event');
  // NIP-59: "The inner event MUST always be unsigned."
  if ((rumor as { sig?: unknown }).sig) throw new UnwrapError('A signed message');
  if (rumor.pubkey !== seal.pubkey) throw new UnwrapError('Rumor author does not match the seal');
  if (getEventHash(rumor) !== rumor.id) throw new UnwrapError('Rumor id mismatch');
  return rumor;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { throw new UnwrapError('Not JSON'); }
}

/** Open a gift wrap addressed to the signed-in user. Throws if any layer is forged. */
export async function unwrap(wrap: NostrEvent, signer: RemoteSigner): Promise<Rumor> {
  return openSeal(await openWrap(wrap, signer), signer);
}
