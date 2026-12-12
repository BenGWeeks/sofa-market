/**
 * Follow and Unfollow (FOLLOWING): the one place a follow list (kind 3) is changed and signed.
 * Ported from Sofa Live's follow-change.ts, with its rules unchanged; here it follows shops.
 *
 * The core is K, the known list (follow-edit.ts): the newest follow list this TV knows, in full,
 * kept durably per person (and the same for the relay list). Every checked list that arrives,
 * from any read, is taken into K the moment it arrives (only ever a newer one); every list this
 * TV sends is K before its first send. Changes are made to K. Reads only find newer lists.
 *
 * G, the guard (mayGo), is checked right before signing and right before each socket send: what
 * goes out must be K with exactly the one change (or K itself, for this TV's own change). If K
 * has moved on (another app's change, seen here or in another window), nothing more is sent.
 *
 * And around them:
 * - One change at a time: a Web Lock per person, held from the read before signing to the end
 *   of sending; sign-out and signing in as someone else take it first. No Web Locks: no Follow.
 *   K is written under a second lock per person, read back each time.
 * - The read: the relay list (NIP-65) from the host's relays (not the signer's) and from the
 *   relays it names (a newer one there is taken, its relays asked in turn); then the follow
 *   list from all of them, each relay asked as it will be sent (one normal form of its address).
 *   Every write relay must be one this TV uses. Every relay asked must answer both in full
 *   (EOSE): one not reached, or that closed the question, is asked once more; still not: refused,
 *   naming it. Anything dropped refuses. The list is sent only to relays whose answers to both
 *   finished, in the last read before sending.
 * - The clock: the relays' time is the median of notes from at least three other people, dated
 *   within 10 minutes of this TV's clock. The list is dated no later than that (but after K),
 *   and never more than 10 minutes past it; checked again just before sending.
 * - Delivery: a relay's OK confirms it. Certainly never delivered (refused by every relay it
 *   reached, or a new change that never left): K goes back to what it was. No answer: K stays,
 *   unconfirmed, and the same Follow again sends it again (no new signature).
 */
import type { Event, EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import { normalizeURL } from 'nostr-tools/utils';
import {
  adoptKnown, changedTags, coversRelays, isNewerList, listedRelays, MAX_CHAIN, namedRelays, waiting, FOLLOW_LIST_KIND, FOLLOW_READ, followCount, followFilter, followsIn, followListTemplate, fitsPhoneSigning, loadKnown, mayGo, observeKnown, RELAY_LIST_KIND, saveKnown,
  settleKnown, StorageUnsure, unconfirmed, uniqueRelays, writeRelays, type FollowAction, type Known,
} from './edit';
import { loadAccount } from '../market/accounts';
import { PairingCancelled, PairingOverBudget, samePairing, signedAsAsked, SignatureRefused, type Account, type Publisher, type PublishResult } from './phone';
import type { RelayReader } from './reader';

/** One plain line of at most `max` characters: no control or hidden characters. */
function plainLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const line = value.slice(0, max * 8).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A Follow or Unfollow that changed nothing (or may not have), and why: said to the viewer as it is. */
export class FollowRefused extends Error {}
/**
 * Refused because a relay couldn't be reached, didn't answer, or wants a log-in. `stoppable`: it
 * isn't configured, the signer's, or named by the newest relay list seen, so the person may
 * choose to skip it when it's down (FollowEditor.skipWhenDown).
 */
export class RelayRefused extends FollowRefused {
  readonly relay: string;
  readonly pubkey: string;
  readonly stoppable: boolean;
  /** Never connected; connected but didn't answer in full; wants a log-in. */
  readonly why: 'unreachable' | 'silent' | 'auth';
  constructor(message: string, relay: string, pubkey: string, stoppable: boolean, why: 'unreachable' | 'silent' | 'auth') {
    super(message);
    this.relay = relay; this.pubkey = pubkey; this.stoppable = stoppable; this.why = why;
  }
}
/** Signed out, or signed in as someone else, or stopped: nothing more is done. */
export class FollowCancelled extends Error {}

export const NO_FOLLOW_LIST = 'Couldn’t load your follow list, so nothing was changed';
export const TOO_MANY_WRITE_RELAYS = 'Your relay list names more than 20 relays to write to, so nothing was changed';
export const TOO_BIG = 'Your follow list is too big to sign through your phone, so nothing was changed';
export const NO_LOCKS = 'This TV can’t make sure only one follow change happens at a time, so nothing was changed';
export const NO_STORAGE = 'This TV’s storage won’t keep what Follow needs, so nothing was changed';
export const BUSY = 'A follow change is already under way on this TV, so nothing was changed';
export const CHANGED_BEFORE = 'Your follow list changed since it was read, so nothing was changed. Try again';
export const CHANGED_MEANWHILE = 'Your follow list changed while this was under way, so nothing was sent. Try again';
export const CHANGED_WHILE_SENDING = 'Your follow list changed while this was being sent: check it in another app before trying again';
export const CONFLICT = 'Your follow list was changed in another app while a change from this TV was unconfirmed, so nothing was changed. Make any follow change in another app, then try again';
export const TOO_MANY_WAITING = 'Your last few changes haven’t been confirmed by any relay yet, so nothing was changed. Press Follow or Unfollow again on one of them to send it again';
export const CLOCK_UNCHECKED = 'Couldn’t check this TV’s clock against the relays, so nothing was changed. Check the TV’s date and time, then try again';
export const RELAYS_CHANGED = 'Your relays changed while this was under way, so nothing was sent. Try again';
/** Where the relays asked for a person's lists are kept (normal form), so a refused change never asks fewer next time. */
export const consultedKey = (pubkey: string): string => `sofa-market:follow-relays:${pubkey}`;
/**
 * Relays the person chose to skip when they're down (normal form): still asked every time; one may
 * be skipped only if it never connects in that read and isn't configured, the signer's, or named
 * by the newest relay list seen in it.
 */
export const toleratedKey = (pubkey: string): string => `sofa-market:follow-skips-v2:${pubkey}`;
/** Where branch builds kept skips (never indexed for every account): ignored, and tidied away for the account reading. */
const oldToleratedKey = (pubkey: string): string => `sofa-market:follow-relays-tolerated:${pubkey}`;
export const KEPT_FOR_NEXT = 'Couldn’t send your last change yet; it’s kept and will be included next time';
export const TOO_MANY_NAMED_RELAYS = 'More than 100 relays would need checking, so nothing was changed. In Settings, mark ones you no longer use as skipped when down';
export const FOLLOW_IN_PROGRESS = 'A change to your follow list is in progress. Try again when it’s done';
export const stillListed = (relay: string): string => `${shortRelay(relay)} is in your current relay list now, so it can’t be skipped`;
export const FUTURE_DATED = 'Your follow list is dated ahead of this TV’s clock (another app’s clock, or this one’s), so nothing was changed';
export const NOTHING_TO_CHANGE = 'There’s nothing to change in your follow list';
export const PHONE_REFUSED = 'Your phone didn’t sign it, so nothing was changed. If it keeps refusing, sign out and sign in again on your phone';
export const MAYBE_SAVED = 'Your change may not have been saved: no relay has confirmed it. Press the same button again to send it again';
export const NOT_SENT = 'No relay could be reached, so nothing was changed';
export const REJECTED = 'Every relay refused your change, so nothing was changed';
/** Signed in before this build, which kept no way to reach the phone (or storage lost it): it must be paired again first. */
export const PAIR_AGAIN = 'Pair your phone again to follow shops from this TV';
/** Done; or `saved`: a change sent before, which a relay has confirmed since it was asked about. */
export type FollowDone = 'followed' | 'unfollowed' | 'saved';

/** How a relay is named in a message: its address, plain and short (it comes from the person's relay list). */
/** K is this TV's own unconfirmed change, and it changed `pubkey`: Follow (or Unfollow) sends it again. */
const resendable = (k: Known, pubkey: string): boolean => unconfirmed(k) && followsIn(k.parent!, pubkey) !== followsIn(k.list, pubkey);

const named = (relay: string): string => plainLine(relay.replace(/^(wss:\/\/[^/]+)\/$/, '$1'), 60) || 'one of your relays';
export const writeRelaySilent = (relay: string): string => `Your relay ${named(relay)} didn’t answer, so nothing was changed`;
export const writeRelayAuth = (relay: string): string => `Your relay ${named(relay)} wants this TV to log in before it reads, which it can’t, so nothing was changed`;
export const relayUnreachable = (relay: string): string => `Couldn’t reach ${named(relay)}, so nothing was changed. Try again later`;
/** A relay's name for the screen: no wss://, no root slash, at most 60 characters. */
export const shortRelay = (relay: string): string => plainLine(relay.replace(/^wss:\/\//, '').replace(/\/$/, ''), 60) || 'one of your relays';
/** The refusal that offers to skip it when it's down: its title. */
export const skipOfferTitle = (e: RelayRefused): string => e.why === 'unreachable' ? `Couldn’t reach ${shortRelay(e.relay)}`
  : e.why === 'auth' ? `${shortRelay(e.relay)} wants a log-in` : `${shortRelay(e.relay)} didn’t answer`;
export const SKIP_OFFER_BODY = 'Nothing was changed. It isn’t in your current relay list, so you can try again later or skip it when it can’t be reached or read.';
export const SKIP_LABEL = 'Skip when down…';
export const SKIP_CONFIRM_LABEL = 'Skip when down';
export const ALWAYS_WAIT_LABEL = 'Always wait for it';
export const skipConfirmTitle = (relay: string): string => `Skip ${shortRelay(relay)} when it can’t be reached or read?`;
export const SKIP_CONFIRM_BODY = 'It’s not in your current relay list. If your newest follow list is only there, people on it could be dropped the next time you follow or unfollow here while it’s unavailable.';
export const skipping = (relay: string): string => `${shortRelay(relay)} will be skipped when it can’t be reached or read. Press Follow again.`;
export const alwaysWaiting = (relay: string): string => `Follow will wait for ${shortRelay(relay)} every time`;
/** The newest relay list kept when a relay was chosen to be skipped when down. */
interface Basis { created_at: number; id: string }
/** The relays skipped when down, each with its basis (none: kept by an earlier build). */
type Skips = Map<string, Basis | null>;
/** A relay skipped in a read: never connected, or wants a log-in. */
export interface Skipped { relay: string; why: 'unreachable' | 'auth' }
/** In the Follow question: a relay skipped in this change. */
export const skippedRelay = (s: Skipped): string => `Skipped ${shortRelay(s.relay)}: ${s.why === 'auth' ? 'it wants a log-in' : 'it couldn’t be reached'} and you chose to skip it.`;
/** The old Stop record (an earlier version): its relays go back to those checked, and it goes. */
const legacyStoppedKey = (pubkey: string): string => `sofa-market:follow-relays-stopped:${pubkey}`;
/** Every account that has had a relay skipped when down (so a change of configuration reaches its skips, signed in or not). */
export const SKIPS_FOR_KEY = 'sofa-market:follow-skips-for';
export const relaySilent = (relay: string): string => `The relay ${named(relay)} didn’t answer, so nothing was changed. Try again later`;
export const relayUnreadable = (relay: string, kind: number): string =>
  `The relay ${named(relay)} sent a ${kind === RELAY_LIST_KIND ? 'relay' : 'follow'} list this TV couldn’t read, so nothing was changed`;
export const relayNotUsed = (relay: string): string => `Your relay list names ${named(relay)}, which this TV won’t use (only public wss:// relays), so nothing was changed`;

/** A new list is dated max(now, K + 1): more than this past `now` (K dated in the future), and nothing is changed (s). */
export const MAX_AHEAD_S = 10 * 60;
/** The clock check: notes from other people dated no more than this before this TV's clock (or MAX_AHEAD_S after it) (s). */
export const CLOCK_WINDOW_S = 10 * 60;
/** How many people's notes the relays' time (#witness) is taken from, at least. */
export const WITNESSES = 3;
/** Notes seen this session are the relays' time if their median is no older than this; else the relays are asked (s). */
export const FRESH_WITNESS_S = 60;
/** A relay not reached in a read's time is asked once more, waiting this long for it (ms). */
export const RETRY_WAIT_MS = 12_000;
/** The most relays one change may ask (configured, the signer's, asked before, and every one named), counted before any is asked: more, and nothing is changed. */
export const MAX_NAMED_RELAYS = 100;
/** How many notes each relay is asked for, for the relays' time (#witness). */
export const WITNESS_NOTES = 100;
/** A relay that closed the question (not for a log-in) is asked once more after this pause (ms). */
export const CLOSED_RETRY_MS = 1000;

/** What prepareFollow read, to show in the confirmation. commitFollow reads again; it takes only who and what from here. */
export interface FollowPlan {
  pubkey: string;
  action: FollowAction;
  pairing: string | null;
  /** K, read just now. */
  base: Event;
  /** The tags with the change made (to show); null: nothing to change. */
  tags: string[][] | null;
  /** The change is already in K, this TV's own change, which no relay has confirmed: Follow sends it again. */
  resend: boolean;
  /** How many people the list follows now. */
  count: number;
  /** Where it was read from. */
  readFrom: string[];
  /** Relays skipped (chosen to be skipped when down, down, and in no current list): named in the question. */
  skipped: Skipped[];
}

type Paired = Account & { session: NonNullable<Account['session']> };

/** What the editor needs of the app. */
export interface FollowHost {
  reader: RelayReader;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  now(): number;
  verify(e: Event): boolean;
  /** The configured relays. */
  relays(): string[];
  /** The account for `pairing` (storage read first), or null if it is no longer signed in. */
  accountFor(pairing: string | null): Account | null;
  /** The phone signs, for `pairing` (its own confirmation on the TV is the consent); a changed account is FollowCancelled. */
  signOnPhone(template: EventTemplate, pairing: string | null, signal: AbortSignal): Promise<VerifiedEvent>;
  publish: Publisher;
  /** K (the follow list) changed for `pubkey`: the follows row. */
  knownChanged(pubkey: string, known: Known): void;
  /** Checked events seen this session by people other than `pubkey`, dated from `since` to `until` (each person's newest). (The clock check.) */
  recentFromOthers(pubkey: string, since: number, until: number): { pubkey: string; at: number }[];
}

/** One relay's answer to one question: `reached` false, it couldn't be connected to at all; `closed`: it closed the question (not for a log-in). */
interface RelayRead { relay: string; reached: boolean; answered: boolean; dropped: boolean; auth: boolean; closed: boolean; events: Event[] }

/** Wait `ms`, or less if stopped. */
const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});

interface Read { known: Known; relayListId: string | null; readFrom: string[]; sendTo: string[]; skipped: Skipped[] }

export class FollowEditor {
  #host: FollowHost;
  #locks: LockManager | null;
  /** Changes and reads under way, by whose they are: stopped on sign-out (here or in another window). */
  #running = new Map<AbortController, string>();
  /** Lists seen but not yet in storage, by kind and person: counted in K meanwhile; any left after a write is NO_STORAGE. */
  #unwritten = new Map<string, Event[]>();
  /**
   * Changes to K that storage didn't take (or didn't read back), by kind and person: counted in K
   * meanwhile (in this window), and tried again before the next change, which is refused until
   * one of them is kept.
   */
  #unsettled = new Map<string, (k: Known | null) => Known | null>();
  /** Writes to K under way. */
  #writing = new Set<Promise<void>>();

  constructor(host: FollowHost, locks: LockManager | null) {
    this.#host = host;
    this.#locks = locks;
  }

  /** Stop everything under way (for `pubkey`, or all). */
  stop(pubkey?: string): void {
    for (const [c, pk] of this.#running) if (!pubkey || pk === pubkey) c.abort(new FollowCancelled('Signed out'));
  }

  /**
   * Run `work` holding `pubkey`'s follow lock: it waits for a change under way (in any window) to
   * finish or stop. Without Web Locks there is no Follow, so nothing to wait for.
   */
  async exclusive<T>(pubkey: string, work: () => T | Promise<T>): Promise<T> {
    if (!this.#locks) return work();
    return this.#locks.request(`sofa-market-follow:${pubkey}`, { mode: 'exclusive' }, async () => work()) as Promise<T>;
  }

  /** Change K under its lock: read (StorageBroken if unreadable), change, write, read back. */
  async #update<T>(kind: number, pubkey: string, change: (k: Known | null) => { next: Known | null; done: T }): Promise<T> {
    const { storage } = this.#host;
    const verify = (e: Event) => this.#host.verify(e);
    const run = () => {
      const { next, done } = change(loadKnown(storage, kind, pubkey, verify));
      if (next) {
        saveKnown(storage, kind, pubkey, next, verify);
        if (kind === FOLLOW_LIST_KIND) this.#host.knownChanged(pubkey, next);
      }
      return done;
    };
    if (!this.#locks) return run();
    return this.#locks.request(`sofa-market-known:${pubkey}`, { mode: 'exclusive' }, async () => run()) as Promise<T>;
  }

  /**
   * A list arrived (from any read): if it is a checked list of `kind` by `pubkey`, it counts in K
   * at once (in memory) and is written to K as soon as its lock allows. Never lost to a stop.
   */
  see(kind: number, pubkey: string, e: Event): void {
    if (e.kind !== kind || e.pubkey !== pubkey || !this.#host.verify(e)) return;
    const key = `${kind}:${pubkey}`;
    const list = this.#unwritten.get(key) ?? [];
    if (list.some((x) => x.id === e.id)) return;
    this.#unwritten.set(key, [...list, e]);
    this.#flush(kind, pubkey);
    // A relay list after the one a skip was chosen against, naming that relay: no longer skipped,
    // at once (a refused or stopped read can't keep it). If storage won't, the read's own checks refuse.
    if (kind === RELAY_LIST_KIND) {
      try { this.#skipsNow(pubkey, [], [e]); } catch { /* see above */ }
    }
  }

  /** Write what is seen and unwritten into K (all of it, under the lock); what fails stays, to be tried again. */
  #flush(kind: number, pubkey: string): void {
    const key = `${kind}:${pubkey}`;
    const write = this.#update(kind, pubkey, (k) => {
      const these = this.#unwritten.get(key) ?? [];
      let next = k, changed = false;
      for (const e of these) { const n = observeKnown(next, e); if (n) { next = n; changed = true; } }
      return { next: changed ? next : null, done: these };
    }).then((done) => {
      const left = (this.#unwritten.get(key) ?? []).filter((x) => !done.includes(x));
      if (left.length) this.#unwritten.set(key, left); else this.#unwritten.delete(key);
    }, () => { /* stays unwritten: tried again, or NO_STORAGE when next asked */ });
    this.#writing.add(write);
    void write.finally(() => this.#writing.delete(write));
  }

  /** Every list seen so far is written (or has failed to be). */
  async settle(): Promise<void> {
    while (this.#writing.size) await Promise.allSettled([...this.#writing]);
  }

  /** K now: what storage holds, with anything seen and not yet written taken in. StorageBroken if storage can't be read. */
  known(kind: number, pubkey: string): Known | null {
    let k = loadKnown(this.#host.storage, kind, pubkey, (e) => this.#host.verify(e));
    const change = this.#unsettled.get(`${kind}:${pubkey}`);
    if (change) k = change(k) ?? k;
    for (const e of this.#unwritten.get(`${kind}:${pubkey}`) ?? []) k = observeKnown(k, e) ?? k;
    return k;
  }

  /** K, once everything seen (and any change storage didn't take) is written: NO_STORAGE if any of it couldn't be. */
  async #knownWritten(kind: number, pubkey: string): Promise<Known | null> {
    const key = `${kind}:${pubkey}`;
    await this.settle();
    if (this.#unwritten.has(key)) { this.#flush(kind, pubkey); await this.settle(); }
    if (this.#unwritten.has(key)) throw new FollowRefused(NO_STORAGE);
    const change = this.#unsettled.get(key);
    if (change) {
      try { await this.#update(kind, pubkey, (k) => ({ next: change(k), done: null })); } catch { throw new FollowRefused(NO_STORAGE); }
      this.#unsettled.delete(key);
    }
    try { return this.known(kind, pubkey); } catch { throw new FollowRefused(NO_STORAGE); }
  }

  /** Change K; if storage doesn't take it (or can't say it did), it is kept here, unsettled (see #unsettled). False then. */
  async #settleK(pubkey: string, change: (k: Known | null) => Known | null, otherwise: Known): Promise<boolean> {
    let kept = true;
    try {
      await this.#update(FOLLOW_LIST_KIND, pubkey, (k) => ({ next: change(k), done: null }));
    } catch {
      this.#unsettled.set(`${FOLLOW_LIST_KIND}:${pubkey}`, change);
      kept = false;
    }
    // The row shows K as this window now takes it (even when storage already had it); storage
    // that can't be read at all: what this change meant K to be (`otherwise`).
    let k: Known | null;
    try { k = this.known(FOLLOW_LIST_KIND, pubkey); } catch { k = otherwise; }
    if (k) this.#host.knownChanged(pubkey, k);
    return kept;
  }

  #account(pairing: string | null): Paired {
    const account = this.#host.accountFor(pairing);
    if (!account) throw new FollowCancelled('Accounts changed on this TV');
    if (!account.session) throw new FollowRefused(PAIR_AGAIN);
    if (!this.#locks) throw new FollowRefused(NO_LOCKS);
    return account as Paired;
  }

  #guard(pubkey: string, signal?: AbortSignal): { signal: AbortSignal; done(): void } {
    const mine = new AbortController();
    const stop = () => mine.abort(signal?.reason);
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    this.#running.set(mine, pubkey);
    return { signal: mine.signal, done: () => { this.#running.delete(mine); signal?.removeEventListener('abort', stop); } };
  }

  /**
   * Ask each relay on its own; every list that arrives goes into K, even if the read is then
   * stopped. A relay that didn't answer in full is asked once more: not reached, or reached but
   * no EOSE in time, waiting longer (RETRY_WAIT_MS); closed the question (rate-limited, say: not
   * a log-in), after a pause. What every attempt sent is kept, and anything a relay sent that
   * couldn't be read, on any attempt, is a drop (refused: not asked again).
   */
  async #each(relays: string[], kind: number, pubkey: string, signal: AbortSignal): Promise<RelayRead[]> {
    const filters = kind === FOLLOW_LIST_KIND ? followFilter(pubkey) : [{ kinds: [kind], authors: [pubkey], limit: 2 }];
    const onEvent = (e: Event) => this.see(kind, pubkey, e);
    const ask = async (relay: string, maxWaitMs?: number): Promise<RelayRead> => {
      try {
        const r = await this.#host.reader.query([relay], filters, { ...FOLLOW_READ, signal, onEvent, ...(maxWaitMs ? { maxWaitMs } : {}) });
        for (const e of r.events) this.see(kind, pubkey, e); // (a reader that doesn't tell as they arrive)
        const closed = r.closed ?? [];
        const auth = closed.some((c) => c.startsWith('auth-required'));
        // Their list with a bad signature: something it holds can't be read (a drop).
        const forged = r.events.some((e) => e.kind === kind && e.pubkey === pubkey && !this.#host.verify(e));
        return { relay, reached: true, answered: r.eose > 0, dropped: r.dropped > 0 || forged, auth, closed: r.eose === 0 && closed.length > 0 && !auth, events: r.events };
      } catch {
        return { relay, reached: false, answered: false, dropped: false, auth: false, closed: false, events: [] }; // the reader rejects only if it reached no relay
      }
    };
    const once = async (relay: string): Promise<RelayRead> => {
      const first = await ask(relay);
      if (signal.aborted || first.answered || first.auth || first.dropped) return first;
      if (first.closed) await pause(CLOSED_RETRY_MS, signal);
      const again = await ask(relay, first.closed ? undefined : RETRY_WAIT_MS);
      // (A drop on the first: not asked again, refused.) Reached on either attempt: reached.
      return { ...again, reached: first.reached || again.reached, events: [...first.events, ...again.events] };
    };
    const reads = await Promise.all(relays.map(once));
    await this.settle();
    if (signal.aborted) throw new FollowCancelled('Cancelled');
    return reads;
  }

  /**
   * Every relay asked must have answered in full (EOSE), even asked again: one that didn't may
   * hold a newer list, and must never be sent one built without it. Each refusal names it: a
   * log-in wanted; never reached ("couldn't reach"); reached but closed the question or no EOSE
   * in time ("didn't answer").
   */
  #enough(reads: RelayRead[], pubkey: string, writes: string[], reached: Set<string>, listed: Set<string>, tolerated: Skips): Skipped[] {
    const isWrite = new Set(writes.map((r) => normalizeURL(r)));
    const skipped: Skipped[] = [];
    for (const r of reads) {
      if (r.answered) continue;
      const unlisted = !listed.has(r.relay);
      const why = r.auth ? 'auth' : !reached.has(r.relay) ? 'unreachable' : null;
      // Chosen to be skipped when down, and in no current list: skipped if it never connected
      // in this read, or wants a log-in; else it must answer in full.
      if (why && unlisted && tolerated.has(r.relay)) { skipped.push({ relay: r.relay, why }); continue; }
      // Skipping it is offered only where it would help: down or wanting a log-in, and unlisted
      // (one skipped already would have been skipped just above); not one that connects but is silent.
      if (why === 'auth') throw new RelayRefused(writeRelayAuth(r.relay), r.relay, pubkey, unlisted, 'auth');
      if (why === 'unreachable') throw new RelayRefused(relayUnreachable(r.relay), r.relay, pubkey, unlisted, 'unreachable');
      throw new RelayRefused(isWrite.has(normalizeURL(r.relay)) ? writeRelaySilent(r.relay) : relaySilent(r.relay), r.relay, pubkey, false, 'silent');
    }
    return skipped;
  }



  /** Something a relay sent that couldn't be read (on any attempt): refused, naming it. */
  #noDrops(reads: RelayRead[], kind: number): void {
    const r = reads.find((x) => x.dropped);
    if (r) throw new FollowRefused(relayUnreadable(r.relay, kind));
  }

  /** The write relays a relay list names: refused if one can't be used, or too many. */
  #writes(relayList: Known | null): string[] {
    const w = writeRelays(relayList?.list ?? null);
    if (w.refused !== null) throw new FollowRefused(relayNotUsed(w.refused));
    if (w.tooMany) throw new FollowRefused(TOO_MANY_WRITE_RELAYS);
    return w.relays;
  }

  /**
   * Look for newer lists (relay list, then follow list) everywhere they might be; K is then the
   * base. The relays asked only grow: the configured and signer's relays, `earlier` (every relay
   * an earlier read of this change asked), every relay asked for this person before (it only
   * grows), every relay K's relay list names (as saved, before anything
   * is asked), and every relay any relay list seen names (K's, or one a relay sent, even an older
   * one; every r tag, whatever its marker). Every relay asked for the relay list is asked for the
   * follow list too, and every one must answer both in full, but for one the person chose to skip
   * when it's down, that never connects in this read and isn't configured, the signer's, or named
   * by the newest relay list seen (`skipped`).
   */
  async #read(account: Paired, signal: AbortSignal, earlier: string[] = []): Promise<Read> {
    // However it ends (refused, stopped, failed), skips that no longer hold are ended.
    try { return await this.#readAll(account, signal, earlier); } finally { this.#endStaleSkips(account.pubkey, account.session.bunker.relays); }
  }

  async #readAll(account: Paired, signal: AbortSignal, earlier: string[]): Promise<Read> {
    const pk = account.pubkey;
    // Sofa Market: the host's relays only. The signer's (NIP-46) relays are asked, and sent to, only if
    // the person's own relay list names them (as a write relay, below).
    const home = uniqueRelays(this.#host.relays(), earlier);
    if (!home.length) throw new FollowRefused(NO_FOLLOW_LIST);
    const namedBy = (k: Known | null): string[] => (k ? [...namedRelays(k.list), ...namedBy(k.prev)] : []);
    let saved: Known | null;
    try { saved = this.known(RELAY_LIST_KIND, pk); } catch { throw new FollowRefused(NO_STORAGE); }
    this.#migrateStopped(pk);
    try { this.#host.storage.removeItem(oldToleratedKey(pk)); } catch { /* only tidying: it is never read */ }
    const signer = account.session.bunker.relays;
    const lists: Event[] = []; // every relay list this read was sent (theirs or not: #skipsNow checks)
    const listed = (): Set<string> => new Set(uniqueRelays(this.#host.relays(), account.session.bunker.relays, listedRelays(rk?.list ?? null)));
    // The relay list: from all of them, then from the relays each list seen names (and so on).
    let rk: Known | null = saved;
    let writes: string[] = [];
    const named = new Set<string>(namedBy(saved));
    const rl: RelayRead[] = [];
    const reached = new Set<string>(); // connected, for either question, in this read
    let skips: Skips; // as last checked (the loop ends just after a check)
    for (let round = 0; ; round++) {
      const asked = new Set(rl.map((r) => r.relay));
      // Every relay asked for this person before (it only grows), as it is now.
      const planned = uniqueRelays(home, this.#kept(consultedKey(pk)), writes, [...named]);
      // Counted before any is asked (with all this change has asked: `earlier` is in home); not
      // those chosen to be skipped when down (still asked), so that choice can bring it under.
      skips = this.#skipsNow(pk, signer, lists);
      if (planned.filter((r) => !skips.has(r)).length > MAX_NAMED_RELAYS) throw new FollowRefused(TOO_MANY_NAMED_RELAYS);
      const ask = planned.filter((r) => !asked.has(r));
      if (!ask.length) break;
      if (round > 3) throw new FollowRefused(RELAYS_CHANGED);
      this.#keep(consultedKey(pk), ask); // kept before it is asked: a refusal never shrinks what the next change asks
      const reads = await this.#each(ask, RELAY_LIST_KIND, pk, signal);
      for (const r of reads) if (r.reached) reached.add(r.relay);
      rl.push(...reads);
      for (const r of reads) lists.push(...r.events);
      rk = await this.#knownWritten(RELAY_LIST_KIND, pk);
      this.#skipsNow(pk, signer, lists); // before anything can refuse
      this.#noDrops(rl, RELAY_LIST_KIND);
      writes = this.#writes(rk);
      // Every relay list seen (checked, theirs), not only the newest: a relay one names may hold their newest follow list.
      for (const r of reads) for (const e of r.events) {
        if (e.kind === RELAY_LIST_KIND && e.pubkey === pk && this.#host.verify(e)) for (const w of namedRelays(e)) named.add(w);
      }
      for (const w of namedRelays(rk?.list ?? null)) named.add(w);
    }
    this.#enough(rl, pk, writes, reached, listed(), skips);
    // The follow list, from every relay asked for the relay list (a skipped one too: it may answer now).
    const readFrom = uniqueRelays(rl.map((r) => r.relay));
    const fl = await this.#each(readFrom, FOLLOW_LIST_KIND, pk, signal);
    for (const r of fl) if (r.reached) reached.add(r.relay);
    const known = await this.#knownWritten(FOLLOW_LIST_KIND, pk);
    const tolerated = this.#skipsNow(pk, signer, lists); // before anything can refuse
    this.#noDrops(fl, FOLLOW_LIST_KIND);
    // Both checked again, as things are now: one that connected for either question must have answered both.
    const listedNow = listed();
    const skipped = [...this.#enough(rl, pk, writes, reached, listedNow, tolerated), ...this.#enough(fl, pk, writes, reached, listedNow, tolerated)]
      .filter((x, i, all) => all.findIndex((y) => y.relay === x.relay) === i);
    // Every relay asked answered both in full: sent to the configured relays and where they write.
    const sendTo = uniqueRelays(this.#host.relays(), writes);
    if (!known) throw new FollowRefused(NO_FOLLOW_LIST); // never a list from nothing
    if (known.conflict) throw new FollowRefused(CONFLICT);
    return { known, relayListId: rk?.list.id ?? null, readFrom, sendTo, skipped };
  }

  /** Relays kept under `key` (normal form): NO_STORAGE if unreadable. */
  #kept(key: string): string[] {
    let raw: string | null;
    try { raw = this.#host.storage.getItem(key); } catch { throw new FollowRefused(NO_STORAGE); }
    if (raw === null) return [];
    let list: unknown;
    try { list = JSON.parse(raw); } catch { throw new FollowRefused(NO_STORAGE); }
    if (!Array.isArray(list) || !list.every((r) => typeof r === 'string')) throw new FollowRefused(NO_STORAGE);
    try { return uniqueRelays(list as string[]); } catch { throw new FollowRefused(NO_STORAGE); }
  }

  /** Add `add` to, and take `forget` from, the relays kept under `key` (read back): NO_STORAGE if storage won't. */
  #keep(key: string, add: string[], forget: string[] = []): void {
    const gone = new Set(forget);
    const next = uniqueRelays(this.#kept(key), add).filter((r) => !gone.has(r));
    const value = JSON.stringify(next);
    try {
      this.#host.storage.setItem(key, value);
      if (this.#host.storage.getItem(key) !== value) throw new Error('not kept');
    } catch { throw new FollowRefused(NO_STORAGE); }
  }

  /**
   * The relays the person chose to skip when down (normal form), each with the newest relay list
   * kept when that was chosen (its basis; none for one kept by an earlier build, as a plain
   * address). An entry that can't be read is left out (it is then waited for). NO_STORAGE if unreadable.
   */
  #skips(pubkey: string): Skips {
    let raw: string | null;
    try { raw = this.#host.storage.getItem(toleratedKey(pubkey)); } catch { throw new FollowRefused(NO_STORAGE); }
    const skips: Skips = new Map();
    if (raw === null) return skips;
    let list: unknown;
    try { list = JSON.parse(raw); } catch { throw new FollowRefused(NO_STORAGE); }
    if (!Array.isArray(list)) throw new FollowRefused(NO_STORAGE);
    for (const x of list as unknown[]) {
      const entry = typeof x === 'string' ? { relay: x, after: null } : x as { relay?: unknown; after?: unknown } | null;
      if (!entry || typeof entry.relay !== 'string') continue;
      let r: string;
      try { r = normalizeURL(entry.relay); } catch { continue; }
      const b = entry.after as { created_at?: unknown; id?: unknown } | null | undefined;
      skips.set(r, b && typeof b.created_at === 'number' && typeof b.id === 'string' ? { created_at: b.created_at, id: b.id } : null);
    }
    return skips;
  }

  /** Keep `skips` (read back): NO_STORAGE if storage won't. */
  #putSkips(pubkey: string, skips: Skips): void {
    const known = this.#skipsFor();
    if (skips.size && !known.includes(pubkey)) {
      const list = JSON.stringify([...known, pubkey]);
      try {
        this.#host.storage.setItem(SKIPS_FOR_KEY, list);
        if (this.#host.storage.getItem(SKIPS_FOR_KEY) !== list) throw new Error('not kept');
      } catch { throw new FollowRefused(NO_STORAGE); }
    }
    const value = JSON.stringify([...skips].map(([relay, after]) => ({ relay, after })));
    try {
      this.#host.storage.setItem(toleratedKey(pubkey), value);
      if (this.#host.storage.getItem(toleratedKey(pubkey)) !== value) throw new Error('not kept');
    } catch { throw new FollowRefused(NO_STORAGE); }
  }

  /**
   * The relays still skipped when down for `pubkey`: every check of a skip comes here. One is no
   * longer skipped, for good (taken out now, before anything is answered), once it is configured,
   * one of `signer`, named by the newest relay list kept, or named by any of their signed relay
   * lists in `lists` (each seen as it arrives) that sorts after its basis (date, then the lower id; any, for
   * none). Lists at or before its basis never end it. NO_STORAGE if storage can't read or keep that.
   */
  #skipsNow(pubkey: string, signer: string[], lists: Event[] = []): Skips {
    const skips = this.#skips(pubkey);
    if (!skips.size) return skips;
    let k: Known | null;
    try { k = this.known(RELAY_LIST_KIND, pubkey); } catch { throw new FollowRefused(NO_STORAGE); }
    const listed = new Set(uniqueRelays(this.#host.relays(), signer, listedRelays(k?.list ?? null)));
    const seen = lists.filter((e) => e.kind === RELAY_LIST_KIND && e.pubkey === pubkey && this.#host.verify(e));
    const ended = [...skips].filter(([r, basis]) => listed.has(r) || seen.some((e) => (!basis || isNewerList(e, basis)) && listedRelays(e).includes(r)));
    if (ended.length) {
      for (const [r] of ended) skips.delete(r);
      this.#putSkips(pubkey, skips);
    }
    return skips;
  }

  /** #skipsNow, as best it can (a way out of a read or a change: what went wrong there is what's told). */
  #endStaleSkips(pubkey: string, signer: string[]): void {
    try { this.#skipsNow(pubkey, signer); } catch { /* the next check refuses */ }
  }

  /**
   * The configuration, or an account's signer relays, changed (or may have): every account's skips
   * that no longer hold end now, before anything else can happen (as best it can: each read checks
   * again). `accounts`: those stored, with their signer's relays; any other that has had a skip is
   * checked against the configuration and its newest relay list.
   */
  endStaleSkipsEverywhere(accounts: { pubkey: string; signer: string[] }[]): void {
    const all = new Map(accounts.map((a) => [a.pubkey, a.signer]));
    for (const pk of this.#skipsFor()) if (!all.has(pk)) all.set(pk, []);
    for (const [pk, signer] of all) this.#endStaleSkips(pk, signer);
  }

  /** The accounts that have had a skip (SKIPS_FOR_KEY); none if unreadable. */
  #skipsFor(): string[] {
    try {
      const v: unknown = JSON.parse(this.#host.storage.getItem(SKIPS_FOR_KEY) ?? '[]');
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  }

  /** An earlier version's Stop record (a list, or a map by relay): its relays are checked again, and it goes. NO_STORAGE if storage won't. */
  #migrateStopped(pubkey: string): void {
    let raw: string | null;
    try { raw = this.#host.storage.getItem(legacyStoppedKey(pubkey)); } catch { throw new FollowRefused(NO_STORAGE); }
    if (raw === null) return;
    let v: unknown = null;
    try { v = JSON.parse(raw); } catch { /* unreadable: nothing to bring back */ }
    const relays = (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v) : []).filter((r): r is string => typeof r === 'string');
    const back: string[] = [];
    for (const r of relays) { try { back.push(normalizeURL(r)); } catch { /* not a relay */ } }
    this.#keep(consultedKey(pubkey), back);
    try { this.#host.storage.removeItem(legacyStoppedKey(pubkey)); } catch { throw new FollowRefused(NO_STORAGE); }
  }

  /**
   * The relays `read` skipped may still be: each still chosen to be skipped when down, and not
   * configured, the signer's, or named by the newest relay list kept. False if storage can't say.
   */
  #skipsStand(account: Paired, read: Read): boolean {
    try {
      const skips = this.#skipsNow(account.pubkey, account.session.bunker.relays);
      return read.skipped.every((x) => skips.has(x.relay));
    } catch { return false; }
  }

  /** The last read asked every relay checked for this person by now, and its skips still stand. */
  #relaysStand(account: Paired, read: Read): boolean {
    try { return coversRelays(read.readFrom, this.#kept(consultedKey(account.pubkey))) && this.#skipsStand(account, read); } catch { return false; }
  }

  /**
   * The person confirmed skipping `relay` when it's down (offered only for one not configured,
   * the signer's, or named by the newest relay list). Checked again now, under the account's
   * follow lock (taken only if free: else 'busy'): the account of `pairing` still signed in and
   * the same, and the relay still none of those. Only adds it; it is still asked every time.
   */
  async skipWhenDown(pairing: string | null, relay: string): Promise<'skipping' | 'changed' | 'listed' | 'busy' | 'failed'> {
    const first = this.#host.accountFor(pairing);
    if (!first?.session) return 'changed';
    const pk = first.pubkey;
    let r: string;
    try { r = normalizeURL(relay); } catch { return 'failed'; }
    const work = (): 'skipping' | 'changed' | 'listed' | 'failed' => {
      const account = this.#host.accountFor(pairing); // as it is now, under the lock
      if (!account?.session || account.pubkey !== pk) return 'changed';
      try {
        const skips = this.#skipsNow(pk, account.session.bunker.relays); // those that still hold, as now
        const k = this.known(RELAY_LIST_KIND, pk);
        const listed = uniqueRelays(this.#host.relays(), account.session.bunker.relays, listedRelays(k?.list ?? null));
        if (listed.includes(r)) return 'listed';
        skips.set(r, k ? { created_at: k.list.created_at, id: k.list.id } : null);
        this.#putSkips(pk, skips);
        return 'skipping';
      } catch { return 'failed'; }
    };
    try {
      if (!this.#locks) return work();
      return await this.#locks.request(`sofa-market-follow:${pk}`, { mode: 'exclusive', ifAvailable: true }, async (lock) => (lock ? work() : 'busy')) as 'skipping' | 'changed' | 'listed' | 'busy' | 'failed';
    } finally { this.#endStaleSkips(pk, first.session.bunker.relays); } // however it ends (busy too)
  }

  /** Always wait for `relay` again (Settings): no longer skipped when down. Under the follow lock, only if free (else 'busy'). */
  async alwaysWait(pairing: string | null, relay: string): Promise<'waiting' | 'changed' | 'busy' | 'failed'> {
    const first = this.#host.accountFor(pairing);
    if (!first) return 'changed';
    const pk = first.pubkey;
    let r: string;
    try { r = normalizeURL(relay); } catch { return 'failed'; }
    const work = (): 'waiting' | 'changed' | 'failed' => {
      const account = this.#host.accountFor(pairing); // as it is now, under the lock
      if (account?.pubkey !== pk) return 'changed';
      try {
        const skips = this.#skipsNow(pk, account.session?.bunker.relays ?? []); // those that still hold, as now
        if (skips.delete(r)) this.#putSkips(pk, skips);
        return 'waiting';
      } catch { return 'failed'; }
    };
    try {
      if (!this.#locks) return work();
      return await this.#locks.request(`sofa-market-follow:${pk}`, { mode: 'exclusive', ifAvailable: true }, async (lock) => (lock ? work() : 'busy')) as 'waiting' | 'changed' | 'busy' | 'failed';
    } finally { this.#endStaleSkips(pk, first.session?.bunker.relays ?? []); } // however it ends (busy too)
  }

  /**
   * For Settings: the relays checked for `pubkey`'s lists that may be skipped when down (not
   * configured, the signer's, named by K's relay list, or skipped already), and those skipped
   * when down. Null if storage can't be read.
   */
  relaysChecked(pubkey: string, signerRelays: string[]): { skippable: string[]; skipped: string[] } | null {
    try {
      const listed = new Set(uniqueRelays(this.#host.relays(), signerRelays, listedRelays(this.known(RELAY_LIST_KIND, pubkey)?.list ?? null)));
      // This read may end skips that no longer hold (and keep that): every check of one does.
      const tolerated = this.#skipsNow(pubkey, signerRelays);
      return { skippable: this.#kept(consultedKey(pubkey)).filter((r) => !listed.has(r) && !tolerated.has(r)), skipped: [...tolerated.keys()] };
    } catch { return null; }
  }



  /**
   * Step one: read, and work out the change from K (to show in the confirmation). Nothing is
   * signed or sent. A list too big to sign, or dated too far ahead, is refused here.
   */
  async prepare(pubkey: string, action: FollowAction, pairing: string | null, signal?: AbortSignal): Promise<FollowPlan> {
    const account = this.#account(pairing);
    const stop = this.#guard(account.pubkey, signal);
    try {
      const { known, readFrom, skipped } = await this.#read(account, stop.signal);
      if (stop.signal.aborted || !this.#host.accountFor(pairing)) throw new FollowCancelled('Accounts changed on this TV');
      const base = known.list;
      const tags = changedTags(base, pubkey, action);
      // Dated by the relays' time (never this TV's clock alone), as it will be when confirmed.
      if (tags) { this.#template(base, tags, account.pubkey, await this.#witness(account.pubkey, stop.signal)); this.#notTooMany(known); }
      // The skips the question will name, as they stand now (the clock check takes time).
      const skips = this.#skipsNow(account.pubkey, account.session.bunker.relays);
      if (!skipped.every((x) => skips.has(x.relay))) throw new FollowRefused(RELAYS_CHANGED);
      return { pubkey, action, pairing, base, tags, resend: !tags && resendable(known, pubkey), count: followCount(base), readFrom, skipped };
    } finally {
      stop.done();
      this.#endStaleSkips(account.pubkey, account.session.bunker.relays); // however it ends
    }
  }

  /** A new change on K: refused if MAX_CHAIN of this TV's changes are already waiting for a relay to confirm them. */
  #notTooMany(k: Known): void {
    if (waiting(k) >= MAX_CHAIN) throw new FollowRefused(TOO_MANY_WAITING);
  }

  /**
   * The list to sign: K with the change, dated max(K + 1, min(now, `witness`)), where `witness`
   * is the relays' time (#witness): this TV's clock never dates it later than that, though K
   * dated later (another device's clock ahead) is followed, one second after it. Refused if too
   * big, or dated more than MAX_AHEAD_S past `witness`.
   */
  #template(base: Event, tags: string[][], pubkey: string, witness: number): EventTemplate {
    const template = followListTemplate(base, tags, Math.min(this.#host.now(), witness));
    if (template.created_at > witness + MAX_AHEAD_S) throw new FollowRefused(FUTURE_DATED);
    if (!fitsPhoneSigning(template, pubkey)) throw new FollowRefused(TOO_BIG);
    return template;
  }

  /**
   * Step two, once confirmed: under the lock, read again (K must be the list confirmed), work out
   * the change from K, sign it on the phone (or, for this TV's own unconfirmed change, take it as
   * it is), read once more, make it K (kept before it is sent), and send, G checked before each
   * send. Only who and what (`plan.pubkey`, `plan.action`) and the list confirmed come from the plan.
   */
  async commit(plan: FollowPlan, signal?: AbortSignal): Promise<FollowDone> {
    const account = this.#account(plan.pairing);
    const stop = this.#guard(account.pubkey, signal);
    try {
      const run = await this.#locks!.request(`sofa-market-follow:${account.pubkey}`, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
        if (!lock) throw new FollowRefused(BUSY);
        return await this.#commitHeld(plan, account, stop.signal);
      });
      return run as FollowDone;
    } finally {
      stop.done();
      // However it ends (busy, refused, stopped, failed, sent), skips that no longer hold are ended.
      this.#endStaleSkips(account.pubkey, account.session.bunker.relays);
    }
  }

  /**
   * The relays' time, as notes from other people show it: checked notes from at least WITNESSES
   * people other than whoever is signed in now, each dated no more than 10 minutes before this
   * TV's clock and no more than 10 minutes after it (each person's newest), and their median
   * (the lower of the middle two). Several people, so no one clock (or one note dated ahead)
   * decides it. Those seen this session (anything checked: listings, profiles) are enough if their
   * median is within FRESH_WITNESS_S of this TV's clock; otherwise the configured relays are
   * asked for notes too (up to WITNESS_NOTES each). Too few: "Couldn't check this TV's clock against the relays".
   */
  async #witness(pubkey: string, signal: AbortSignal): Promise<number> {
    const now = this.#host.now(), since = now - CLOCK_WINDOW_S, until = now + MAX_AHEAD_S;
    const newest = new Map<string, number>();
    const take = (who: string, at: number) => {
      if (who !== pubkey && at >= since && at <= until && at > (newest.get(who) ?? -Infinity)) newest.set(who, at);
    };
    const median = (): number => { const at = [...newest.values()].sort((a, b) => a - b); return at[Math.floor((at.length - 1) / 2)]!; };
    for (const r of this.#host.recentFromOthers(pubkey, since, until)) take(r.pubkey, r.at);
    if (newest.size >= WITNESSES && Math.abs(median() - now) <= FRESH_WITNESS_S) return median();
    // Many notes from each relay, so one busy person can't crowd the others out (each counts once);
    // too few people, and each relay is asked once more, for the notes before the oldest it sent.
    const notes = async (relay: string, before: number): Promise<Event[]> => {
      const { events } = await this.#host.reader.query([relay], [{ kinds: [1], since, until: before, limit: WITNESS_NOTES }], { signal, maxEventsPerRelay: WITNESS_NOTES, maxChars: 4_000_000 })
        .catch(() => ({ events: [] as Event[] }));
      return events.filter((e) => e.kind === 1 && this.#host.verify(e));
    };
    const relays = uniqueRelays(this.#host.relays());
    const pages = await Promise.all(relays.map((r) => notes(r, until)));
    if (signal.aborted) throw new FollowCancelled('Cancelled');
    for (const page of pages) for (const e of page) take(e.pubkey, e.created_at);
    if (newest.size < WITNESSES) {
      const more = await Promise.all(relays.map((r, i) => {
        const oldest = Math.min(...pages[i]!.map((e) => e.created_at));
        return pages[i]!.length && oldest - 1 >= since ? notes(r, oldest - 1) : Promise.resolve([]);
      }));
      if (signal.aborted) throw new FollowCancelled('Cancelled');
      for (const page of more) for (const e of page) take(e.pubkey, e.created_at);
    }
    if (newest.size < WITNESSES) throw new FollowRefused(CLOCK_UNCHECKED);
    return median();
  }

  async #commitHeld(plan: FollowPlan, account: Paired, signal: AbortSignal): Promise<FollowDone> {
    const pk = account.pubkey;
    const { pubkey: who, action } = plan;
    const done: FollowDone = action === 'follow' ? 'followed' : 'unfollowed';
    const stillHere = () => !signal.aborted && !!this.#host.accountFor(plan.pairing);
    const first = await this.#read(account, signal, plan.readFrom);
    if (!stillHere()) throw new FollowCancelled('Accounts changed on this TV');
    if (first.known.list.id !== plan.base.id) throw new FollowRefused(CHANGED_BEFORE);
    if (!coversRelays(first.readFrom, plan.readFrom)) throw new FollowRefused(RELAYS_CHANGED);
    // A relay skipped now that the question didn't name: asked again, so the next question names it.
    const shown = (read: Read) => read.skipped.every((x) => plan.skipped.some((y) => y.relay === x.relay));
    if (!shown(first)) throw new FollowRefused(RELAYS_CHANGED);
    // G, with K as it is now (another window may have moved it), and the relay list unchanged.
    const kNow = (): Known | null => { try { return this.known(FOLLOW_LIST_KIND, pk); } catch { return null; } };
    const relayListNow = (): string | null | undefined => { try { return this.known(RELAY_LIST_KIND, pk)?.list.id ?? null; } catch { return undefined; } };
    const relaysNow = (): boolean => relayListNow() === first.relayListId;
    const tags = changedTags(first.known.list, who, action);
    let event: VerifiedEvent, parent: Event;
    if (!tags) {
      // Already in K: only this TV's own unconfirmed change is sent again, from its own parent.
      if (!resendable(first.known, who)) {
        if (plan.resend) return 'saved'; // confirmed since it was asked about
        throw new FollowRefused(NOTHING_TO_CHANGE);
      }
      event = first.known.list as VerifiedEvent;
      parent = first.known.parent!;
      // (Dated too far ahead of the relays' time: checked, as every list is, just before sending.)
    } else {
      parent = first.known.list;
      const template = this.#template(parent, tags, pk, await this.#witness(pk, signal));
      if (!mayGo(kNow(), template, parent, who, action) || !relaysNow()) throw new FollowRefused(CHANGED_MEANWHILE);
      try {
        event = await this.#host.signOnPhone(template, plan.pairing, signal);
      } catch (e) {
        if (signal.aborted || !this.#host.accountFor(plan.pairing)) throw new FollowCancelled('Accounts changed on this TV');
        if (e instanceof PairingCancelled || e instanceof PairingOverBudget || e instanceof SignatureRefused || e instanceof FollowCancelled) throw e;
        throw new FollowRefused(PHONE_REFUSED);
      }
      if (!signedAsAsked(event, template, pk)) throw new FollowRefused('Your phone signed something other than what was asked, so nothing was sent');
    }
    // Anything newer, anywhere? (The read takes it into K; G then says no.)
    const again = await this.#read(account, signal, first.readFrom).catch((e: unknown) => {
      if (e instanceof FollowRefused && e.message === CONFLICT) throw new FollowRefused(CHANGED_MEANWHILE);
      throw e;
    });
    if (!coversRelays(again.readFrom, first.readFrom) || again.relayListId !== first.relayListId || !shown(again)) throw new FollowRefused(RELAYS_CHANGED);
    if (!stillHere()) throw new FollowCancelled('Accounts changed on this TV');
    // The relays' time again, just before sending (this TV's clock may have been changed while
    // the phone was signing): nothing is sent dated later than it, or than one second after the
    // list it replaces (if that is later), and never more than MAX_AHEAD_S past it.
    const witness = await this.#witness(pk, signal);
    if (event.created_at > Math.min(Math.max(parent.created_at + 1, witness), witness + MAX_AHEAD_S)) {
      // This TV's own unconfirmed change stays K (it may have reached a relay): the next change
      // builds on it. Not sent now.
      if (!tags) throw new FollowRefused(event.created_at > witness + MAX_AHEAD_S ? FUTURE_DATED : KEPT_FOR_NEXT);
      throw new FollowRefused(FUTURE_DATED);
    }
    // Every relay checked for this person by now (another read may have added one) was asked in
    // the last read, and its skips still stand: here, and again before each send.
    const relaysStand = () => this.#relaysStand(account, again);
    if (!relaysStand()) throw new FollowRefused(RELAYS_CHANGED);
    if (!stillHere()) throw new FollowCancelled('Accounts changed on this TV');
    // I2, with G: a new change becomes K (kept, read back) before anything is sent, only if K is
    // still its parent and the relay list the one read.
    if (tags) {
      const adopt = (k: Known | null): Known | null => {
        if (k?.list.id === event.id) return null; // already (a write that wasn't read back, tried again)
        if (relayListNow() !== first.relayListId || !relaysStand()) throw new FollowRefused(RELAYS_CHANGED);
        if (!mayGo(k, event, parent, who, action)) throw new FollowRefused(CHANGED_MEANWHILE);
        if (waiting(k) >= MAX_CHAIN) throw new FollowRefused(TOO_MANY_WAITING);
        return adoptKnown(k, event, parent);
      };
      try {
        await this.#update(FOLLOW_LIST_KIND, pk, (k) => ({ next: adopt(k), done: null }));
      } catch (e) {
        if (e instanceof FollowRefused) throw e;
        if (!(e instanceof StorageUnsure)) throw new FollowRefused(NO_STORAGE);
        // Written but not read back: it may be K now. Taken as K (this window), never sent; the next change waits for storage.
        await this.#settleK(pk, (k) => { try { return adopt(k); } catch { return null; } }, adoptKnown(first.known, event, parent));
        throw new FollowRefused(MAYBE_SAVED);
      }
    }
    // G and the account, right before each send.
    const go = () => mayGo(kNow(), event, parent, who, action) && relaysNow() && relaysStand();
    const mayPublish = () => !signal.aborted && samePairing(loadAccount(this.#host.storage), account) && go();
    const sendTo = again.sendTo; // where the last read finished
    let result: PublishResult;
    try {
      result = await this.#host.publish(event, sendTo, { signal, mayPublish });
    } catch {
      throw new FollowRefused(MAYBE_SAVED);
    }
    const refused = new Set((result.rejected ?? []).map((r) => normalizeURL(r)));
    const rejected = !result.ok.length && result.sent.length > 0 && result.sent.every((r) => refused.has(normalizeURL(r)));
    const gone = rejected || !result.sent.length;
    const stillGo = go();
    // Settle K: confirmed by an OK; a new change that certainly never reached a relay is undone
    // (unless a relay has confirmed it meanwhile). Storage that won't take it: unsettled.
    let kept = true;
    if (result.ok.length) kept = await this.#settleK(pk, (k) => settleKnown(k, event, 'ok'), { ...first.known, list: event, parent, confirmed: true, conflict: null });
    else if (gone && tags) kept = await this.#settleK(pk, (k) => settleKnown(k, event, 'gone'), first.known);
    const after = kNow();
    const confirmed = result.ok.length > 0 || (after?.list.id === event.id && after.confirmed);
    if (!kept && !confirmed) throw new FollowRefused(MAYBE_SAVED);
    if (!stillGo) {
      if (result.sent.length && !rejected) throw new FollowRefused(CHANGED_WHILE_SENDING);
      throw new FollowRefused(relaysNow() && relaysStand() ? CHANGED_MEANWHILE : RELAYS_CHANGED);
    }
    if (!stillHere()) {
      if (result.sent.length && !rejected) throw new FollowRefused(MAYBE_SAVED);
      throw new FollowCancelled('Accounts changed on this TV');
    }
    if (!confirmed) throw new FollowRefused(rejected ? REJECTED : result.sent.length ? MAYBE_SAVED : NOT_SENT);
    return done;
  }
}
