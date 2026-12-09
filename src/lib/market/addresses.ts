/**
 * Saved delivery addresses: locked to the user's Nostr key, stored only on this TV.
 *
 * Each address (and its nickname, e.g. "Home") is NIP-44 encrypted by the phone's remote
 * signer (NIP-46) to the user's OWN pubkey, so only that key can open it again. The TV never
 * holds a key: every save and every unlock is a request the phone answers. What this module
 * writes to storage is ciphertext and a random id, nothing else:
 *
 *   sofa-market:addresses:<user pubkey hex>  →  {"v":1,"entries":[{"id":"<uuid>","ct":"<NIP-44 v2 payload>"}]}
 *
 * Nothing here talks to a relay (beyond the signer's own NIP-46 channel), and nothing is put in
 * URLs or logs. Decrypted addresses are returned to the caller, which keeps them in memory only
 * (the checkout or settings screen) and wipes them when it closes.
 */
import type { RemoteSigner } from '../nostr/signer';
import { emptyDelivery, tidyDelivery, type Delivery } from './order';

export interface SavedAddress {
  /** Optional, e.g. "Home" or "Work". Encrypted with the address. */
  nickname: string;
  delivery: Delivery;
}

/** One stored entry: an id (for delete) and the ciphertext. No plaintext of any kind. */
export interface StoredAddress { id: string; ct: string }
interface StoredBook { v: 1; entries: StoredAddress[] }

/** Key/value storage, injected so tests can inspect every byte written. */
export interface AddressStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export const localAddressStore = (): AddressStore => ({
  get: (k) => localStorage.getItem(k),
  set: (k, v) => localStorage.setItem(k, v),
  remove: (k) => localStorage.removeItem(k),
});

export const KEY_PREFIX = 'sofa-market:addresses:';
export const MAX_SAVED = 20;
export const MAX_NICKNAME = 40;
/** How long to wait for the phone before giving up (it may be asleep, or the user ignored it). */
export const SIGNER_TIMEOUT_MS = 120_000;

export class AddressBookError extends Error {}

const isPubkey = (pk: string) => /^[0-9a-f]{64}$/.test(pk);
const storageKey = (pubkey: string) => `${KEY_PREFIX}${pubkey}`;

/**
 * Does this look like a NIP-44 v2 payload (base64, version byte 2, at least the spec's minimum
 * length)? Refusing anything else means a signer that hands back plaintext (or nothing) can
 * never get an address written to storage.
 */
export function looksLikeNip44(ct: unknown): ct is string {
  if (typeof ct !== 'string' || ct.length < 132 || ct.length > 100_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(ct)) return false;
  try { return atob(ct.slice(0, 4)).charCodeAt(0) === 2; } catch { return false; }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AddressBookError('Your phone did not answer.')), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Parse a decrypted plaintext. Anything malformed is refused rather than half-filled. */
function parsePlain(plain: string): SavedAddress {
  let json: { v?: unknown; nickname?: unknown; delivery?: Record<string, unknown> };
  try { json = JSON.parse(plain) as typeof json; } catch { throw new AddressBookError('That saved address could not be read.'); }
  if (!json || json.v !== 1 || !json.delivery || typeof json.delivery !== 'object') throw new AddressBookError('That saved address could not be read.');
  const base = emptyDelivery();
  const d = Object.fromEntries((Object.keys(base) as (keyof Delivery)[]).map((k) => [k, str(json.delivery![k])])) as unknown as Delivery;
  return { nickname: str(json.nickname).trim().slice(0, MAX_NICKNAME), delivery: tidyDelivery(d) };
}

export class AddressBook {
  constructor(private readonly store: AddressStore, private readonly timeoutMs = SIGNER_TIMEOUT_MS) {}

  private read(pubkey: string): StoredAddress[] {
    if (!isPubkey(pubkey)) return [];
    try {
      const book = JSON.parse(this.store.get(storageKey(pubkey)) ?? 'null') as StoredBook | null;
      if (!book || book.v !== 1 || !Array.isArray(book.entries)) return [];
      return book.entries.filter((e) => !!e && typeof e.id === 'string' && looksLikeNip44(e.ct)).map((e) => ({ id: e.id, ct: e.ct }));
    } catch { return []; }
  }

  private write(pubkey: string, entries: StoredAddress[]): void {
    if (!entries.length) { this.store.remove(storageKey(pubkey)); return; }
    const book: StoredBook = { v: 1, entries: entries.map(({ id, ct }) => ({ id, ct })) };
    this.store.set(storageKey(pubkey), JSON.stringify(book));
  }

  /** What can be shown without the phone: neutral placeholders, in saved order. */
  list(pubkey: string): { id: string; label: string }[] {
    return this.read(pubkey).map((e, i) => ({ id: e.id, label: `Saved address ${i + 1}` }));
  }

  count(pubkey: string): number {
    return this.read(pubkey).length;
  }

  /** Encrypt on the phone (to the user's own key) and store the ciphertext. Returns the new id. */
  async save(pubkey: string, signer: RemoteSigner, address: SavedAddress): Promise<string> {
    if (!isPubkey(pubkey)) throw new AddressBookError('Sign in with your phone to save an address.');
    const entries = this.read(pubkey);
    if (entries.length >= MAX_SAVED) throw new AddressBookError(`This TV keeps up to ${MAX_SAVED} addresses. Delete one in Settings first.`);
    const plain = JSON.stringify({ v: 1, nickname: address.nickname.trim().slice(0, MAX_NICKNAME), delivery: tidyDelivery(address.delivery) });
    let ct: string;
    try {
      ct = await withTimeout(signer.nip44Encrypt(pubkey, plain), this.timeoutMs);
    } catch {
      throw new AddressBookError('Your phone did not encrypt the address, so it was not saved.');
    }
    if (!looksLikeNip44(ct)) throw new AddressBookError('Your signer did not return encrypted data, so nothing was saved.');
    const id = crypto.randomUUID();
    this.write(pubkey, [...this.read(pubkey), { id, ct }]);
    return id;
  }

  /** Ask the phone to decrypt one saved address. */
  async unlock(pubkey: string, signer: RemoteSigner, id: string): Promise<SavedAddress> {
    const entry = this.read(pubkey).find((e) => e.id === id);
    if (!entry) throw new AddressBookError('That saved address is no longer on this TV.');
    let plain: string;
    try {
      plain = await withTimeout(signer.nip44Decrypt(pubkey, entry.ct), this.timeoutMs);
    } catch {
      throw new AddressBookError('Your phone did not unlock the address.');
    }
    return parsePlain(plain);
  }

  /**
   * Unlock every saved address, in order. Stops at the first refusal so a declining phone is
   * not asked again and again; whatever was unlocked before that is still returned.
   */
  async unlockAll(pubkey: string, signer: RemoteSigner): Promise<{ unlocked: (SavedAddress & { id: string })[]; error?: string }> {
    const unlocked: (SavedAddress & { id: string })[] = [];
    for (const { id } of this.list(pubkey)) {
      try {
        unlocked.push({ id, ...(await this.unlock(pubkey, signer, id)) });
      } catch (e) {
        return { unlocked, error: (e as Error).message };
      }
    }
    return { unlocked };
  }

  remove(pubkey: string, id: string): void {
    this.write(pubkey, this.read(pubkey).filter((e) => e.id !== id));
  }

  /** Delete every address saved on this TV for this key. */
  clear(pubkey: string): void {
    if (isPubkey(pubkey)) this.store.remove(storageKey(pubkey));
  }
}

export type CheckoutUnlock =
  | { kind: 'filled'; delivery: Delivery; nickname: string }
  | { kind: 'choose'; options: (SavedAddress & { id: string })[]; notice?: string }
  | { kind: 'failed'; message: string };

/**
 * Checkout's "Use a saved address": unlock on the phone, then either fill the form (one
 * address) or offer a choice. A refusal or timeout degrades to typing the address as before.
 * The delivery returned is a fresh copy, so the form stays editable without touching the book.
 */
export async function unlockForCheckout(book: AddressBook, pubkey: string, signer: RemoteSigner | null): Promise<CheckoutUnlock> {
  if (!signer || !isPubkey(pubkey)) return { kind: 'failed', message: 'Sign in with your phone to use a saved address.' };
  const { unlocked, error } = await book.unlockAll(pubkey, signer);
  const typeIt = 'You can type the address instead.';
  if (!unlocked.length) return { kind: 'failed', message: `${error ?? 'No saved addresses.'} ${typeIt}` };
  if (unlocked.length === 1 && !error) return { kind: 'filled', delivery: { ...unlocked[0]!.delivery }, nickname: unlocked[0]!.nickname };
  return { kind: 'choose', options: unlocked, ...(error ? { notice: `Some saved addresses stayed locked (${error})` } : {}) };
}

/** A one-line, on-screen summary of an unlocked address (never logged). */
export const addressSummary = (a: SavedAddress): string =>
  [a.delivery.name, a.delivery.street, a.delivery.city, a.delivery.postcode, a.delivery.country].filter(Boolean).join(', ');
