/**
 * Follow's own way to the phone and to the relays (FOLLOWING), ported from Sofa Live's
 * nostr/account.ts: the one signature this build ever asks for (a follow list, kind 3), and the
 * one thing it ever publishes (that list, signed). Neither touches ordering: orders, addresses and
 * payments have their own paths, still locked off (../ordering), and nothing here can send anything
 * but a kind 3 list.
 *
 * - Signing: over a pool of its own for this one request, to the pairing's phone (its key and
 *   relays, as saved when it was paired), closed when it is done however it ends. The answer must
 *   be exactly what was asked, signed by the signed-in key, or it is refused. No standing
 *   permission is ever asked for: the phone asks about each change.
 * - Publishing: plain sockets, one per relay, closed when every relay has answered (or after 10 s),
 *   or at once on abort. `mayPublish` is asked right before each send: false stops it all.
 */
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/core';
import { getPublicKey } from 'nostr-tools/pure';
import { normalizeURL, hexToBytes } from 'nostr-tools/utils';
import type { FollowAccount } from '../market/accounts';
import { defaultSignerDeps, isSignerTimeout, PHONE_SILENT, SIGNER_TIMEOUT_MS, type SignerDeps } from '../nostr/signer';
import { relayAllowed, signedEvent } from './reader';
import { FOLLOW_LIST_KIND } from './edit';

export type Account = FollowAccount;
export { PHONE_SILENT };

/** Given up before it was done: the phone may still answer, but nobody is listening. */
export class PairingCancelled extends Error {}
/** The phone didn't answer in time: the account is marked "Phone not answering" (see the app). */
export class PhoneSilent extends PairingCancelled {
  constructor() { super(PHONE_SILENT); }
}
/** The relays sent more than signing ever needs: it is stopped. */
export class PairingOverBudget extends Error {}
/** The phone signed something else (or as someone else), or this pairing can't sign: not used. */
export class SignatureRefused extends Error {}

const ids = new WeakMap<Account, string>();
/**
 * One pairing's own id, for binding a Follow (and its dialog) to it: the person, this pairing's
 * client key (a new one each time) and when it was paired.
 */
export function pairingId(account: Account): string {
  let id = ids.get(account);
  if (id === undefined) {
    let client = 'none';
    if (account.session) { try { client = getPublicKey(hexToBytes(account.session.clientSecret)); } catch { /* unreadable: none */ } }
    id = `${account.pubkey}:${client}:${account.pairedAt}`;
    ids.set(account, id);
  }
  return id;
}

/** The same pairing (the same person, through the same phone session). */
export function samePairing(a: Account | null, b: Account | null): boolean {
  if (!a || !b) return a === b;
  return a.pubkey === b.pubkey && a.pairedAt === b.pairedAt && a.session?.clientSecret === b.session?.clientSecret && a.session?.bunker.pubkey === b.session?.bunker.pubkey;
}

/** Did the signer sign what it was given, and nothing else? */
export function signedAsAsked(event: VerifiedEvent, asked: EventTemplate, pubkey: string): boolean {
  return !!event && event.pubkey === pubkey && event.kind === asked.kind && event.content === asked.content && event.created_at === asked.created_at
    && JSON.stringify(event.tags) === JSON.stringify(asked.tags) && signedEvent(event);
}

/** The event and nothing else: whatever more a signer adds is not the person's to have posted. */
const standard = ({ id, pubkey, created_at, kind, tags, content, sig }: VerifiedEvent): VerifiedEvent => ({ id, pubkey, created_at, kind, tags, content, sig }) as VerifiedEvent;

export interface SignOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Tests: fakes, so no relay is ever opened. */
  deps?: SignerDeps;
}

/** Signing on the phone (tests give a fake). */
export type PhoneSigner = (account: Account, template: EventTemplate, options: SignOptions) => Promise<VerifiedEvent>;

/** `work`, but settled as soon as `signal` aborts (with its reason), whatever `work` is still waiting for. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined); // given up: how it ends no longer matters
  const given = new Promise<never>((_resolve, reject) => {
    const stop = () => reject(signal.reason instanceof Error ? signal.reason : new PairingCancelled('Cancelled'));
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([given, work]);
}

/**
 * Ask the phone to sign `template` (a follow list, and nothing else), over a pool of its own (closed
 * when it is done, however it ends). The answer must be exactly what was asked, signed by the
 * signed-in key, or it is refused.
 */
export const signOnPhone: PhoneSigner = async (account, template, { signal, timeoutMs = SIGNER_TIMEOUT_MS, deps = defaultSignerDeps }) => {
  if (template.kind !== FOLLOW_LIST_KIND) throw new SignatureRefused('Only a follow list is ever signed here');
  const session = account.session;
  if (!session) throw new SignatureRefused('Pair your phone again to follow shops from this TV');
  const relays = session.bunker.relays.filter(relayAllowed);
  if (!relays.length) throw new SignatureRefused('Pair your phone again to follow shops from this TV');
  const abort = new AbortController();
  const stop = () => abort.abort(signal?.reason instanceof Error ? signal.reason : new PairingCancelled('Cancelled'));
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => abort.abort(new PhoneSilent()), timeoutMs);
  const pool = deps.newPool();
  let signer: ReturnType<SignerDeps['fromBunker']> | null = null;
  try {
    signer = deps.fromBunker(hexToBytes(session.clientSecret), { pubkey: session.bunker.pubkey, relays, secret: null }, pool);
    let event: VerifiedEvent;
    try {
      event = await untilAborted(signer.signEvent(template), abort.signal);
    } catch (e) {
      // The library's own time limit (if it says so first) is the phone not answering too.
      if (!abort.signal.aborted && isSignerTimeout(e)) throw new PhoneSilent();
      throw e;
    }
    if (!signedAsAsked(event, template, account.pubkey)) throw new SignatureRefused('Your phone signed something other than what was shown, so it wasn’t used');
    return standard(event);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    try { await signer?.close?.(); } catch { /* already closed */ }
    try { pool.destroy(); } catch { /* already closed */ }
  }
};

export interface PublishResult {
  /** Relays that said OK. */
  ok: string[];
  /** Relays that refused it, didn't answer, or weren't reached. */
  failed: string[];
  /** Relays it was written to (an OK or not): none means it never left this TV. */
  sent: string[];
  /** Relays that answered OK false (refused it, as opposed to no answer at all). */
  rejected?: string[];
}
export interface PublishOptions {
  /** Abort: nothing more is sent, and what is known so far is returned at once. */
  signal?: AbortSignal;
  /** Asked right before each send (the account still the one it was signed for?): false stops it all, as an abort does. */
  mayPublish?: () => boolean;
  /** Tests: a fake WebSocket. */
  WS?: typeof WebSocket;
  /** How long to wait for the relays' answers (10 s). */
  waitMs?: number;
}
/** Sending a signed follow list to the relays (tests give a fake). */
export type Publisher = (event: VerifiedEvent, relays: string[], options?: PublishOptions) => Promise<PublishResult>;

/** The most one relay's answer may be: an OK is short. */
const ANSWER_CHARS = 4000;

/**
 * Send a signed follow list to `relays`, one socket each, closed when every relay has answered (or
 * after 10 s), or as soon as `signal` aborts or `mayPublish` says no: then nothing more is sent.
 * Anything but a kind 3 list is refused outright, before any socket is opened.
 */
export const publishFollowList: Publisher = (event, relays, { signal, mayPublish, WS, waitMs = 10_000 } = {}) => new Promise<PublishResult>((resolve, reject) => {
  if (event.kind !== FOLLOW_LIST_KIND) { reject(new Error('Only a follow list is ever published here')); return; }
  const targets: string[] = [];
  for (const r of relays) {
    if (!relayAllowed(r)) continue;
    try { if (!targets.some((t) => normalizeURL(t) === normalizeURL(r))) targets.push(r); } catch { /* not a URL */ }
  }
  const ok = new Set<string>(), sent = new Set<string>(), refused = new Set<string>(), answered = new Set<string>();
  const result = (): PublishResult => ({
    ok: targets.filter((t) => ok.has(t)), failed: targets.filter((t) => !ok.has(t)), sent: targets.filter((t) => sent.has(t)),
    rejected: targets.filter((t) => refused.has(t) && !ok.has(t)),
  });
  if (signal?.aborted || (mayPublish && !mayPublish())) { resolve({ ok: [], failed: targets, sent: [], rejected: [] }); return; }
  const Socket = WS ?? globalThis.WebSocket;
  const sockets: WebSocket[] = [];
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    for (const ws of sockets) { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; try { ws.close(); } catch { /* closed */ } }
    resolve(result());
  };
  const timer = setTimeout(finish, waitMs);
  signal?.addEventListener('abort', finish, { once: true });
  const heard = (url: string) => { answered.add(url); if (answered.size >= targets.length) finish(); };
  for (const url of targets) {
    let ws: WebSocket;
    try { ws = new Socket(url); } catch { heard(url); continue; }
    sockets.push(ws);
    ws.onopen = () => {
      if (done) return;
      // G and the account, right before this send: no, and nothing more goes anywhere.
      if (signal?.aborted || (mayPublish && !mayPublish())) { finish(); return; }
      try { ws.send(JSON.stringify(['EVENT', event])); sent.add(url); } catch { heard(url); }
    };
    ws.onmessage = (m: MessageEvent) => {
      if (done || typeof m.data !== 'string' || m.data.length > ANSWER_CHARS) return;
      let msg: unknown;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (!Array.isArray(msg) || msg[0] !== 'OK' || msg[1] !== event.id) return;
      // OK false "duplicate:": the relay already has it, which is as good as OK.
      if (msg[2] === true || (typeof msg[3] === 'string' && msg[3].startsWith('duplicate:'))) ok.add(url); else refused.add(url);
      heard(url);
    };
    ws.onerror = ws.onclose = () => { if (!done) heard(url); };
  }
  if (!targets.length) finish();
});
