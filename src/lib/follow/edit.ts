/**
 * Follow and Unfollow (FOLLOWING): one change to the person's own follow list (kind 3, NIP-02),
 * made to the newest list this TV knows (K, below), with everything else in it kept exactly as
 * it was. The pieces here are plain functions; FollowEditor (change.ts) uses them.
 *
 * - The newest list: by created_at, then the lower id (NIP-01's rule for replaceable events),
 *   theirs, with a good signature. None known: nothing is changed (never a list from nothing).
 * - One change: a `p` tag added at the end (Follow), or the `p` tags for that key taken out
 *   (Unfollow; a list naming someone twice loses both, the one exception to "one tag").
 *   Every other tag stays as it was, in order (other `p` tags with their relay hints and
 *   petnames, `t`, `a`, unknown ones), and the content too (some clients keep relays there).
 *   Keys are compared without regard to case. Following someone already followed, or
 *   unfollowing someone not followed: no change at all.
 * - created_at: now, or after the list it replaces if that is dated later (FollowEditor refuses
 *   more than 10 minutes past now).
 * - K, the known list: the newest follow list this TV knows, in full (every checked one it has
 *   been sent, and every one it has sent, confirmed or not), kept per person, and the same for
 *   the relay list (NIP-65). It only moves to a newer list. Every change is made to it, so a
 *   relay that missed the last change can't undo it, and nor can relays that lost it.
 * - G, the guard: what goes out must be K with exactly the one change (or K itself, when K is
 *   this TV's own change), checked before signing and before each send.
 * - Lists are taken by their signature and date alone, whatever the date (the same rule for a change
 *   wherever it is read).
 */
import type { Filter } from 'nostr-tools/filter';
import type { Event, EventTemplate } from 'nostr-tools/pure';
import { normalizeURL } from 'nostr-tools/utils';
import { isPublicHost } from '../market/parse';
import { relayAllowed } from './reader';

export const FOLLOW_LIST_KIND = 3;
/** NIP-65: the person's own relays, and which they write to. */
export const RELAY_LIST_KIND = 10002;
const HEX64 = /^[0-9a-f]{64}$/i;

export type FollowAction = 'follow' | 'unfollow';

/** Reading a follow (or relay) list in full: one message up to ~2 MB, and as many tags as that can hold. */
export const FOLLOW_READ = { maxMessageChars: 2_000_000, maxTags: 30_000, maxEventsPerRelay: 8, maxChars: 8_500_000 } as const;
/** The most write relays a relay list may name: more, and nothing is changed (none is left out). */
export const MAX_WRITE_RELAYS = 20;

/** Is `a` newer than `b` (created_at, then the lower id)? */
export function isNewerList(a: Pick<Event, 'created_at' | 'id'>, b: Pick<Event, 'created_at' | 'id'>): boolean {
  return a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
}

const newestFirst = (a: Event, b: Event): number => (isNewerList(a, b) ? -1 : isNewerList(b, a) ? 1 : 0);

/** The person's newest signed event of `kind` among `events`, or null if there is none. */
export function newestSigned(events: Event[], kind: number, user: string, verify: (e: Event) => boolean): Event | null {
  const lists = events
    .filter((e) => e.kind === kind && e.pubkey === user && typeof e.created_at === 'number' && Array.isArray(e.tags) && typeof e.content === 'string')
    .sort(newestFirst);
  for (const e of lists) if (verify(e)) return e;
  return null;
}

/** The person's newest signed follow list among `events`, or null if there is none. */
export const newestFollowList = (events: Event[], user: string, verify: (e: Event) => boolean): Event | null => newestSigned(events, FOLLOW_LIST_KIND, user, verify);

const sameKey = (tag: string[], pubkey: string): boolean => tag[0] === 'p' && typeof tag[1] === 'string' && tag[1].toLowerCase() === pubkey.toLowerCase();

/** Does this list follow `pubkey` (whatever the case of its hex)? */
export const followsIn = (list: Pick<Event, 'tags'>, pubkey: string): boolean => list.tags.some((t) => sameKey(t, pubkey));

/** How many people a list follows (distinct keys). */
export const followCount = (list: Pick<Event, 'tags'>): number =>
  new Set(list.tags.filter((t) => t[0] === 'p' && HEX64.test(t[1] ?? '')).map((t) => t[1]!.toLowerCase())).size;

/**
 * The list's tags with the one change made, or null if there is nothing to change (already
 * following, or not following). The tags kept are the very same arrays, in the same order.
 */
export function changedTags(list: Pick<Event, 'tags'>, pubkey: string, action: FollowAction): string[][] | null {
  if (!/^[0-9a-f]{64}$/.test(pubkey)) throw new Error('Not a public key');
  const following = followsIn(list, pubkey);
  if (action === 'follow') return following ? null : [...list.tags, ['p', pubkey]];
  return following ? list.tags.filter((t) => !sameKey(t, pubkey)) : null;
}

/** The new list to sign: the change, the same content, and dated after the list it replaces. */
export function followListTemplate(list: Pick<Event, 'created_at' | 'content'>, tags: string[][], now: number): EventTemplate {
  return { kind: FOLLOW_LIST_KIND, created_at: Math.max(now, list.created_at + 1), tags, content: list.content };
}

/** Same tags, in the same order? */
export function sameTags(a: string[][], b: string[][]): boolean {
  return a.length === b.length && a.every((t, i) => t.length === b[i]!.length && t.every((x, j) => x === b[i]![j]));
}

/**
 * The relays, once each, wss only, each in its normal form (nostr-tools' normalizeURL, as its
 * pool sends to them): so a relay is read, counted and sent to at the very same address
 * (`/tenant/` and `/tenant` are one relay).
 */
export function uniqueRelays(...lists: string[][]): string[] {
  const out = new Map<string, string>();
  for (const r of lists.flat()) {
    if (!relayAllowed(r)) continue;
    try { const n = normalizeURL(r); if (!out.has(n)) out.set(n, n); } catch { /* not a URL */ }
  }
  return [...out.values()];
}

/** A relay this TV will use: `wss://` on a public host (no IP address, no local name), no credentials. */
export function usableRelay(r: string): boolean {
  try { const u = new URL(r); return u.protocol === 'wss:' && !u.username && !u.password && isPublicHost(u.hostname); } catch { return false; }
}

/**
 * Every relay a relay list (NIP-65) names, whatever its marker (read, write or none), in normal
 * form, for finding where a person's lists might be (not where to write: writeRelays). Entries
 * this TV won't use (ws://, a local or IP address, credentials, not a URL) are skipped, one by
 * one; the rest are kept, however many there are.
 */
export function namedRelays(list: Pick<Event, 'tags'> | null): string[] {
  const out = new Set<string>();
  for (const t of list?.tags ?? []) {
    if (t[0] !== 'r' || typeof t[1] !== 'string') continue;
    const r = t[1].includes('://') ? t[1].trim() : `wss://${t[1].trim()}`;
    if (!usableRelay(r)) continue;
    try { out.add(normalizeURL(r)); } catch { /* not a URL */ }
  }
  return [...out];
}

/**
 * Every relay a signed relay list names, whatever its marker or host (a local name or IP address
 * too), in normal form: for whether a relay is in the person's current list (skipping it when down
 * ends; it can't be chosen), never for where to connect (namedRelays). Not a URL: left out.
 */
export function listedRelays(list: Pick<Event, 'tags'> | null): string[] {
  const out = new Set<string>();
  for (const t of list?.tags ?? []) {
    if (t[0] !== 'r' || typeof t[1] !== 'string') continue;
    const r = t[1].includes('://') ? t[1].trim() : `wss://${t[1].trim()}`;
    try { out.add(normalizeURL(r)); } catch { /* not a URL */ }
  }
  return [...out];
}

export interface WriteRelays {
  /** Each relay the list says the person writes to, once. */
  relays: string[];
  /** The first one this TV won't use (ws://, an IP address, a local name, credentials, not a URL): then none are. */
  refused: string | null;
  /** It names more than MAX_WRITE_RELAYS. */
  tooMany: boolean;
}

/**
 * The relays a (checked) relay list says the person writes to (NIP-65): write or unmarked, once
 * each. None may be left out: one this TV won't use, or more than MAX_WRITE_RELAYS, and the
 * caller refuses.
 */
export function writeRelays(list: Pick<Event, 'tags'> | null): WriteRelays {
  const out = new Map<string, string>();
  for (const t of list?.tags ?? []) {
    if (t[0] !== 'r' || typeof t[1] !== 'string' || (t[2] !== undefined && t[2] !== 'write')) continue;
    // A bare host (no scheme) is taken as wss://, as other apps do; then the same rules.
    const r = t[1].includes('://') ? t[1].trim() : `wss://${t[1].trim()}`;
    if (!usableRelay(r)) return { relays: [], refused: t[1].trim(), tooMany: false };
    const n = normalizeURL(r);
    if (!out.has(n)) out.set(n, r);
  }
  return out.size > MAX_WRITE_RELAYS ? { relays: [], refused: null, tooMany: true } : { relays: [...out.values()], refused: null, tooMany: false };
}

/** Does `a` hold every relay in `b` (by their normal form)? */
export function coversRelays(a: string[], b: string[]): boolean {
  const have = new Set(a.map((r) => normalizeURL(r)));
  return b.every((r) => have.has(normalizeURL(r)));
}

const utf8 = (s: string): number => new TextEncoder().encode(s).length;

/**
 * The most bytes a request to the phone, or its answer, may be: NIP-44 carries 65,535, and this
 * leaves room for what a signer adds (about 770 people, about 580 with relay hints).
 * Whether the relays between take an event that big is up to them.
 */
export const SIGN_MAX_BYTES = 60_000;

/**
 * Would asking the phone to sign this, and its answer, fit (SIGN_MAX_BYTES)? The signing
 * connection takes any answer up to NIP-44's limit (PHONE_MESSAGE_CHARS is worked out from it).
 * Checked before the confirmation and again before the phone is asked, so a list too big to
 * sign is refused plainly.
 */
export function fitsPhoneSigning(template: EventTemplate, pubkey: string): boolean {
  const id = 'x'.repeat(64);
  const request = JSON.stringify({ id, method: 'sign_event', params: [JSON.stringify({ ...template, pubkey })] });
  const signed = { ...template, pubkey, id: '0'.repeat(64), sig: '0'.repeat(128) };
  const answer = JSON.stringify({ id, result: JSON.stringify(signed) });
  return utf8(request) <= SIGN_MAX_BYTES && utf8(answer) <= SIGN_MAX_BYTES;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * K: the newest list of a kind this TV knows for a person, in full. When it is this TV's own
 * change (`parent` set: the list it was made from), also: whether a relay has confirmed it; the
 * newest list from another app that crosses it while it is unconfirmed (`conflict`: dated after
 * its floor, see floorOf; then nothing more is changed until a newer list, or a confirmation,
 * settles it); and what K would be had it never been made (`prev`: K before it, with every list
 * seen since taken in, and its own `prev` while that too is this TV's unconfirmed change), to go
 * back to if it never left.
 */
export interface Known {
  list: Event;
  parent: Event | null;
  confirmed: boolean;
  conflict: Event | null;
  prev: Known | null;
}

/** The most unconfirmed changes of this TV's that may be in a row (each with its `prev`): more, and nothing more is changed until relays confirm some. */
export const MAX_CHAIN = 8;

/** Storage that couldn't be read (or holds something unreadable, or won't take a write): an error, never "nothing". */
export class StorageBroken extends Error {}
/** Written, but not read back as written: it may or may not be there. */
export class StorageUnsure extends StorageBroken {}

/** Where K is kept for `pubkey`: one record per person and kind. */
export const knownKey = (kind: number, pubkey: string): string => (kind === FOLLOW_LIST_KIND ? 'sofa-market:follow-known:' : 'sofa-market:relays-known:') + pubkey;

const settled = (list: Event): Known => ({ list, parent: null, confirmed: true, conflict: null, prev: null });

/** K, read and checked (signatures, owner, kind); null if there is none. Anything else throws StorageBroken. */
export function loadKnown(storage: Store, kind: number, pubkey: string, verify: (e: Event) => boolean): Known | null {
  let raw: string | null;
  try { raw = storage.getItem(knownKey(kind, pubkey)); } catch { throw new StorageBroken('Storage couldn’t be read'); }
  if (raw === null) return null;
  const good = (e: unknown): e is Event => !!e && typeof e === 'object' && newestSigned([e as Event], kind, pubkey, verify) === e;
  const maybe = (e: unknown) => e === null || good(e);
  const check = (k: Known | null, depth: number): Known => {
    if (!k || typeof k !== 'object' || !good(k.list) || !maybe(k.parent) || !maybe(k.conflict)
      || typeof k.confirmed !== 'boolean' || (k.prev !== null && depth >= MAX_CHAIN)) throw new StorageBroken('Storage holds something unreadable');
    return { list: k.list, parent: k.parent, confirmed: k.confirmed, conflict: k.conflict, prev: k.prev && check(k.prev, depth + 1) };
  };
  try { return check(JSON.parse(raw) as Known, 0); } catch { throw new StorageBroken('Storage holds something unreadable'); }
}

const sameKnown = (a: Known | null, b: Known | null): boolean => a === b || (!!a && !!b && a.list.id === b.list.id && a.confirmed === b.confirmed && a.parent?.id === b.parent?.id
  && a.conflict?.id === b.conflict?.id && sameKnown(a.prev, b.prev));

/** Write K, and read it back: StorageBroken if it couldn't be written, StorageUnsure if it isn't read back as written. */
export function saveKnown(storage: Store, kind: number, pubkey: string, k: Known, verify: (e: Event) => boolean): void {
  try { storage.setItem(knownKey(kind, pubkey), JSON.stringify(k)); } catch { throw new StorageBroken('Storage won’t keep it'); }
  let back: Known | null;
  try { back = loadKnown(storage, kind, pubkey, verify); } catch { throw new StorageUnsure('Storage couldn’t be read back'); }
  if (!sameKnown(back, k)) throw new StorageUnsure('Storage didn’t keep it');
}

/**
 * The floor of this TV's unconfirmed change: the list under the lowest of the unconfirmed changes
 * in a row it sits on (its parent, if the one below is confirmed). Another app's list dated after
 * it crosses this TV's changes.
 */
export function floorOf(k: Known): Event | null {
  let floor = k.parent, p = k.prev;
  while (p && unconfirmed(p)) { floor = p.parent; p = p.prev; }
  return floor;
}

/**
 * K after `e` (a checked list of the kind) is seen; null if unchanged. Newer: it is K (whatever
 * K was). K itself, seen from a relay: confirmed (and any conflict with it settled: relays keep
 * it). Another list older than this TV's unconfirmed change but newer than its floor: a
 * conflict (the newest such). Whatever it is, it is taken into `prev` too, so going back never
 * loses it; a floor risen by that (a change below confirmed, as when a relay sends back one of
 * this TV's own earlier changes) leaves no conflict at or under it.
 */
export function observeKnown(k: Known | null, e: Event): Known | null {
  if (!k || isNewerList(e, k.list)) return settled(e);
  let next = k;
  const prev = k.prev && observeKnown(k.prev, e);
  if (prev) next = { ...next, prev };
  if (e.id === k.list.id) {
    if (unconfirmed(k)) next = { ...next, confirmed: true, conflict: null };
  } else if (unconfirmed(next)) {
    const floor = floorOf(next);
    if (floor && isNewerList(e, floor) && (!next.conflict || isNewerList(e, next.conflict))) next = { ...next, conflict: e };
  }
  if (next.conflict) {
    const floor = floorOf(next);
    if (!floor || !isNewerList(next.conflict, floor)) next = { ...next, conflict: null };
  }
  return next === k ? null : next;
}

/** How many of this TV's unconfirmed changes are in a row at the top of K. */
export function waiting(k: Known | null): number {
  let n = 0;
  for (let p = k; p && unconfirmed(p); p = p.prev) n++;
  return n;
}

/** `k` as a `prev`: down to (and including) the first list that is not an unconfirmed change; nothing under that is ever gone back to. */
const asPrev = (k: Known): Known => ({ ...k, prev: unconfirmed(k) && k.prev ? asPrev(k.prev) : null });

/** K once this TV's own change `event` (made from `parent`, K) is to be sent. Never more than MAX_CHAIN in a row (see waiting). */
export function adoptKnown(k: Known | null, event: Event, parent: Event): Known {
  return { list: event, parent, confirmed: false, conflict: null, prev: k ? asPrev(k) : null };
}

/**
 * K once sending `event` has ended: confirmed (a relay said OK, or already has it), or (`gone`:
 * it certainly never reached a relay) back to what K would be without it (`prev`, with every
 * list seen since). null if unchanged: K has moved on, or a relay has confirmed it meanwhile (a
 * confirmed change is never undone).
 */
export function settleKnown(k: Known | null, event: Event, outcome: 'ok' | 'gone'): Known | null {
  if (!k || k.list.id !== event.id) return null;
  if (outcome === 'ok') return k.confirmed ? null : { ...k, confirmed: true, conflict: null };
  if (k.confirmed || !k.prev) return null;
  return k.prev;
}

/** This TV's own change, not yet confirmed by any relay (Follow again sends it again). */
export const unconfirmed = (k: Known | null): boolean => !!k?.parent && !k.confirmed;

/**
 * G: may `out` (a list about to be signed, or sent) go, with K as it is? It must be K itself
 * (this TV's own change, already K), or K with exactly the one change, made from K (`parent`).
 * Never while K is in conflict.
 */
export function mayGo(k: Known | null, out: { id?: string; tags: string[][] }, parent: Event, pubkey: string, action: FollowAction): boolean {
  if (!k || k.conflict) return false;
  if (out.id && k.list.id === out.id) return true;
  if (k.list.id !== parent.id) return false;
  const want = changedTags(k.list, pubkey, action);
  return !!want && sameTags(want, out.tags);
}

/** "3 days ago" and the like, for when a list was last changed. */
export function listAge(at: number, now: number): string {
  const s = Math.max(0, now - at);
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (s < 60) return 'just now';
  if (s < 3600) return say(Math.floor(s / 60), 'minute');
  if (s < 86_400) return say(Math.floor(s / 3600), 'hour');
  if (s < 60 * 86_400) return say(Math.floor(s / 86_400), 'day');
  if (s < 730 * 86_400) return say(Math.floor(s / (30 * 86_400)), 'month');
  return say(Math.floor(s / (365 * 86_400)), 'year');
}

/** The person's own follow list (NIP-02): the newest two, so a relay's newest and the one before both count. */
export const followFilter = (pubkey: string): Filter[] => [{ kinds: [FOLLOW_LIST_KIND], authors: [pubkey], limit: 2 }];

/** The keys a (checked) follow list follows, lower case, each once. */
export function followsOf(list: Pick<Event, 'tags'>): Set<string> {
  const follows = new Set<string>();
  for (const t of list.tags) if (t[0] === 'p' && HEX64.test(t[1] ?? '')) follows.add(t[1]!.toLowerCase());
  return follows;
}
