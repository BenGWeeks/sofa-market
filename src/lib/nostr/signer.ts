/**
 * Signing only through a NIP-46 remote signer (a "bunker", e.g. Amber on a phone): the user's
 * key never reaches this app. Two ways to pair:
 *   - show a nostrconnect:// QR code for the signer app to scan (`startPairing`);
 *   - accept a bunker:// string from the signer (`connectBunker`).
 * What is kept afterwards is only this app's own throwaway client key and the bunker's address
 * (relays + its public key), so the session survives a restart. Nothing here accepts, stores or
 * uses an nsec: anything that looks like one is refused.
 *
 * Orders travel as NIP-17 gift wraps, so besides signing, the signer is asked to NIP-44
 * encrypt (the order to the merchant) and decrypt (the merchant's replies to us). Saved
 * delivery addresses use the same two permissions with the user's OWN pubkey as the peer, so
 * they are locked to the user's key (see market/addresses).
 */
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/core';
import { BunkerSigner, createNostrConnectURI, parseBunkerInput, type BunkerPointer } from 'nostr-tools/nip46';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';

/** What the rest of the app needs from a signer. BunkerSigner satisfies it; tests use a fake. */
export interface RemoteSigner {
  getPublicKey(): Promise<string>;
  signEvent(template: EventTemplate): Promise<VerifiedEvent>;
  nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string>;
  nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string>;
  close?(): Promise<void>;
}

/** What is saved to resume a session: no user secret in here. */
export interface SavedSession {
  clientSecret: string;
  bunker: BunkerPointer;
  userPubkey: string;
}

/**
 * Asked for at pairing: order messages (16), payment receipts (17), gift-wrap seals (13), a
 * shared note (1), and NIP-44 for the gift wraps and saved addresses. Nothing else: this app never publishes
 * listings, profiles or anything on its own.
 */
export const PERMISSIONS = ['get_public_key', 'sign_event:16', 'sign_event:17', 'sign_event:13', 'sign_event:1', 'nip44_encrypt', 'nip44_decrypt'];
/** With ordering off, signing in only says who you are: the public key, and nothing else is asked for. */
export const IDENTITY_PERMISSIONS = ['get_public_key'];
export const APP_NAME = 'Sofa Market';

export class SignerInputError extends Error {}

/** Refuse anything that looks like a private key, in any form. */
export function looksLikePrivateKey(input: string): boolean {
  const t = input.trim().toLowerCase().replace(/^nostr:/, '');
  return t.startsWith('nsec1') || t.startsWith('ncryptsec1') || /^[0-9a-f]{64}$/.test(t);
}

/** Injected so tests never open a relay connection. */
export interface SignerDeps {
  generateSecretKey(): Uint8Array;
  fromURI(sk: Uint8Array, uri: string, signal: AbortSignal, skipSwitchRelays?: boolean): Promise<RemoteSigner & { bp: BunkerPointer }>;
  fromBunker(sk: Uint8Array, bp: BunkerPointer): RemoteSigner & { connect(): Promise<void> };
  parseBunkerInput(input: string): Promise<BunkerPointer | null>;
}

export const defaultSignerDeps: SignerDeps = {
  generateSecretKey,
  fromURI: (sk, uri, signal, skipSwitchRelays = false) => BunkerSigner.fromURI(sk, uri, { skipSwitchRelays }, signal),
  fromBunker: (sk, bp) => BunkerSigner.fromBunker(sk, bp),
  parseBunkerInput,
};

export interface Pairing {
  /** Show this as a QR code. */
  uri: string;
  /** Resolves once the signer app has accepted. */
  session: Promise<{ signer: RemoteSigner; saved: SavedSession }>;
  cancel(): void;
}

export interface PairingOptions {
  relays: string[];
  /** How long to wait for the phone, in ms. */
  timeoutMs?: number;
}

export function pairingUri(clientSecret: Uint8Array, secret: string, relays: string[], perms = PERMISSIONS): string {
  return createNostrConnectURI({
    clientPubkey: getPublicKey(clientSecret),
    relays,
    secret,
    perms,
    name: APP_NAME,
  });
}

export function startPairing(options: PairingOptions, deps: SignerDeps = defaultSignerDeps): Pairing {
  if (!options.relays.length) throw new SignerInputError('No signer relays are configured.');
  const clientSecret = deps.generateSecretKey();
  const secret = bytesToHex(deps.generateSecretKey()).slice(0, 16);
  const uri = pairingUri(clientSecret, secret, options.relays);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 5 * 60_000);
  const session = deps.fromURI(clientSecret, uri, abort.signal).then(async (signer) => {
    clearTimeout(timer);
    const userPubkey = await signer.getPublicKey();
    return { signer: signer as RemoteSigner, saved: { clientSecret: bytesToHex(clientSecret), bunker: signer.bp, userPubkey } };
  });
  return { uri, session, cancel: () => { clearTimeout(timer); abort.abort(); } };
}

/** Pair with a pasted bunker:// URI. Anything else (above all an nsec) is refused. */
export async function connectBunker(input: string, deps: SignerDeps = defaultSignerDeps): Promise<{ signer: RemoteSigner; saved: SavedSession }> {
  const value = input.trim();
  if (looksLikePrivateKey(value)) {
    throw new SignerInputError('That is a private key (nsec). Never paste it anywhere: use a bunker:// link from your signer app.');
  }
  if (!value.toLowerCase().startsWith('bunker://')) throw new SignerInputError('Paste a bunker:// link from your signer app.');
  const bp = await deps.parseBunkerInput(value);
  if (!bp || !bp.relays.length) throw new SignerInputError('That bunker:// link is not valid (it needs a pubkey and a relay).');
  const clientSecret = deps.generateSecretKey();
  const signer = deps.fromBunker(clientSecret, bp);
  await signer.connect();
  const userPubkey = await signer.getPublicKey();
  return { signer, saved: { clientSecret: bytesToHex(clientSecret), bunker: bp, userPubkey } };
}

export function resumeSession(saved: SavedSession, deps: SignerDeps = defaultSignerDeps): RemoteSigner {
  return deps.fromBunker(hexToBytes(saved.clientSecret), saved.bunker);
}

export function isSavedSession(value: unknown): value is SavedSession {
  const v = value as SavedSession;
  return !!v && typeof v.clientSecret === 'string' && /^[0-9a-f]{64}$/.test(v.clientSecret)
    && typeof v.userPubkey === 'string' && /^[0-9a-f]{64}$/.test(v.userPubkey)
    && !!v.bunker && typeof v.bunker.pubkey === 'string' && Array.isArray(v.bunker.relays);
}

/**
 * Done with a signer for good: its subscriptions closed (anything still awaited, such as a late
 * switch_relays, is refused rather than opening a new one) and its own relay connections shut.
 */
export async function release(signer: RemoteSigner): Promise<void> {
  try { await signer.close?.(); } catch { /* closed anyway */ }
  try { (signer as { pool?: { destroy?(): void } }).pool?.destroy?.(); } catch { /* none */ }
}

/** Signing in only to say who you are (ordering off): the key, then the signer is let go. */
export interface IdentityPairing { uri: string; pubkey: Promise<string>; cancel(): void }

export function pairIdentity(options: PairingOptions, deps: SignerDeps = defaultSignerDeps): IdentityPairing {
  if (!options.relays.length) throw new SignerInputError('No signer relays are configured.');
  const clientSecret = deps.generateSecretKey();
  const secret = bytesToHex(deps.generateSecretKey()).slice(0, 16);
  const uri = pairingUri(clientSecret, secret, options.relays, IDENTITY_PERMISSIONS);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 5 * 60_000);
  const pubkey = deps.fromURI(clientSecret, uri, abort.signal, true).then(async (signer) => {
    clearTimeout(timer);
    try { return await signer.getPublicKey(); } finally { await release(signer); }
  });
  return { uri, pubkey, cancel: () => { clearTimeout(timer); abort.abort(); } };
}

/** The same with a pasted bunker:// link. */
export async function bunkerIdentity(input: string, deps: SignerDeps = defaultSignerDeps): Promise<string> {
  const { signer, saved } = await connectBunker(input, deps);
  await release(signer);
  return saved.userPubkey;
}
