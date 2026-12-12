/**
 * Shops you follow: the sellers among the people the signed-in account follows on Nostr, as its
 * contact list (kind 3, NIP-02) says. Read-only here: Follow and Unfollow change the list (see
 * ../follow/change.ts), and the list they leave, the newest this TV knows, is taken in (`take`).
 *
 * Signed out, or with "Use who I follow on Nostr" off, there is none of it, and nothing is kept.
 * Signing out forgets the list, here and in this TV's storage (and the app forgets the followed
 * shops' names and pictures).
 *
 * What it tells the relays: reading the list sends them the signed-in public key (as reading its
 * profile already does), and finding which of the follows sell asks them for those people's
 * listings, and their deletions, 150 people to a question. The sellers' profiles are then asked for
 * like any shop's. A follow list is public on Nostr, but this ties it to this TV's internet address.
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

/** `k`: taken from Follow's own record (K), not read: a later K may take it back to an older list (a change of this TV's undone). */
export interface ContactList { id: string; at: number; follows: string[]; k?: true }
export interface FollowedShop { pubkey: string; market: Market }
/**
 * What is kept. `shops`: found by asking about the whole list, the only ones Home asks about. `seen`:
 * not found that way, but because one of their listings came to this TV some other way (a shop page
 * opened, a search). Shown in Shops, never asked about for Home, and kept apart, so browsing can never
 * push a found shop out: what Home asks for doesn't depend on what was opened.
 */
export interface FollowRecord { v: typeof VERSION; owner: string; list: ContactList; readAt: number; shops: FollowedShop[]; seen: FollowedShop[] }
/** Records from before there was `seen` held both kinds in `shops`, so none of those counts as found. */
const VERSION = 2;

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
 * A record from before `seen` was kept apart has every shop as seen only, and is read again at once.
 */
export function cleanRecord(v: unknown, now = Date.now()): FollowRecord | null {
  const r = v as (Partial<Omit<FollowRecord, 'v'>> & { v?: unknown }) | null;
  if (!r || typeof r !== 'object' || typeof r.owner !== 'string' || !KEY.test(r.owner) || !r.list || typeof r.list !== 'object') return null;
  const { id, at, follows, k } = r.list;
  if (typeof id !== 'string' || !KEY.test(id) || !Number.isSafeInteger(at) || at > now / 1000 + AHEAD_S || !Array.isArray(follows)) return null;
  const list = followsOf({ tags: follows.map((k) => ['p', k]) }, r.owner), following = new Set(list), current = r.v === VERSION;
  const read = (from: unknown, not: ReadonlySet<string> = new Set()): FollowedShop[] => {
    const out = new Map<string, FollowedShop>();
    for (const s of Array.isArray(from) ? from as unknown[] : []) {
      const f = s as Partial<FollowedShop> | null;
      if (f && typeof f.pubkey === 'string' && following.has(f.pubkey) && MARKETS.includes(f.market!) && !out.has(f.pubkey) && !not.has(f.pubkey)) out.set(f.pubkey, { pubkey: f.pubkey, market: f.market! });
    }
    return [...out.values()].slice(0, MAX_FOLLOWED_SHOPS);
  };
  const shops = current ? read(r.shops) : [], found = new Set(shops.map((s) => s.pubkey));
  return { v: VERSION, owner: r.owner, list: { id, at, follows: list, ...(k === true ? { k } : {}) }, readAt: current && Number.isFinite(r.readAt) ? Number(r.readAt) : 0, shops, seen: read(current ? r.seen : r.shops, found) };
}

export interface FollowStore { load(): unknown; save(r: FollowRecord): void; clear(): void }
export const localFollowStore = (key = 'sofa-market:follows'): FollowStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  save: (r) => { try { localStorage.setItem(key, JSON.stringify(r)); } catch { /* full: for this session only */ } },
  clear: () => { try { localStorage.removeItem(key); } catch { /* storage unavailable */ } },
});

/**
 * "Use who I follow on Nostr", for the key signed in: on while `on` holds that key, off when it doesn't.
 * Switching off removes it, which storage can't refuse, even when full. It is each account's own: signing
 * in, anew, switches it on. (FOLLOWS_OFF, a TV-wide "off" older builds remembered, is only read to carry
 * it over to whoever was signed in then: see the app's start.) What this window was told holds here for
 * the rest of the page, whatever storage kept (signed in for this session only).
 */
export interface SwitchStore { load(owner: string): boolean; save(on: boolean, owner: string): void; signedIn?(owner: string): void }
export const FOLLOWS_ON = 'sofa-market:follows-on', FOLLOWS_OFF = 'sofa-market:use-follows';
/** Somebody has been signed in since the switch was there (see the app's start): written by every sign-in. */
export const FOLLOWS_SEEN = 'sofa-market:follows-seen';
export const localFollowSwitch = (on = FOLLOWS_ON): SwitchStore => {
  let here: { owner: string; on: boolean } | null = null;
  const tried = (f: () => void) => { try { f(); } catch { /* for this page only */ } };
  return {
    load: (owner) => {
      if (here?.owner === owner) return here.on;
      try { return !!owner && localStorage.getItem(on) === owner; } catch { return false; }
    },
    save: (want, owner) => {
      here = { owner, on: want };
      if (!want) { tried(() => localStorage.removeItem(on)); tried(() => localStorage.setItem(FOLLOWS_SEEN, '1')); return; }
      tried(() => localStorage.setItem(on, owner));
    },
    signedIn: (owner) => {
      here = { owner, on: true };
      tried(() => localStorage.setItem(on, owner));
      tried(() => localStorage.setItem(FOLLOWS_SEEN, '1'));
    },
  };
};

export interface FollowDeps {
  store: FollowStore;
  setting: SwitchStore;
  /** The owner's contact lists, as the relays have them. Rejects if none answered. */
  read: (owner: string) => Promise<NostrEvent[]>;
  /**
   * Which of these keys sell here (their listings, as the catalogue would show them). `complete`: every
   * question was answered in full, so a shop that isn't among them really has nothing listed. `alive`:
   * false once the list is no longer wanted (signed out, another account, switched off, here or in
   * another window): ask nothing more from then on.
   */
  sellers: (pubkeys: string[], alive: () => boolean) => Promise<{ found: readonly Pick<Product, 'pubkey' | 'market' | 'createdAt' | 'test'>[]; complete: boolean }>;
  /** Something changed. `reset`: shops were taken away (signed out, or switched off), not just added. */
  onChange: (reset: boolean) => void;
  /**
   * Who is signed in as this TV's storage says now, which another window may have changed. Nothing is
   * asked or written for anybody else: a window that hasn't heard yet never puts a list back.
   */
  stored?: () => string;
  /**
   * Whose follows may be used from now on ('' nobody's), said before anything is loaded or asked on
   * their strength: what was read for anybody else's can go first (see the app's purgeFollowData).
   */
  claim?: (owner: string) => void;
  now?: () => number;
  verify?: (ev: NostrEvent) => boolean;
  /** Signing in now (not still signed in as the page started): the switch goes on, unless it was switched off before. */
  fresh?: () => boolean;
  /**
   * The newest list Follow knows for the owner (K, see ../follow/edit.ts), if any: a list this TV
   * sent, or saw, is never lost to relays that haven't had it. Taken when it is newer than theirs.
   */
  known?: (owner: string) => NostrEvent | null;
  /** A read of the list (and the look for who among them sells) began, or is over. */
  busy?: (reading: boolean) => void;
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
    this.#on = false;
  }

  /** "Use who I follow on Nostr". */
  get on(): boolean { return this.#on; }
  /** Whose follows these are ('' signed out). */
  get owner(): string { return this.#owner; }
  /** Everyone followed, in the list's order. Empty when signed out or switched off. */
  get follows(): readonly string[] { return this.#record?.list.follows ?? []; }
  get following(): ReadonlySet<string> { return this.#following; }
  /** The followed who sell here, found either way, the most recently followed first: what Shops shows. */
  get shops(): readonly FollowedShop[] {
    const r = this.#record;
    if (!r) return [];
    if (this.#merged?.of !== r) this.#merged = { of: r, shops: r.seen.length ? this.#ordered([...r.shops, ...r.seen], r.list.follows, Infinity) : r.shops };
    return this.#merged.shops;
  }
  #merged: { of: FollowRecord; shops: readonly FollowedShop[] } | null = null;
  /** Of those, the ones found by asking about the whole list: all Home asks about. */
  get discovered(): readonly FollowedShop[] { return this.#record?.shops ?? []; }
  /** When the list was written (Unix seconds), 0 for none. */
  get at(): number { return this.#record?.list.at ?? 0; }
  /** The list kept (id and date), whoever's it is (see `owner`): kept by this build or an earlier one, it is the newest this TV has had. */
  get list(): { id: string; at: number } | null { const l = this.#record?.list; return l ? { id: l.id, at: l.at } : null; }

  #now(): number { return this.#d.now?.() ?? Date.now(); }

  /** Still wanted for this owner, here and as this TV's storage says (another window may have changed it). */
  #wanted(owner: string): boolean {
    return this.#on && !!owner && owner === this.#owner && this.#d.setting.load(owner) && (!this.#d.stored || this.#d.stored() === owner);
  }

  /**
   * Let go of the list: anything under way stops counting. `storage`: forget what is kept too (not when
   * storage now names somebody else, whose it may be).
   */
  #clear(storage: boolean): void {
    this.#era++;
    this.#setReading(null);
    this.#none = false;
    const had = !!this.#record;
    this.#set(null);
    if (storage) this.#d.store.clear();
    if (had) this.#d.onChange(true);
  }

  /** Signed in as this key, or still signed in at start. Anybody else's list goes at once. */
  start(owner: string): void {
    if (!KEY.test(owner)) { this.forget(); return; }
    if (owner !== this.#owner) {
      this.#owner = owner; this.#triedAt = -Infinity; this.#clear(false);
      if (this.#d.fresh?.()) this.#d.setting.signedIn?.(owner);
    }
    this.#on = this.#d.setting.load(owner);
    this.#d.claim?.(this.#on ? owner : '');
    if (!this.#on) { this.#d.store.clear(); return; }
    if (!this.#record) {
      const kept = cleanRecord(this.#d.store.load(), this.#now());
      if (kept?.owner === owner) { this.#set(kept); this.#d.onChange(false); } else if (kept) this.#d.store.clear();
    }
    void this.refresh();
  }

  /** Signed out: the list is forgotten, here and in storage. */
  forget(): void { this.#owner = ''; this.#triedAt = -Infinity; this.#clear(true); this.#d.claim?.(''); }

  /** The setting. Off forgets the list too; on reads it now. */
  setOn(on: boolean): void {
    if (on === this.#on || !this.#owner) return;
    this.#on = on;
    this.#d.setting.save(on, this.#owner);
    this.#triedAt = -Infinity;
    this.#clear(!on);
    this.#d.claim?.(on ? this.#owner : '');
    // Again, now that clearing has freed room in storage: so the start that comes next knows this TV has had it, and leaves it off.
    if (on) void this.refresh(true); else this.#d.setting.save(false, this.#owner);
  }

  /**
   * Is the kept list old enough to read again? So is one that seems to have been read in the future, or
   * is dated ahead: the clock has been put right since, without a restart.
   */
  stale(): boolean {
    const r = this.#record, now = this.#now();
    return this.#on && !!this.#owner && (!r || now - r.readAt >= REFRESH_MS || now < r.readAt || r.list.at > now / 1000 + AHEAD_S);
  }

  /** Read the list again if it is old (or there is none), and find which of them sell. */
  refresh(force = false): Promise<void> {
    if (!this.#wanted(this.#owner)) return Promise.resolve();
    // Kept while the clock was wrong: it goes now, even if nobody answers the read that follows.
    if (this.#record && this.#record.list.at > this.#now() / 1000 + AHEAD_S) this.#clear(true);
    if (this.#reading) return this.#reading;
    const now = this.#now(), since = now - this.#triedAt;
    // (A try that seems to come from the future was made while the clock was wrong: it holds nothing back.)
    if (!force && (!this.stale() || (since >= 0 && since < (this.#none ? REFRESH_MS : RETRY_MS)))) return Promise.resolve();
    this.#triedAt = now;
    const era = this.#era, reading = this.#read(this.#owner, era).finally(() => { if (this.#reading === reading) this.#setReading(null); });
    this.#setReading(reading);
    return reading;
  }
  #setReading(reading: Promise<void> | null): void {
    const was = !!this.#reading;
    this.#reading = reading;
    if (was !== !!reading) this.#d.busy?.(!!reading);
  }

  async #read(owner: string, era: number): Promise<void> {
    let events: NostrEvent[];
    try { events = await this.#d.read(owner); } catch { return; /* kept as it was; asked again later */ }
    if (era !== this.#era) return;
    // A kept list dated ahead (the clock has since been put right) is no reason to keep a real one out.
    const now = this.#now(), r = this.#record, had = r && r.list.at <= now / 1000 + AHEAD_S ? r : null;
    let k: NostrEvent | null = null;
    try { k = this.#d.known?.(owner) ?? null; } catch { /* none known */ }
    const ev = newestList(k ? [...events, k] : events, owner, now, this.#d.verify);
    // Only a newer list replaces the one kept: a relay that hasn't heard of it can't bring an older one back.
    const list: ContactList | null = ev && (!had || supersedes({ at: ev.created_at, id: ev.id }, { at: had.list.at, id: had.list.id }))
      ? { id: ev.id, at: ev.created_at, follows: followsOf(ev, owner), ...(events.some((e) => e.id === ev.id) ? {} : { k: true as const }) } : had?.list ?? null;
    if (!list) {
      // All there was is a list dated ahead: it goes.
      if (r) this.#clear(true);
      this.#none = true;
      return;
    }
    this.#none = false;
    let found: Awaited<ReturnType<FollowDeps['sellers']>> = { found: [], complete: false };
    try { found = list.follows.length ? await this.#d.sellers([...list.follows], () => era === this.#era && this.#wanted(owner)) : { found: [], complete: true }; } catch { /* as if nobody answered */ }
    if (era !== this.#era) return;
    // The list changed meanwhile (Follow's, taken in): this answer is about one that isn't the list now,
    // and changes nothing (the next read is about the one that is).
    const meanwhile = this.#record?.list.id;
    if (meanwhile && meanwhile !== had?.list.id && meanwhile !== list.id) return;
    const following = new Set(list.follows), newest = new Map<string, Pick<Product, 'market' | 'createdAt'>>();
    for (const p of found.found) {
      if (p.test || !following.has(p.pubkey)) continue;
      const before = newest.get(p.pubkey);
      if (!before || p.createdAt > before.createdAt) newest.set(p.pubkey, p);
    }
    // As it is now, not as it was before asking: a seller may have been seen meanwhile.
    const kept = this.#record;
    // Not everyone answered: those already known to sell stay, unless they are no longer followed.
    const shops = new Map<string, FollowedShop>((found.complete ? [] : kept?.shops ?? []).filter((s) => following.has(s.pubkey)).map((s) => [s.pubkey, s]));
    for (const [pubkey, p] of newest) shops.set(pubkey, { pubkey, market: p.market });
    const seen = (kept?.seen ?? []).filter((s) => following.has(s.pubkey) && !shops.has(s.pubkey));
    this.#save({ v: VERSION, owner, list, readAt: this.#now(), shops: this.#ordered([...shops.values()], list.follows), seen: this.#ordered(seen, list.follows) });
  }

  /**
   * The list Follow has just made, or knows (K): it is the list now, whatever its date (a change that
   * never reached a relay is undone this way too). Shops no longer followed go at once; anyone newly
   * followed is asked about (only they), and found to sell, is a shop you follow (found, as Home asks).
   */
  take(owner: string, ev: Pick<NostrEvent, 'id' | 'created_at' | 'tags'>): Promise<void> {
    const r = this.#record;
    if (!this.#wanted(owner) || r?.list.id === ev.id || ev.created_at > this.#now() / 1000 + AHEAD_S) return Promise.resolve();
    // None read yet: read now (K is taken in as it is read).
    if (!r) return this.refresh(true);
    // Never back to an older list than one read (or kept by an earlier build, which kept no signed copy
    // for Follow to know): only K's own may be taken back (this TV's change, undone).
    if (!r.list.k && !supersedes({ at: ev.created_at, id: ev.id }, { at: r.list.at, id: r.list.id })) return Promise.resolve();
    const list: ContactList = { id: ev.id, at: ev.created_at, follows: followsOf(ev, owner), k: true };
    const following = new Set(list.follows), before = new Set(r.list.follows), era = this.#era;
    const fresh = list.follows.filter((k) => !before.has(k));
    this.#save({ ...r, list, shops: this.#ordered(r.shops.filter((s) => following.has(s.pubkey)), list.follows), seen: this.#ordered(r.seen.filter((s) => following.has(s.pubkey)), list.follows) });
    if (!fresh.length) return Promise.resolve();
    return (async () => {
      let found: Awaited<ReturnType<FollowDeps['sellers']>> = { found: [], complete: false };
      try { found = await this.#d.sellers(fresh, () => era === this.#era && this.#wanted(owner)); } catch { return; }
      const now = this.#record;
      if (era !== this.#era || !now) return;
      const still = new Set(now.list.follows), known = new Set(now.shops.map((s) => s.pubkey)), more: FollowedShop[] = [];
      for (const p of found.found) {
        if (p.test || !still.has(p.pubkey) || known.has(p.pubkey)) continue;
        known.add(p.pubkey);
        more.push({ pubkey: p.pubkey, market: p.market });
      }
      if (more.length) this.#save({ ...now, shops: this.#ordered([...now.shops, ...more], now.list.follows), seen: now.seen.filter((s) => !known.has(s.pubkey)) });
    })();
  }

  /** Listings came in, from anywhere in the app: a followed seller not known yet is one now (seen, not found). */
  seen(products: readonly Pick<Product, 'pubkey' | 'market' | 'test'>[]): void {
    const r = this.#record;
    if (!r || !this.#on) return;
    const known = new Set([...r.shops, ...r.seen].map((s) => s.pubkey)), more: FollowedShop[] = [];
    for (const p of products) {
      if (p.test || known.has(p.pubkey) || !this.#following.has(p.pubkey)) continue;
      known.add(p.pubkey);
      more.push({ pubkey: p.pubkey, market: p.market });
    }
    if (more.length) this.#save({ ...r, seen: this.#ordered([...r.seen, ...more], r.list.follows) });
  }

  /** The most recently followed first, and only so many. */
  #ordered(shops: FollowedShop[], follows: readonly string[], max = MAX_FOLLOWED_SHOPS): FollowedShop[] {
    const at = new Map(follows.map((k, i) => [k, i]));
    return shops.sort((a, b) => (at.get(b.pubkey) ?? -1) - (at.get(a.pubkey) ?? -1)).slice(0, max);
  }

  #set(r: FollowRecord | null): void {
    this.#record = r;
    this.#following = r ? new Set(r.list.follows) : NONE;
  }

  #save(r: FollowRecord): void {
    const before = this.#record;
    // Signed out or switched off in another window, before this one heard: nothing is put back.
    if (!this.#wanted(r.owner)) { this.#clear(false); return; }
    this.#set(r);
    // If storage refuses it, it lasts for this session: a list that was read is still used, and not read again for hours.
    this.#d.store.save(r);
    const same = (a: readonly FollowedShop[], b: readonly FollowedShop[]) => a.length === b.length && a.every((s, i) => s.pubkey === b[i]!.pubkey);
    if (!before || before.list.id !== r.list.id || !same(before.shops, r.shops) || !same(before.seen, r.seen)) this.#d.onChange(false);
  }
}
