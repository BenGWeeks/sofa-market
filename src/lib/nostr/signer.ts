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
import { discoverSigner, type ListeningPool } from './discover';
import { parseRelays } from './relays';
import { NOT_AS_ASKED, SafetyError, signedAsAsked, wireOnly } from './giftwrap';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { SimplePool } from 'nostr-tools/pool';
import { isPublicKey } from './keys';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';

/** What the rest of the app needs from a signer. BunkerSigner satisfies it; tests use a fake. */
export interface RemoteSigner {
  getPublicKey(): Promise<string>;
  signEvent(template: EventTemplate): Promise<VerifiedEvent>;
  nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string>;
  nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string>;
  close?(): Promise<void>;
}

/**
 * What is saved to resume a session, and nothing else: this app's own client key, the phone's transport key
 * and relays, and the account. No user secret, and never the pairing secret.
 */
export interface SavedSession {
  clientSecret: string;
  bunker: { pubkey: string; relays: string[] };
  userPubkey: string;
}
/** Carries more than resuming needs: a pairing secret above all (a null one is nothing), or any other field. */
export function needsCleaning(s: SavedSession): boolean {
  const b = s.bunker as unknown as Record<string, unknown>;
  return Object.keys(s).some((k) => !['clientSecret', 'bunker', 'userPubkey'].includes(k))
    || Object.keys(b).some((k) => !['pubkey', 'relays'].includes(k) && !(k === 'secret' && b[k] === null));
}
/** Just those fields: whatever else a record carries (an older build's pairing secret above all) is dropped. */
export const cleanSession = (s: SavedSession): SavedSession => ({ clientSecret: s.clientSecret, bunker: { pubkey: s.bunker.pubkey, relays: s.bunker.relays.filter((r) => typeof r === 'string') }, userPubkey: s.userPubkey });

/**
 * Asked for at pairing: gift-wrap seals (13), which every order message travels in; logging in to
 * the user's own inbox relays (22242, NIP-42); and NIP-44 for the gift wraps and saved addresses.
 * Not order messages (16) or receipts (17): those are never signed, so they can never be published as
 * public events. Not a public note (1) either: nothing on screen can make a share live, so it isn't asked for.
 */
export const PERMISSIONS = ['get_public_key', 'sign_event:13', 'sign_event:22242', 'nip44_encrypt', 'nip44_decrypt'];
/** With ordering off, signing in only says who you are: the public key, and nothing else is asked for. */
export const IDENTITY_PERMISSIONS = ['get_public_key'];
export const APP_NAME = 'Sofa Market';
/** How long the phone has to name its preferred relays after pairing, as nostr-tools allowed. */
export const SWITCH_WAIT_MS = 1000;

/**
 * The relays the phone names in answer to switch_relays within SWITCH_WAIT_MS, as a relay list is read anywhere
 * here (wss:// only, no credentials, at most 8). Late, refused, or nothing usable: none. An answer after the
 * wait counts for nothing, ever.
 */
export async function preferredRelays(send: (method: string, params: string[]) => Promise<string>): Promise<string[]> {
  let wait: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    send('switch_relays', []).catch(() => null),
    new Promise<null>((r) => { wait = setTimeout(() => r(null), SWITCH_WAIT_MS); }),
  ]);
  clearTimeout(wait);
  if (typeof answer !== 'string') return [];
  try {
    const list: unknown = JSON.parse(answer);
    return Array.isArray(list) ? parseRelays(list.filter((u): u is string => typeof u === 'string')) : [];
  } catch { return []; }
}

/**
 * How long one request may wait for the phone. Nothing leaves the TV until the phone has
 * answered, so a long wait is safe; the library's own 30 s is too short to find a phone,
 * unlock it and read what it asks.
 */
export const SIGNER_TIMEOUT_MS = 180_000;

/** The phone didn't answer, as opposed to saying no. */
export const isSignerTimeout = (e: unknown): boolean => /timeout|timed out|did not answer|to any relay/i.test(e instanceof Error ? e.message : String(e));

export class SignerInputError extends Error {}

/** Refuse anything that looks like a private key, in any form. */
export function looksLikePrivateKey(input: string): boolean {
  const t = input.trim().toLowerCase().replace(/^nostr:/, '');
  return t.startsWith('nsec1') || t.startsWith('ncryptsec1') || /^[0-9a-f]{64}$/.test(t);
}

/** The relay connections one pairing attempt uses: its own, so that letting it go closes them all. */
export interface SignerPool { destroy(): void }

/** Injected so tests never open a relay connection. */
export interface SignerDeps {
  generateSecretKey(): Uint8Array;
  newPool(): SignerPool;
  /** The key of the first phone to answer the QR with its secret (see discover.ts), on the attempt's pool. */
  discover(sk: Uint8Array, secret: string, relays: string[], signal: AbortSignal, pool: SignerPool): Promise<string>;
  /**
   * `connect(perms)`: NIP-46 connect, asking for exactly these permissions. `sendRequest`: a raw NIP-46 request
   * (switch_relays), answered without changing the signer.
   */
  fromBunker(sk: Uint8Array, bp: BunkerPointer, pool: SignerPool): RemoteSigner & { connect(perms: string[]): Promise<void>; sendRequest?(method: string, params: string[]): Promise<string> };
  parseBunkerInput(input: string): Promise<BunkerPointer | null>;
}

export const defaultSignerDeps: SignerDeps = {
  generateSecretKey,
  newPool: () => new SimplePool(),
  discover: (sk, secret, relays, signal, pool) => discoverSigner(sk, secret, relays, signal, pool as unknown as ListeningPool),
  fromBunker: (sk, bp, pool) => {
    const signer = BunkerSigner.fromBunker(sk, bp, { pool: pool as SimplePool, timeout: SIGNER_TIMEOUT_MS });
    // nostr-tools' own connect() sends no permission list; this one says exactly what is asked for.
    return Object.assign(signer, { connect: async (perms: string[]) => { await signer.sendRequest('connect', [bp.pubkey, bp.secret ?? '', perms.join(',')]); } });
  },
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

/** What a pairing attempt ends with. `signer` is the attempt's until `keep()` takes it. */
export interface Paired { pubkey: string; saved: SavedSession }

/**
 * One try at pairing (a QR scan or a pasted bunker:// link). It owns everything it opens: its own
 * relay pool, the signer, the subscriptions. `cancel()` and `release()` close all of it, in whatever
 * state it is: before the scan, with the key still to come, after a refusal, or on timeout. Only
 * `keep()` (ordering on, once it has counted) takes the signer out of its hands.
 *
 * With `identityOnly` it asks for the public key and nothing else, skips switch_relays, and lets
 * everything go as soon as it has the key.
 */
export class PairingAttempt {
  cancelled = false;
  readonly uri: string;
  readonly result: Promise<Paired>;
  #deps: SignerDeps;
  /** Made only when a transport is about to open, never after a release. */
  #pool: SignerPool | null = null;
  #signer: RemoteSigner | null = null;
  #abort = new AbortController();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #kept = false;
  #released = false;
  #pubkey = '';

  private constructor(readonly kind: 'qr' | 'bunker', deps: SignerDeps, uri: string, run: (self: PairingAttempt) => Promise<Paired>) {
    this.#deps = deps;
    this.uri = uri;
    this.result = run(this);
    this.result.catch(() => { /* the caller hears of it */ });
  }

  static qr(options: PairingOptions & { identityOnly: boolean }, deps: SignerDeps = defaultSignerDeps): PairingAttempt {
    if (!options.relays.length) throw new SignerInputError('No signer relays are configured.');
    const clientSecret = deps.generateSecretKey();
    const secret = bytesToHex(deps.generateSecretKey()).slice(0, 16);
    const uri = pairingUri(clientSecret, secret, options.relays, options.identityOnly ? IDENTITY_PERMISSIONS : PERMISSIONS);
    return new PairingAttempt('qr', deps, uri, (self) => self.#run(options.identityOnly, async () => {
      // Out of time: everything closes, and the wait ends in a refusal (it counts as no answer, not as Cancel).
      self.#timer = setTimeout(() => void self.release(), options.timeoutMs ?? 5 * 60_000);
      // Only the first phone to answer counts (discover.ts). Its listening pool goes at once; then the phone that
      // answered is talked to on a pool of its own, pinned to its key from the start.
      const remote = await deps.discover(clientSecret, secret, options.relays, self.#abort.signal, self.#open());
      self.#closePool();
      self.#check();
      let relays = [...options.relays];
      let signer = deps.fromBunker(clientSecret, { pubkey: remote, relays, secret: null }, self.#open());
      self.#signer = signer;
      // Ordering on: the phone may prefer other relays from now on (NIP-46 switch_relays). Asked here, without
      // the signer acting on the answer: only a timely one counts, checked like any relay list; then the phone
      // is talked to on exactly that list, which is the one saved.
      if (!options.identityOnly && signer.sendRequest) {
        const named = await preferredRelays(signer.sendRequest.bind(signer));
        self.#check();
        if (named.length && [...named].sort().join() !== [...relays].sort().join()) {
          const before = signer;
          self.#signer = null;
          try { await before.close?.(); } catch { /* closed anyway */ }
          self.#closePool();
          self.#check();
          relays = named;
          signer = deps.fromBunker(clientSecret, { pubkey: remote, relays, secret: null }, self.#open());
          self.#signer = signer;
        }
      }
      return { signer, clientSecret, bunker: { pubkey: remote, relays } };
    }));
  }

  static bunker(input: string, identityOnly: boolean, deps: SignerDeps = defaultSignerDeps): PairingAttempt {
    return new PairingAttempt('bunker', deps, '', (self) => self.#run(identityOnly, async () => {
      const value = input.trim();
      if (looksLikePrivateKey(value)) throw new SignerInputError('That is a private key (nsec). Never paste it anywhere: use a bunker:// link from your signer app.');
      if (!value.toLowerCase().startsWith('bunker://')) throw new SignerInputError('Paste a bunker:// link from your signer app.');
      const bp = await deps.parseBunkerInput(value);
      if (!bp || !bp.relays.length) throw new SignerInputError('That bunker:// link is not valid (it needs a pubkey and a relay).');
      self.#check();
      const clientSecret = deps.generateSecretKey();
      const signer = deps.fromBunker(clientSecret, bp, self.#open());
      self.#signer = signer;
      // Asked for exactly what this build needs: the key only, or the order permissions.
      await signer.connect(identityOnly ? IDENTITY_PERMISSIONS : PERMISSIONS);
      self.#check();
      return { signer, clientSecret, bunker: { pubkey: bp.pubkey, relays: bp.relays } };
    }));
  }

  async #run(identityOnly: boolean, open: () => Promise<{ signer: RemoteSigner; clientSecret: Uint8Array; bunker: SavedSession['bunker'] }>): Promise<Paired> {
    await Promise.resolve(); // so `this.result` exists before anything can fail
    try {
      this.#check(); // cancelled before it began: nothing is ever opened
      const { signer, clientSecret, bunker } = await open();
      this.#signer = signer;
      this.#check();
      const pubkey = await signer.getPublicKey();
      this.#check();
      if (!isPublicKey(pubkey)) throw new SignerInputError('That signer sent an invalid key.');
      this.#pubkey = pubkey;
      return { pubkey, saved: cleanSession({ clientSecret: bytesToHex(clientSecret), bunker, userPubkey: pubkey }) };
    } catch (e) {
      await this.release();
      throw e;
    } finally {
      clearTimeout(this.#timer);
      if (identityOnly) await this.release();
    }
  }

  /** Cancelled, released or timed out: go no further. */
  #check(): void {
    if (this.cancelled) throw new SignerInputError('Cancelled.');
    if (this.#released) throw new SignerInputError('No answer from the signer.');
  }
  /** The pool used so far is done with (the QR's listening): closed now, and a later #open makes another. */
  #closePool(): void {
    const pool = this.#pool;
    this.#pool = null;
    try { pool?.destroy(); } catch { /* none */ }
  }
  /** The attempt's own relay pool, opened now; never once it has been let go. */
  #open(): SignerPool {
    this.#check();
    return (this.#pool ??= this.#deps.newPool());
  }

  /** Stop: nothing it gives from now on counts, and everything it opened is closed. Synchronous in effect. */
  cancel(): void {
    this.cancelled = true;
    void this.release();
  }

  /**
   * Close everything it opened (unless kept). Safe to call any number of times, in any state, and
   * never skipped: each call closes whatever is open by then, so a transport that opened after an
   * earlier release is closed by the next (`#run` releases again after every step).
   */
  async release(): Promise<void> {
    clearTimeout(this.#timer);
    this.#abort.abort();
    if (this.#kept) return;
    this.#released = true;
    const signer = this.#signer, pool = this.#pool;
    this.#signer = null;
    this.#pool = null;
    // Both at once (close() does its work before its first await), then wait for the close to settle.
    let closing: Promise<void> | undefined;
    try { closing = signer?.close?.(); } catch { /* closed anyway */ }
    try { pool?.destroy(); } catch { /* none */ }
    try { await closing; } catch { /* closed anyway */ }
  }

  /**
   * Ordering on, and it counted: the signer is the app's now, bound to the account it gave, with one way to
   * let it go (close() closes the signer and destroys its pool).
   */
  keep(): RemoteSigner {
    if (!this.#signer || !this.#pool || !this.#pubkey || this.#released || this.cancelled) throw new SignerInputError('That sign-in was cancelled.');
    this.#kept = true;
    return new BoundSigner(this.#signer, this.#pubkey, this.#pool, false);
  }
}

/** Ordering on: pair by QR, keeping the signer. */
export function startPairing(options: PairingOptions, deps: SignerDeps = defaultSignerDeps): Pairing {
  const attempt = PairingAttempt.qr({ ...options, identityOnly: false }, deps);
  return { uri: attempt.uri, session: attempt.result.then(({ saved }) => ({ signer: attempt.keep(), saved })), cancel: () => attempt.cancel() };
}

/** Pair with a pasted bunker:// URI, keeping the signer. Anything else (above all an nsec) is refused. */
export async function connectBunker(input: string, deps: SignerDeps = defaultSignerDeps): Promise<{ signer: RemoteSigner; saved: SavedSession }> {
  const attempt = PairingAttempt.bunker(input, false, deps);
  const { saved } = await attempt.result;
  return { signer: attempt.keep(), saved };
}

/**
 * A signer kept by the app: everything it signs is checked to be exactly what was asked, as `account`; and,
 * resumed from storage, the phone is asked again which account it signs for before anything is signed or
 * opened. `close()` is the one way to let it go: the signer closed and its pool destroyed.
 */
export class BoundSigner implements RemoteSigner {
  #inner: RemoteSigner;
  #pool: SignerPool;
  #checked: Promise<void> | null;
  #closing: Promise<void> | null = null;
  constructor(inner: RemoteSigner, readonly account: string, pool: SignerPool, recheck: boolean) {
    this.#inner = inner;
    this.#pool = pool;
    this.#checked = recheck ? null : Promise.resolve();
  }
  /** Asked once (again after a failure): the phone must still sign for this account. */
  async #ready(): Promise<void> {
    this.#checked ??= this.#inner.getPublicKey().then((key) => {
      if (key !== this.account) throw new SignerInputError('Your phone now signs for another account. Sign in again.');
    });
    try { await this.#checked; } catch (e) { this.#checked = null; throw e; }
  }
  async getPublicKey(): Promise<string> { await this.#ready(); return this.account; }
  async signEvent(template: EventTemplate): Promise<VerifiedEvent> {
    await this.#ready();
    const ev = await this.#inner.signEvent(template);
    if (!signedAsAsked(template, this.account, ev)) throw new SafetyError(NOT_AS_ASKED);
    return wireOnly(ev);
  }
  async nip44Encrypt(peer: string, plaintext: string): Promise<string> { await this.#ready(); return this.#inner.nip44Encrypt(peer, plaintext); }
  async nip44Decrypt(peer: string, ciphertext: string): Promise<string> { await this.#ready(); return this.#inner.nip44Decrypt(peer, ciphertext); }
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      let closing: Promise<void> | undefined;
      try { closing = this.#inner.close?.(); } catch { /* closed anyway */ }
      try { this.#pool.destroy(); } catch { /* none */ }
      try { await closing; } catch { /* closed anyway */ }
    })());
  }
}

/** Resumed from what was saved: pinned to the saved phone key, with no pairing secret, and checked before use. */
export function resumeSession(saved: SavedSession, deps: SignerDeps = defaultSignerDeps): RemoteSigner {
  const pool = deps.newPool();
  return new BoundSigner(deps.fromBunker(hexToBytes(saved.clientSecret), { pubkey: saved.bunker.pubkey, relays: saved.bunker.relays, secret: null }, pool), saved.userPubkey, pool, true);
}
/** The client key a saved session talks to the phone with: tells one sign-in from another, even with the same account. */
export function clientOf(s: SavedSession): string {
  try { return getPublicKey(hexToBytes(s.clientSecret)); } catch { return ''; }
}

export function isSavedSession(value: unknown): value is SavedSession {
  const v = value as SavedSession;
  return !!v && typeof v.clientSecret === 'string' && /^[0-9a-f]{64}$/.test(v.clientSecret)
    && typeof v.userPubkey === 'string' && /^[0-9a-f]{64}$/.test(v.userPubkey)
    && !!v.bunker && typeof v.bunker.pubkey === 'string' && /^[0-9a-f]{64}$/.test(v.bunker.pubkey) && Array.isArray(v.bunker.relays);
}
