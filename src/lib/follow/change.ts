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
 *   list from all of them. Every write relay must be one this TV uses and must answer (EOSE).
 *   Any relay reached that doesn't finish its answer (no EOSE in time, closed, cut off) refuses:
 *   it might hold a newer list. One that can't be reached at all is unavailable: of the
 *   host's relays, one may be when there are three or more. Anything dropped
 *   refuses. The list is sent only to relays whose read finished (the last read before sending).
 * - The clock: a note from someone else dated within 10 minutes of this TV's clock (either way)
 *   must have been seen, and this TV's clock never dates the list more than a minute past the
 *   newest one (K dated later is followed, one second after it, up to 10 minutes ahead).
 * - Delivery: a relay's OK confirms it. Certainly never delivered (refused by every relay it
 *   reached, or a new change that never left): K goes back to what it was. No answer: K stays,
 *   unconfirmed, and the same Follow again sends it again (no new signature).
 */
import type { Event, EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import { normalizeURL } from 'nostr-tools/utils';
import {
  adoptKnown, changedTags, coversRelays, MAX_CHAIN, waiting, FOLLOW_LIST_KIND, FOLLOW_READ, followCount, followFilter, followsIn, followListTemplate, fitsPhoneSigning, loadKnown, mayGo, observeKnown, RELAY_LIST_KIND, saveKnown,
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
/** Signed out, or signed in as someone else, or stopped: nothing more is done. */
export class FollowCancelled extends Error {}

export const NO_FOLLOW_LIST = 'Couldn’t load your follow list, so nothing was changed';
export const NOT_IN_FULL = 'Your follow list couldn’t be read in full, so nothing was changed';
export const NO_RELAY_LIST = 'Couldn’t read your relay list, so nothing was changed';
export const RELAY_LIST_NOT_IN_FULL = 'Your relay list couldn’t be read in full, so nothing was changed';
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
export const RELAYS_INCOMPLETE = 'Couldn’t check all your relays, so nothing was changed. Try again';
export const CLOCK_UNCHECKED = 'Couldn’t check this TV’s clock against the relays, so nothing was changed. Check the TV’s date and time, then try again';
export const RELAYS_CHANGED = 'Your relays changed while this was under way, so nothing was sent. Try again';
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

const named = (relay: string): string => plainLine(relay, 60) || 'one of your relays';
export const writeRelaySilent = (relay: string): string => `Your relay ${named(relay)} didn’t answer, so nothing was changed`;
export const writeRelayAuth = (relay: string): string => `Your relay ${named(relay)} wants this TV to log in before it reads, which it can’t, so nothing was changed`;
export const relayNotUsed = (relay: string): string => `Your relay list names ${named(relay)}, which this TV won’t use (only public wss:// relays), so nothing was changed`;

/** A new list is dated max(now, K + 1): more than this past `now` (K dated in the future), and nothing is changed (s). */
export const MAX_AHEAD_S = 10 * 60;
/** The clock check: a note from someone else dated no more than this before this TV's clock (or MAX_AHEAD_S after it) (s). */
export const CLOCK_WINDOW_S = 10 * 60;
/** A new list is never dated more than this past the newest note from someone else that the relays gave (s). */
export const PAST_NEWEST_S = 60;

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
  /** The newest checked event by someone other than `pubkey`, dated from `since` to `until`, seen this session (its created_at; null: none). (The clock check.) */
  newestFromOthers(pubkey: string, since: number, until: number): number | null;
}

/** One relay's answer to one question: `reached` false, it couldn't be connected to at all. */
interface RelayRead { relay: string; reached: boolean; answered: boolean; dropped: boolean; auth: boolean }

interface Read { known: Known; relayListId: string | null; readFrom: string[]; sendTo: string[] }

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

  /** Ask each relay on its own; every list that arrives goes into K, even if the read is then stopped. */
  async #each(relays: string[], kind: number, pubkey: string, signal: AbortSignal): Promise<RelayRead[]> {
    const filters = kind === FOLLOW_LIST_KIND ? followFilter(pubkey) : [{ kinds: [kind], authors: [pubkey], limit: 2 }];
    const onEvent = (e: Event) => this.see(kind, pubkey, e);
    const reads = await Promise.allSettled(relays.map((r) => this.#host.reader.query([r], filters, { ...FOLLOW_READ, signal, onEvent })));
    for (const r of reads) if (r.status === 'fulfilled') for (const e of r.value.events) this.see(kind, pubkey, e); // (a reader that doesn't tell as they arrive)
    await this.settle();
    if (signal.aborted) throw new FollowCancelled('Cancelled');
    return reads.map((r, i) => (r.status === 'fulfilled'
      ? { relay: relays[i]!, reached: true, answered: r.value.eose > 0, dropped: r.value.dropped > 0, auth: (r.value.closed ?? []).some((c) => c.startsWith('auth-required')) }
      : { relay: relays[i]!, reached: false, answered: false, dropped: false, auth: false })); // the reader rejects only if it reached no relay
  }

  /**
   * Enough relays answered? Every write relay must (else refused, naming it). Any other relay
   * reached that didn't finish its answer (no EOSE in time, closed, cut off) refuses: it may hold
   * a newer list, and must never be sent one built without it. One that couldn't be reached at
   * all is unavailable (and isn't sent to): of the host's relays, one may be when there are
   * three or more of them.
   */
  #enough(reads: RelayRead[], home: string[], writes: string[], otherwise: string): void {
    const mustAnswer = new Set(writes.map((r) => normalizeURL(r)));
    for (const r of reads) {
      if (r.answered || !mustAnswer.has(normalizeURL(r.relay))) continue;
      throw new FollowRefused(r.auth ? writeRelayAuth(r.relay) : writeRelaySilent(r.relay));
    }
    if (reads.some((r) => r.reached && !r.answered)) throw new FollowRefused(RELAYS_INCOMPLETE);
    if (reads.filter((r) => !r.answered).length > (home.length >= 3 ? 1 : 0)) throw new FollowRefused(otherwise);
  }

  /** The write relays a relay list names: refused if one can't be used, or too many. */
  #writes(relayList: Known | null): string[] {
    const w = writeRelays(relayList?.list ?? null);
    if (w.refused !== null) throw new FollowRefused(relayNotUsed(w.refused));
    if (w.tooMany) throw new FollowRefused(TOO_MANY_WRITE_RELAYS);
    return w.relays;
  }

  /** Look for newer lists (relay list, then follow list) everywhere they might be; K is then the base. */
  async #read(account: Paired, signal: AbortSignal): Promise<Read> {
    const pk = account.pubkey;
    // Sofa Market: the host's relays only. The signer's (NIP-46) relays are asked, and sent to, only if
    // the person's own relay list names them (as a write relay, below).
    const home = uniqueRelays(this.#host.relays());
    if (!home.length) throw new FollowRefused(NO_FOLLOW_LIST);
    // The relay list: from the configured and signer's relays, then from those K's names (and so on).
    let rk: Known | null = null;
    let writes: string[] = [];
    const rl: RelayRead[] = [];
    for (let round = 0; ; round++) {
      const asked = new Set(rl.map((r) => normalizeURL(r.relay)));
      const ask = uniqueRelays(round === 0 ? home : [], writes).filter((r) => !asked.has(normalizeURL(r)));
      if (!ask.length) break;
      if (round > 3) throw new FollowRefused(RELAYS_CHANGED);
      rl.push(...await this.#each(ask, RELAY_LIST_KIND, pk, signal));
      rk = await this.#knownWritten(RELAY_LIST_KIND, pk);
      if (rl.some((r) => r.dropped)) throw new FollowRefused(RELAY_LIST_NOT_IN_FULL);
      writes = this.#writes(rk);
    }
    this.#enough(rl, home, writes, NO_RELAY_LIST);
    // The follow list, from all of them.
    const readFrom = uniqueRelays(home, writes);
    const fl = await this.#each(readFrom, FOLLOW_LIST_KIND, pk, signal);
    const known = await this.#knownWritten(FOLLOW_LIST_KIND, pk);
    if (fl.some((r) => r.dropped)) throw new FollowRefused(NOT_IN_FULL);
    this.#enough(fl, home, writes, NO_FOLLOW_LIST);
    // Sent only where this read finished (one that couldn't be reached is left out).
    const finished = new Set(fl.filter((r) => r.answered).map((r) => normalizeURL(r.relay)));
    const sendTo = uniqueRelays(this.#host.relays(), writes).filter((r) => finished.has(normalizeURL(r)));
    if (!known) throw new FollowRefused(NO_FOLLOW_LIST); // never a list from nothing
    if (known.conflict) throw new FollowRefused(CONFLICT);
    return { known, relayListId: rk?.list.id ?? null, readFrom, sendTo };
  }

  /**
   * Step one: read, and work out the change from K (to show in the confirmation). Nothing is
   * signed or sent. A list too big to sign, or dated too far ahead, is refused here.
   */
  async prepare(pubkey: string, action: FollowAction, pairing: string | null, signal?: AbortSignal): Promise<FollowPlan> {
    const account = this.#account(pairing);
    const stop = this.#guard(account.pubkey, signal);
    try {
      const { known, readFrom } = await this.#read(account, stop.signal);
      if (stop.signal.aborted || !this.#host.accountFor(pairing)) throw new FollowCancelled('Accounts changed on this TV');
      const base = known.list;
      const tags = changedTags(base, pubkey, action);
      if (tags) { this.#template(base, tags, account.pubkey); this.#notTooMany(known); }
      return { pubkey, action, pairing, base, tags, resend: !tags && resendable(known, pubkey), count: followCount(base), readFrom };
    } finally { stop.done(); }
  }

  /** A new change on K: refused if MAX_CHAIN of this TV's changes are already waiting for a relay to confirm them. */
  #notTooMany(k: Known): void {
    if (waiting(k) >= MAX_CHAIN) throw new FollowRefused(TOO_MANY_WAITING);
  }

  /**
   * The list to sign: K with the change, dated max(K + 1, min(now, `latest`)): this TV's clock
   * never takes it past `latest` (the clock check's: a minute past the newest note the relays
   * gave), though K dated later (another device's clock ahead) is followed, one second after it.
   * Refused if too big, or dated more than MAX_AHEAD_S past this TV's clock.
   */
  #template(base: Event, tags: string[][], pubkey: string, latest = Infinity): EventTemplate {
    const now = this.#host.now();
    const template = followListTemplate(base, tags, Math.min(now, latest));
    if (template.created_at > now + MAX_AHEAD_S) throw new FollowRefused(FUTURE_DATED);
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
        return this.#commitHeld(plan, account, stop.signal);
      });
      return run as FollowDone;
    } finally { stop.done(); }
  }

  /**
   * This TV's clock is trusted only within 10 minutes of the relays': a checked note from someone
   * else (not whoever is signed in now), dated no more than 10 minutes before this clock and no
   * more than 10 minutes after it, must have been seen. Gives the newest such note's date: the
   * new list is never dated more than PAST_NEWEST_S past it. One seen this session (anything
   * checked: listings, profiles) recent enough that it caps nothing is enough; otherwise the
   * configured relays are asked for a few notes.
   */
  async #clockChecked(pubkey: string, signal: AbortSignal): Promise<number> {
    const now = this.#host.now(), since = now - CLOCK_WINDOW_S, until = now + MAX_AHEAD_S;
    let newest = this.#host.newestFromOthers(pubkey, since, until);
    if (newest !== null && newest + PAST_NEWEST_S >= now) return newest;
    const { events } = await this.#host.reader.query(this.#host.relays(), [{ kinds: [1], since, until, limit: 3 }], { signal, maxEventsPerRelay: 3, maxChars: 300_000 })
      .catch(() => ({ events: [] as Event[] }));
    if (signal.aborted) throw new FollowCancelled('Cancelled');
    const fits = (e: Event) => e.kind === 1 && e.pubkey !== pubkey && e.created_at >= since && e.created_at <= until && this.#host.verify(e);
    for (const e of events) if (fits(e) && (newest === null || e.created_at > newest)) newest = e.created_at;
    if (newest === null) throw new FollowRefused(CLOCK_UNCHECKED);
    return newest;
  }

  async #commitHeld(plan: FollowPlan, account: Paired, signal: AbortSignal): Promise<FollowDone> {
    const pk = account.pubkey;
    const { pubkey: who, action } = plan;
    const done: FollowDone = action === 'follow' ? 'followed' : 'unfollowed';
    const stillHere = () => !signal.aborted && !!this.#host.accountFor(plan.pairing);
    const first = await this.#read(account, signal);
    if (!stillHere()) throw new FollowCancelled('Accounts changed on this TV');
    if (first.known.list.id !== plan.base.id) throw new FollowRefused(CHANGED_BEFORE);
    if (!coversRelays(first.readFrom, plan.readFrom)) throw new FollowRefused(RELAYS_CHANGED);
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
      // Dated too far ahead (this TV's clock was, when it was made): never sent again; K goes back.
      if (event.created_at > this.#host.now() + MAX_AHEAD_S) {
        await this.#settleK(pk, (k) => settleKnown(k, event, 'gone'), first.known.prev ?? first.known);
        throw new FollowRefused(FUTURE_DATED);
      }
    } else {
      parent = first.known.list;
      const newest = await this.#clockChecked(pk, signal);
      const template = this.#template(parent, tags, pk, newest + PAST_NEWEST_S);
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
    const again = await this.#read(account, signal).catch((e: unknown) => {
      if (e instanceof FollowRefused && e.message === CONFLICT) throw new FollowRefused(CHANGED_MEANWHILE);
      throw e;
    });
    if (!coversRelays(again.readFrom, first.readFrom) || again.relayListId !== first.relayListId) throw new FollowRefused(RELAYS_CHANGED);
    if (!stillHere()) throw new FollowCancelled('Accounts changed on this TV');
    // I2, with G: a new change becomes K (kept, read back) before anything is sent, only if K is
    // still its parent and the relay list the one read.
    if (tags) {
      const adopt = (k: Known | null): Known | null => {
        if (k?.list.id === event.id) return null; // already (a write that wasn't read back, tried again)
        if (relayListNow() !== first.relayListId) throw new FollowRefused(RELAYS_CHANGED);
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
    const go = () => mayGo(kNow(), event, parent, who, action) && relaysNow();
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
      throw new FollowRefused(relaysNow() ? CHANGED_MEANWHILE : RELAYS_CHANGED);
    }
    if (!stillHere()) {
      if (result.sent.length && !rejected) throw new FollowRefused(MAYBE_SAVED);
      throw new FollowCancelled('Accounts changed on this TV');
    }
    if (!confirmed) throw new FollowRefused(rejected ? REJECTED : result.sent.length ? MAYBE_SAVED : NOT_SENT);
    return done;
  }
}
