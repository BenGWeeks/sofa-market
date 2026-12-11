/**
 * Shops you follow: the sellers among the people the signed-in account follows on Nostr, as its
 * contact list (kind 3, NIP-02) says. Strictly read-only: nothing is published or signed, and the
 * phone is asked for nothing more than signing in already asks (the public key).
 *
 * Signed out, or with "Use who I follow on Nostr" off, there is none of it, and nothing is kept.
 * Signing out forgets the list, here and in this TV's storage.
 *
 * What it tells the relays: reading the list sends them the signed-in public key (as reading its
 * profile already does), and finding which of the follows sell asks them for those people's
 * listings. A follow list is public on Nostr, but this ties it to this TV's internet address.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { verifyEvent } from 'nostr-tools/pure';
import { KIND, type Market, type Product } from './model';
import { supersedes } from './parse';

/** Follows kept, at most: the newest on the list (the end of it). */
export const MAX_FOLLOWS = 2000;
/** Followed shops kept, at most. */
export const MAX_FOLLOWED_SHOPS = 200;
/** A kept list is read again once it is this old. */
export const REFRESH_MS = 6 * 3_600_000;
/** After a read that nobody answered, not asked again for this long. */
export const RETRY_MS = 5 * 60_000;
/** A list dated further ahead than this isn't believed: it would outrank every real one for ever. */
export const AHEAD_S = 600;
const KEY = /^[0-9a-f]{64}$/;
const MARKETS: readonly Market[] = ['gamma', 'conduit'];

export interface ContactList { id: string; at: number; follows: string[] }
/**
 * `seen`: not found by asking about the whole list, but because one of its listings came to this TV
 * some other way (a shop page opened, a search). Shown in Shops, but never asked about for Home, so
 * Home's questions don't depend on what was opened.
 */
export interface FollowedShop { pubkey: string; market: Market; seen?: true }
export interface FollowRecord { owner: string; list: ContactList; readAt: number; shops: FollowedShop[] }

/** Checked from scratch, never trusting a note (on the object) that it was checked before. */
export const signedBy = (ev: NostrEvent): boolean => {
  try { return verifyEvent(JSON.parse(JSON.stringify(ev)) as NostrEvent); } catch { return false; }
};

/**
 * The owner's newest contact list that is really theirs: the latest `created_at`, and of two from the
 * same second the lower id (NIP-01). One whose signature doesn't check out counts for nothing, so a
 * forged newer list can't hide the real one. null if there is none.
 */
export function newestList(events: readonly NostrEvent[], owner: string, now = Date.now(), verify: (ev: NostrEvent) => boolean = signedBy): NostrEvent | null {
  const mine = events.filter((e) => !!e && e.kind === KIND.CONTACTS && e.pubkey === owner && typeof e.id === 'string' && Number.isSafeInteger(e.created_at)
    && e.created_at <= now / 1000 + AHEAD_S && Array.isArray(e.tags));
  mine.sort((a, b) => (supersedes({ at: a.created_at, id: a.id }, { at: b.created_at, id: b.id }) ? -1 : a.id === b.id && a.created_at === b.created_at ? 0 : 1));
  return mine.find((e) => verify(e)) ?? null;
}

/**
 * Who the list follows: lower-case hex keys only, each once, never the owner, in the list's order
 * (the newest added last). At most `max`, the newest.
 */
export function followsOf(ev: Pick<NostrEvent, 'tags'>, owner: string, max = MAX_FOLLOWS): string[] {
  const out = new Set<string>();
  for (const t of ev.tags) if (Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string' && KEY.test(t[1]) && t[1] !== owner) out.add(t[1]);
  return max > 0 ? [...out].slice(-max) : [];
}

/**
 * What is kept, read back through the same rules: never trusted more than what came from a relay. A list
 * dated more than AHEAD_S ahead of now (kept while the TV's clock was wrong, say) isn't believed either.
 */
export function cleanRecord(v: unknown, now = Date.now()): FollowRecord | null {
  const r = v as Partial<FollowRecord> | null;
  if (!r || typeof r !== 'object' || typeof r.owner !== 'string' || !KEY.test(r.owner) || !r.list || typeof r.list !== 'object') return null;
  const { id, at, follows } = r.list;
  if (typeof id !== 'string' || !KEY.test(id) || !Number.isSafeInteger(at) || at > now / 1000 + AHEAD_S || !Array.isArray(follows)) return null;
  const list = followsOf({ tags: follows.map((k) => ['p', k]) }, r.owner);
  const following = new Set(list), shops = new Map<string, FollowedShop>();
  for (const s of Array.isArray(r.shops) ? r.shops as unknown[] : []) {
    const f = s as Partial<FollowedShop> | null;
    if (f && typeof f.pubkey === 'string' && following.has(f.pubkey) && MARKETS.includes(f.market!) && !shops.has(f.pubkey)) shops.set(f.pubkey, { pubkey: f.pubkey, market: f.market!, ...(f.seen === true ? { seen: true as const } : {}) });
  }
  return { owner: r.owner, list: { id, at, follows: list }, readAt: Number.isFinite(r.readAt) ? Number(r.readAt) : 0, shops: [...shops.values()].slice(0, MAX_FOLLOWED_SHOPS) };
}

export interface FollowStore { load(): unknown; save(r: FollowRecord): void; clear(): void }
export const localFollowStore = (key = 'sofa-market:follows'): FollowStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  save: (r) => { try { localStorage.setItem(key, JSON.stringify(r)); } catch { /* full: for this session only */ } },
  clear: () => { try { localStorage.removeItem(key); } catch { /* storage unavailable */ } },
});

/** "Use who I follow on Nostr": on unless it was switched off. */
export interface SwitchStore { load(): boolean; save(on: boolean): void }
export const localFollowSwitch = (key = 'sofa-market:use-follows'): SwitchStore => ({
  load: () => { try { return localStorage.getItem(key) !== 'off'; } catch { return true; } },
  save: (on) => { try { if (on) localStorage.removeItem(key); else localStorage.setItem(key, 'off'); } catch { /* for this session only */ } },
});

export interface FollowDeps {
  store: FollowStore;
  setting: SwitchStore;
  /** The owner's contact lists, as the relays have them. Rejects if none answered. */
  read: (owner: string) => Promise<NostrEvent[]>;
  /**
   * Listings by any of these keys, as the catalogue shows them. `complete`: every question was
   * answered, so a shop that isn't among them really has nothing listed. `alive`: false once the list
   * is no longer wanted (signed out, another account, switched off): ask nothing more from then on.
   */
  sellers: (pubkeys: string[], alive: () => boolean) => Promise<{ found: readonly Pick<Product, 'pubkey' | 'market' | 'createdAt' | 'test'>[]; complete: boolean }>;
  /** Something changed. `reset`: shops were taken away (signed out, or switched off), not just added. */
  onChange: (reset: boolean) => void;
  /**
   * Who is signed in as this TV's storage says now, which another window may have changed. Nothing is
   * written for anybody else: a window that hasn't heard yet never puts a list back.
   */
  stored?: () => string;
  now?: () => number;
  verify?: (ev: NostrEvent) => boolean;
}

const NONE: ReadonlySet<string> = new Set();

export class Follows {
  #d: FollowDeps;
  #on: boolean;
  #owner = '';
  #record: FollowRecord | null = null;
  #following: ReadonlySet<string> = NONE;
  /** Bumped by every sign-out, change of account or switch: an answer from before then is ignored. */
  #era = 0;
  #reading: Promise<void> | null = null;
  #triedAt = -Infinity;
  /** The relays answered, and there was no list: not asked again until a kept one would be. */
  #none = false;

  constructor(deps: FollowDeps) {
    this.#d = deps;
    this.#on = deps.setting.load();
  }

  /** "Use who I follow on Nostr". */
  get on(): boolean { return this.#on; }
  /** Whose follows these are ('' signed out). */
  get owner(): string { return this.#owner; }
  /** Everyone followed, in the list's order. Empty when signed out or switched off. */
  get follows(): readonly string[] { return this.#record?.list.follows ?? []; }
  get following(): ReadonlySet<string> { return this.#following; }
  /** The followed who sell here, the most recently followed first. */
  get shops(): readonly FollowedShop[] { return this.#record?.shops ?? []; }
  /** Of those, the ones found by asking about the whole list: all Home asks about. */
  get discovered(): readonly FollowedShop[] { return this.shops.filter((s) => !s.seen); }
  /** When the list was written (Unix seconds), 0 for none. */
  get at(): number { return this.#record?.list.at ?? 0; }

  #now(): number { return this.#d.now?.() ?? Date.now(); }

  /** Signed in as this key, or still signed in at start. Anybody else's list goes at once. */
  start(owner: string): void {
    if (!KEY.test(owner)) { this.forget(); return; }
    if (owner !== this.#owner) {
      const had = !!this.#record;
      this.#era++; this.#owner = owner; this.#reading = null; this.#triedAt = -Infinity; this.#none = false; this.#set(null);
      if (had) this.#d.onChange(true);
    }
    if (!this.#on) { this.#d.store.clear(); return; }
    if (!this.#record) {
      const kept = cleanRecord(this.#d.store.load(), this.#now());
      if (kept?.owner === owner) { this.#set(kept); this.#d.onChange(false); } else if (kept) this.#d.store.clear();
    }
    void this.refresh();
  }

  /** Signed out: the list is forgotten, here and in storage. */
  forget(): void {
    this.#era++;
    this.#owner = '';
    this.#reading = null;
    this.#triedAt = -Infinity;
    this.#none = false;
    const had = !!this.#record;
    this.#set(null);
    this.#d.store.clear();
    if (had) this.#d.onChange(true);
  }

  /** The setting changed in another window: follow it here too. */
  sync(): void { const on = this.#d.setting.load(); if (on !== this.#on) this.setOn(on, false); }

  /** The setting. Off forgets the list too; on reads it now. */
  setOn(on: boolean, save = true): void {
    if (on === this.#on) return;
    this.#on = on;
    if (save) this.#d.setting.save(on);
    this.#era++;
    this.#reading = null;
    this.#triedAt = -Infinity;
    this.#none = false;
    if (!on) {
      const had = !!this.#record;
      this.#set(null);
      this.#d.store.clear();
      if (had) this.#d.onChange(true);
      return;
    }
    if (this.#owner) void this.refresh(true);
  }

  /** Is the kept list old enough to read again? */
  stale(): boolean { return this.#on && !!this.#owner && (!this.#record || this.#now() - this.#record.readAt >= REFRESH_MS); }

  /** Read the list again if it is old (or there is none), and find which of them sell. */
  refresh(force = false): Promise<void> {
    if (!this.#on || !this.#owner) return Promise.resolve();
    if (this.#reading) return this.#reading;
    const now = this.#now();
    if (!force && (!this.stale() || now - this.#triedAt < (this.#none ? REFRESH_MS : RETRY_MS))) return Promise.resolve();
    this.#triedAt = now;
    const era = this.#era, reading = this.#read(this.#owner, era).finally(() => { if (this.#reading === reading) this.#reading = null; });
    return (this.#reading = reading);
  }

  async #read(owner: string, era: number): Promise<void> {
    let events: NostrEvent[];
    try { events = await this.#d.read(owner); } catch { return; /* kept as it was; asked again later */ }
    if (era !== this.#era) return;
    // A kept list dated ahead (the clock has since been put right) is no reason to keep a real one out.
    const ev = newestList(events, owner, this.#now(), this.#d.verify), had = this.#record && this.#record.list.at <= this.#now() / 1000 + AHEAD_S ? this.#record : null;
    // Only a newer list replaces the one kept: a relay that hasn't heard of it can't bring an older one back.
    const list: ContactList | null = ev && (!had || supersedes({ at: ev.created_at, id: ev.id }, { at: had.list.at, id: had.list.id }))
      ? { id: ev.id, at: ev.created_at, follows: followsOf(ev, owner) } : had?.list ?? null;
    this.#none = !list;
    if (!list) return;
    let found: Awaited<ReturnType<FollowDeps['sellers']>> = { found: [], complete: false };
    try { if (list.follows.length) found = await this.#d.sellers([...list.follows], () => era === this.#era); else found = { found: [], complete: true }; } catch { /* as if nobody answered */ }
    if (era !== this.#era) return;
    const following = new Set(list.follows), newest = new Map<string, Pick<Product, 'market' | 'createdAt'>>();
    for (const p of found.found) {
      if (p.test || !following.has(p.pubkey)) continue;
      const before = newest.get(p.pubkey);
      if (!before || p.createdAt > before.createdAt) newest.set(p.pubkey, p);
    }
    // Not everyone answered: those already known to sell stay, unless they are no longer followed.
    const shops = new Map<string, FollowedShop>((found.complete ? [] : had?.shops ?? []).filter((s) => following.has(s.pubkey)).map((s) => [s.pubkey, s]));
    for (const [pubkey, p] of newest) shops.set(pubkey, { pubkey, market: p.market });
    this.#save({ owner, list, readAt: this.#now(), shops: this.#ordered([...shops.values()], list.follows) });
  }

  /** Listings came in, from anywhere in the app: a followed seller not known yet is one now. */
  seen(products: readonly Pick<Product, 'pubkey' | 'market' | 'test'>[]): void {
    const r = this.#record;
    if (!r || !this.#on) return;
    const known = new Set(r.shops.map((s) => s.pubkey)), more: FollowedShop[] = [];
    for (const p of products) {
      if (p.test || known.has(p.pubkey) || !this.#following.has(p.pubkey)) continue;
      known.add(p.pubkey);
      more.push({ pubkey: p.pubkey, market: p.market, seen: true });
    }
    if (more.length) this.#save({ ...r, shops: this.#ordered([...r.shops, ...more], r.list.follows) });
  }

  /** The most recently followed first, and only so many. */
  #ordered(shops: FollowedShop[], follows: readonly string[]): FollowedShop[] {
    const at = new Map(follows.map((k, i) => [k, i]));
    return shops.sort((a, b) => (at.get(b.pubkey) ?? -1) - (at.get(a.pubkey) ?? -1)).slice(0, MAX_FOLLOWED_SHOPS);
  }

  #set(r: FollowRecord | null): void {
    this.#record = r;
    this.#following = r ? new Set(r.list.follows) : NONE;
  }

  #save(r: FollowRecord): void {
    const before = this.#record;
    // Signed out or switched off in another window, before this one heard: nothing is put back.
    if (!this.#d.setting.load() || (this.#d.stored && this.#d.stored() !== r.owner)) {
      this.#era++;
      this.#reading = null;
      this.#set(null);
      if (before) this.#d.onChange(true);
      return;
    }
    this.#set(r);
    this.#d.store.save(r);
    const same = before && before.list.id === r.list.id && before.shops.length === r.shops.length && before.shops.every((s, i) => s.pubkey === r.shops[i]!.pubkey && !!s.seen === !!r.shops[i]!.seen);
    if (!same) this.#d.onChange(false);
  }
}
