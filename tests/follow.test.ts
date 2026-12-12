/**
 * Follow and Unfollow (FOLLOWING, on in this version), ported from Sofa Live's tests/follow.test.ts
 * with its rules: the relay list and follow list read relay by relay, in full; the base is the newest
 * signed list seen anywhere in the read (or the last this TV sent), and never older than the newest
 * ever seen (K, kept, even when refused); one change at a time across windows (Web Locks), with
 * sign-out and switching accounts waiting their turn; the change worked out from what was read, never
 * from the caller; read again before sending; the account checked before each send. The relays,
 * phone, locks and publishing are fakes (or the real reader and publisher over fake sockets): nothing
 * is posted. The editor runs here under a small stand-in for the app (`tv`), as Live's tests run it
 * under LiveApp; tests/follow-ui.test.ts runs it in Sofa Market itself.
 */
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import { verifyEvent } from 'nostr-tools/pure';
import { bytesToHex, normalizeURL } from 'nostr-tools/utils';
import type { Filter } from 'nostr-tools/filter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUSY, CHANGED_BEFORE, CHANGED_MEANWHILE, CHANGED_WHILE_SENDING, CLOCK_UNCHECKED, CONFLICT, TOO_MANY_WAITING, FollowCancelled, FollowEditor, FollowRefused, FUTURE_DATED, MAYBE_SAVED, NO_FOLLOW_LIST, NO_LOCKS, NO_STORAGE,
  NOT_SENT, NOTHING_TO_CHANGE, PAIR_AGAIN, REJECTED, RELAYS_CHANGED, relayNotUsed, KEPT_FOR_NEXT, MAX_NAMED_RELAYS, FOLLOW_IN_PROGRESS, consultedKey, RelayRefused, toleratedKey, SKIPS_FOR_KEY, skippedRelay, relaySilent, relayUnreachable, relayUnreadable, TOO_MANY_NAMED_RELAYS, RETRY_WAIT_MS, CLOSED_RETRY_MS, WITNESS_NOTES, TOO_BIG, TOO_MANY_WRITE_RELAYS, writeRelayAuth, writeRelaySilent,
  stillListed,
  type FollowDone, type FollowPlan,
} from '../src/lib/follow/change';
import {
  adoptKnown, changedTags, coversRelays, FOLLOW_LIST_KIND, FOLLOW_READ, followFilter, followsOf, MAX_CHAIN, waiting, fitsPhoneSigning, followListTemplate, knownKey, listAge, loadKnown, MAX_WRITE_RELAYS, mayGo, newestFollowList, observeKnown, sameTags, saveKnown, settleKnown,
  SIGN_MAX_BYTES, StorageBroken, unconfirmed, writeRelays, type FollowAction, type Known,
} from '../src/lib/follow/edit';
import { PairingCancelled, pairingId, PhoneSilent, publishFollowList as publishToRelays, SignatureRefused, signOnPhone, type Account, type PublishOptions, type PublishResult } from '../src/lib/follow/phone';
import { MAX_MESSAGE_CHARS, signedEvent, SocketReader, type QueryResult, type RelayReader } from '../src/lib/follow/reader';
import { IDENTITY_KEY, loadAccount, PAIRED_KEY } from '../src/lib/market/accounts';
import { defaultSignerDeps, type SignerDeps } from '../src/lib/nostr/signer';
import { FakeBus, FakeLocks } from './helpers/locks';
import { FakeSocket } from './helpers/follow-socket';

const NOW = 1_800_000_000;
interface Person { sk: Uint8Array; pk: string }
const person = (): Person => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) }; };
const me = person(), host = person(), friend = person(), other = person(), stranger = person();
const A = person(), B = person(), C = person(), D = person();
const R = ['wss://a.example.org', 'wss://b.example.org', 'wss://c.example.org'];
/** A fourth relay Follow uses (Live's tests had it as the signer's; in Sofa Market the signer's relays aren't used, so it is configured). */
const SIGNER_RELAY = 'wss://signer.example.org';
const ALL = [...R, SIGNER_RELAY];
/** The phone's own (NIP-46) relay: Sofa Market never asks it about, or sends it, a follow list unless the person's relay list names it. */
const PHONE_RELAY = 'wss://phone-only.example.org';
const PHONE = person();
const SESSION = { clientSecret: 'c'.repeat(64), bunker: { pubkey: PHONE.pk, relays: [R[0]!, PHONE_RELAY] } };
const ME: Account = { pubkey: me.pk, pairedAt: 1, session: SESSION };
/** Who is signed in, as Sofa Market keeps it: the active key, and the accounts on this TV with their pairings. */
function storeAccount(store: Map<string, string>, account: Account | null, others: Account[] = []) {
  if (!account) { store.delete(IDENTITY_KEY); return; }
  store.set(IDENTITY_KEY, account.pubkey);
  const list = [account, ...others].map((a, i) => ({ pubkey: a.pubkey, usedAt: 10 - i, follows: true, ...(a.session ? { pairedAt: a.pairedAt, session: a.session } : {}) }));
  store.set(PAIRED_KEY, JSON.stringify(list));
}

/** A follow list as other clients write them: relay hints, petnames, t and a tags, unknown ones, relay JSON in content. */
const RICH_TAGS = [
  ['p', friend.pk, 'wss://friend.example.org', 'Friendly'],
  ['t', 'music'],
  ['p', other.pk],
  ['a', `30311:${other.pk}:show`, 'wss://x.example.org'],
  ['whatever', 'x', '', 'y'],
];
const RELAY_JSON = '{"wss://a.example.org":{"read":true,"write":true}}';
const list = (tags: string[][], at: number, content = RELAY_JSON, by = me) => finalizeEvent({ kind: 3, created_at: at, tags, content }, by.sk);
const follows = (people: { pk: string }[], at: number) => list(people.map((p) => ['p', p.pk]), at, '');
/** The relays skipped when down kept in `t`'s storage (each entry a plain address, or { relay, after }). */
const skippedNow = (t: { store: Map<string, string> }): string[] => JSON.parse(t.store.get(toleratedKey(me.pk)) ?? '[]').map((x: string | { relay: string }) => (typeof x === 'string' ? x : x.relay));
const relayList = (tags: string[][], at = NOW - 100, by = me) => finalizeEvent({ kind: 10002, created_at: at, tags, content: '' }, by.sk);
/** Someone’s note, dated now by this TV’s clock. */
const note = (at = NOW, by = stranger) => finalizeEvent({ kind: 1, created_at: at, tags: [], content: 'hello' }, by.sk);
/** Three people the relays carry notes from: the relays’ time (Follow’s clock check needs three). */
const clockFolk = [stranger, person(), person()];
const witnesses = (at = NOW) => clockFolk.map((p) => note(at, p));
/** A relay address as the tests write it (the normal form, without the root path’s slash). */
const bare = (r: string) => r.replace(/^(wss:\/\/[^/]+)\/$/, '$1');
/** A map of relays by their normal form. */
class ByRelay<V> extends Map<string, V> {
  override set(k: string, v: V) { return super.set(normalizeURL(k), v); }
  override get(k: string) { return super.get(normalizeURL(k)); }
  override has(k: string) { return super.has(normalizeURL(k)); }
  override delete(k: string) { return super.delete(normalizeURL(k)); }
}
const manyFollows = (n: number) => Array.from({ length: n }, (_, i) => ['p', i.toString(16).padStart(64, '0')]);
/** A relay named as not answering, or as sending a list that couldn't be read (which relay: in the tests that name it). */
const DIDNT_ANSWER = /didn’t answer, so nothing was changed/;
const FOLLOW_LIST_UNREADABLE = /sent a follow list this TV couldn’t read, so nothing was changed/;
const RELAY_LIST_UNREADABLE = /sent a relay list this TV couldn’t read, so nothing was changed/;
const pks = (tags: string[][]) => tags.filter((t) => t[0] === 'p').map((t) => t[1]);
/** The most people a follow list (of plain p tags) may have and still be signed through the phone. */
const LARGEST = (() => {
  let n = 500;
  while (fitsPhoneSigning(followListTemplate({ created_at: NOW - 100, content: '' }, manyFollows(n + 1), NOW), me.pk)) n++;
  return n;
})();
const memory = (store = new Map<string, string>()) => ({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });

describe('the newest list', () => {
  it('by created_at, then the lower id; signed, and theirs only', () => {
    const old = list([['p', friend.pk]], NOW - 100);
    const newer = list([['p', other.pk]], NOW - 50);
    expect(newestFollowList([old, newer], me.pk, signedEvent)).toBe(newer);
    // A forged copy dated later is not taken (its signature fails).
    const forged = { ...list([], NOW - 10), tags: [['p', stranger.pk]] } as Event;
    expect(newestFollowList([old, newer, forged], me.pk, signedEvent)).toBe(newer);
    expect(newestFollowList([list([], NOW, '', stranger)], me.pk, signedEvent)).toBeNull();
    expect(newestFollowList([finalizeEvent({ kind: 10002, created_at: NOW, tags: [], content: '' }, me.sk)], me.pk, signedEvent)).toBeNull();
    const a = list([['p', friend.pk]], NOW - 5), b = list([['p', other.pk]], NOW - 5);
    expect(newestFollowList([a, b], me.pk, signedEvent)!.id).toBe(a.id < b.id ? a.id : b.id);
    expect(newestFollowList([b, a], me.pk, signedEvent)!.id).toBe(a.id < b.id ? a.id : b.id);
    expect(newestFollowList([], me.pk, signedEvent)).toBeNull();
  });
});

describe('one change, everything else kept', () => {
  const rich = list(RICH_TAGS, NOW - 100);

  it('Follow adds one p tag at the end; every other tag is the same, in order', () => {
    const tags = changedTags(rich, host.pk, 'follow')!;
    expect(tags).toEqual([...RICH_TAGS, ['p', host.pk]]);
    expect(JSON.stringify(tags.slice(0, -1))).toBe(JSON.stringify(rich.tags));
  });

  it('Unfollow takes out only that p tag (its relay hint and petname with it); the rest is the same, in order', () => {
    expect(changedTags(rich, friend.pk, 'unfollow')).toEqual(RICH_TAGS.slice(1));
  });

  it('Unfollow of someone named twice takes out both (the documented exception), nothing else', () => {
    const twice = list([['p', friend.pk, 'wss://one.example.org'], ['t', 'x'], ['p', friend.pk, '', 'Pal'], ['p', other.pk]], NOW - 100);
    expect(changedTags(twice, friend.pk, 'unfollow')).toEqual([['t', 'x'], ['p', other.pk]]);
  });

  it('keys in upper case: the same person (already followed; Unfollow takes them out)', () => {
    const upper = list([['p', host.pk.toUpperCase()], ['p', other.pk]], NOW - 100);
    expect(changedTags(upper, host.pk, 'follow')).toBeNull();
    expect(changedTags(upper, host.pk, 'unfollow')).toEqual([['p', other.pk]]);
  });

  it('Follow when following, or Unfollow when not: no change', () => {
    expect(changedTags(rich, friend.pk, 'follow')).toBeNull();
    expect(changedTags(rich, host.pk, 'unfollow')).toBeNull();
  });

  it('the content stays exactly as it was, and created_at is after the old list even if the clock is behind', () => {
    expect(followListTemplate(rich, [], NOW).content).toBe(RELAY_JSON);
    expect(followListTemplate(rich, [], NOW).created_at).toBe(NOW);
    expect(followListTemplate(rich, [], NOW - 1000).created_at).toBe(NOW - 99);
    expect(followListTemplate(list([], NOW + 500), [], NOW).created_at).toBe(NOW + 501);
  });
});

describe('the pieces', () => {
  it('write relays (NIP-65): write or unmarked, once each; read-only ones are no matter', () => {
    const rl = relayList([['r', 'wss://w.example.org/'], ['r', 'wss://read.example.org', 'read'], ['r', 'wss://both.example.org'], ['r', ' wss://w.example.org'], ['r', 'wss://out.example.org', 'write'], ['r', 'ws://read-only.example.org', 'read']]);
    expect(writeRelays(rl)).toEqual({ relays: ['wss://w.example.org/', 'wss://both.example.org', 'wss://out.example.org'], refused: null, tooMany: false });
    expect(writeRelays(null)).toEqual({ relays: [], refused: null, tooMany: false });
  });

  it('write relays this TV won’t use (ws://, an IP address, a local name, credentials, not a URL): refused, named, never quietly left out', () => {
    for (const bad of ['ws://plain.example.org', 'wss://localhost:7777', 'wss://192.168.1.5', 'wss://[::1]', 'wss://relay.local', 'wss://box.lan', 'wss://me:pw@relay.example.org', '192.168.1.5', 'localhost:7777', 'https://web.example.org', '']) {
      expect(writeRelays(relayList([['r', 'wss://good.example.org'], ['r', bad]])).refused, bad).toBe(bad);
    }
  });

  it('a bare host (no scheme) is taken as wss://, then the same rules', () => {
    expect(writeRelays(relayList([['r', 'relay.example.org'], ['r', ' nos.example.org/ ', 'write'], ['r', 'wss://relay.example.org']])).relays).toEqual(['wss://relay.example.org', 'wss://nos.example.org/']);
    expect(writeRelays(relayList([['r', 'relay.local']])).refused).toBe('relay.local');
  });

  it('write relays: up to 20, every one of them; more, and none (never some left out)', () => {
    const named = (n: number) => relayList(Array.from({ length: n }, (_, i) => ['r', `wss://r${i}.example.org`]));
    expect(MAX_WRITE_RELAYS).toBe(20);
    expect(writeRelays(named(9)).relays).toHaveLength(9);
    expect(writeRelays(named(20)).relays).toHaveLength(20);
    expect(writeRelays(named(21))).toEqual({ relays: [], refused: null, tooMany: true });
  });

  it('one set of relays covers another by their normal form', () => {
    expect(coversRelays(['wss://a.example.org/', 'wss://b.example.org'], ['wss://a.example.org'])).toBe(true);
    expect(coversRelays(['wss://a.example.org'], ['wss://a.example.org', 'wss://b.example.org'])).toBe(false);
  });

  it('what the phone can sign: within 60,000 bytes each way (NIP-44 carries 65,535), about 770 people; one more doesn’t fit', () => {
    expect(SIGN_MAX_BYTES).toBe(60_000);
    expect(LARGEST).toBeGreaterThan(730);
    expect(LARGEST).toBeLessThan(800);
    const fits = (n: number) => fitsPhoneSigning(followListTemplate({ created_at: NOW - 100, content: '' }, manyFollows(n), NOW), me.pk);
    expect(fits(10)).toBe(true);
    expect(fits(LARGEST)).toBe(true);
    expect(fits(LARGEST + 1)).toBe(false);
  });

  it('K, the known list: kept in full, one record per person and kind, only ever moved to a newer list, and never lapses', () => {
    const store = new Map<string, string>();
    const s = memory(store);
    const older = list([], NOW - 100), newer = list([['p', A.pk]], NOW - 10);
    expect(loadKnown(s, 3, me.pk, signedEvent)).toBeNull();
    let k = observeKnown(null, newer)!;
    expect(observeKnown(k, older)).toBeNull(); // older: no change
    expect(observeKnown(k, newer)).toBeNull(); // itself: no change
    saveKnown(s, 3, me.pk, k, signedEvent);
    expect(JSON.parse(JSON.stringify(loadKnown(s, 3, me.pk, signedEvent)!.list))).toEqual(JSON.parse(JSON.stringify(newer))); // the whole list, not just a mark
    k = observeKnown(observeKnown(null, older)!, newer)!;
    expect(k.list.id).toBe(newer.id); // whatever the order
    expect(knownKey(10002, me.pk)).not.toBe(knownKey(3, me.pk));
    expect(loadKnown(s, 10002, me.pk, signedEvent)).toBeNull();
    // No expiry: there is no clock in it at all.
    expect(loadKnown.length).toBe(4);
  });

  it('K: storage that can’t be read, or holds something unreadable, forged or someone else’s, is an error (never “nothing”); one that won’t keep it says so', () => {
    const store = new Map<string, string>();
    const s = memory(store);
    const k = observeKnown(null, list([], NOW - 100))!;
    expect(() => loadKnown({ ...s, getItem: () => { throw new Error('SecurityError'); } }, 3, me.pk, signedEvent)).toThrow(StorageBroken);
    for (const bad of ['{nope', 'null', JSON.stringify({ ...k, list: { ...k.list, tags: [['p', B.pk]] } }), JSON.stringify(observeKnown(null, list([], NOW, '', stranger))),
      JSON.stringify(observeKnown(null, relayList([])))]) {
      store.set(knownKey(3, me.pk), bad);
      expect(() => loadKnown(s, 3, me.pk, signedEvent), bad.slice(0, 40)).toThrow(StorageBroken);
    }
    expect(() => saveKnown({ ...memory(), setItem: () => { throw new Error('full'); } }, 3, me.pk, k, signedEvent)).toThrow(StorageBroken);
    expect(() => saveKnown({ ...memory(), setItem: () => undefined }, 3, me.pk, k, signedEvent)).toThrow(StorageBroken); // not kept (read back)
  });

  it('K and this TV’s own change: K at once; confirmed by an OK or a relay sending it back; certainly never delivered: back to what K was', () => {
    const p = follows([A], NOW - 100), mine = follows([A, C], NOW);
    const k = adoptKnown(observeKnown(null, p), mine, p);
    expect(k.list.id).toBe(mine.id);
    expect(unconfirmed(k)).toBe(true);
    expect(unconfirmed(observeKnown(k, mine))).toBe(false); // a relay holds it
    expect(unconfirmed(settleKnown(k, mine, 'ok'))).toBe(false);
    expect(settleKnown(k, mine, 'gone')!.list.id).toBe(p.id);
    // A second change on an unconfirmed first, never delivered: back to the first, still unconfirmed (never erased).
    const second = follows([A, C, D], NOW + 1);
    const back = settleKnown(adoptKnown(k, second, mine), second, 'gone')!;
    expect(back.list.id).toBe(mine.id);
    expect(unconfirmed(back)).toBe(true);
    // K moved on meanwhile: settling an older change does nothing.
    expect(settleKnown(observeKnown(k, follows([B], NOW + 5)), mine, 'gone')).toBeNull();
  });

  it('K: a list from another app dated between this TV’s unconfirmed change and the list it was made from is a conflict, kept until a newer list settles it', () => {
    const p = follows([A], NOW - 100), mine = follows([A, C], NOW), theirs = follows([A, B], NOW - 50);
    const k = observeKnown(adoptKnown(observeKnown(null, p), mine, p), theirs)!;
    expect(k.conflict!.id).toBe(theirs.id);
    expect(k.list.id).toBe(mine.id);
    expect(observeKnown(k, follows([A, D], NOW - 60))).toBeNull(); // an older one than the conflict: no matter
    const newest = follows([A, B, D], NOW - 20);
    expect(observeKnown(k, newest)!.conflict!.id).toBe(newest.id); // GPT: the newest is kept
    expect(settleKnown(observeKnown(k, newest), mine, 'gone')!.list.id).toBe(newest.id); // and going back keeps it
    expect(observeKnown(k, follows([A, B, C], NOW + 10))!.conflict).toBeNull(); // newer: settled
    expect(observeKnown(adoptKnown(observeKnown(null, p), mine, p), follows([B], NOW - 200))).toBeNull(); // older than its parent: no matter
    // Never delivered after all: K goes back, taking the conflict in (it is newer than the parent).
    expect(settleKnown(k, mine, 'gone')!.list.id).toBe(theirs.id);
    // Confirmed changes are settled: an older list is no conflict, and a confirmation settles one (Fable S10).
    expect(observeKnown(settleKnown(adoptKnown(observeKnown(null, p), mine, p), mine, 'ok'), theirs)!.conflict).toBeNull();
    expect(observeKnown(k, mine)!.conflict).toBeNull();
    expect(settleKnown(k, mine, 'ok')!.conflict).toBeNull();
    // Confirmed (a relay sent it back) and then refused everywhere: never undone.
    expect(settleKnown(observeKnown(k, mine), mine, 'gone')).toBeNull();
  });

  it('G: what goes out is K with exactly the one change, made from K (or K itself, this TV’s own change); never in a conflict', () => {
    const p = follows([A], NOW - 100), k = observeKnown(null, p)!;
    const good = { tags: [['p', A.pk], ['p', C.pk]] };
    expect(mayGo(k, good, p, C.pk, 'follow')).toBe(true);
    expect(mayGo(k, { tags: [['p', C.pk]] }, p, C.pk, 'follow')).toBe(false); // A dropped
    expect(mayGo(k, { tags: [['p', A.pk], ['p', C.pk], ['p', D.pk]] }, p, C.pk, 'follow')).toBe(false); // two changes
    expect(mayGo(k, good, follows([], NOW - 200), C.pk, 'follow')).toBe(false); // made from something else
    expect(mayGo(observeKnown(k, follows([A, B], NOW - 50)), good, p, C.pk, 'follow')).toBe(false); // K moved on
    expect(mayGo(null, good, p, C.pk, 'follow')).toBe(false);
    const mine = follows([A, C], NOW);
    const adopted = adoptKnown(k, mine, p);
    expect(mayGo(adopted, mine, p, C.pk, 'follow')).toBe(true); // K itself
    expect(mayGo(observeKnown(adopted, follows([A, B], NOW - 50)), mine, p, C.pk, 'follow')).toBe(false); // conflict
    expect(sameTags([['p', 'a']], [['p', 'a', '']])).toBe(false);
  });

  it('how long ago', () => {
    expect(listAge(NOW - 10, NOW)).toBe('just now');
    expect(listAge(NOW - 60, NOW)).toBe('1 minute ago');
    expect(listAge(NOW - 3 * 86_400, NOW)).toBe('3 days ago');
  });
});

/** A relay's answer: its events then EOSE; nothing (down); cut short (no EOSE), with or without events first; or something dropped. */
type Answer = Event[] | 'down' | 'no-eose' | 'dropped' | 'hang' | { cut: Event[] } | { dropped: Event[] } | { closed: string } | { droppedClosed: Event[] } | { seq: Answer[] };
/** Relays one by one, for follow lists (kind 3) and relay lists (10002). */
class Relays implements RelayReader {
  by = new ByRelay<Answer>();
  outbox = new ByRelay<Answer>();
  /** How long each relay read was told to wait (undefined: the reader's own time). */
  waits: (number | undefined)[] = [];
  /** Relays that fail to connect the first time they are asked (each question). */
  downOnce = new Set<string>();
  /** Relays that close the first question asked of them (rate-limited), and when each relay was asked (ms). */
  closedOnce = new Set<string>();
  askedAt: [string, number][] = [];
  signals: (AbortSignal | undefined)[] = [];
  /** What the sign-in read (all configured relays at once) gets. */
  startup: Event[] = [];
  /** Live announcements. */
  live: Event[] = [];
  /** Notes (kind 1) from the last hour: the clock check. */
  notes: Event[] = witnesses();
  notesAsked = 0;
  /** Holds kind 3 reads until let go. */
  hold: Promise<void> | null = null;
  asked: string[] = [];
  outboxAsked: string[] = [];
  all(answer: Answer, relays = ALL) { for (const r of relays) this.by.set(r, answer); }
  allOutbox(answer: Answer, relays = ALL) { for (const r of relays) this.outbox.set(r, answer); }
  async query(relays: string[], filters: Filter[], options?: { signal?: AbortSignal; maxMessageChars?: number; maxWaitMs?: number; onEvent?: (e: Event) => void }): Promise<QueryResult> {
    const kinds = filters.flatMap((f) => f.kinds ?? []);
    const ok = (events: Event[]) => ({ events, complete: true, eose: relays.length, dropped: 0 });
    if (kinds.includes(1)) this.notesAsked++;
    // As a relay that ignores `since`, but keeps to `until` and `limit` (the newest first).
    if (kinds.includes(1)) return ok([...this.notes].filter((e) => e.created_at <= (filters[0]!.until ?? Infinity)).sort((a, b) => b.created_at - a.created_at).slice(0, filters[0]!.limit ?? Infinity));
    const follow = kinds.includes(3), outbox = kinds.includes(10002);
    if (!follow && !outbox) return ok(kinds.includes(30311) ? this.live : []);
    if (!options?.signal) return ok(follow ? this.startup : []); // the sign-in read: all at once
    this.signals.push(options.signal);
    (follow ? this.asked : this.outboxAsked).push(bare(relays[0]!));
    this.waits.push(options.maxWaitMs);
    const once = `${follow ? 3 : 10002}:${bare(relays[0]!)}`;
    if (this.downOnce.has(bare(relays[0]!)) && !this.downOnce.has(once)) { this.downOnce.add(once); throw new Error('No relay answered'); }
    this.askedAt.push([bare(relays[0]!), Date.now()]);
    if (this.closedOnce.has(bare(relays[0]!)) && !this.closedOnce.has(once)) { this.closedOnce.add(once); return { events: [], complete: false, eose: 0, dropped: 0, closed: ['rate-limited: slow down'] }; }
    if (follow && this.hold) await this.hold;
    let what = (follow ? this.by : this.outbox).get(relays[0]!) ?? [];
    if (typeof what === 'object' && 'seq' in what) what = what.seq.length > 1 ? what.seq.shift()! : what.seq[0]!; // one answer per attempt, the last kept
    if (typeof what === 'object' && 'droppedClosed' in what) return { events: what.droppedClosed, complete: false, eose: 0, dropped: 1, closed: ['error: too big'] };
    if (what === 'down') throw new Error('No relay answered');
    if (what === 'hang') return new Promise((_r, reject) => options.signal!.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
    if (what === 'no-eose') return { events: [], complete: true, eose: 0, dropped: 0 };
    if (what === 'dropped') return { events: [], complete: true, eose: 1, dropped: 1 };
    if ('cut' in what) return { events: what.cut, complete: true, eose: 0, dropped: 0 };
    if ('dropped' in what) return { events: what.dropped, complete: true, eose: 1, dropped: 1 }; // these, and something that couldn't be read
    if ('closed' in what) return { events: [], complete: false, eose: 0, dropped: 0, closed: [what.closed] };
    return ok(what as Event[]); // (a nested seq is not used)
  }
  subscribe(): () => void { return () => undefined; }
}


/**
 * One TV window, as Sofa Market runs Follow (see AppState: its follow section): the editor, with
 * the active account read from storage, the phone asked for that pairing (and storage read again
 * once it answers), and account changes that stop a follow change and wait for its lock first.
 */
class Tv {
  editor: FollowEditor;
  follows: Set<string> | null = null;
  followsUnsent = new Set<string>();
  toasts: { text: string; kind?: 'ok' | 'error' }[] = [];
  #channel: ReturnType<FakeBus['channel']> | null;
  #locks: FakeLocks | null;
  #config: { relays: string[] };
  constructor(readonly o: { reader: RelayReader; storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; now: () => number; relays: string[]; locks: FakeLocks | null; channel: ReturnType<FakeBus['channel']> | null; phone: (a: Account, t: EventTemplate, signal: AbortSignal) => Promise<VerifiedEvent>; publish: (e: VerifiedEvent, to: string[], options?: PublishOptions) => Promise<PublishResult> }) {
    this.#locks = o.locks;
    this.#channel = o.channel;
    this.#config = { relays: o.relays };
    this.editor = new FollowEditor({
      reader: o.reader, storage: o.storage, now: o.now, verify: signedEvent, relays: () => this.#config.relays,
      accountFor: (pairing) => this.#accountFor(pairing),
      signOnPhone: async (template, pairing, signal) => {
        const account = this.#accountFor(pairing);
        if (!account) throw new FollowCancelled('Accounts changed on this TV');
        const signed = await o.phone(account, template, signal);
        if (signal.aborted || !this.#accountFor(pairing)) throw new FollowCancelled('Accounts changed on this TV');
        return signed;
      },
      publish: (event, relays, options) => o.publish(event, relays, options),
      knownChanged: (pubkey, known) => { if (this.account?.pubkey === pubkey) this.#showKnown(known); },
      recentFromOthers: () => [],
    }, o.locks as unknown as LockManager | null);
    this.#channel?.addEventListener('message', (m) => {
      const stop = (m as MessageEvent).data as { stopFollow?: unknown } | null;
      if (typeof stop?.stopFollow === 'string') this.editor.stop(stop.stopFollow);
    });
  }
  get account(): Account | null { return loadAccount(this.o.storage); }
  get storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> { return this.o.storage; }
  /** The relays Follow uses (the app's, from its build config). A change ends, at once, every skip (when down) a relay it names had. */
  get config(): { relays: string[] } | null { return this.#config; }
  set config(next: { relays: string[] } | null) {
    this.#config = next ?? { relays: [] };
    this.#skipsMayHaveEnded();
  }
  toast(text: string, kind?: 'ok' | 'error'): void { this.toasts.push({ text, kind }); }
  /** As the app's skipRelayWhenDown. */
  async skipRelayWhenDown(pairing: string | null, relay: string): Promise<boolean> {
    const how = await this.editor.skipWhenDown(pairing, relay);
    if (how === 'skipping') return true;
    if (how === 'busy') this.toast(FOLLOW_IN_PROGRESS, 'error');
    else if (how === 'listed') this.toast(stillListed(relay), 'error');
    else if (how === 'changed') this.toast(ACCOUNTS_CHANGED, 'error');
    else this.toast('This TV’s storage won’t keep that, so nothing was changed', 'error');
    return false;
  }
  /** As the app's alwaysWaitFor. */
  async alwaysWaitFor(pairing: string | null, relay: string): Promise<boolean> {
    const how = await this.editor.alwaysWait(pairing, relay);
    if (how === 'waiting') return true;
    if (how === 'busy') this.toast(FOLLOW_IN_PROGRESS, 'error');
    else if (how === 'changed') this.toast(ACCOUNTS_CHANGED, 'error');
    else this.toast('This TV’s storage won’t keep that, so nothing was changed', 'error');
    return false;
  }
  /** As the app's: the configuration or a stored account changed, so skips that no longer hold end now, for every account. */
  #skipsMayHaveEnded(): void {
    const accounts: { pubkey: string; signer: string[] }[] = [];
    try {
      for (const a of JSON.parse(this.o.storage.getItem(PAIRED_KEY) ?? '[]') as { pubkey: string; session?: Account['session'] }[]) accounts.push({ pubkey: a.pubkey, signer: a.session?.bunker.relays ?? [] });
    } catch { /* each read checks again */ }
    this.editor.endStaleSkipsEverywhere(accounts);
  }
  /** As the app's: the signed-in account's relays for Settings. */
  get followRelays(): { skippable: string[]; skipped: string[] } | null {
    const account = this.account;
    if (!account?.session) return null;
    return this.editor.relaysChecked(account.pubkey, account.session.bunker.relays);
  }
  get pairing(): string | null { const a = this.account; return a ? pairingId(a) : null; }
  #accountFor(pairing: string | null): Account | null { const a = this.account; return a && pairing && pairingId(a) === pairing ? a : null; }
  async start(): Promise<void> { const a = this.account; if (a) this.#showKnownFor(a.pubkey); }
  stop(): void { this.editor.stop(); }
  /** Another window changed who is signed in (the app's storage listener): a follow change here stops (and the page reloads). */
  stored(): void { this.editor.stop(); }
  prepareFollow(pubkey: string, action: FollowAction, pairing: string | null, signal?: AbortSignal): Promise<FollowPlan> { return this.editor.prepare(pubkey, action, pairing, signal); }
  commitFollow(plan: FollowPlan, signal?: AbortSignal): Promise<FollowDone> { return this.editor.commit(plan, signal); }
  /** The signed-in person's follow list, read as Sofa Market's follows row reads it: each list goes into K as it arrives. */
  async loadAccountData(): Promise<void> {
    const account = this.account;
    if (!account) return;
    const pk = account.pubkey, see = (e: Event) => this.editor.see(FOLLOW_LIST_KIND, pk, e);
    try {
      const { events } = await this.o.reader.query(this.o.relays, followFilter(pk), { ...FOLLOW_READ, onEvent: see });
      for (const e of events) see(e);
    } catch { /* what arrived is in K */ }
    await this.editor.settle();
    if (this.account?.pubkey !== pk) return;
    this.#showKnownFor(pk);
  }
  #showKnownFor(pubkey: string): void {
    let known: Known | null;
    try { known = this.editor.known(FOLLOW_LIST_KIND, pubkey); } catch { this.follows ??= new Set(); return; }
    if (known) this.#showKnown(known); else this.follows ??= new Set();
  }
  #showKnown(known: Known): void {
    const now = followsOf(known.list);
    this.follows = now;
    const before = unconfirmed(known) ? followsOf(known.parent!) : now;
    this.followsUnsent = new Set([...now].filter((p) => !before.has(p)).concat([...before].filter((p) => !now.has(p))));
  }
  /**
   * As the app's #waitForFollow: every window is asked to stop the change of whoever is signed in (as
   * storage says), then `work` once none is under way; someone else signed in by then: their turn too.
   */
  async #waitForFollow<T>(work: () => T): Promise<T> {
    for (let round = 0; ; round++) {
      const pk = this.account?.pubkey ?? '';
      try { this.#channel?.postMessage({ stopFollow: pk }); } catch { /* closed */ }
      if (pk) this.editor.stop(pk);
      if (!pk || !this.#locks) return work();
      const got = await this.editor.exclusive(pk, async () => ((this.account?.pubkey ?? '') === pk || round >= 8 ? { done: await work() } : null));
      if (got) return got.done;
    }
  }
  /** Sign out of the active account (`pairing`: the one the question was asked for; another by then: nothing is done). */
  async signOut(pairing: string | null = this.pairing): Promise<'signed-out' | 'changed'> {
    return this.#waitForFollow(() => {
      if (this.pairing !== pairing) return 'changed' as const;
      this.o.storage.removeItem(IDENTITY_KEY);
      this.follows = null;
      return 'signed-out' as const;
    });
  }
  /** Signed in (or switched to) as `account`, paired just now: whoever was signed in first stops and is waited for. */
  async signIn(account: Account): Promise<boolean> {
    return this.#waitForFollow(() => {
      const list = (JSON.parse(this.o.storage.getItem(PAIRED_KEY) ?? '[]') as { pubkey: string }[]).filter((p) => p.pubkey !== account.pubkey);
      this.o.storage.setItem(PAIRED_KEY, JSON.stringify([{ pubkey: account.pubkey, usedAt: Date.now(), follows: true, pairedAt: account.pairedAt, session: account.session }, ...list]));
      this.o.storage.setItem(IDENTITY_KEY, account.pubkey);
      this.#skipsMayHaveEnded(); // an account (its signer's relays) may be new
      this.follows = null;
      this.#showKnownFor(account.pubkey);
      return true;
    });
  }
  /** Switch to an account already on this TV, with no phone: as Sofa Market's switch, the one active first stops and is waited for. */
  async switchTo(pubkey: string): Promise<'switched' | 'gone'> {
    return this.#waitForFollow(() => {
      const list = JSON.parse(this.o.storage.getItem(PAIRED_KEY) ?? '[]') as { pubkey: string }[];
      if (!list.some((p) => p.pubkey === pubkey)) return 'gone' as const;
      this.o.storage.setItem(IDENTITY_KEY, pubkey);
      this.follows = null;
      this.#showKnownFor(pubkey);
      return 'switched' as const;
    });
  }
}

/** The app's wording (src/lib/app.svelte.ts), as Sofa Live's. */
const ACCOUNTS_CHANGED = 'Accounts changed on this TV. Try again.';

const apps: Tv[] = [];
afterEach(() => { for (const a of apps.splice(0)) a.stop(); for (const s of FakeSocket.all) s.close(); FakeSocket.all = []; FakeSocket.onSend = null; });

type Publish = (event: Event, to: string[], options?: PublishOptions) => Promise<PublishResult>;

/** A TV window. Two windows: the same `store`, `locks`, `net` and `bus`. */
function tv({ account = ME as Account | null, phone, reader, relays: configured = ALL, locks = new FakeLocks() as FakeLocks | null, store = new Map<string, string>(), net = new Relays(), bus = null as FakeBus | null, now = NOW }: {
  account?: Account | null; phone?: (t: EventTemplate) => Promise<Event>; reader?: RelayReader; relays?: string[]; locks?: FakeLocks | null;
  store?: Map<string, string>; net?: Relays; bus?: FakeBus | null; now?: number;
} = {}) {
  if (account && !store.has(IDENTITY_KEY)) storeAccount(store, account);
  const asked: EventTemplate[] = [];
  const sent: { event: Event; relays: string[]; signal?: AbortSignal; mayPublish?: () => boolean }[] = [];
  const t = {
    publish: (async (_event, to, options) => (options?.mayPublish && !options.mayPublish() ? { ok: [], failed: to, sent: [] } : { ok: [to[0]!], failed: to.slice(1), sent: to })) as Publish, // asks the guard first, as the pool does
    /** Storage writes to these keys fail (full, or private mode). */
    refuse: (_key: string, _value: string) => false,
    /** Storage reads of these keys fail. */
    unreadable: (_key: string) => false,
    /** Told of each storage read (another window can write between them). */
    onRead: (_key: string) => undefined as void,
    /** This TV's clock (a test may change it). */
    clock: now,
  };
  const app = new Tv({
    reader: reader ?? net,
    storage: {
      getItem: (k) => { t.onRead(k); if (t.unreadable(k)) throw new Error('SecurityError'); return store.get(k) ?? null; },
      setItem: (k, v) => { if (t.refuse(k, v)) throw new Error('QuotaExceededError'); store.set(k, v); }, removeItem: (k) => void store.delete(k),
    },
    now: () => t.clock, relays: configured, locks, channel: bus ? bus.channel() : null,
    phone: async (_a, template) => { asked.push(structuredClone(template)); return (phone ?? (async (tpl) => finalizeEvent(structuredClone(tpl), me.sk)))(template) as never; },
    publish: (event, to, options) => { sent.push({ event, relays: to.map(bare), signal: options?.signal, mayPublish: options?.mayPublish }); return t.publish(event, to, options); },
  });
  apps.push(app);
  return Object.assign(t, { app, relays: net, asked, sent, store, locks, mark: () => loadKnown(memory(store), 3, me.pk, signedEvent)?.list ?? null, known: () => loadKnown(memory(store), 3, me.pk, signedEvent) });
}

/** Read, then (as if confirmed) commit. */
async function change(t: ReturnType<typeof tv>, pubkey: string, action: 'follow' | 'unfollow') {
  const plan = await t.app.prepareFollow(pubkey, action, t.app.pairing);
  return t.app.commitFollow(plan);
}

describe('Follow and Unfollow', () => {
  it('reads every relay (configured, the person’s write relays) one by one, and sends to the configured and write relays', async () => {
    const t = tv();
    await t.app.start();
    t.relays.allOutbox([relayList([['r', 'wss://mine.example.org'], ['r', 'wss://read-only.example.org', 'read']])]);
    const older = list([['p', friend.pk]], NOW - 500);
    const newest = list(RICH_TAGS, NOW - 100);
    t.relays.all([older]);
    t.relays.by.set(R[1]!, [newest]);
    t.relays.by.set('wss://mine.example.org', [newest]);
    const plan = await t.app.prepareFollow(host.pk, 'follow', t.app.pairing);
    expect(plan.count).toBe(2);
    expect(plan.base.id).toBe(newest.id);
    expect(t.asked).toHaveLength(0); // nothing asked before the confirmation
    expect(await t.app.commitFollow(plan)).toBe('followed');
    // Its relay list asked of every relay it names too (a read relay as well), and the follow list of each; sent only where it writes.
    expect(new Set(t.relays.outboxAsked)).toEqual(new Set([...ALL, 'wss://mine.example.org', 'wss://read-only.example.org']));
    expect(new Set(t.relays.asked)).toEqual(new Set([...ALL, 'wss://mine.example.org', 'wss://read-only.example.org']));
    expect(t.asked).toEqual([{ kind: 3, created_at: NOW, tags: [...RICH_TAGS, ['p', host.pk]], content: RELAY_JSON }]);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.relays).toEqual([...ALL, 'wss://mine.example.org']);
    expect([...t.app.follows!].sort()).toEqual([friend.pk, other.pk, host.pk].sort());
    // The change is the newest this TV has seen now, and the lock is let go.
    expect(t.mark()!.id).toBe(t.sent[0]!.event.id);
    expect(t.locks!.held.size).toBe(0);
  });

  it('Unfollow: the one p tag out, the rest and the content as they were', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    expect(await change(t, friend.pk, 'unfollow')).toBe('unfollowed');
    expect(t.asked[0]!.tags).toEqual(RICH_TAGS.slice(1));
    expect(t.asked[0]!.content).toBe(RELAY_JSON);
    expect(t.app.follows!.has(friend.pk)).toBe(false);
  });

  it('no list on any relay: refused, nothing signed or sent (never a list from nothing)', async () => {
    const t = tv();
    await t.app.start();
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(NO_FOLLOW_LIST);
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it('the phone’s (NIP-46) relays are neither asked nor sent to, unless the person’s relay list names them (Sofa Market)', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list([['p', friend.pk]], NOW - 100)], [...ALL, PHONE_RELAY]);
    expect(await change(t, host.pk, 'follow')).toBe('followed');
    expect(t.relays.asked).not.toContain(PHONE_RELAY);
    expect(t.relays.outboxAsked).not.toContain(PHONE_RELAY);
    expect(t.sent[0]!.relays).not.toContain(PHONE_RELAY);
    // Named as a write relay: then it is.
    const u = tv();
    await u.app.start();
    u.relays.allOutbox([relayList([['r', PHONE_RELAY]])], [...ALL, PHONE_RELAY]);
    u.relays.all([list([['p', friend.pk]], NOW - 100)], [...ALL, PHONE_RELAY]);
    expect(await change(u, host.pk, 'follow')).toBe('followed');
    expect(u.relays.asked).toContain(PHONE_RELAY);
    expect(u.sent[0]!.relays).toContain(PHONE_RELAY);
  });

  it('every relay asked must answer in full: reached but no EOSE refuses; not reached is asked once more, waiting longer, then refused, naming it', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    t.relays.by.set(SIGNER_RELAY, 'no-eose'); // reached, but slow: it may hold a newer list
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(DIDNT_ANSWER);
    t.relays.by.set(SIGNER_RELAY, [list(RICH_TAGS, NOW - 100)]);
    t.relays.by.set(R[2]!, 'down'); // a slow handshake, both times (it answered the relay-list question: reached, so "didn't answer")
    t.relays.waits = [];
    t.relays.asked = [];
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(relaySilent(R[2]!));
    expect(t.relays.waits.filter((w) => w === RETRY_WAIT_MS)).toHaveLength(1);
    expect(t.relays.asked.filter((r) => r === R[2])).toHaveLength(2);
    // Never reached, for either question: "couldn't reach".
    const outbox = t.relays.outbox.get(R[2]!);
    t.relays.outbox.set(R[2]!, 'down');
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(relayUnreachable(R[2]!));
    expect(relayUnreachable(R[2]!)).toBe('Couldn’t reach wss://c.example.org, so nothing was changed. Try again later');
    if (outbox === undefined) t.relays.outbox.delete(R[2]!); else t.relays.outbox.set(R[2]!, outbox);
    // Closed (rate-limited) the first time: asked again after a pause, and it goes on.
    t.relays.by.set(R[2]!, [list(RICH_TAGS, NOW - 100)]);
    t.relays.closedOnce.add(R[2]!);
    t.relays.askedAt = [];
    expect((await t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).tags).not.toBeNull();
    const times = t.relays.askedAt.filter(([r]) => r === R[2]).map(([, at]) => at);
    expect(times).toHaveLength(4); // each question twice
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(CLOSED_RETRY_MS - 20);
    // Reached the second time: it goes on.
    t.relays.by.set(R[2]!, [list(RICH_TAGS, NOW - 100)]);
    t.relays.downOnce.add(R[2]!);
    expect(await change(t, host.pk, 'follow')).toBe('followed');
    expect(t.sent[0]!.relays).toEqual(ALL); // Sofa Market: SIGNER_RELAY is a configured relay here
    expect(t.asked).toHaveLength(1);
  });

  it('relays need not agree: empty ones can’t outvote the one write relay holding the list', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([]);
    t.relays.allOutbox([relayList([['r', 'wss://w.example.org']])]);
    t.relays.by.set('wss://w.example.org', [follows([A, B], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('anything dropped by any relay (too big, say): refused, as not read in full', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    t.relays.by.set(SIGNER_RELAY, 'dropped');
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(FOLLOW_LIST_UNREADABLE);
  });

  it('two relays send [A], a third (not a write relay) the newer [A, B] but no EOSE: refused, nothing signed or sent; [A, B] is K, so the next Follow C keeps B', async () => {
    const t = tv();
    await t.app.start();
    const ab = follows([A, B], NOW - 100);
    t.relays.allOutbox([relayList([['r', 'wss://w.example.org']])]);
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.by.set('wss://w.example.org', [follows([A], NOW - 500)]);
    t.relays.by.set(R[2]!, { cut: [ab] });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(DIDNT_ANSWER);
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
    expect(t.mark()!.id).toBe(ab.id);
    t.relays.by.set(R[2]!, [ab]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('a relay that answered before signing but can’t be reached by the read after it: refused, nothing sent', async () => {
    let t!: ReturnType<typeof tv>;
    t = tv({ phone: async (tpl) => { t.relays.by.set(R[2]!, 'down'); return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(relaySilent(R[2]!));
    expect(t.sent).toHaveLength(0);
  });

  it('a relay that misses the relay-list question (not reached, even asked again) but answers the follow list: refused, nothing written to it', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.outbox.set(R[2]!, 'down');
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(relayUnreachable(R[2]!));
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it('the relays asked only grow: X (named by the relay lists at home) holds [A, B] and a newer relay list that names only Y: X is still read, and B kept', async () => {
    const t = tv();
    await t.app.start();
    const X = 'wss://x.example.org', Y = 'wss://y.example.org';
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', X]], NOW - 300)]);
    t.relays.outbox.set(X, [relayList([['r', Y]], NOW - 100)]);
    t.relays.by.set(X, [follows([A, B], NOW - 100)]);
    t.relays.by.set(Y, [follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    expect(t.relays.asked).toContain(X);
    expect(t.relays.outboxAsked.filter((r) => r === X).length).toBeGreaterThanOrEqual(3); // its relay list, in every read
  });

  it('a relay named only by an older relay list is asked for its relay list too: Z (named by an older list) holds the newest one, naming V, which holds [A, B]', async () => {
    const t = tv();
    await t.app.start();
    const W = 'wss://w.example.org', Z = 'wss://z.example.org', V = 'wss://v.example.org';
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.relays.outbox.set(R[2]!, [relayList([['r', Z]], NOW - 300)]);
    t.relays.outbox.set(Z, [relayList([['r', V]], NOW - 50)]);
    t.relays.by.set(V, [follows([A, B], NOW - 100)]);
    for (const r of [W, Z]) t.relays.by.set(r, [follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('the relays K’s saved relay list names are asked from the start: X (saved) sends a newer relay list naming only Y, and is still asked for the follow list, so B is kept', async () => {
    const t = tv();
    await t.app.start();
    const X = 'wss://x.example.org', Y = 'wss://y.example.org';
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', X]], NOW - 300)]);
    await t.app.prepareFollow(C.pk, 'follow', t.app.pairing); // K's relay list (saved) names X
    t.relays.allOutbox([relayList([['r', Y]], NOW - 100)]); // the newer list, from every relay: names only Y
    t.relays.outbox.set(X, [relayList([['r', Y]], NOW - 100)]);
    t.relays.by.set(X, [follows([A, B], NOW - 100)]);
    t.relays.asked = [];
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    expect(t.relays.asked).toContain(X);
  });

  it('every r tag of every relay list seen is read, whatever its marker, and whatever else the list holds (a ws:// entry skipped alone, or 21 relays): B is kept', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const many = Array.from({ length: 20 }, (_, i) => ['r', `wss://m${i}.example.org`]);
    for (const older of [[['r', X], ['r', 'ws://bad.example.org']], [...many, ['r', X]], [['r', X, 'read']]]) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
      t.relays.outbox.set(R[2]!, [relayList(older, NOW - 300)]); // an older list
      t.relays.by.set(X, [follows([A, B], NOW - 100)]);
      expect(await change(t, C.pk, 'follow')).toBe('followed');
      expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
      expect(t.sent[0]!.relays).not.toContain(X); // read, not written to: not one you write to now
    }
  });

  it('a relay named only by an older relay list that can’t be reached: refused, naming it, and the person may stop checking it; not one in the newest list, configured, or the signer’s', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.relays.outbox.set(R[2]!, [relayList([['r', X]], NOW - 300)]);
    t.relays.by.set(X, 'down');
    t.relays.outbox.set(X, 'down');
    const refusal = async () => { try { await change(t, C.pk, 'follow'); } catch (e) { return e as RelayRefused; } throw new Error('not refused'); };
    let e = await refusal();
    expect(e).toBeInstanceOf(RelayRefused);
    expect([e.message, e.relay, e.pubkey, e.stoppable]).toEqual([relayUnreachable(X), `${X}/`, me.pk, true]);
    expect(t.sent).toHaveLength(0);
    // Reached, but no EOSE: refused too, and skipping it isn't offered (it would not help: it connects).
    t.relays.outbox.set(X, 'no-eose');
    e = await refusal();
    expect([e.message, e.stoppable]).toEqual([relaySilent(X), false]);
    // In the newest relay list (even as read): never offered.
    t.relays.outbox.set(X, 'down');
    t.relays.allOutbox([relayList([['r', W], ['r', X, 'read']], NOW - 50)]);
    e = await refusal();
    expect([e.message, e.stoppable]).toEqual([relayUnreachable(X), false]);
    // Configured, or the signer's: never offered.
    t.relays.allOutbox([relayList([['r', W]], NOW - 10)]);
    t.relays.by.set(X, []); t.relays.outbox.set(X, []);
    for (const r of [R[2]!, SIGNER_RELAY]) {
      t.relays.by.set(r, 'down'); t.relays.outbox.set(r, 'down');
      e = await refusal();
      expect([e.message, e.stoppable]).toEqual([relayUnreachable(r), false]);
      t.relays.by.set(r, [follows([A], NOW - 500)]); t.relays.outbox.set(r, [relayList([['r', W]], NOW - 10)]);
    }
  });

  it('skip when down: still asked every time; down and in no current list, skipped and named in the question; up, it must answer in full', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.by.set(X, 'down'); t.relays.outbox.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    expect(skippedNow(t)).toEqual([`${X}/`]);
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`); // never taken out
    t.relays.outboxAsked = [];
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(t.relays.outboxAsked).toContain(X); // still asked
    expect(plan.skipped).toEqual([{ relay: `${X}/`, why: 'unreachable' }]);
    expect(skippedRelay(plan.skipped[0]!)).toBe('Skipped x.example.org: it couldn’t be reached and you chose to skip it.');
    expect(await t.app.commitFollow(plan)).toBe('followed');
    // Up, but stalls (connects, no EOSE): refused, naming it.
    t.relays.outbox.set(X, []); t.relays.by.set(X, 'no-eose');
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relaySilent(X));
    // Up for the relay list only (the follow list never connects): connected, so refused.
    t.relays.by.set(X, 'down');
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relaySilent(X));
    // The relay list never connects, but the follow list does: connected, so the relay list must have answered: refused.
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, [follows([A], NOW - 500)]);
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relaySilent(X));
    t.relays.outbox.set(X, []);
    // Up and holding a newer list: read, and B kept.
    t.relays.by.set(X, [follows([A, C, B], NOW + 5)]);
    expect(await change(t, D.pk, 'follow')).toBe('followed');
    expect(pks(t.sent.at(-1)!.event.tags)).toEqual([A.pk, C.pk, B.pk, D.pk]);
  });

  it('skip when down: down but named by the newest relay list (even one seen in this read), configured, or the signer’s: refused', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.by.set(X, 'down'); t.relays.outbox.set(X, 'down');
    t.relays.outbox.set(R[1]!, [relayList([['r', W], ['r', X, 'read']], NOW - 50)]); // the newest, seen now
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    t.relays.outbox.set(R[1]!, [relayList([['r', W]], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 40)]);
    // Configured now (a TV whose relays include X), or the signer's: refused too.
    const configured = tv({ store: t.store, net: t.relays, relays: [...R, X] });
    await configured.app.start();
    await expect(change(configured, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    t.store.delete(IDENTITY_KEY); // (signed in again, the signer now naming X)
    const signer = tv({ store: t.store, net: t.relays, account: { ...ME, session: { ...SESSION, bunker: { ...SESSION.bunker, relays: [...SESSION.bunker.relays, X] } } } });
    await signer.app.start();
    await expect(change(signer, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
  });

  it('GPT’s stale-stop replays: X skipped when down, relisted through config, then the signer, then not; X up with [A, B]: asked, and B kept', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const store = new Map<string, string>(), net = new Relays();
    const t = tv({ store, net });
    await t.app.start();
    net.all([follows([A], NOW - 500)]);
    net.allOutbox([relayList([['r', W]], NOW - 100)]);
    store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    net.outbox.set(X, []); net.by.set(X, [follows([A], NOW - 500)]);
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    for (const opts of [{ relays: [...R, X] }, { account: { ...ME, session: { ...SESSION, bunker: { ...SESSION.bunker, relays: [...SESSION.bunker.relays, X] } } } }]) {
      store.delete(IDENTITY_KEY);
      const w = tv({ store, net, ...opts });
      await w.app.start();
      await w.app.prepareFollow(C.pk, 'follow', w.app.pairing);
    }
    net.by.set(X, [follows([A, B], NOW - 50)]);
    store.delete(IDENTITY_KEY);
    const d = tv({ store, net });
    await d.app.start();
    net.asked = [];
    expect(await change(d, D.pk, 'follow')).toBe('followed');
    expect(net.asked).toContain(X);
    expect(pks(d.sent[0]!.event.tags)).toEqual([A.pk, B.pk, D.pk]);
  });

  it('a relay added to those checked by another read while a change is under way: not sent (relays changed); the next asks it, and B is kept', async () => {
    const X = 'wss://x.example.org';
    let armed = false;
    const t = tv({ phone: async (tpl) => { armed = true; return finalizeEvent(structuredClone(tpl), me.sk); } });
    const query = t.relays.query.bind(t.relays);
    t.relays.query = async (relays, filters, options) => {
      // The last read, past its relay-list rounds (now asking for the follow list): meanwhile another read added X.
      if (armed && filters.some((f) => f.kinds?.includes(3)) && options?.signal) {
        armed = false;
        t.store.set(consultedKey(me.pk), JSON.stringify([...JSON.parse(t.store.get(consultedKey(me.pk))!), `${X}/`]));
      }
      return query(relays, filters, options);
    };
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.outbox.set(X, []); t.relays.by.set(X, [follows([A, B], NOW - 50)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    expect(t.sent).toHaveLength(0);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.sent[0]!.event.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('their list with a bad signature, from any relay: refused, naming it (follow list or relay list)', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.by.set(R[2]!, [{ ...follows([A, B], NOW - 100), content: 'tampered' }]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreadable(R[2]!, 3));
    expect(t.asked).toHaveLength(0);
    t.relays.by.set(R[2]!, [follows([A], NOW - 500)]);
    t.relays.outbox.set(R[1]!, [{ ...relayList([['r', 'wss://w.example.org']]), content: 'tampered' }]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreadable(R[1]!, 10002));
    expect(t.asked).toHaveLength(0);
  });

  it('relay lists that name more than 100 relays in all: refused, nothing read of the follow list', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList(Array.from({ length: MAX_NAMED_RELAYS + 1 }, (_, i) => ['r', `wss://n${i}.example.org`, 'read']))]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(TOO_MANY_NAMED_RELAYS);
    expect(t.relays.asked).toHaveLength(0);
  });

  it('a relay that connected for any question is reached: it must answer both in full, never skipped as dead (cut off then unreachable; or no follow-list connection at all)', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    for (const kind3 of [{ seq: ['no-eose', 'down'] }, 'down'] as const) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
      t.relays.outbox.set(R[2]!, [relayList([['r', X]], NOW - 300)]); // X: named only by an older list
      t.relays.outbox.set(X, []); // answers the relay-list question in full
      t.relays.by.set(X, kind3 as Answer); // then: cut off and unreachable, or never connects
      await expect(change(t, C.pk, 'follow')).rejects.toThrow(relaySilent(X));
      expect(t.asked).toHaveLength(0);
      expect(t.sent).toHaveLength(0);
    }
  });

  it('the relays asked for an account are kept (stored): refused mid-read while a newer relay list drops X, the next press still asks X, and B is kept', async () => {
    const X = 'wss://x.example.org', Y = 'wss://y.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', X]], NOW - 300)]);
    await t.app.prepareFollow(C.pk, 'follow', t.app.pairing); // K's relay list names X
    t.relays.allOutbox([relayList([['r', Y]], NOW - 100)]); // the newer one, from every relay: only Y
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, 'no-eose'); // X answers the relay list, but not the follow list
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relaySilent(X));
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`);
    t.relays.by.set(X, [follows([A, B], NOW - 100)]);
    t.relays.asked = [];
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.relays.asked).toContain(X);
    expect(pks(t.sent[0]!.event.tags)).toEqual([A.pk, B.pk, C.pk]);
    // Sent and accepted: X is still checked (only Stop checking takes one out).
    const kept = JSON.parse(t.store.get(consultedKey(me.pk))!) as string[];
    expect(kept).toContain(`${X}/`);
    expect(kept).toContain(`${Y}/`);
  });

  it('a kept relay whose relay list fails (its follow list would answer): refused, naming it, and still kept', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, 'down');
    t.relays.by.set(X, [follows([A], NOW - 500)]);
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(relayUnreachable(X));
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(t.sent).toHaveLength(0);
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`);
  });

  it('refused by the read just before sending (a newer list): no relay is let go of; asked again next time, and what it then holds is kept', async () => {
    const X = 'wss://x.example.org';
    let first = true; // the first signing: meanwhile, a newer list elsewhere
    const t = tv({ phone: async (tpl) => { if (first) { first = false; t.relays.all([follows([A, D], NOW - 50)]); t.relays.by.set(X, [follows([A], NOW - 500)]); } return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A], NOW - 500)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    expect(t.sent).toHaveLength(0);
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`);
    t.relays.by.set(X, [follows([A, D, B], NOW - 20)]);
    t.relays.asked = [];
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.relays.asked).toContain(X);
    expect(pks(t.sent.at(-1)!.event.tags)).toEqual([A.pk, D.pk, B.pk, C.pk]);
  });

  it('the guard says no as it sends (a newer list seen meanwhile): no relay is let go of', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A], NOW - 500)]);
    t.publish = async (_e, to, options) => {
      t.relays.all([follows([A, D], NOW + 5)]);
      t.relays.by.set(X, [follows([A, D], NOW + 5)]);
      await t.app.prepareFollow(B.pk, 'follow', t.app.pairing); // another read takes it into K
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`);
  });

  it('skip when down is checked again when confirmed: a Follow under way (busy), the relay now in the newest list, or another account: nothing changed, and said', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    let during: Promise<boolean> | null = null;
    const t = tv({ phone: async (tpl) => { during ??= t.app.skipRelayWhenDown(t.app.pairing, X); await during; return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 300)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(await during).toBe(false);
    expect(t.app.toasts.map((x) => x.text)).toContain(FOLLOW_IN_PROGRESS);
    expect(FOLLOW_IN_PROGRESS).toBe('A change to your follow list is in progress. Try again when it’s done');
    expect(t.store.get(toleratedKey(me.pk))).toBeUndefined();
    // A Follow meanwhile saved a relay list naming X: refused at confirm.
    t.relays.allOutbox([relayList([['r', W], ['r', X, 'read']], NOW - 100)]);
    await t.app.prepareFollow(D.pk, 'follow', t.app.pairing);
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(false);
    expect(t.app.toasts.map((x) => x.text)).toContain('x.example.org is in your current relay list now, so it can’t be skipped');
    expect(t.store.get(toleratedKey(me.pk))).toBeUndefined();
    // Another account (or none) by then: refused.
    expect(await t.app.skipRelayWhenDown('someone else', 'wss://z.example.org')).toBe(false);
    expect(t.app.toasts.map((x) => x.text)).toContain(ACCOUNTS_CHANGED);
  });

  it('a relay no current list names that wants a log-in: refused, and skipping it may be offered (why: auth); once chosen, skipped', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, { closed: 'auth-required: members only' });
    const e = await change(t, C.pk, 'follow').catch((x: unknown) => x as RelayRefused);
    expect(e).toBeInstanceOf(RelayRefused);
    expect([(e as RelayRefused).message, (e as RelayRefused).why, (e as RelayRefused).stoppable]).toEqual([writeRelayAuth(X), 'auth', true]);
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    t.relays.by.set(X, { closed: 'auth-required: members only' });
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(plan.skipped.map(skippedRelay)).toEqual(['Skipped x.example.org: it wants a log-in and you chose to skip it.']);
    expect(await t.app.commitFollow(plan)).toBe('followed');
  });

  it('skip when down only adds to its own list (storage refusing it: nothing changed); Check again restores the strict rule; Settings lists only relays that may be skipped', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.app.followRelays).toEqual({ skippable: [`${X}/`], skipped: [] }); // not configured, the signer's, or W (listed)
    const consulted = t.store.get(consultedKey(me.pk));
    const set = t.store.set.bind(t.store);
    t.store.set = (k: string, v: string) => { if (k === toleratedKey(me.pk)) throw new Error('full'); return set(k, v); };
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(false);
    t.store.set = set;
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    expect(t.store.get(consultedKey(me.pk))).toBe(consulted); // never taken out
    expect(t.app.followRelays).toEqual({ skippable: [], skipped: [`${X}/`] });
    t.relays.by.set(X, 'down'); t.relays.outbox.set(X, 'down');
    expect(await change(t, D.pk, 'follow')).toBe('followed'); // skipped
    expect(await t.app.alwaysWaitFor(t.app.pairing, X)).toBe(true);
    expect(t.app.followRelays).toEqual({ skippable: [`${X}/`], skipped: [] });
    await expect(change(t, D.pk, 'unfollow')).rejects.toThrow(relayUnreachable(X)); // strict again
  });

  it('more than 100 relays checked: refused before any is asked; those chosen to be skipped when down don’t count (still asked), so it goes on', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    const many = Array.from({ length: MAX_NAMED_RELAYS }, (_, i) => `wss://k${i}.example.org/`);
    t.store.set(consultedKey(me.pk), JSON.stringify(many));
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(TOO_MANY_NAMED_RELAYS);
    expect(t.relays.outboxAsked).toHaveLength(0);
    t.store.set(toleratedKey(me.pk), JSON.stringify(many.slice(0, 10)));
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.relays.outboxAsked).toContain('wss://k0.example.org'); // still asked
  });

  it('an earlier version’s Stop record (a list or a map): its relays are checked again, and it goes; X up with [A, B]: asked, and B kept; unreadable: just gone', async () => {
    const X = 'wss://x.example.org';
    for (const old of [`["${X}/"]`, `{"${X}/":1799999700}`]) {
      const t = tv();
      t.store.set(`sofa-market:follow-relays-stopped:${me.pk}`, old);
      t.store.set(consultedKey(me.pk), JSON.stringify(R.map((r) => normalizeURL(r)))); // X was taken out by that Stop
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.relays.outbox.set(X, []); t.relays.by.set(X, [follows([A, B], NOW - 100)]);
      expect(await change(t, D.pk, 'follow')).toBe('followed');
      expect(t.relays.asked).toContain(X);
      expect(pks(t.sent[0]!.event.tags)).toEqual([A.pk, B.pk, D.pk]);
      expect(t.store.has(`sofa-market:follow-relays-stopped:${me.pk}`)).toBe(false);
    }
    for (const old of ['[]', '{bad', '7']) {
      const t = tv();
      t.store.set(`sofa-market:follow-relays-stopped:${me.pk}`, old);
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      expect(await change(t, C.pk, 'follow')).toBe('followed');
      expect(t.store.has(`sofa-market:follow-relays-stopped:${me.pk}`)).toBe(false);
    }
  });

  it('before each send: a relay added to those checked (another read, as the sockets open), or a skipped relay no longer skipped: nothing sent (relays changed)', async () => {
    const X = 'wss://x.example.org', Y = 'wss://y.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.publish = async (_e, to, options) => {
      t.store.set(consultedKey(me.pk), JSON.stringify([...JSON.parse(t.store.get(consultedKey(me.pk))!), `${X}/`]));
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    // Y skipped when down (and down); as it sends, Y is to be waited for again.
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A], NOW - 500)]);
    u.store.set(consultedKey(me.pk), JSON.stringify([`${Y}/`]));
    u.store.set(toleratedKey(me.pk), JSON.stringify([`${Y}/`]));
    u.relays.by.set(Y, 'down'); u.relays.outbox.set(Y, 'down');
    u.publish = async (_e, to, options) => {
      u.store.set(toleratedKey(me.pk), JSON.stringify([])); // (as another window's Always wait for it would)
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(u, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    // Y still skipped when down, but configured on this TV as it sends: it must answer now.
    const v = tv();
    await v.app.start();
    v.relays.all([follows([A], NOW - 500)]);
    v.store.set(consultedKey(me.pk), JSON.stringify([`${Y}/`]));
    v.store.set(toleratedKey(me.pk), JSON.stringify([`${Y}/`]));
    v.relays.by.set(Y, 'down'); v.relays.outbox.set(Y, 'down');
    v.publish = async (_e, to, options) => {
      v.app.config = { ...v.app.config!, relays: [...R, Y] };
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(v, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
  });

  it('Always wait for it, or skipping, during a change: refused (in progress), nothing changed', async () => {
    const X = 'wss://x.example.org';
    let during: Promise<boolean> | null = null;
    const t = tv({ phone: async (tpl) => { during ??= t.app.alwaysWaitFor(t.app.pairing, X); await during; return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.by.set(X, 'down'); t.relays.outbox.set(X, 'down');
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(await during).toBe(false);
    expect(t.app.toasts.map((x) => x.text)).toContain(FOLLOW_IN_PROGRESS);
    expect(skippedNow(t)).toEqual([`${X}/`]);
  });

  it('a relay skipped when down that is relisted (named by the newest relay list) is no longer skipped, for good', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.allOutbox([relayList([['r', W], ['r', X]], NOW - 100)]);
    t.relays.outbox.set(X, []); t.relays.by.set(X, [follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(skippedNow(t)).toEqual([]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 50)]);
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X)); // strict again
  });

  it('relisted at first sight: a read refused after a newest relay list names X (X down) leaves it not skipped; so does one stopped as that list arrives, or before its first round ends (X configured), or one where X is configured as its first round is read', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const setUp = async (t: ReturnType<typeof tv>) => {
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
    };
    const tolerated = (t: ReturnType<typeof tv>) => skippedNow(t);
    // Refused at the check (X named, down): not skipped any more; a later list without it doesn't bring that back.
    const t = tv();
    await setUp(t);
    t.relays.allOutbox([relayList([['r', W], ['r', X]], NOW - 100)]);
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(tolerated(t)).toEqual([]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 50)]);
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    // Stopped while X (connected) hasn't answered, after that list arrived from another relay.
    const u = tv();
    await setUp(u);
    u.relays.allOutbox([relayList([['r', W], ['r', X]], NOW - 100)]);
    u.relays.outbox.set(X, 'hang');
    const stop = new AbortController();
    const pending = u.app.prepareFollow(C.pk, 'follow', u.app.pairing, stop.signal);
    await vi.waitFor(() => expect(tolerated(u)).toEqual([]));
    stop.abort();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    // X configured: not skipped from the start of a read, even one stopped before its first round ends.
    const v = tv({ relays: [...R, X] });
    await setUp(v);
    v.relays.all('hang'); v.relays.allOutbox('hang', [...ALL, X]);
    const back = new AbortController();
    const going = v.app.prepareFollow(C.pk, 'follow', v.app.pairing, back.signal);
    await vi.waitFor(() => expect(v.relays.outboxAsked.length).toBeGreaterThan(0));
    expect(tolerated(v)).toEqual([]);
    back.abort();
    await expect(going).rejects.toBeInstanceOf(FollowCancelled);
    // X configured while the first round is read: not skipped once that round ends.
    const w = tv();
    await setUp(w);
    w.relays.outbox.set(X, 'down'); w.relays.by.set(X, 'down');
    w.onRead = (key) => { if (key === consultedKey(me.pk)) w.app.config = { ...w.app.config!, relays: [...R, X] }; }; // as the first round is planned
    await expect(w.app.prepareFollow(C.pk, 'follow', w.app.pairing)).rejects.toThrow(relayUnreachable(X));
    expect(tolerated(w)).toEqual([]);
  });

  it('an older relay list naming a relay skipped when down (the newest doesn’t): still skipped', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 50)]);
    t.relays.outbox.set(R[0]!, [relayList([['r', W], ['r', X]], NOW - 900)]); // an older one, still on a relay
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X)); // the newest list now kept
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(plan.skipped).toEqual([{ relay: `${X}/`, why: 'unreachable' }]);
    expect(await t.app.commitFollow(plan)).toBe('followed');
    expect(skippedNow(t)).toEqual([`${X}/`]);
  });

  it('X configured during the last read, or just before sending: refused, and no longer skipped (configured again later, then not: Follow waits for it)', async () => {
    const X = 'wss://x.example.org';
    const setUp = async (t: ReturnType<typeof tv>) => {
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
      t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    };
    // During the follow-list read.
    const t = tv();
    await setUp(t);
    let release!: () => void;
    t.relays.hold = new Promise((r) => { release = r; });
    const pending = t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    await vi.waitFor(() => expect(t.relays.asked.length).toBeGreaterThan(0));
    t.app.config = { ...t.app.config!, relays: [...R, X] };
    release();
    await expect(pending).rejects.toThrow(relayUnreachable(X));
    expect(skippedNow(t)).toEqual([]);
    t.relays.hold = null;
    t.app.config = { ...t.app.config!, relays: R };
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    // Just before sending.
    const u = tv();
    await setUp(u);
    u.publish = async (_e, to, options) => {
      u.app.config = { ...u.app.config!, relays: [...R, X] };
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(u, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    expect(skippedNow(u)).toEqual([]);
    u.app.config = { ...u.app.config!, relays: R };
    await expect(change(u, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
  });

  it('a skip ends when a relay list after the one it was chosen against names it, in either order (L3 naming X, then L4 without it; or L4 kept first); lists at or before it never end it', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const L2 = relayList([['r', W]], NOW - 200);
    // X refused once (L2 then kept), then skipped when down: chosen against L2.
    const chosen = async () => {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.relays.allOutbox([L2]);
      t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
      await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
      expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
      expect(JSON.parse(t.store.get(toleratedKey(me.pk))!)).toEqual([{ relay: `${X}/`, after: { created_at: L2.created_at, id: L2.id } }]);
      return t;
    };
    const L3 = relayList([['r', W], ['r', X]], NOW - 100), L4 = relayList([['r', W]], NOW - 50);
    // L3 first, then L4.
    const t = await chosen();
    t.relays.allOutbox([L3]); t.relays.outbox.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(skippedNow(t)).toEqual([]);
    t.relays.allOutbox([L4]); t.relays.outbox.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    // L4 kept first (X still skipped), then L3 arrives (older than L4, after L2).
    const u = await chosen();
    u.relays.allOutbox([L4]); u.relays.outbox.set(X, 'down');
    expect(await change(u, C.pk, 'follow')).toBe('followed');
    expect(skippedNow(u)).toEqual([`${X}/`]);
    u.relays.allOutbox([L4]); u.relays.outbox.set(R[0]!, [L3]); u.relays.outbox.set(X, 'down');
    await expect(change(u, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(skippedNow(u)).toEqual([]);
    // At its date: only a lower id (sorting after it) ends it; an older one never does.
    const sameDate = (after: boolean) => {
      for (let i = 0; ; i++) {
        const e = relayList([['r', W], ['r', X], ['alt', String(i)]], L2.created_at);
        if ((e.id < L2.id) === after) return e;
      }
    };
    for (const [list, ends] of [[sameDate(false), false], [relayList([['r', W], ['r', X]], NOW - 900), false], [sameDate(true), true]] as const) {
      const v = await chosen();
      v.relays.allOutbox([L4]); v.relays.outbox.set(R[0]!, [L4, list]); v.relays.outbox.set(X, 'down'); // L4 newest: the one tested isn't

      if (ends) await expect(change(v, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
      else expect(await change(v, D.pk, 'follow')).toBe('followed');
      expect(skippedNow(v)).toEqual(ends ? [] : [`${X}/`]);
    }
    // Kept by an earlier build (a plain address, no basis): any list naming it ends it.
    const w = tv();
    await w.app.start();
    w.relays.all([follows([A], NOW - 500)]);
    w.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    w.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
    w.relays.allOutbox([L4]); w.relays.outbox.set(R[0]!, [L4, relayList([['r', W], ['r', X]], NOW - 900)]); w.relays.outbox.set(X, 'down'); w.relays.by.set(X, 'down');
    await expect(change(w, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(skippedNow(w)).toEqual([]);
  });

  it('every check ends a skip that no longer holds: a round refused (a list cut short) with X configured meanwhile; Skip when down on a configured X; Settings with X configured', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const setUp = async (t: ReturnType<typeof tv>) => {
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
      t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    };
    // A round refused (a relay list cut short), X configured as that round is planned.
    const t = tv();
    await setUp(t);
    t.relays.allOutbox([]); t.relays.outbox.set(X, 'down'); // no relay list arrives (nothing else ends it)
    t.relays.outbox.set(R[1]!, { dropped: [] });
    let reads = 0; // the second read of what's checked: as the round's relays are kept, after its own check
    t.onRead = (key) => { if (key === consultedKey(me.pk) && ++reads === 2) t.app.config = { ...t.app.config!, relays: [...R, X] }; };
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow();
    expect(skippedNow(t)).toEqual([]);
    // Skip when down on X, configured: refused (listed), and the old skip ends.
    const u = tv({ relays: [...R, X] });
    await setUp(u);
    expect(await u.app.skipRelayWhenDown(u.app.pairing, X)).toBe(false);
    expect(skippedNow(u)).toEqual([]);
    // Settings, X configured.
    const v = tv({ relays: [...R, X] });
    await setUp(v);
    expect(v.app.followRelays?.skipped).toEqual([]);
    expect(skippedNow(v)).toEqual([]);
  });

  it('a skip that no longer holds ends however a read or change ends: a list cut short in the last read, a read stopped, a send that fails; and Always wait for / Skip when down never write an ended skip back', async () => {
    const X = 'wss://x.example.org', Y = 'wss://y.example.org', Z = 'wss://z.example.org';
    const setUp = async (t: ReturnType<typeof tv>, skipped = [X]) => {
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify(skipped.map((r) => `${r}/`)));
      t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    };
    const configureX = (t: ReturnType<typeof tv>) => { t.app.config = { ...t.app.config!, relays: [...R, X] }; };
    // X configured during the last (follow-list) read, and a list there cut short.
    const t = tv();
    await setUp(t);
    t.relays.by.set(R[1]!, { dropped: [follows([A], NOW - 500)] });
    let release!: () => void;
    t.relays.hold = new Promise((r) => { release = r; });
    const pending = t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    await vi.waitFor(() => expect(t.relays.asked.length).toBeGreaterThan(0));
    configureX(t);
    release();
    await expect(pending).rejects.toThrow();
    expect(skippedNow(t)).toEqual([]);
    // X configured during the last read, which is stopped.
    const u = tv();
    await setUp(u);
    u.relays.hold = new Promise((r) => { release = r; });
    const stop = new AbortController();
    const going = u.app.prepareFollow(C.pk, 'follow', u.app.pairing, stop.signal);
    await vi.waitFor(() => expect(u.relays.asked.length).toBeGreaterThan(0));
    configureX(u);
    stop.abort();
    release();
    await expect(going).rejects.toBeInstanceOf(FollowCancelled);
    expect(skippedNow(u)).toEqual([]);
    // X configured as the change is sent, and sending fails (the guard never asked).
    const v = tv();
    await setUp(v);
    v.publish = async () => { configureX(v); throw new Error('socket closed'); };
    await expect(change(v, C.pk, 'follow')).rejects.toThrow();
    expect(skippedNow(v)).toEqual([]);
    // X and Y skipped, X now configured: Always wait for Y ends X's too (not written back).
    const w = tv({ relays: [...R, X] });
    await setUp(w, [X, Y]);
    expect(await w.app.alwaysWaitFor(w.app.pairing, Y)).toBe(true);
    expect(skippedNow(w)).toEqual([]);
    // Likewise Skip when down for Z.
    const z = tv({ relays: [...R, X] });
    await setUp(z, [X]);
    expect(await z.app.skipRelayWhenDown(z.app.pairing, Z)).toBe(true);
    expect(skippedNow(z)).toEqual([`${Z}/`]);
  });

  it('a relay list naming a skipped relay on a local host (read or write marker) ends the skip, though such a host is never used to find lists', async () => {
    const L = 'wss://relay.lan', W = 'wss://w.example.org';
    for (const marker of ['read', 'write']) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${L}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([{ relay: `${L}/`, after: { created_at: NOW - 300, id: 'f'.repeat(64) } }]));
      t.relays.allOutbox([relayList([['r', W], ['r', L, marker]], NOW - 100)]); t.relays.outbox.set(L, 'down'); t.relays.by.set(L, 'down');
      const e = await change(t, C.pk, 'follow').then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(skippedNow(t)).toEqual([]);
      if (marker === 'read') {
        // In the current list: not offered, not in Settings, can't be chosen.
        expect([(e as RelayRefused).message, (e as RelayRefused).stoppable]).toEqual([relayUnreachable(L), false]);
        expect(t.app.followRelays?.skippable).not.toContain(`${L}/`);
        expect(await t.app.skipRelayWhenDown(t.app.pairing, L)).toBe(false);
        expect(skippedNow(t)).toEqual([]);
      }
      t.relays.allOutbox([relayList([['r', W]], NOW - 50)]); t.relays.outbox.set(L, 'down');
      await expect(change(t, D.pk, 'follow')).rejects.toThrow(relayUnreachable(L));
    }
    // Named only by the newest list, which is the skip's own basis (so not after it); and only by a
    // list after the basis that isn't the newest: each ends it.
    const Ln = relayList([['r', W], ['r', L, 'read']], NOW - 100);
    const L3 = relayList([['r', W], ['r', L, 'read']], NOW - 100), L4 = relayList([['r', W]], NOW - 50);
    for (const [after, lists] of [[{ created_at: Ln.created_at, id: Ln.id }, { all: Ln, first: Ln }], [{ created_at: NOW - 300, id: 'f'.repeat(64) }, { all: L4, first: L3 }]] as const) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${L}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([{ relay: `${L}/`, after }]));
      t.relays.allOutbox([lists.all]); t.relays.outbox.set(R[0]!, [lists.all, lists.first]); t.relays.outbox.set(L, 'down'); t.relays.by.set(L, 'down');
      await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(L));
      expect(skippedNow(t)).toEqual([]);
    }
  });

  it('X configured during the question’s clock check: not asked (relays changed), and no longer skipped; the same if that check is refused or stopped', async () => {
    const X = 'wss://x.example.org';
    for (const how of ['returns', 'refused', 'stopped'] as const) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
      t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
      const stop = new AbortController();
      Object.defineProperty(t.relays, 'notes', { configurable: true, get: () => {
        t.app.config = { ...t.app.config!, relays: [...R, X] };
        if (how === 'stopped') stop.abort();
        return how === 'refused' ? [] : witnesses();
      } });
      const pending = t.app.prepareFollow(C.pk, 'follow', t.app.pairing, stop.signal);
      if (how === 'returns') await expect(pending).rejects.toThrow(RELAYS_CHANGED);
      else await expect(pending).rejects.toThrow();
      expect(skippedNow(t)).toEqual([]);
    }
  });

  it('skips end when they stop holding even if the follow lock is busy: a change refused as busy, Skip when down and Always wait for it (busy) each end one now named by the newest relay list kept (by another window)', async () => {
    const X = 'wss://x.example.org', Y = 'wss://y.example.org', W = 'wss://w.example.org';
    for (const how of ['commit', 'skip', 'wait'] as const) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 500)]);
      t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
      const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
      let release!: () => void;
      const held = t.locks!.request(`sofa-market-follow:${me.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { release = r; }));
      // Another window keeps a newer relay list naming X (nothing here sees it arrive).
      saveKnown(t.app.storage, 10002, me.pk, observeKnown(null, relayList([['r', W], ['r', X, 'read']], NOW - 100))!, () => true);
      expect(skippedNow(t)).toEqual([`${X}/`]);
      if (how === 'commit') await expect(t.app.commitFollow(plan)).rejects.toThrow(BUSY);
      else if (how === 'skip') expect(await t.app.skipRelayWhenDown(t.app.pairing, Y)).toBe(false);
      else expect(await t.app.alwaysWaitFor(t.app.pairing, Y)).toBe(false);
      expect(skippedNow(t)).toEqual([]);
      release();
      await held;
    }
  });

  it('configuring a skipped relay ends its skip at once, no Follow running, for every account that has had one (signed in or not); a signer’s relays learned at sign-in do too', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    t.store.set(toleratedKey(host.pk), JSON.stringify([`${X}/`])); // another account's, not signed in here
    t.store.set(SKIPS_FOR_KEY, JSON.stringify([...JSON.parse(t.store.get(SKIPS_FOR_KEY)!), host.pk]));
    const asked = t.relays.asked.length;
    t.app.config = { ...t.app.config!, relays: [...R, X] };
    expect(t.relays.asked.length).toBe(asked); // nothing read
    expect(skippedNow(t)).toEqual([]);
    expect(JSON.parse(t.store.get(toleratedKey(host.pk))!)).toEqual([]);
    t.app.config = { ...t.app.config!, relays: R };
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    // Skipped again; then signed in again with a pairing whose signer uses X.
    expect(await t.app.skipRelayWhenDown(t.app.pairing, X)).toBe(true);
    expect(skippedNow(t)).toEqual([`${X}/`]);
    expect(await t.app.signIn({ ...ME, session: { ...ME.session!, bunker: { ...ME.session!.bunker, relays: [SIGNER_RELAY, X] } } } as Parameters<typeof t.app.signIn>[0])).toBe(true);
    expect(skippedNow(t)).toEqual([]);
  });

  it('a skip kept by an earlier branch build (the old key), for an account signed out or in: ignored (Follow waits for X), and tidied away for the account reading', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    t.store.set(`sofa-market:follow-relays-tolerated:${host.pk}`, JSON.stringify([`${X}/`])); // signed out
    t.store.set(`sofa-market:follow-relays-tolerated:${me.pk}`, JSON.stringify([`${X}/`]));
    await t.app.start();
    t.app.config = { ...t.app.config!, relays: [...R] }; // a config change: nothing to visit
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(t.store.has(`sofa-market:follow-relays-tolerated:${me.pk}`)).toBe(false);
    expect(t.app.followRelays?.skipped).toEqual([]);
  });

  it('a relay skipped by a read after the question, that the question didn’t name: not sent (relays changed); the next question names it', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []); t.relays.by.set(X, [follows([A], NOW - 500)]);
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(plan.skipped).toEqual([]);
    t.relays.by.set(X, 'down'); t.relays.outbox.set(X, 'down');
    await expect(t.app.commitFollow(plan)).rejects.toThrow(RELAYS_CHANGED);
    expect(t.sent).toHaveLength(0);
    const again = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(again.skipped).toEqual([{ relay: `${X}/`, why: 'unreachable' }]);
    expect(await t.app.commitFollow(again)).toBe('followed');
    // Skipped only by the read before signing (up again after), or only by the read after it: refused too.
    for (const downFirst of [true, false]) {
      const u = tv({ phone: async (tpl) => {
        const to = downFirst ? [follows([A], NOW - 500)] : 'down';
        u.relays.by.set(X, to); u.relays.outbox.set(X, downFirst ? [] : 'down');
        return finalizeEvent(structuredClone(tpl), me.sk);
      } });
      await u.app.start();
      u.relays.all([follows([A], NOW - 500)]);
      u.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
      u.store.set(toleratedKey(me.pk), JSON.stringify([`${X}/`]));
      u.relays.outbox.set(X, []); u.relays.by.set(X, [follows([A], NOW - 500)]);
      const p = await u.app.prepareFollow(C.pk, 'follow', u.app.pairing);
      if (downFirst) { u.relays.by.set(X, 'down'); u.relays.outbox.set(X, 'down'); }
      await expect(u.app.commitFollow(p)).rejects.toThrow(RELAYS_CHANGED);
      expect(u.sent).toHaveLength(0);
    }
  });

  it('more than 100 relays to check: the refusal says so and points to Settings', () => {
    expect(TOO_MANY_NAMED_RELAYS).toBe('More than 100 relays would need checking, so nothing was changed. In Settings, mark ones you no longer use as skipped when down');
  });

  it('a relay asked before must answer again: X answered its relay list but the read stopped on another relay; X offline next time: refused, never skipped', async () => {
    const X = 'wss://x.example.org', W = 'wss://w.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.relays.outbox.set(R[2]!, [relayList([['r', X]], NOW - 300)]); // X: named only by an older list
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A, B], NOW - 100)]);
    t.relays.outbox.set(R[1]!, 'no-eose'); // another relay fails the relay list: stopped before the follow list
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(DIDNT_ANSWER);
    t.relays.outbox.set(R[1]!, [relayList([['r', W]], NOW - 100)]);
    t.relays.outbox.set(R[2]!, [relayList([['r', W]], NOW - 100)]); // the older list no longer anywhere
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(t.sent).toHaveLength(0);
    t.relays.outbox.set(X, []); t.relays.by.set(X, [follows([A, B], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.sent[0]!.event.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('kept after a refused change (a newer list just before sending), X offline next time: refused, never skipped', async () => {
    const X = 'wss://x.example.org';
    let first = true;
    const t = tv({ phone: async (tpl) => { if (first) { first = false; t.relays.all([follows([A, D], NOW - 50)]); t.relays.by.set(X, [follows([A], NOW - 500)]); } return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A], NOW - 500)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    t.relays.outbox.set(X, 'down'); t.relays.by.set(X, 'down');
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreachable(X));
    expect(t.sent).toHaveLength(0);
  });

  it('a relay asked before is never let go of by itself: sent and accepted, then another app puts [A, C, B] on X: Follow D asks X and keeps B', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed'); // three relays said OK
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`);
    t.relays.by.set(X, [follows([A, C, B], NOW + 60)]); // another app, a minute later, only on X
    t.clock = NOW + 120;
    t.relays.notes = witnesses(NOW + 120);
    t.relays.asked = [];
    expect(await change(t, D.pk, 'follow')).toBe('followed');
    expect(t.relays.asked).toContain(X);
    expect(pks(t.sent.at(-1)!.event.tags)).toEqual([A.pk, C.pk, B.pk, D.pk]);
  });

  it('an OK, then another list arrives before the next relay (CHANGED_WHILE_SENDING): X is still checked', async () => {
    const X = 'wss://x.example.org';
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.store.set(consultedKey(me.pk), JSON.stringify([`${X}/`]));
    t.relays.outbox.set(X, []);
    t.relays.by.set(X, [follows([A], NOW - 100)]);
    t.publish = async (_e, to, options) => {
      const sent = [to[0]!];
      t.relays.startup = [follows([A, B], NOW - 50)];
      await t.app.loadAccountData();
      for (const r of to.slice(1)) if (options!.mayPublish!()) sent.push(r);
      return { ok: [to[0]!], failed: to.slice(1), sent };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_WHILE_SENDING);
    expect(JSON.parse(t.store.get(consultedKey(me.pk))!)).toContain(`${X}/`);
  });

  it('too many relays to ask is refused before any is asked: those kept from before, or this change’s, prepare and commit together', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.store.set(consultedKey(me.pk), JSON.stringify(Array.from({ length: MAX_NAMED_RELAYS + 1 }, (_, i) => `wss://k${i}.example.org/`)));
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(TOO_MANY_NAMED_RELAYS);
    expect(t.relays.asked).toHaveLength(0);
    expect(t.relays.outboxAsked).toHaveLength(0);
    // 60 named before the question, 50 others by the time it's confirmed: 110 in this change.
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A], NOW - 500)]);
    const many = (n: number, at: string) => Array.from({ length: n }, (_, i) => ['r', `wss://${at}${i}.example.org`, 'read']);
    u.relays.allOutbox([relayList(many(60, 'p'), NOW - 300)]);
    const plan = await u.app.prepareFollow(C.pk, 'follow', u.app.pairing);
    u.store.delete(consultedKey(me.pk)); // (as if not kept: the change itself still counts them)
    u.relays.allOutbox([relayList(many(50, 'q'), NOW - 100)]);
    u.relays.asked = [];
    await expect(u.app.commitFollow(plan)).rejects.toThrow(TOO_MANY_NAMED_RELAYS);
    expect(u.asked).toHaveLength(0);
  });

  it('one busy person filling every note slot: each relay is asked once more, for older notes, and three people date it', async () => {
    const t = tv();
    t.relays.notes = [...Array.from({ length: WITNESS_NOTES }, (_, i) => note(NOW - i, stranger)), note(NOW - 200, clockFolk[1]), note(NOW - 210, clockFolk[2])];
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    // Sofa Market: nothing seen this session counts (recentFromOthers is empty), so two pages of each
    // configured relay at each of the three checks: the question, before signing, before sending.
    expect(t.relays.notesAsked).toBe(6 * ALL.length);
    // Still fewer than three people: refused.
    const u = tv();
    u.relays.notes = [...Array.from({ length: WITNESS_NOTES }, (_, i) => note(NOW - i, stranger)), note(NOW - 200, clockFolk[1])];
    await u.app.start();
    u.relays.all([follows([A], NOW - 500)]);
    await expect(change(u, C.pk, 'follow')).rejects.toThrow(CLOCK_UNCHECKED);
  });

  it('a relay list sent on a first attempt that then ran out of time is kept: the relay it names is read', async () => {
    const t = tv();
    await t.app.start();
    const W = 'wss://w.example.org', Z = 'wss://z.example.org';
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', W]], NOW - 100)]);
    t.relays.outbox.set(R[2]!, { seq: [{ cut: [relayList([['r', Z]], NOW - 300)] }, []] });
    t.relays.by.set(W, [follows([A], NOW - 500)]);
    t.relays.by.set(Z, [follows([A, B], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('what a relay sent on any attempt is kept: [A, B] then no EOSE, asked again, [A]: B is kept', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.by.set(R[2]!, { seq: [{ cut: [follows([A, B], NOW - 100)] }, [follows([A], NOW - 500)]] });
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('a list a relay sent that couldn’t be read (too big a tag), then CLOSED: refused, naming it, though asked again it would send [A]; nothing signed', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.by.set(R[2]!, { seq: [{ droppedClosed: [] }, [follows([A], NOW - 500)]] });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreadable(R[2]!, 3));
    expect(relayUnreadable(R[2]!, 3)).toBe('The relay wss://c.example.org sent a follow list this TV couldn’t read, so nothing was changed');
    expect(t.asked).toHaveLength(0);
    // Asked again after a fresh-looking first answer: a drop on the second attempt refuses too.
    t.relays.by.set(R[2]!, { seq: [{ closed: 'rate-limited' }, 'dropped'] });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relayUnreadable(R[2]!, 3));
    expect(t.asked).toHaveLength(0);
  });

  it('a relay reached but with no EOSE in time is asked once more, waiting longer, then named; one that closes the question twice too', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.by.set(R[2]!, 'no-eose');
    t.relays.waits = [];
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relaySilent(R[2]!));
    expect(t.relays.waits).toContain(RETRY_WAIT_MS);
    expect(relaySilent(R[2]!)).toBe('The relay wss://c.example.org didn’t answer, so nothing was changed. Try again later');
    t.relays.by.set(R[2]!, { closed: 'rate-limited: slow down' });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relaySilent(R[2]!));
    expect(t.asked).toHaveLength(0);
  });

  it('Unfollow D, with the newer list only on a relay cut short: refused; that relay then unreachable: refused; then answering the older list: B is kept', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A, D], NOW - 500)]);
    t.relays.by.set(R[2]!, { cut: [follows([A, B, D], NOW - 100)] });
    await expect(change(t, D.pk, 'unfollow')).rejects.toThrow(DIDNT_ANSWER);
    t.relays.by.set(R[2]!, 'down');
    await expect(change(t, D.pk, 'unfollow')).rejects.toThrow(relaySilent(R[2]!));
    expect(t.sent).toHaveLength(0);
    t.relays.by.set(R[2]!, [follows([A, D], NOW - 500)]);
    expect(await change(t, D.pk, 'unfollow')).toBe('unfollowed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk]);
  });

  it('a read that fails its quorum still takes the newest list it saw into K; a later stale read builds on K', async () => {
    const t = tv();
    await t.app.start();
    const newer = follows([A, B], NOW - 100);
    t.relays.all('down');
    t.relays.by.set(R[0]!, { cut: [newer] });
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(DIDNT_ANSWER);
    expect(t.mark()!.id).toBe(newer.id);
    t.relays.all([follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('K: a list newer than the relays now send was seen at sign-in, so the change is made to it', async () => {
    const t = tv();
    t.relays.startup = [list([['p', friend.pk], ['p', other.pk]], NOW - 50)];
    await t.app.start();
    await t.app.loadAccountData();
    t.relays.all([list([['p', friend.pk]], NOW - 900)]);
    expect(await change(t, host.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([friend.pk, other.pk, host.pk]);
  });

  it('sent with no OK, then the next change: it builds on the list sent (K), never the one before', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    const first = t.sent[0]!.event;
    expect(t.known()!.list.id).toBe(first.id); // kept before it was sent
    expect(unconfirmed(t.known())).toBe(true);
    // The relays still send only [A].
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[1]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    expect(t.asked[1]!.created_at).toBe(first.created_at + 1);
  });

  it('the last change sent and confirmed: the next builds on it, even while the relays still hold the one before', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[1]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('storage that won’t keep the mark: refused before the phone is asked, every time', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.refuse = (k) => k === knownKey(3, me.pk);
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(NO_STORAGE);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(NO_STORAGE);
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
    // The relay list's mark too.
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A], NOW - 100)]);
    u.relays.allOutbox([relayList([['r', R[0]!]])]);
    u.refuse = (k) => k === knownKey(10002, me.pk);
    await expect(change(u, B.pk, 'follow')).rejects.toThrow(NO_STORAGE);
    expect(u.asked).toHaveLength(0);
  });

  it('the plan is only who and what: tampered tags or count are not what is signed; another base is refused', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A, B], NOW - 100)]);
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    plan.tags = [];
    plan.count = 0;
    expect(await t.app.commitFollow(plan)).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A, B], NOW - 100)]);
    const forged = await u.app.prepareFollow(C.pk, 'follow', u.app.pairing);
    forged.base = follows([], NOW - 50);
    await expect(u.app.commitFollow(forged)).rejects.toThrow(CHANGED_BEFORE);
    expect(u.asked).toHaveLength(0);
  });

  it('nothing left to change by the time it is confirmed: nothing signed', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    const plan = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    t.relays.all([follows([A, B], NOW - 50)]);
    await expect(t.app.commitFollow(plan)).rejects.toThrow(CHANGED_BEFORE);
    const again = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    expect(again.tags).toBeNull();
    await expect(t.app.commitFollow(again)).rejects.toThrow(NOTHING_TO_CHANGE);
    expect(t.asked).toHaveLength(0);
  });

  it('one change at a time across windows: a lock held elsewhere refuses it, before the phone', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    const plan = await t.app.prepareFollow(host.pk, 'follow', t.app.pairing);
    let release!: () => void;
    const held = t.locks!.request(`sofa-market-follow:${me.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { release = r; }));
    await expect(t.app.commitFollow(plan)).rejects.toThrow(BUSY);
    expect(t.asked).toHaveLength(0);
    release();
    await held;
    expect(await t.app.commitFollow(plan)).toBe('followed');
  });

  it('no Web Locks: no Follow (nothing read)', async () => {
    const t = tv({ locks: null });
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(NO_LOCKS);
    expect(t.relays.asked).toHaveLength(0);
  });

  it('two windows at once: the second is refused while the first holds the lock; after, its old plan is refused, and a new one builds on the first’s change', async () => {
    const store = new Map<string, string>(), locks = new FakeLocks(), net = new Relays(), bus = new FakeBus();
    let answer!: () => void;
    const one = tv({ store, locks, net, bus, phone: (tpl) => new Promise((resolve) => { answer = () => resolve(finalizeEvent(structuredClone(tpl), me.sk)); }) });
    const two = tv({ store, locks, net, bus });
    await one.app.start();
    await two.app.start();
    net.all([follows([A], NOW - 100)]);
    const planOne = await one.app.prepareFollow(B.pk, 'follow', one.app.pairing);
    const planTwo = await two.app.prepareFollow(C.pk, 'follow', two.app.pairing);
    const first = one.app.commitFollow(planOne);
    await vi.waitFor(() => expect(one.asked).toHaveLength(1));
    await expect(two.app.commitFollow(planTwo)).rejects.toThrow(BUSY);
    answer();
    expect(await first).toBe('followed');
    await expect(two.app.commitFollow(planTwo)).rejects.toThrow(CHANGED_BEFORE);
    expect(two.asked).toHaveLength(0);
    expect(await change(two, C.pk, 'follow')).toBe('followed');
    expect(pks(two.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('read again just before sending: a newer list appeared while the phone was asked, so nothing is sent', async () => {
    const newer = list([['p', stranger.pk]], NOW - 20);
    let t!: ReturnType<typeof tv>;
    t = tv({ phone: async (tpl) => { t.relays.all([newer]); return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    await expect(change(t, host.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    expect(t.asked).toHaveLength(1);
    expect(t.sent).toHaveLength(0);
  });

  it('the relay list changed between the reads: a relay it no longer names is still read (the relays asked only grow); while the phone is asked, refused before sending', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', 'wss://w1.example.org'], ['r', 'wss://w2.example.org']], NOW - 100)]);
    t.relays.by.set('wss://w1.example.org', [follows([A], NOW - 100)]);
    t.relays.by.set('wss://w2.example.org', [follows([A], NOW - 100)]);
    const plan = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    t.relays.allOutbox([relayList([['r', 'wss://w1.example.org']], NOW - 50)]);
    t.relays.asked = [];
    expect(await t.app.commitFollow(plan)).toBe('followed');
    expect(t.relays.asked).toContain('wss://w2.example.org');
    expect(t.sent[0]!.relays).not.toContain('wss://w2.example.org'); // not one you write to now
    // While the phone is asked.
    let u!: ReturnType<typeof tv>;
    u = tv({ phone: async (tpl) => { u.relays.allOutbox([relayList([['r', 'wss://w1.example.org']], NOW - 40)]); return finalizeEvent(structuredClone(tpl), me.sk); } });
    await u.app.start();
    u.relays.all([follows([A], NOW - 100)]);
    u.relays.allOutbox([relayList([['r', 'wss://w1.example.org'], ['r', 'wss://w2.example.org']], NOW - 100)]);
    await expect(change(u, B.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    expect(u.asked).toHaveLength(1);
    expect(u.sent).toHaveLength(0);
  });

  it('Follow when already following, Unfollow when not: nothing to confirm, sign or send', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    expect((await t.app.prepareFollow(friend.pk, 'follow', t.app.pairing)).tags).toBeNull();
    expect((await t.app.prepareFollow(host.pk, 'unfollow', t.app.pairing)).tags).toBeNull();
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
    expect([...t.app.follows!].sort()).toEqual([friend.pk, other.pk].sort());
  });

  it('created_at after the list it replaces, when this TV’s clock is behind', async () => {
    const t = tv();
    t.relays.notes = witnesses(NOW + 195); // the relays’ clock: this TV is about 200 s behind
    await t.app.start();
    t.relays.all([list([['p', friend.pk]], NOW + 200)]);
    await change(t, host.pk, 'follow');
    expect(t.asked[0]!.created_at).toBe(NOW + 201);
  });

  it('the OS clock is trusted; a quiet night (nothing new for hours, a list a year old) is no reason to refuse', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 365 * 86_400)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW);
  });

  it('a list dated ahead of this TV’s clock (this TV behind the relays): up to 10 minutes, dated just after it; more, refused before the phone, saying why', async () => {
    const t = tv();
    t.relays.notes = witnesses(NOW + 595);
    await t.app.start();
    t.relays.all([follows([A], NOW + 599)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW + 600);
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A], NOW + 600)]);
    await expect(u.app.prepareFollow(B.pk, 'follow', u.app.pairing)).rejects.toThrow(FUTURE_DATED);
    u.relays.all([follows([A], NOW + 30 * 86_400)]); // GPT: never a list dated a month ahead
    await expect(change(u, B.pk, 'follow')).rejects.toThrow(FUTURE_DATED);
    expect(u.asked).toHaveLength(0);
  });

  it('at the limit: one short of it, followed, is signed; at it, refused before the question (prepare), nothing asked', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(manyFollows(LARGEST - 1), NOW - 100, '')]);
    expect(await change(t, host.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.tags).toHaveLength(LARGEST);
    const u = tv();
    await u.app.start();
    u.relays.all([list(manyFollows(LARGEST), NOW - 100, '')]);
    await expect(u.app.prepareFollow(host.pk, 'follow', u.app.pairing)).rejects.toThrow(TOO_BIG);
    // Unfollow makes it smaller: fine.
    expect((await u.app.prepareFollow(manyFollows(1)[0]![1]!, 'unfollow', u.app.pairing)).tags).toHaveLength(LARGEST - 1);
    expect(u.asked).toHaveLength(0);
  });

  it('the person’s relay list can’t be read: refused (too few answer, or anything dropped); nothing of the follow list read', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    t.relays.allOutbox('down');
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(relayUnreachable(R[0]!));
    t.relays.allOutbox([]);
    t.relays.outbox.set(R[1]!, 'down');
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(relayUnreachable(R[1]!));
    t.relays.allOutbox([]);
    t.relays.outbox.set(R[0]!, 'no-eose');
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(DIDNT_ANSWER);
    t.relays.allOutbox([]);
    t.relays.outbox.set(R[2]!, 'dropped');
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(RELAY_LIST_UNREADABLE);
    expect(t.relays.asked).toHaveLength(0);
  });

  it('a relay list from a relay cut short refuses, but is still the one used after, and every write relay it names must answer', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.outbox.set(R[2]!, { cut: [relayList([['r', 'wss://w.example.org']])] });
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(DIDNT_ANSWER);
    t.relays.outbox.set(R[2]!, []); // answers now (with nothing newer): the relay list seen is kept
    t.relays.by.set('wss://w.example.org', 'no-eose');
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelaySilent('wss://w.example.org'));
    // It answers, with the newest list: that is the base.
    t.relays.by.set('wss://w.example.org', [follows([A, C], NOW - 100)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, C.pk, B.pk]);
    expect(t.sent[0]!.relays).toContain('wss://w.example.org');
  });

  it('a write relay must answer both questions, as every other relay must', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', 'wss://w.example.org']])]);
    t.relays.by.set('wss://w.example.org', 'down');
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelaySilent('wss://w.example.org'));
    t.relays.by.set('wss://w.example.org', 'no-eose');
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelaySilent('wss://w.example.org'));
    // Its relay list too: asked of it, it must answer that as well.
    t.relays.by.set('wss://w.example.org', [follows([A], NOW - 100)]);
    t.relays.outbox.set('wss://w.example.org', 'no-eose');
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelaySilent('wss://w.example.org'));
    t.relays.outbox.set('wss://w.example.org', []);
    t.relays.by.set('wss://w.example.org', [follows([A], NOW - 100)]);
    expect((await t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).tags).not.toBeNull();
    t.relays.by.set(R[2]!, 'down');
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(relaySilent(R[2]!));
  });

  it('a relay list seen before and missing now (or older): K’s relays are still read and sent to', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', 'wss://w.example.org']], NOW - 100)]);
    t.relays.by.set('wss://w.example.org', [follows([A], NOW - 100)]);
    await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    t.relays.allOutbox([]);
    t.relays.asked = [];
    expect((await t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).readFrom.map(bare)).toContain('wss://w.example.org');
    t.relays.allOutbox([relayList([], NOW - 900)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    expect(t.relays.asked).toContain('wss://w.example.org');
    expect(t.sent[0]!.relays).toContain('wss://w.example.org');
  });

  it('nine write relays, all read and sent to; more than twenty, refused', async () => {
    const t = tv();
    await t.app.start();
    const nine = Array.from({ length: 9 }, (_, i) => `wss://w${i}.example.org`);
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList(nine.map((r) => ['r', r]))]);
    t.relays.all([follows([A], NOW - 500)], nine);
    t.relays.by.set(nine[8]!, [follows([A, C], NOW - 100)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, C.pk, B.pk]);
    for (const r of nine) expect(t.sent[0]!.relays).toContain(r);
    t.relays.allOutbox([relayList(Array.from({ length: 21 }, (_, i) => ['r', `wss://x${i}.example.org`]), NOW - 50)]);
    await expect(t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).rejects.toThrow(TOO_MANY_WRITE_RELAYS);
  });

  it('the phone signs something else (another tag, another key, other content): nothing is sent', async () => {
    for (const phone of [
      async (tpl: EventTemplate) => finalizeEvent({ ...structuredClone(tpl), tags: [...tpl.tags, ['p', stranger.pk]] }, me.sk),
      async (tpl: EventTemplate) => finalizeEvent(structuredClone(tpl), stranger.sk),
      async (tpl: EventTemplate) => finalizeEvent({ ...structuredClone(tpl), content: '' }, me.sk),
    ]) {
      const t = tv({ phone });
      await t.app.start();
      t.relays.all([list(RICH_TAGS, NOW - 100)]);
      await expect(change(t, host.pk, 'follow')).rejects.toBeInstanceOf(FollowRefused);
      expect(t.sent).toHaveLength(0);
    }
  });

  it('the phone fails in some other way: “didn’t sign”, nothing sent', async () => {
    const t = tv({ phone: async () => { throw new Error('bunker trouble'); } });
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    await expect(change(t, host.pk, 'follow')).rejects.toThrow('Your phone didn’t sign it');
    expect(t.sent).toHaveLength(0);
  });

  it('sent, but no relay said OK: “may not have been saved”, kept as K; never sent: “nothing was changed”, K as it was; the row shows K, its button sends again', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    await t.app.prepareFollow(A.pk, 'follow', t.app.pairing); // the row from the list
    const pending = () => (unconfirmed(t.known()) ? t.known()!.list.id : undefined);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: [] });
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(NOT_SENT);
    expect(pending()).toBeUndefined();
    expect(t.app.follows!.has(B.pk)).toBe(false);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: [to[0]!] });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    expect(pending()).toBe(t.sent[1]!.event.id);
    t.publish = async () => { throw new Error('socket trouble'); };
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    expect(pending()).toBe(t.sent[2]!.event.id);
    expect(pks(t.sent[2]!.event.tags)).toEqual([A.pk, C.pk, D.pk]); // built on the one before
    expect(t.app.follows!.has(D.pk)).toBe(true);
    expect([...t.app.followsUnsent]).toEqual([D.pk]);
  });

  it('stopped after it was sent but before any OK: “may not have been saved”, and the list sent is kept', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    const plan = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    const stop = new AbortController();
    t.publish = (_e, to, options) => new Promise((resolve) => {
      options?.signal?.addEventListener('abort', () => resolve({ ok: [], failed: to, sent: [to[0]!] }), { once: true });
      queueMicrotask(() => stop.abort());
    });
    await expect(t.app.commitFollow(plan, stop.signal)).rejects.toThrow(MAYBE_SAVED);
    expect(t.known()!.list.id).toBe(t.sent[0]!.event.id);
    expect(unconfirmed(t.known())).toBe(true);
  });

  it('signed out in another window while sending: each send checks the account; the sending is stopped', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list(RICH_TAGS, NOW - 100)]);
    let release!: () => void;
    t.publish = (_e, to, options) => new Promise((resolve) => {
      release = () => resolve({ ok: [to[0]!], failed: [], sent: to });
      options?.signal?.addEventListener('abort', () => resolve({ ok: [], failed: to, sent: [] }), { once: true });
    });
    const pending = change(t, host.pk, 'follow');
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sent[0]!.mayPublish!()).toBe(true);
    t.store.delete(IDENTITY_KEY); // signed out in another window
    t.app.stored(); // which this one hears of (the app's storage listener)
    expect(t.sent[0]!.mayPublish!()).toBe(false);
    expect(t.sent[0]!.signal!.aborted).toBe(true);
    release();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(t.mark()?.id).not.toBe(t.sent[0]!.event.id);
  });

  it('sign-out in another window while this one’s publisher connects: it is told to stop, and waits for it; nothing reaches a socket', async () => {
    const store = new Map<string, string>(), locks = new FakeLocks(), net = new Relays(), bus = new FakeBus();
    class Slow extends FakeSocket { constructor(url: string | URL) { super(url); this.readyState = 5; } }
    const WS = Slow as unknown as typeof WebSocket;
    const one = tv({ store, locks, net, bus });
    const two = tv({ store, locks, net, bus });
    one.publish = (e, to, options) => publishToRelays(e as Parameters<typeof publishToRelays>[0], to, { ...options, WS });
    await one.app.start();
    await two.app.start();
    net.all([follows([A], NOW - 100)]);
    const pending = change(one, B.pk, 'follow');
    await vi.waitFor(() => expect(Slow.all.length).toBeGreaterThan(0));
    expect(await two.app.signOut(two.app.pairing)).toBe('signed-out');
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    for (const s of Slow.all) { s.readyState = 1; s.dispatchEvent(new Event('open')); }
    await new Promise((r) => setTimeout(r, 20));
    expect(FakeSocket.all.flatMap((s) => s.sent).filter((m) => m[0] === 'EVENT')).toEqual([]);
    expect(store.has(IDENTITY_KEY)).toBe(false);
  });

  it('a window that can’t be told to stop: sign-out waits until its change has finished, then signs out', async () => {
    const store = new Map<string, string>(), locks = new FakeLocks(), net = new Relays();
    const one = tv({ store, locks, net });
    const two = tv({ store, locks, net });
    await one.app.start();
    await two.app.start();
    net.all([follows([A], NOW - 100)]);
    let release!: () => void;
    one.publish = (_e, to) => new Promise((resolve) => { release = () => resolve({ ok: to, failed: [], sent: to }); });
    const pending = change(one, B.pk, 'follow');
    await vi.waitFor(() => expect(one.sent).toHaveLength(1));
    const out = two.app.signOut(two.app.pairing);
    await new Promise((r) => setTimeout(r, 10));
    expect(store.has(IDENTITY_KEY)).toBe(true); // waiting its turn
    expect(one.sent[0]!.mayPublish!()).toBe(true);
    release();
    expect(await pending).toBe('followed');
    expect(await out).toBe('signed-out');
    expect(store.has(IDENTITY_KEY)).toBe(false);
  });

  it('sign-out (and signing in as someone else) wait for this window’s change to stop', async () => {
    let answer!: () => void;
    const t = tv({ phone: (tpl) => new Promise((resolve) => { answer = () => resolve(finalizeEvent(structuredClone(tpl), me.sk)); }) });
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    const pending = change(t, B.pk, 'follow');
    await vi.waitFor(() => expect(t.asked).toHaveLength(1));
    const out = t.app.signOut(t.app.pairing);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.store.has(IDENTITY_KEY)).toBe(true); // the phone hasn't answered yet: waiting
    answer();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(await out).toBe('signed-out');
    expect(t.sent).toHaveLength(0);
    expect(t.locks!.asked.filter((n) => n === `sofa-market-follow:${me.pk}`).length).toBeGreaterThanOrEqual(2);
    // Signing in as someone else takes the old account's lock first.
    const u = tv();
    await u.app.start();
    const before = u.locks!.asked.length;
    expect(await u.app.signIn({ pubkey: stranger.pk, pairedAt: 2, session: SESSION })).toBe(true);
    expect(u.locks!.asked.slice(before)).toEqual([`sofa-market-follow:${me.pk}`]);
    expect(u.app.account!.pubkey).toBe(stranger.pk);
  });

  it('follow lists need no standing permission: the phone is asked for kind 3, this once', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list([], NOW - 100)]);
    expect(await change(t, host.pk, 'follow')).toBe('followed');
    expect(t.asked).toHaveLength(1);
  });

  it('only a follow list is ever signed or published on this path (ordering stays locked)', async () => {
    const note1 = finalizeEvent({ kind: 1, created_at: NOW, tags: [], content: 'hi' }, me.sk);
    await expect(publishToRelays(note1, [R[0]!], { WS: FakeSocket as unknown as typeof WebSocket })).rejects.toThrow('Only a follow list');
    await expect(signOnPhone(ME, { kind: 13, created_at: NOW, tags: [], content: '' }, {})).rejects.toThrow('Only a follow list');
    expect(FakeSocket.all).toEqual([]);
  });


  it('signed out while the list is read: cancelled, nothing signed', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list([], NOW - 100)]);
    let release!: () => void;
    t.relays.hold = new Promise((r) => { release = r; });
    const pending = t.app.prepareFollow(host.pk, 'follow', t.app.pairing);
    await vi.waitFor(() => expect(t.relays.asked.length).toBeGreaterThan(0));
    t.store.delete(IDENTITY_KEY);
    t.app.stored();
    expect(t.relays.signals.length).toBeGreaterThan(0);
    expect(t.relays.signals.every((sig) => sig?.aborted)).toBe(true);
    release();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(t.asked).toHaveLength(0);
  });

  it('another account stored (another window, not yet noticed here) while the list is read: cancelled, the row not taken up', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A, B], NOW - 100)]);
    let release!: () => void;
    t.relays.hold = new Promise((r) => { release = r; });
    const pending = t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    await vi.waitFor(() => expect(t.relays.asked.length).toBeGreaterThan(0));
    storeAccount(t.store, { pubkey: stranger.pk, pairedAt: 2, session: { ...SESSION, clientSecret: 'd'.repeat(64) } });
    release();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(t.app.follows?.has(B.pk) ?? false).toBe(false);
  });

  it('stopped by its caller during the first read (Back): cancelled, no plan', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([list([], NOW - 100)]);
    let release!: () => void;
    t.relays.hold = new Promise((r) => { release = r; });
    const stop = new AbortController();
    const pending = t.app.prepareFollow(host.pk, 'follow', t.app.pairing, stop.signal);
    await vi.waitFor(() => expect(t.relays.asked.length).toBeGreaterThan(0));
    stop.abort();
    release();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
  });

  it('cancelled while the list is read again: the phone has answered, but nothing is sent', async () => {
    let t!: ReturnType<typeof tv>;
    let release!: () => void;
    t = tv({ phone: async (tpl) => { t.relays.hold = new Promise((r) => { release = r; }); return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([list([], NOW - 100)]);
    const plan = await t.app.prepareFollow(host.pk, 'follow', t.app.pairing);
    const stop = new AbortController();
    const pending = t.app.commitFollow(plan, stop.signal);
    await vi.waitFor(() => expect(t.asked).toHaveLength(1));
    stop.abort();
    release();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(t.sent).toHaveLength(0);
  });

  it('another account while the phone is asked: cancelled, nothing sent', async () => {
    let answer!: () => void;
    const t = tv({ phone: (tpl) => new Promise((resolve) => { answer = () => resolve(finalizeEvent(structuredClone(tpl), me.sk)); }) });
    await t.app.start();
    t.relays.all([list([], NOW - 100)]);
    const pending = change(t, host.pk, 'follow');
    await vi.waitFor(() => expect(t.asked).toHaveLength(1));
    storeAccount(t.store, { pubkey: stranger.pk, pairedAt: 2, session: { ...SESSION, clientSecret: 'd'.repeat(64) } });
    answer();
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(t.sent).toHaveLength(0);
  });

  it('a sign-in kept by an older version (no session): Pair again, nothing read or signed', async () => {
    const t = tv({ account: { ...ME, session: null } });
    await t.app.start();
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(PAIR_AGAIN);
    expect(t.relays.asked).toHaveLength(0);
    expect(t.asked).toHaveLength(0);
  });
});

describe('round three: the invariants, replayed', () => {
  it('storage that won’t keep the signed list: nothing is sent', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A, D], NOW - 100)]);
    t.refuse = (k, v) => k === knownKey(3, me.pk) && v.includes('"confirmed":false'); // only the list about to be sent
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(NO_STORAGE);
    expect(t.asked).toHaveLength(1); // signed, but never sent
    expect(t.sent).toHaveLength(0);
  });

  it('the window closes after the first send; the next window, with the relays still behind, builds on it (Follow and Unfollow)', async () => {
    for (const [who, action, want] of [[C, 'follow', [A.pk, D.pk, B.pk, C.pk]], [D, 'unfollow', [A.pk, B.pk]]] as const) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A, D], NOW - 100)]);
      let snapshot!: Map<string, string>;
      t.publish = () => { snapshot = new Map(t.store); return new Promise(() => undefined); }; // the window closes here
      void change(t, B.pk, 'follow');
      await vi.waitFor(() => expect(snapshot).toBeDefined());
      const next = tv({ store: snapshot, net: t.relays }); // the relays still send [A, D]
      await next.app.start();
      expect(await change(next, who.pk, action)).toBe(action === 'follow' ? 'followed' : 'unfollowed');
      expect(pks(next.asked[0]!.tags)).toEqual(want);
    }
  });

  it('a read refused for a drop still takes the newer list it was sent into K; a later stale read builds on it', async () => {
    const t = tv();
    await t.app.start();
    const newer = follows([A, B], NOW - 100);
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.by.set(R[1]!, { dropped: [newer] });
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(FOLLOW_LIST_UNREADABLE);
    expect(t.mark()!.id).toBe(newer.id);
    t.relays.by.set(R[1]!, [follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('the same for the relay list: the newer one, sent with a drop, is K; its write relay is read after', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.outbox.set(R[0]!, { dropped: [relayList([['r', 'wss://w.example.org']], NOW - 100)] });
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(RELAY_LIST_UNREADABLE);
    t.relays.outbox.set(R[0]!, []);
    t.relays.by.set('wss://w.example.org', [follows([A, B], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('a newer list recorded while the publisher connects (a refresh in this window) stops the sending; the row keeps it', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    const newer = follows([A, B], NOW - 50);
    t.publish = async (_e, to, options) => {
      t.relays.startup = [newer];
      await t.app.loadAccountData(); // records [A, B], shows it
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    expect(t.mark()!.id).toBe(newer.id); // never sent: K goes back, and takes [A, B] in
    expect([...t.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
    // Our own change, recorded (another window saw a relay take it), doesn't stop it.
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A], NOW - 100)]);
    u.publish = async (e, to, options) => {
      await u.app.loadAccountData(); // nothing newer
      saveKnown(memory(u.store), 3, me.pk, observeKnown(loadKnown(memory(u.store), 3, me.pk, signedEvent), e)!, signedEvent);
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    expect(await change(u, C.pk, 'follow')).toBe('followed');
  });

  it('a newer relay list on a write relay names another write relay, which holds the newest follow list', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', 'wss://w.example.org']], NOW - 200)]);
    t.relays.outbox.set('wss://w.example.org', [relayList([['r', 'wss://w.example.org'], ['r', 'wss://v.example.org']], NOW - 100)]);
    t.relays.by.set('wss://w.example.org', [follows([A], NOW - 500)]);
    t.relays.by.set('wss://v.example.org', [follows([A, B], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    expect(t.relays.outboxAsked).toContain('wss://v.example.org');
    expect(t.sent[0]!.relays).toContain('wss://v.example.org');
  });

  it('relay lists that keep naming new relays: refused after a few rounds', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', 'wss://w0.example.org']], NOW - 300)]);
    for (let i = 0; i < 8; i++) {
      t.relays.outbox.set(`wss://w${i}.example.org`, [relayList([['r', `wss://w${i}.example.org`], ['r', `wss://w${i + 1}.example.org`]], NOW - 290 + i)]);
      t.relays.by.set(`wss://w${i}.example.org`, [follows([A], NOW - 500)]);
    }
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(RELAYS_CHANGED);
  });

  it('a write relay this TV won’t use (an IP address): refused, naming it; nothing of the follow list read', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', 'wss://w.example.org'], ['r', 'wss://10.0.0.2']])]);
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(relayNotUsed('wss://10.0.0.2'));
    expect(t.relays.asked).toHaveLength(0);
  });

  it('a write relay that wants a log-in before reading (auth-required): refused, naming it', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', 'wss://paid.example.org']])]);
    t.relays.by.set('wss://paid.example.org', { closed: 'auth-required: members only' });
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelayAuth('wss://paid.example.org'));
  });

  it('every relay refuses it (OK false): “refused”, forgotten; Follow again asks the phone again', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to, rejected: to });
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(REJECTED);
    expect(unconfirmed(t.known())).toBe(false);
    expect(pks(t.mark()!.tags)).toEqual([A.pk]); // K as it was
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to, rejected: [] });
    const plan = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    expect(plan.tags).not.toBeNull();
    expect(await t.app.commitFollow(plan)).toBe('followed');
    expect(t.asked).toHaveLength(2);
    // Some refused, some didn't answer: uncertain, kept.
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to, rejected: to.slice(1) });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    expect(t.known()!.list.id).toBe(t.sent.at(-1)!.event.id);
    expect(unconfirmed(t.known())).toBe(true);
  });

  it('no OK at all, then the same Follow again: the list already signed is sent again (no new signature), not “already following”', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    const signedOnce = t.sent[0]!.event;
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    const plan = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    expect(plan.tags).toBeNull();
    expect(plan.resend).toBe(true);
    expect(await t.app.commitFollow(plan)).toBe('followed');
    expect(t.asked).toHaveLength(1);
    expect(t.sent[1]!.event.id).toBe(signedOnce.id);
    expect(t.mark()!.id).toBe(signedOnce.id);
    // A relay has it now: nothing to send again.
    t.relays.all([signedOnce]);
    const after = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    expect(after.resend).toBe(false);
    await expect(t.app.commitFollow(after)).rejects.toThrow(NOTHING_TO_CHANGE);
  });

  it('relays that lost K (none holds it now, or only older lists): the change is still made to K, never refused', async () => {
    const t = tv();
    t.relays.startup = [follows([A, B], NOW - 50)];
    await t.app.start();
    await t.app.loadAccountData();
    t.relays.all([]); // every relay lost it
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    t.relays.all([follows([A], NOW - 900)]); // or holds only an older one, a year on
    t.relays.notes = witnesses(NOW + 365 * 86_400);
    const later = tv({ store: t.store, net: t.relays, now: NOW + 365 * 86_400 });
    await later.app.start();
    expect(await change(later, D.pk, 'follow')).toBe('followed');
    expect(pks(later.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk, D.pk]);
  });

  it('two sign-ins queued behind one account: the second waits for the account installed meanwhile', async () => {
    const locks = new FakeLocks();
    const t = tv({ locks });
    await t.app.start();
    let releaseMe!: () => void, releaseB!: () => void;
    const heldMe = locks.request(`sofa-market-follow:${me.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { releaseMe = r; }));
    const b = t.app.signIn({ pubkey: B.pk, pairedAt: 2, session: SESSION });
    const c = t.app.signIn({ pubkey: C.pk, pairedAt: 2, session: SESSION });
    await new Promise((r) => setTimeout(r, 5));
    // B's change under way (its lock held) by the time B is installed.
    const heldB = locks.request(`sofa-market-follow:${B.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { releaseB = r; }));
    releaseMe();
    await heldMe;
    expect(await b).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.store.get(IDENTITY_KEY)).toBe(B.pk); // C waits for B's change
    releaseB();
    await heldB;
    expect(await c).toBe(true);
    expect(t.store.get(IDENTITY_KEY)).toBe(C.pk);
  });
});

describe('round four: K and G, replayed (GPT report d, Fable)', () => {
  /** [A] on every relay; Follow C sent with no OK: K is [A, C], unconfirmed, made from [A]. */
  async function uncertain() {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    expect(unconfirmed(t.known())).toBe(true);
    return t;
  }

  it('a resend is judged from its own parent: [A, B] seen meanwhile (dated between) stops it; B is never shown and then taken away', async () => {
    const t = await uncertain();
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    t.relays.startup = [follows([A, B], NOW - 50)];
    await t.app.loadAccountData(); // a refresh verifies [A, B]
    expect(t.known()!.conflict!.id).toBe(t.relays.startup[0]!.id);
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(CONFLICT);
    await expect(t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).rejects.toThrow(CONFLICT);
    expect(t.sent).toHaveLength(1); // never sent again
    expect(t.asked).toHaveLength(1);
    // A newer list (made in another app) settles it: changes are made to that.
    t.relays.all([follows([A, B, C], NOW + 5)]);
    expect(await change(t, D.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[1]!.tags)).toEqual([A.pk, B.pk, C.pk, D.pk]);
  });

  it('during the resend: [A, B] arrives while it is being sent; that send never happens', async () => {
    const t = await uncertain();
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(plan.resend).toBe(true);
    t.publish = async (_e, to, options) => {
      t.relays.startup = [follows([A, B], NOW - 50)];
      await t.app.loadAccountData();
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(t.app.commitFollow(plan)).rejects.toThrow(CHANGED_MEANWHILE);
    expect(t.known()!.conflict).not.toBeNull(); // still unresolved: nothing more is changed until it is
  });

  it('Back while one relay has answered [A, B] and another hasn’t: [A, B] is kept; the next Follow C keeps B', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all('hang');
    t.relays.by.set(R[0]!, [follows([A, B], NOW - 50)]);
    const back = new AbortController();
    const reading = t.app.prepareFollow(C.pk, 'follow', t.app.pairing, back.signal);
    await vi.waitFor(() => expect(t.relays.asked).toHaveLength(ALL.length));
    back.abort();
    await expect(reading).rejects.toBeInstanceOf(FollowCancelled);
    expect(pks(t.mark()!.tags)).toEqual([A.pk, B.pk]);
    t.relays.all([follows([A], NOW - 500)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('storage won’t keep what a refresh saw: the row and Follow still count it (never a stale list built on); Follow refuses until storage keeps it', async () => {
    const t = tv();
    t.relays.startup = [follows([A, B], NOW - 50)];
    t.refuse = (k) => k === knownKey(3, me.pk);
    await t.app.start();
    await t.app.loadAccountData();
    expect([...t.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
    t.relays.all([follows([A], NOW - 500)]);
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(NO_STORAGE);
    t.relays.startup = [follows([A], NOW - 500)];
    await t.app.loadAccountData(); // a stale refresh
    expect([...t.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
    t.refuse = () => false;
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('storage that can’t be read once is an error, never “nothing”: a stale list never overwrites K', async () => {
    const t = tv();
    t.relays.startup = [follows([A, B], NOW - 50)];
    await t.app.start();
    await t.app.loadAccountData();
    let fails = 1;
    t.unreadable = (k) => k === knownKey(3, me.pk) && fails-- > 0;
    t.relays.startup = [follows([A], NOW - 500)];
    await t.app.loadAccountData();
    expect(pks(t.mark()!.tags)).toEqual([A.pk, B.pk]);
    t.unreadable = (k) => k === knownKey(3, me.pk);
    t.relays.all([follows([A], NOW - 500)]);
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(NO_STORAGE);
    t.unreadable = () => false;
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('a list seen while K’s lock is busy (not yet written) still stops the send', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    let mayPublish = true;
    t.publish = async (_e, to, options) => {
      let release!: () => void;
      const held = t.locks!.request(`sofa-market-known:${me.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { release = r; }));
      await vi.waitFor(() => expect(release).toBeDefined());
      t.relays.startup = [follows([A, B], NOW + 5)];
      const refresh = t.app.loadAccountData(); // its write waits for the lock
      await new Promise((r) => setTimeout(r, 5));
      mayPublish = options!.mayPublish!();
      release();
      await held;
      await refresh;
      return mayPublish ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    expect(mayPublish).toBe(false);
    expect(pks(t.mark()!.tags)).toEqual([A.pk, B.pk]);
  });

  it('sent to one relay, then a conflict arrives before the next: the next send stops, and it is no ordinary success', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to, options) => {
      const sent = [to[0]!]; // the first relay takes it and says OK
      t.relays.startup = [follows([A, B], NOW - 50)];
      await t.app.loadAccountData();
      for (const r of to.slice(1)) if (options!.mayPublish!()) sent.push(r);
      return { ok: [to[0]!], failed: to.slice(1), sent };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_WHILE_SENDING);
    expect(t.sent).toHaveLength(1);
    // Fable S10: a relay has it, so it is what the relays keep: the conflict is settled, and K is it.
    expect(t.known()!.conflict).toBeNull();
    expect((await t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).base.id).toBe(t.sent[0]!.event.id);
  });

  it('a newer relay list (naming a relay that is down) seen while sending stops the send', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', R[0]!]], NOW - 100)]);
    t.publish = async (_e, to, options) => {
      t.relays.allOutbox([relayList([['r', R[0]!], ['r', 'wss://w.example.org']], NOW - 10)]);
      t.relays.by.set('wss://w.example.org', 'down');
      await expect(t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelaySilent('wss://w.example.org'));
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
  });

  it('a second change that is refused everywhere, or never leaves, doesn’t erase the first uncertain one; nor does a refused resend', async () => {
    for (const second of [
      async (_e: Event, to: string[]) => ({ ok: [], failed: to, sent: to, rejected: to }),
      async (_e: Event, to: string[]) => ({ ok: [], failed: to, sent: [] }),
    ] as Publish[]) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A], NOW - 100)]);
      t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
      await expect(change(t, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
      const first = t.sent[0]!.event;
      t.publish = second;
      await expect(change(t, C.pk, 'follow')).rejects.toBeInstanceOf(FollowRefused);
      expect(t.known()!.list.id).toBe(first.id);
      expect(unconfirmed(t.known())).toBe(true);
      await expect(change(t, B.pk, 'follow')).rejects.toBeInstanceOf(FollowRefused); // the resend, refused too
      expect(t.known()!.list.id).toBe(first.id);
      t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
      expect(await change(t, D.pk, 'follow')).toBe('followed');
      expect(pks(t.sent.at(-1)!.event.tags)).toEqual([A.pk, B.pk, D.pk]);
    }
  });

  it('an older list from another app, dated between an uncertain change and its parent: refused, rather than one of them dropped', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    t.relays.by.set(R[1]!, [follows([A, D], NOW - 50)]);
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CONFLICT);
    expect(t.asked).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
  });

  it('G before signing: another window’s newer list, written just after the read under the lock, and the phone is never asked', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    const read = t.relays.asked.length;
    t.onRead = (k) => {
      // The commit's read is done (every relay asked again): the account check after it is when another window writes.
      if (k === IDENTITY_KEY && t.relays.asked.length === 2 * read) {
        t.onRead = () => undefined;
        saveKnown(memory(t.store), 3, me.pk, observeKnown(loadKnown(memory(t.store), 3, me.pk, signedEvent), follows([A, B], NOW - 50))!, signedEvent);
      }
    };
    await expect(t.app.commitFollow(plan)).rejects.toThrow(CHANGED_MEANWHILE);
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it('a newer relay list found by the read after signing: nothing is kept or sent (relays changed)', async () => {
    const t = tv({ phone: async (tpl) => { t.relays.allOutbox([relayList([['r', R[0]!]], NOW - 10)]); return finalizeEvent(structuredClone(tpl), me.sk); } });
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.relays.allOutbox([relayList([['r', R[1]!]], NOW - 100)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    expect(t.sent).toHaveLength(0);
    expect(pks(t.mark()!.tags)).toEqual([A.pk]);
  });

  it('“send again” is only for the person this TV’s unconfirmed change was about; anyone else already in the list is just that', async () => {
    const t = await uncertain();
    const plan = await t.app.prepareFollow(A.pk, 'follow', t.app.pairing);
    expect(plan.resend).toBe(false);
    await expect(t.app.commitFollow(plan)).rejects.toThrow(NOTHING_TO_CHANGE);
    expect(t.sent).toHaveLength(1);
    expect((await t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).resend).toBe(true);
  });

  it('a bare host in the relay list is read and sent to as wss://', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 500)]);
    t.relays.allOutbox([relayList([['r', 'w.example.org']])]);
    t.relays.by.set('wss://w.example.org', [follows([A, B], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
    expect(t.sent[0]!.relays).toContain('wss://w.example.org');
  });

  it('sign-in queued while the stored account goes A → B → A: no lock is held while another is asked for, so it never stalls', async () => {
    const locks = new FakeLocks();
    const t = tv({ locks });
    await t.app.start();
    let releaseA!: () => void, releaseB!: () => void;
    const heldA = locks.request(`sofa-market-follow:${me.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { releaseA = r; }));
    const heldB = locks.request(`sofa-market-follow:${B.pk}`, { mode: 'exclusive' }, () => new Promise<void>((r) => { releaseB = r; }));
    const c = t.app.signIn({ pubkey: C.pk, pairedAt: 2, session: SESSION });
    await new Promise((r) => setTimeout(r, 5));
    storeAccount(t.store, { ...ME, pubkey: B.pk }); // B signed in elsewhere
    releaseA();
    await heldA;
    await new Promise((r) => setTimeout(r, 5));
    storeAccount(t.store, ME); // and A again
    releaseB();
    await heldB;
    expect(await c).toBe(true);
    expect(t.store.get(IDENTITY_KEY)).toBe(C.pk);
    expect(locks.held.size).toBe(0);
  });
});

describe('round five: settling K (GPT report e, Fable S8 to S10, N3)', () => {
  /** [A] on every relay (or `base`); Follow `who` sent with no OK. */
  async function uncertain(who = B, base = [A]) {
    const t = tv();
    await t.app.start();
    t.relays.all([follows(base, NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, who.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    return t;
  }
  const rejectAll: Publish = async (_e, to) => ({ ok: [], failed: to, sent: to, rejected: to });

  it('lists seen while a change waits to be sent ([A, B], then the newer [A, B, D]): G stops it, and going back keeps the newest', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    const ab = follows([A, B], NOW - 50), abd = follows([A, B, D], NOW - 20);
    t.publish = async (_e, to, options) => {
      t.relays.startup = [ab];
      await t.app.loadAccountData();
      t.relays.startup = [abd];
      await t.app.loadAccountData();
      return options!.mayPublish!() ? { ok: to, failed: [], sent: to } : { ok: [], failed: to, sent: [] };
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CHANGED_MEANWHILE);
    expect(t.mark()!.id).toBe(abd.id);
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    t.relays.all([follows([A], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked.at(-1)!.tags)).toEqual([A.pk, B.pk, D.pk, C.pk]);
  });

  it('a second change refused everywhere goes back to the first, unconfirmed one, with what was seen meanwhile: a conflict with it, or a relay confirming it', async () => {
    // A list dated between the first change and its parent: a conflict (the floor), kept through going back.
    const t = await uncertain();
    const first = t.sent[0]!.event;
    t.publish = async (e, to) => {
      t.relays.startup = [follows([A, D], NOW - 50)];
      await t.app.loadAccountData();
      return rejectAll(e, to);
    };
    await expect(change(t, C.pk, 'follow')).rejects.toBeInstanceOf(FollowRefused);
    expect(t.known()!.list.id).toBe(first.id);
    await expect(t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).rejects.toThrow(CONFLICT);
    // A relay confirming the first meanwhile: confirmed after going back too.
    const u = await uncertain();
    const firstU = u.sent[0]!.event;
    u.publish = async (e, to) => {
      u.relays.startup = [firstU];
      await u.app.loadAccountData();
      return rejectAll(e, to);
    };
    await expect(change(u, C.pk, 'follow')).rejects.toBeInstanceOf(FollowRefused);
    expect(u.known()!.list.id).toBe(firstU.id);
    expect(unconfirmed(u.known())).toBe(false);
  });

  it('two unconfirmed changes in a row; a list dated between the first and its parent is a conflict for the second too', async () => {
    const t = await uncertain();
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    t.relays.startup = [follows([A, D], NOW - 50)];
    await t.app.loadAccountData();
    await expect(t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).rejects.toThrow(CONFLICT);
    expect(t.sent).toHaveLength(2);
  });

  it('a confirmation settles a conflict (the relays keep this TV’s change); the message says what to do', async () => {
    const t = await uncertain();
    t.relays.startup = [follows([A, D], NOW - 50)];
    await t.app.loadAccountData();
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow('Make any follow change in another app, then try again');
    t.relays.startup = [t.sent[0]!.event];
    await t.app.loadAccountData();
    expect(t.known()!.conflict).toBeNull();
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    expect(await change(t, C.pk, 'follow')).toBe('followed');
  });

  it('Unfollow refused everywhere, and storage won’t take going back: “may not have been saved”; the next change waits for storage, then is made to the list before the Unfollow', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A, B], NOW - 100)]);
    t.publish = async (e, to) => { t.refuse = (k) => k === knownKey(3, me.pk); return rejectAll(e, to); };
    await expect(change(t, B.pk, 'unfollow')).rejects.toThrow(MAYBE_SAVED);
    expect(t.app.follows!.has(B.pk)).toBe(true); // this window knows it went back
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(NO_STORAGE);
    t.refuse = () => false;
    t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked.at(-1)!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('the signed Unfollow written but not read back: never sent, “may not have been saved”, never “nothing was changed”; it is K, and the button sends it', async () => {
    for (const lasting of [false, true]) {
      const t = tv();
      await t.app.start();
      t.relays.all([follows([A, B], NOW - 100)]);
      let armed = true;
      t.refuse = (k, v) => {
        if (armed && k === knownKey(3, me.pk) && v.includes('"confirmed":false')) { armed = false; let n = lasting ? Infinity : 1; t.unreadable = (key) => key === k && n-- > 0; }
        return false;
      };
      await expect(change(t, B.pk, 'unfollow')).rejects.toThrow(MAYBE_SAVED);
      expect(t.sent).toHaveLength(0);
      expect(t.app.follows!.has(B.pk)).toBe(false);
      expect(t.app.followsUnsent.has(B.pk)).toBe(true);
      if (lasting) {
        await expect(t.app.prepareFollow(B.pk, 'unfollow', t.app.pairing)).rejects.toThrow(NO_STORAGE);
        t.unreadable = () => false;
      }
      expect(unconfirmed(t.known())).toBe(true);
      expect(pks(t.known()!.prev!.list.tags)).toEqual([A.pk, B.pk]); // adopted once: what it goes back to is the list before it
      const plan = await t.app.prepareFollow(B.pk, 'unfollow', t.app.pairing);
      expect(plan.resend).toBe(true);
      expect(await t.app.commitFollow(plan)).toBe('unfollowed');
      expect(t.asked).toHaveLength(1);
    }
  });

  it('a change a relay has already sent back (confirmed) is never undone by a later all-refused result: it is done', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (e, to) => {
      t.relays.startup = [e];
      await t.app.loadAccountData();
      return rejectAll(e, to);
    };
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.mark()!.id).toBe(t.sent[0]!.event.id);
    expect(unconfirmed(t.known())).toBe(false);
  });

  it('the relay list changed just before the signed list is kept: it never becomes K, and nothing is sent', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.onRead = (k) => {
      if (k === knownKey(3, me.pk) && t.asked.length === 1) {
        t.onRead = () => undefined;
        saveKnown(memory(t.store), 10002, me.pk, observeKnown(null, relayList([['r', R[0]!]], NOW - 5))!, signedEvent);
      }
    };
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(RELAYS_CHANGED);
    expect(t.sent).toHaveLength(0);
    expect(pks(t.mark()!.tags)).toEqual([A.pk]);
  });

  it('asked to send again, and a relay confirmed it before the press: “already saved”, nothing sent', async () => {
    const t = await uncertain();
    const plan = await t.app.prepareFollow(B.pk, 'follow', t.app.pairing);
    expect(plan.resend).toBe(true);
    t.relays.all([t.sent[0]!.event]);
    expect(await t.app.commitFollow(plan)).toBe('saved');
    expect(t.sent).toHaveLength(1);
  });

  it('the clock checked against the relays before the phone: a note from someone else in the last hour (by this clock) is enough; none, refused', async () => {
    const two = clockFolk.slice(1).map((p) => note(NOW - 60, p));
    for (const notes of [[], witnesses(NOW - 601), witnesses(NOW - 3600), [...two, note(NOW - 60, me)], [...two, { ...note(NOW - 60), content: 'forged' }], [note(NOW), note(NOW - 10), note(NOW - 20)]]) {
      const t = tv();
      t.relays.notes = notes;
      await t.app.start();
      t.relays.all([follows([A], NOW - 1000)]);
      await expect(change(t, C.pk, 'follow')).rejects.toThrow(CLOCK_UNCHECKED);
      expect(t.asked).toHaveLength(0);
    }
    // Ten minutes old is enough, but the list is then dated by them (the relays’ time).
    const t = tv();
    t.relays.notes = witnesses(NOW - 600);
    await t.app.start();
    t.relays.all([follows([A], NOW - 1000)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW - 600);
  });

  it('this TV’s clock 30 minutes fast: refused before the phone, nothing signed or sent, even with one person’s notes dated by a clock as fast', async () => {
    const t = tv({ now: NOW + 1800 });
    await t.app.start();
    t.relays.all([follows([A], NOW - 1000)]);
    t.relays.notes = [...witnesses(NOW), note(NOW + 1800, other), note(NOW + 1790, other)]; // the relays’ time, and one fast clock
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CLOCK_UNCHECKED);
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it('this TV’s clock 9 minutes fast: the list is dated by the relays’ time (the median of three people’s notes), not this clock', async () => {
    const t = tv({ now: NOW + 540 });
    await t.app.start();
    t.relays.all([follows([A], NOW - 1000)]);
    t.relays.notes = [note(NOW - 40, clockFolk[0]), note(NOW, clockFolk[1]), note(NOW + 500, clockFolk[2])];
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW);
  });

  it('K dated ahead (another device’s clock): 2 minutes, dated one second after it; 11 minutes past the relays’ time, refused; 18 minutes, with this TV 9 minutes fast, refused', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW + 120)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW + 121);
    const u = tv();
    await u.app.start();
    u.relays.all([follows([A], NOW + 660)]);
    await expect(change(u, C.pk, 'follow')).rejects.toThrow(FUTURE_DATED);
    expect(u.asked).toHaveLength(0);
    const v = tv({ now: NOW + 540 });
    await v.app.start();
    v.relays.all([follows([A], NOW + 1080)]);
    await expect(change(v, C.pk, 'follow')).rejects.toThrow(FUTURE_DATED);
    expect(v.asked).toHaveLength(0);
    expect(v.sent).toHaveLength(0);
  });

  it('an unconfirmed list dated 30 minutes ahead (made while this TV was that fast): sent again while still fast, refused (the clock); 9 minutes fast, refused (past the relays’ time) but kept; nothing sent', async () => {
    const store = new Map<string, string>(), net = new Relays();
    const made = tv({ store, net, now: NOW + 1800 });
    net.notes = witnesses(NOW + 1800); // (as an older build would have taken it)
    await made.app.start();
    net.all([follows([A], NOW - 100)]);
    made.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(made, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    expect(made.sent[0]!.event.created_at).toBe(NOW + 1800);
    net.notes = witnesses(); // the relays' time
    const fast = tv({ store, net, now: NOW + 1800 });
    await fast.app.start();
    const plan = await fast.app.prepareFollow(B.pk, 'follow', fast.app.pairing);
    expect(plan.resend).toBe(true);
    await expect(fast.app.commitFollow(plan)).rejects.toThrow(CLOCK_UNCHECKED);
    expect(fast.sent).toHaveLength(0);
    const nine = tv({ store, net, now: NOW + 540 });
    await nine.app.start();
    await expect(nine.app.commitFollow(await nine.app.prepareFollow(B.pk, 'follow', nine.app.pairing))).rejects.toThrow(FUTURE_DATED);
    expect(nine.sent).toHaveLength(0);
    expect(pks(nine.mark()!.tags)).toEqual([A.pk, B.pk]); // kept: it may have reached a relay
  });

  it('this TV’s clock changed while the phone was signing: the relays’ time is checked again before sending, and a list now too far ahead of it is not sent', async () => {
    let t!: ReturnType<typeof tv>;
    t = tv({
      now: NOW + 540,
      phone: async (tpl) => { t.clock = NOW - 1000; t.relays.notes = witnesses(NOW - 1000); return finalizeEvent(structuredClone(tpl), me.sk); },
    });
    await t.app.start();
    t.relays.all([follows([A], NOW + 500)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(FUTURE_DATED);
    expect(t.asked[0]!.created_at).toBe(NOW + 501);
    expect(t.sent).toHaveLength(0);
  });

  it('an unconfirmed list dated 55 s ahead of the relays’ time (by an older build): not sent again yet, but kept (K), and said so', async () => {
    const store = new Map<string, string>(), net = new Relays();
    const made = tv({ store, net, now: NOW + 55 });
    net.notes = witnesses(NOW + 55);
    await made.app.start();
    net.all([follows([A], NOW - 100)]);
    made.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(made, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    expect(made.sent[0]!.event.created_at).toBe(NOW + 55);
    net.notes = witnesses();
    const fixed = tv({ store, net });
    await fixed.app.start();
    const plan = await fixed.app.prepareFollow(B.pk, 'follow', fixed.app.pairing);
    expect(plan.resend).toBe(true);
    await expect(fixed.app.commitFollow(plan)).rejects.toThrow(KEPT_FOR_NEXT);
    expect(KEPT_FOR_NEXT).toBe('Couldn’t send your last change yet; it’s kept and will be included next time');
    expect(fixed.sent).toHaveLength(0);
    expect(pks(fixed.mark()!.tags)).toEqual([A.pk, B.pk]);
  });

  it('[A, C] sent with no OK, the relays’ time then a second earlier: sending it again is refused but it stays K; Follow D sends [A, C, D]', async () => {
    const store = new Map<string, string>(), net = new Relays();
    const made = tv({ store, net });
    await made.app.start();
    net.all([follows([A], NOW - 100)]);
    made.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(made, C.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    net.notes = witnesses(NOW - 1);
    const again = tv({ store, net });
    await again.app.start();
    await expect(change(again, C.pk, 'follow')).rejects.toThrow(KEPT_FOR_NEXT);
    expect(again.sent).toHaveLength(0);
    expect(await change(again, D.pk, 'follow')).toBe('followed');
    expect(pks(again.sent[0]!.event.tags)).toEqual([A.pk, C.pk, D.pk]);
    expect(again.sent[0]!.event.created_at).toBe(NOW + 1);
  });

  it('dated by notes from three clocks 9 minutes fast, then this TV’s clock corrected while the phone signed: other people’s notes say now, so it isn’t sent', async () => {
    const later = [person(), person(), person()];
    let t!: ReturnType<typeof tv>;
    t = tv({
      now: NOW + 540,
      phone: async (tpl) => { t.clock = NOW; t.relays.notes = later.map((p) => note(NOW, p)); return finalizeEvent(structuredClone(tpl), me.sk); },
    });
    t.relays.notes = witnesses(NOW + 540);
    await t.app.start();
    t.relays.all([follows([A], NOW - 1000)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(FUTURE_DATED);
    expect(t.asked[0]!.created_at).toBe(NOW + 540);
    expect(t.sent).toHaveLength(0);
  });

  it('one busy person’s many notes don’t hide three others (every relay is asked for up to 100 notes, each person counted once)', async () => {
    const t = tv();
    const busy = person();
    t.relays.notes = [...Array.from({ length: 40 }, (_, i) => note(NOW - i, busy)), ...witnesses(NOW - 50)];
    await t.app.start();
    t.relays.all([follows([A], NOW - 1000)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW - 50);
    expect(WITNESS_NOTES).toBe(100);
  });

  it('this TV’s clock 9 minutes slow, K 2 minutes ahead of the relays’ time: not refused (prepared by the relays’ time), dated one second after K', async () => {
    const t = tv({ now: NOW - 540 });
    await t.app.start();
    t.relays.all([follows([A], NOW + 120)]);
    const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
    expect(plan.tags).not.toBeNull();
    expect(await t.app.commitFollow(plan)).toBe('followed');
    expect(t.asked[0]!.created_at).toBe(NOW + 121);
  });

  it('the clock is checked with the relays before each new change (nothing here is a note to go by), and not before the phone is asked again for nothing', async () => {
    const t = tv();
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(t.relays.notesAsked).toBe(3 * ALL.length); // each configured relay, at each of the three checks
    t.relays.notes = [];
    t.relays.all([follows([A, C], NOW)]);
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(CLOCK_UNCHECKED);
    expect(t.asked).toHaveLength(1);
  });

  it('an unconfirmed change dated more than 10 minutes ahead (made while this TV’s clock was fast) isn’t sent again, but kept (it may have reached a relay); sent once the relays’ time is near it', async () => {
    const store = new Map<string, string>(), net = new Relays();
    const fast = tv({ store, net, now: NOW + 7200 });
    net.notes = witnesses(NOW + 7200);
    await fast.app.start();
    net.all([follows([A], NOW - 100)]);
    fast.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(fast, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    net.notes = witnesses(); // the relays' time, now that this TV's clock is right too
    const fixed = tv({ store, net });
    await fixed.app.start();
    const plan = await fixed.app.prepareFollow(B.pk, 'follow', fixed.app.pairing);
    expect(plan.resend).toBe(true);
    await expect(fixed.app.commitFollow(plan)).rejects.toThrow(FUTURE_DATED);
    expect(fixed.sent).toHaveLength(0);
    expect(pks(fixed.mark()!.tags)).toEqual([A.pk, B.pk]);
    await expect(change(fixed, C.pk, 'follow')).rejects.toThrow(FUTURE_DATED); // built on it, so dated after it: too far ahead
    net.notes = witnesses(NOW + 7200); // two hours on
    const later = tv({ store, net, now: NOW + 7200 });
    await later.app.start();
    expect(await later.app.commitFollow(await later.app.prepareFollow(B.pk, 'follow', later.app.pairing))).toBe('followed');
    expect(later.sent).toHaveLength(1);
  });
});

describe('round six: chains and the clock (GPT report f)', () => {
  /** [A] on every relay; Follow B, then Follow C, each sent with no OK. */
  async function twoUncertain(now = NOW) {
    const t = tv({ now });
    t.relays.notes = witnesses(now);
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    return t;
  }

  it('two unconfirmed changes, a list crossing the first, then the first confirmed (either order): the conflict is settled, and the second can be sent again', async () => {
    for (const order of ['crossed first', 'confirmed first']) {
      const t = await twoUncertain();
      const [first, second] = [t.sent[0]!.event, t.sent[1]!.event];
      const crossed = follows([A, D], NOW - 50);
      t.relays.startup = order === 'crossed first' ? [crossed] : [first];
      await t.app.loadAccountData();
      t.relays.startup = order === 'crossed first' ? [first] : [crossed];
      await t.app.loadAccountData();
      expect(t.known()!.conflict, order).toBeNull();
      expect(t.known()!.list.id).toBe(second.id);
      t.publish = async (_e, to) => ({ ok: to, failed: [], sent: to });
      const plan = await t.app.prepareFollow(C.pk, 'follow', t.app.pairing);
      expect(plan.resend).toBe(true);
      expect(await t.app.commitFollow(plan)).toBe('followed');
      expect(t.sent.at(-1)!.event.id).toBe(second.id);
    }
  });

  it('three unconfirmed changes; a relay sending back this TV’s own first one is no conflict', async () => {
    const t = await twoUncertain();
    await expect(change(t, D.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    t.relays.startup = [t.sent[0]!.event];
    await t.app.loadAccountData();
    expect(t.known()!.conflict).toBeNull();
    expect(t.known()!.list.id).toBe(t.sent[2]!.event.id);
    expect((await t.app.prepareFollow(D.pk, 'follow', t.app.pairing)).resend).toBe(true);
  });

  it('two changes in a row made while the clock was fast: sent again with the clock right, refused, both kept (K is the second); a new change waits too', async () => {
    const t = await twoUncertain(NOW + 7200);
    const fixed = tv({ store: t.store, net: t.relays });
    t.relays.notes = witnesses();
    await fixed.app.start();
    const plan = await fixed.app.prepareFollow(C.pk, 'follow', fixed.app.pairing);
    expect(plan.resend).toBe(true);
    await expect(fixed.app.commitFollow(plan)).rejects.toThrow(FUTURE_DATED);
    expect(pks(fixed.mark()!.tags)).toEqual([A.pk, B.pk, C.pk]);
    await expect(change(fixed, D.pk, 'follow')).rejects.toThrow(FUTURE_DATED);
    expect(fixed.sent).toHaveLength(0);
  });

  /** [A] on every relay; Follow each of `who` in turn, each sent with no OK. */
  async function waitingChanges(who: { pk: string }[], now = NOW) {
    const t = tv({ now });
    t.relays.notes = witnesses(now);
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    for (const p of who) await expect(change(t, p.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    return t;
  }
  const NINE = Array.from({ length: 9 }, () => person());
  it('eight changes waiting for a relay: a ninth is refused before the phone (nothing trimmed, nothing sent), and a list crossing the first still counts', async () => {
    expect(MAX_CHAIN).toBe(8);
    const t = await waitingChanges(NINE.slice(0, 8));
    expect(waiting(t.known())).toBe(8);
    await expect(t.app.prepareFollow(NINE[8]!.pk, 'follow', t.app.pairing)).rejects.toThrow(TOO_MANY_WAITING);
    expect(t.asked).toHaveLength(8);
    expect(t.sent).toHaveLength(8);
    t.relays.startup = [follows([A, D], NOW - 50)]; // crosses the first change
    await t.app.loadAccountData();
    await expect(t.app.prepareFollow(NINE[7]!.pk, 'follow', t.app.pairing)).rejects.toThrow(CONFLICT);
    expect(t.sent).toHaveLength(8);
    expect(t.known()!.conflict!.tags).toEqual([['p', A.pk], ['p', D.pk]]); // D kept, as the conflict to settle
  });

  it('eight changes made while the clock was fast: sent again with the clock right, refused, all kept; two hours on, the last is sent', async () => {
    const t = await waitingChanges(NINE.slice(0, 8), NOW + 7200);
    const fixed = tv({ store: t.store, net: t.relays });
    t.relays.notes = witnesses();
    await fixed.app.start();
    const plan = await fixed.app.prepareFollow(NINE[7]!.pk, 'follow', fixed.app.pairing);
    expect(plan.resend).toBe(true);
    await expect(fixed.app.commitFollow(plan)).rejects.toThrow(FUTURE_DATED);
    expect(pks(fixed.mark()!.tags)).toEqual([A.pk, ...NINE.slice(0, 8).map((p) => p.pk)]);
    expect(fixed.sent).toHaveLength(0);
    t.relays.notes = witnesses(NOW + 7200);
    const later = tv({ store: t.store, net: t.relays, now: NOW + 7200 });
    await later.app.start();
    expect(await later.app.commitFollow(await later.app.prepareFollow(NINE[7]!.pk, 'follow', later.app.pairing))).toBe('followed');
  });
  it('a confirmed change cuts the chain: nothing under it is kept, so waiting changes start again from it', async () => {
    const t = await waitingChanges(NINE.slice(0, 3));
    t.relays.startup = [t.sent[1]!.event]; // a relay has the second
    await t.app.loadAccountData();
    expect(waiting(t.known())).toBe(1);
    t.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(t, NINE[3]!.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    let depth = 0;
    for (let p = t.known(); p; p = p.prev) depth++;
    expect(depth).toBe(3); // the fourth, the third, and the second (confirmed): nothing under it
  });

  it('the clock check counts nothing dated more than 10 minutes ahead (a note dated tomorrow), and nothing by whoever is signed in now', async () => {
    const t = tv();
    t.relays.notes = witnesses(NOW + 86_400);
    await t.app.start();
    t.relays.all([follows([A], NOW - 100)]);
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(CLOCK_UNCHECKED);
    const u = tv({ account: null });
    u.relays.notes = [note(NOW - 600, me)]; // their own note
    await u.app.start();
    expect(await u.app.signIn({ pubkey: me.pk, pairedAt: 2, session: SESSION })).toBe(true);
    u.relays.all([follows([A], NOW - 100)]);
    await expect(change(u, C.pk, 'follow')).rejects.toThrow(CLOCK_UNCHECKED);
    u.relays.notes = witnesses(NOW + 600); // up to 10 minutes ahead is fine
    expect(await change(u, C.pk, 'follow')).toBe('followed');
  });
});

describe('the follows row', () => {
  it('after a change, an older list from a slower read never takes the row back', async () => {
    const t = tv();
    t.relays.startup = [follows([A], NOW - 100)];
    await t.app.start();
    await t.app.loadAccountData();
    t.relays.all([follows([A], NOW - 100)]);
    expect(await change(t, B.pk, 'follow')).toBe('followed');
    await t.app.loadAccountData(); // the relays still send [A]
    expect([...t.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
  });

  it('a slower read sending an older list than one already seen: the row stays as it is', async () => {
    const t = tv();
    t.relays.startup = [follows([A, B], NOW - 100)];
    await t.app.start();
    await t.app.loadAccountData();
    t.relays.startup = [follows([A], NOW - 500)];
    await t.app.loadAccountData();
    expect([...t.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
  });

  it('a window opened after a change sent with no OK shows that change (the list sent), not the relays’ older one', async () => {
    const store = new Map<string, string>(), net = new Relays();
    const one = tv({ store, net });
    await one.app.start();
    net.all([follows([A], NOW - 100)]);
    net.startup = [follows([A], NOW - 100)];
    one.publish = async (_e, to) => ({ ok: [], failed: to, sent: to });
    await expect(change(one, B.pk, 'follow')).rejects.toThrow(MAYBE_SAVED);
    const two = tv({ store, net });
    await two.app.start();
    await two.app.loadAccountData();
    expect([...two.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
  });

  it('one rule with Follow’s: the newest signed list, whatever its date', async () => {
    const t = tv();
    t.relays.startup = [follows([A], NOW - 100), follows([A, B], NOW + 3600)];
    await t.app.start();
    await t.app.loadAccountData();
    expect([...t.app.follows!].sort()).toEqual([A.pk, B.pk].sort());
  });
});

describe('the real reader, over fake sockets', () => {
  /** Each relay answers a REQ for kind 3 with its script (events, then EOSE unless told otherwise); kind 10002 with `outbox`'s (else nothing). */
  function relaysAnswer(script: Record<string, (Event | 'EOSE' | 'CLOSED' | 'NOTICE' | 'LOST')[]>, outbox: Record<string, (Event | 'EOSE' | 'CLOSED')[]> = {}) {
    FakeSocket.onSend = (ws, msg) => {
      if (msg[0] === 'EVENT') { const e = msg[1] as Event; queueMicrotask(() => ws.receive(['OK', e.id, true, ''])); return; }
      if (msg[0] !== 'REQ') return;
      const sub = msg[1] as string, filter = msg[2] as Filter;
      const url = bare(ws.url);
      const answer = filter.kinds?.includes(3) ? script[url] ?? ['EOSE'] : filter.kinds?.includes(10002) ? outbox[url] ?? ['EOSE'] : filter.kinds?.includes(1) ? [...witnesses(), 'EOSE'] : ['EOSE'];
      queueMicrotask(() => {
        for (const m of answer) {
          if (m === 'LOST') ws.close();
          else ws.receive(m === 'EOSE' ? ['EOSE', sub] : m === 'CLOSED' ? ['CLOSED', sub, 'error'] : m === 'NOTICE' ? ['NOTICE', 'hello'] : ['EVENT', sub, m]);
        }
      });
    };
  }
  const reader = () => new SocketReader(FakeSocket as unknown as typeof WebSocket);

  it('a big newest list (over the cap) on one relay and a small stale one elsewhere: refused, nothing signed', async () => {
    const stale = list([['p', friend.pk]], NOW - 900);
    const big = list(manyFollows(29_000), NOW - 10); // ~2.1 MB: more than one message may be
    relaysAnswer({ [R[0]!]: [big, 'EOSE'], [R[1]!]: [stale, 'EOSE'], [R[2]!]: [stale, 'EOSE'], [SIGNER_RELAY]: [stale, 'EOSE'] });
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(FOLLOW_LIST_UNREADABLE);
    expect(t.asked).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it('a 1,000-person list (beyond the old 64 KB message cap) is read in full, then refused as too big to sign', async () => {
    const big = list(manyFollows(1000), NOW - 10);
    relaysAnswer(Object.fromEntries(ALL.map((r) => [r, [big, 'EOSE']])));
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(TOO_BIG);
    expect(t.app.follows!.size).toBe(1000); // read in full: the row has it all
    expect(t.asked).toHaveLength(0);
  });

  it('two relays send [A] and EOSE, a third the newer [A, B] and then CLOSED (asked again, the same): refused, naming it, nothing sent, and [A, B] is K', async () => {
    const a = follows([A], NOW - 500), ab = follows([A, B], NOW - 100);
    relaysAnswer({ [R[0]!]: [a, 'EOSE'], [R[1]!]: [a, 'EOSE'], [R[2]!]: [ab, 'CLOSED'], [SIGNER_RELAY]: [a, 'EOSE'] });
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(change(t, C.pk, 'follow')).rejects.toThrow(relaySilent(R[2]!));
    expect(t.sent).toHaveLength(0);
    expect(t.mark()!.id).toBe(ab.id);
  });

  it('a 65,386-character relay list is read in full, and the write relay it names (holding the newest list) is read', async () => {
    const padding = Array.from({ length: 1600 }, (_, i) => ['r', `ws://reads${i}.example.org`, 'read']); // not usable: skipped, one by one
    const rl = relayList([...padding, ['r', 'wss://w.example.org']]);
    expect(JSON.stringify(rl).length).toBeGreaterThan(65_000);
    const a = follows([A], NOW - 500), ab = follows([A, B], NOW - 100);
    relaysAnswer({ ...Object.fromEntries(ALL.map((r) => [r, [a, 'EOSE']])), 'wss://w.example.org': [ab, 'EOSE'] }, Object.fromEntries(ALL.map((r) => [r, [rl, 'EOSE']])));
    const t = tv({ reader: reader() });
    await t.app.start();
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.sent[0]!.event.tags)).toEqual([A.pk, B.pk, C.pk]);
    expect(t.sent[0]!.relays).toContain('wss://w.example.org');
  });

  it('real reader: [A, B] then something unreadable from one relay: refused, and [A, B] recorded', async () => {
    const a = follows([A], NOW - 500), ab = follows([A, B], NOW - 100);
    FakeSocket.onSend = (ws, msg) => {
      if (msg[0] !== 'REQ') return;
      const sub = msg[1] as string, filter = msg[2] as Filter;
      queueMicrotask(() => {
        if (!filter.kinds?.includes(3)) { ws.receive(['EOSE', sub]); return; }
        if (bare(ws.url) === R[1]) { ws.receive(['EVENT', sub, ab]); ws.receive('{not json'); ws.receive(['EOSE', sub]); return; }
        ws.receive(['EVENT', sub, a]); ws.receive(['EOSE', sub]);
      });
    };
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(FOLLOW_LIST_UNREADABLE);
    expect(t.mark()!.id).toBe(ab.id);
  });

  it('real reader: a write relay that closes the question with auth-required is named', async () => {
    const rl = relayList([['r', 'wss://paid.example.org']]);
    const a = follows([A], NOW - 100);
    FakeSocket.onSend = (ws, msg) => {
      if (msg[0] !== 'REQ') return;
      const sub = msg[1] as string, filter = msg[2] as Filter;
      queueMicrotask(() => {
        if (ws.url.startsWith('wss://paid')) { ws.receive(['CLOSED', sub, 'auth-required: members only']); return; }
        ws.receive(['EVENT', sub, filter.kinds?.includes(3) ? a : rl]); ws.receive(['EOSE', sub]);
      });
    };
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(t.app.prepareFollow(C.pk, 'follow', t.app.pairing)).rejects.toThrow(writeRelayAuth('wss://paid.example.org'));
  });

  it('real reader: a list cut off by the budget of all characters is a drop, not a quiet end', async () => {
    const big = follows(Array.from({ length: 50 }, () => person()), NOW - 100);
    FakeSocket.onSend = (ws, msg) => { if (msg[0] === 'REQ') queueMicrotask(() => { ws.receive(['EVENT', msg[1], big]); ws.receive(['EOSE', msg[1]]); }); };
    const r = await reader().query([R[0]!], [{ kinds: [3] }], { ...FOLLOW_READ, maxChars: 2000 });
    expect(r.dropped).toBeGreaterThan(0);
    expect(r.events).toEqual([]);
  });

  it('real reader: 28 notices, or eight stale lists, before the newer one: the relay is cut off, which is a drop, so refused', async () => {
    const stale = follows([A], NOW - 500), newer = follows([A, B], NOW - 50);
    for (const first of [Array<'NOTICE'>(28).fill('NOTICE'), Array.from({ length: 8 }, (_, i) => follows([A], NOW - 600 - i))]) {
      relaysAnswer({ ...Object.fromEntries(ALL.map((r) => [r, [stale, 'EOSE']])), [R[0]!]: [...first, newer, 'EOSE'] });
      const t = tv({ reader: reader() });
      await t.app.start();
      await expect(change(t, C.pk, 'follow')).rejects.toThrow(FOLLOW_LIST_UNREADABLE);
      expect(t.asked).toHaveLength(0);
    }
  });

  it('the reader: every cutoff (messages, events, all characters, a lost connection) reports a drop; the time limit, or a relay that ends its own answer, doesn’t', async () => {
    const r = reader();
    const filter = [{ kinds: [3], authors: [me.pk] }];
    const one = follows([A], NOW - 500);
    relaysAnswer({ [R[0]!]: Array<'NOTICE'>(29).fill('NOTICE') });
    expect((await r.query([R[0]!], filter, { maxEventsPerRelay: 8, maxWaitMs: 500 })).dropped).toBe(1);
    relaysAnswer({ [R[0]!]: Array.from({ length: 3 }, () => one) });
    expect((await r.query([R[0]!], filter, { maxEventsPerRelay: 3, maxWaitMs: 500 })).dropped).toBe(1);
    relaysAnswer({ [R[0]!]: [one, one] });
    expect((await r.query([R[0]!], filter, { maxChars: JSON.stringify(one).length + 10, maxWaitMs: 500 })).dropped).toBe(1);
    relaysAnswer({ [R[0]!]: [one] }); // then nothing: the time limit (Fable S9) is no drop, only no answer (no EOSE)
    expect(await r.query([R[0]!], filter, { maxWaitMs: 50 })).toMatchObject({ dropped: 0, eose: 0, events: [one] });
    relaysAnswer({ [R[0]!]: [one, 'LOST'] }); // GPT: the connection lost after an event, before EOSE: a drop
    expect((await r.query([R[0]!], filter, { maxWaitMs: 500 })).dropped).toBe(1);
    relaysAnswer({ [R[0]!]: [] }); // says nothing at all: no answer, but nothing cut off
    expect((await r.query([R[0]!], filter, { maxWaitMs: 50 })).dropped).toBe(0);
    relaysAnswer({ [R[0]!]: ['NOTICE'] }); // a notice alone is no answer begun
    expect((await r.query([R[0]!], filter, { maxWaitMs: 50 })).dropped).toBe(0);
    relaysAnswer({ [R[0]!]: [one, 'EOSE'] });
    expect((await r.query([R[0]!], filter, { maxWaitMs: 500 })).dropped).toBe(0);
    relaysAnswer({ [R[0]!]: [one, 'CLOSED'] });
    expect((await r.query([R[0]!], filter, { maxWaitMs: 500 })).dropped).toBe(0);
  });

  it('real reader: Back after a relay sent [A, B] but before it finished: [A, B] is in K at once; the next Follow C keeps B', async () => {
    const newer = follows([A, B], NOW - 50);
    relaysAnswer(Object.fromEntries(ALL.map((r) => [r, [follows([A], NOW - 500), 'EOSE']])));
    const t = tv({ reader: reader() });
    await t.app.start();
    await t.app.loadAccountData();
    expect(pks(t.mark()!.tags)).toEqual([A.pk]);
    relaysAnswer({ [R[0]!]: [newer] }); // no EOSE: still answering
    const back = new AbortController();
    const reading = t.app.prepareFollow(C.pk, 'follow', t.app.pairing, back.signal);
    await vi.waitFor(() => expect(t.mark()?.id).toBe(newer.id));
    back.abort();
    await expect(reading).rejects.toBeInstanceOf(FollowCancelled);
    relaysAnswer(Object.fromEntries(ALL.map((r) => [r, [follows([A], NOW - 500), 'EOSE']])));
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    expect(pks(t.asked[0]!.tags)).toEqual([A.pk, B.pk, C.pk]);
  });

  it('a relay list over the cap on any relay: dropped, so refused', async () => {
    const huge = relayList(Array.from({ length: 29_000 }, (_, i) => ['r', `wss://relay-number-${i}.a-rather-long-name.example.org`, 'read']));
    relaysAnswer(Object.fromEntries(ALL.map((r) => [r, [follows([A], NOW - 100), 'EOSE']])), { [R[1]!]: [huge, 'EOSE'] });
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(t.app.prepareFollow(B.pk, 'follow', t.app.pairing)).rejects.toThrow(RELAY_LIST_UNREADABLE);
  });

  it('a relay configured as /tenant/ is read, counted and sent to at one address (the one the publisher uses)', async () => {
    const tenant = 'wss://d.example.org/tenant/';
    const a = follows([A], NOW - 500);
    relaysAnswer({ [R[0]!]: [a, 'EOSE'], [R[1]!]: [a, 'EOSE'], [R[2]!]: [a, 'EOSE'], [SIGNER_RELAY]: [a, 'EOSE'], 'wss://d.example.org/tenant': [a, 'EOSE'] });
    const t = tv({ reader: reader(), relays: [...R, tenant] });
    let to: string[] = [];
    t.publish = async (_e, relays) => { to = relays; return { ok: relays, failed: [], sent: relays }; };
    await t.app.start();
    FakeSocket.all = [];
    expect(await change(t, C.pk, 'follow')).toBe('followed');
    const opened = new Set(FakeSocket.all.map((ws) => ws.url).filter((u) => u.includes('/tenant')));
    expect([...opened]).toEqual(['wss://d.example.org/tenant']);
    expect(to).toContain('wss://d.example.org/tenant');
    expect(to.some((r) => r.endsWith('/tenant/'))).toBe(false);
  });

  it('relays that close the question without EOSE haven’t answered (asked again after a pause)', async () => {
    const l = list(RICH_TAGS, NOW - 10);
    relaysAnswer({ [R[0]!]: [l, 'EOSE'], [R[1]!]: [l, 'EOSE'], [R[2]!]: [l, 'CLOSED'], [SIGNER_RELAY]: [l, 'CLOSED'] });
    const t = tv({ reader: reader() });
    await t.app.start();
    await expect(t.app.prepareFollow(host.pk, 'follow', t.app.pairing)).rejects.toThrow(relaySilent(R[2]!));
  });
});

describe('the real phone signing, over fake sockets', () => {
  /** Sofa Market's own signer, on pools that connect only to fake sockets. */
  const fakePhoneDeps = (): SignerDeps => ({ ...defaultSignerDeps, newPool: () => new AbstractSimplePool({ verifyEvent: (e) => verifyEvent(e), websocketImplementation: FakeSocket as unknown as typeof WebSocket, enableReconnect: false, maxWaitForConnection: 5000 }) });

  it('the phone’s answer for a list at the limit is taken (bigger than any other reader takes)', async () => {
    const phoneSk = generateSecretKey(), phonePk = getPublicKey(phoneSk);
    const clientSk = generateSecretKey(), clientPk = getPublicKey(clientSk);
    const key = nip44.getConversationKey(phoneSk, clientPk);
    const account: Account = { pubkey: me.pk, pairedAt: 1, session: { clientSecret: bytesToHex(clientSk), bunker: { pubkey: phonePk, relays: [R[0]!] } } };
    let answerChars = 0;
    // The phone: signs what it is asked to, as the person.
    FakeSocket.onSend = (ws, msg) => {
      if (msg[0] !== 'EVENT') return;
      const ev = msg[1] as Event;
      ws.receive(['OK', ev.id, true, '']);
      const req = JSON.parse(nip44.decrypt(ev.content, key)) as { id: string; method: string; params: string[] };
      const result = req.method === 'sign_event' ? JSON.stringify(finalizeEvent(JSON.parse(req.params[0]!) as EventTemplate, me.sk)) : 'ack';
      const sub = ws.openSubs.at(-1)!;
      const answer = ['EVENT', sub, finalizeEvent({ kind: 24133, created_at: NOW, tags: [['p', clientPk]], content: nip44.encrypt(JSON.stringify({ id: req.id, result }), key) }, phoneSk)];
      answerChars = JSON.stringify(answer).length;
      setTimeout(() => ws.receive(answer), 0);
    };
    const template = followListTemplate({ created_at: NOW - 100, content: '' }, manyFollows(LARGEST), NOW);
    const signed = await signOnPhone(account, template, { deps: fakePhoneDeps(), timeoutMs: 5000 });
    expect(signed.tags).toHaveLength(LARGEST);
    expect(answerChars).toBeGreaterThan(MAX_MESSAGE_CHARS);
    expect(FakeSocket.all.every((s) => s.readyState === 3)).toBe(true); // its own pool, closed when done
  });

  it('a phone that doesn’t answer: PhoneSilent (“pair again”), and everything it opened is closed; one that signs something else: refused', async () => {
    const phoneSk = generateSecretKey(), phonePk = getPublicKey(phoneSk);
    const clientSk = generateSecretKey(), clientPk = getPublicKey(clientSk);
    const account: Account = { pubkey: me.pk, pairedAt: 1, session: { clientSecret: bytesToHex(clientSk), bunker: { pubkey: phonePk, relays: [R[0]!] } } };
    const template = followListTemplate({ created_at: NOW - 100, content: '' }, [['p', A.pk]], NOW);
    FakeSocket.onSend = (ws, msg) => { if (msg[0] === 'EVENT') ws.receive(['OK', (msg[1] as Event).id, true, '']); };
    await expect(signOnPhone(account, template, { deps: fakePhoneDeps(), timeoutMs: 50 })).rejects.toBeInstanceOf(PhoneSilent);
    expect(FakeSocket.all.every((s) => s.readyState === 3)).toBe(true);
    const key = nip44.getConversationKey(phoneSk, clientPk);
    FakeSocket.onSend = (ws, msg) => {
      if (msg[0] !== 'EVENT') return;
      const ev = msg[1] as Event;
      ws.receive(['OK', ev.id, true, '']);
      const req = JSON.parse(nip44.decrypt(ev.content, key)) as { id: string; params: string[] };
      const asked = JSON.parse(req.params[0]!) as EventTemplate;
      const result = JSON.stringify(finalizeEvent({ ...asked, tags: [] }, me.sk)); // A dropped
      setTimeout(() => ws.receive(['EVENT', ws.openSubs.at(-1)!, finalizeEvent({ kind: 24133, created_at: NOW, tags: [['p', clientPk]], content: nip44.encrypt(JSON.stringify({ id: req.id, result }), key) }, phoneSk)]), 0);
    };
    await expect(signOnPhone(account, template, { deps: fakePhoneDeps(), timeoutMs: 5000 })).rejects.toBeInstanceOf(SignatureRefused);
    const stop = new AbortController();
    const pending = signOnPhone(account, template, { deps: fakePhoneDeps(), timeoutMs: 5000, signal: stop.signal });
    stop.abort(new FollowCancelled('Signed out'));
    await expect(pending).rejects.toBeInstanceOf(FollowCancelled);
    expect(new PhoneSilent()).toBeInstanceOf(PairingCancelled);
  });
});

describe('the real publisher, over fake sockets', () => {
  const WS = FakeSocket as unknown as typeof WebSocket;
  const event = () => list([['p', friend.pk]], NOW) as Parameters<typeof publishToRelays>[0];
  const eventsSent = () => FakeSocket.all.flatMap((s) => s.sent).filter((m) => m[0] === 'EVENT');

  it('OK from a relay: ok and sent', async () => {
    const e = event();
    FakeSocket.onSend = (ws, msg) => { if (msg[0] === 'EVENT') queueMicrotask(() => ws.receive(['OK', e.id, true, ''])); };
    expect(await publishToRelays(e, [R[0]!], { WS })).toEqual({ ok: [R[0]!], failed: [], sent: [R[0]!], rejected: [] });
  });

  it('already cancelled: no connection is even made', async () => {
    const stop = new AbortController();
    stop.abort();
    expect(await publishToRelays(event(), [R[0]!], { WS, signal: stop.signal })).toEqual({ ok: [], failed: [R[0]!], sent: [], rejected: [] });
    expect(FakeSocket.all).toEqual([]);
  });

  it('cancelled while a relay is still connecting: back at once, not after the connection’s time limit', async () => {
    class NeverOpens extends FakeSocket { constructor(url: string | URL) { super(url); this.readyState = 5; } }
    const stop = new AbortController();
    const started = Date.now();
    const pending = publishToRelays(event(), [R[0]!], { WS: NeverOpens as unknown as typeof WebSocket, signal: stop.signal });
    setTimeout(() => stop.abort(), 20);
    expect(await pending).toEqual({ ok: [], failed: [R[0]!], sent: [], rejected: [] });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('cancelled before it is sent: nothing is ever sent', async () => {
    const stop = new AbortController();
    const pending = publishToRelays(event(), [R[0]!, R[1]!], { WS, signal: stop.signal });
    stop.abort(); // before the sockets open
    expect(await pending).toEqual({ ok: [], failed: [R[0]!, R[1]!], sent: [], rejected: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventsSent()).toEqual([]);
  });

  it('the account changed before the sockets opened (asked right before each send): nothing is sent, back at once', async () => {
    let signedIn = true;
    const pending = publishToRelays(event(), [R[0]!, R[1]!], { WS, mayPublish: () => signedIn });
    signedIn = false; // before the sockets open
    expect(await pending).toEqual({ ok: [], failed: [R[0]!, R[1]!], sent: [], rejected: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventsSent()).toEqual([]);
    FakeSocket.all = [];
    expect(await publishToRelays(event(), [R[0]!], { WS, mayPublish: () => false })).toEqual({ ok: [], failed: [R[0]!], sent: [], rejected: [] });
    expect(FakeSocket.all).toEqual([]); // not even a connection
  });

  it('OK false: refused (rejected); OK false “duplicate:” is as good as OK (the relay has it); no answer at all is neither', async () => {
    const e = event();
    FakeSocket.onSend = (ws, msg) => {
      if (msg[0] !== 'EVENT') return;
      if (ws.url.startsWith(R[0]!)) queueMicrotask(() => ws.receive(['OK', e.id, false, 'blocked: not on the list']));
      if (ws.url.startsWith(R[1]!)) queueMicrotask(() => ws.receive(['OK', e.id, false, 'duplicate: have it']));
    };
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const result = await publishToRelays(e, [R[0]!, R[1]!, R[2]!], { WS, signal: stop.signal });
    expect(result.rejected).toEqual([R[0]!]);
    expect(result.ok).toEqual([R[1]!]);
    expect(result.sent).toHaveLength(3);
  });

  it('OK false with spaces in its JSON is a refusal all the same', async () => {
    const e = event();
    FakeSocket.onSend = (ws, msg) => { if (msg[0] === 'EVENT') queueMicrotask(() => ws.receive(` [ "OK" , "${e.id}" , false , "blocked: no" ] `)); };
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    expect((await publishToRelays(e, [R[0]!], { WS, signal: stop.signal })).rejected).toEqual([R[0]!]);
  });

  it('cancelled after it was sent but before any OK: sent, not ok', async () => {
    const stop = new AbortController();
    FakeSocket.onSend = (_ws, msg) => { if (msg[0] === 'EVENT') queueMicrotask(() => stop.abort()); };
    const result = await publishToRelays(event(), [R[0]!], { WS, signal: stop.signal });
    expect(result).toEqual({ ok: [], failed: [R[0]!], sent: [R[0]!], rejected: [] });
    expect(FakeSocket.all.every((s) => s.readyState === 3)).toBe(true);
  });
});

