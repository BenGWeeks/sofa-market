/** Shops you follow on Nostr: the contact list (kind 3), who of it sells, and what that changes. Fakes only. */
import type { NostrEvent } from 'nostr-tools/core';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { describe, expect, it, vi } from 'vitest';
import {
  AHEAD_S, cleanRecord, Follows, followsOf, MAX_FOLLOWED_SHOPS, MAX_FOLLOWS, newestList, REFRESH_MS, RETRY_MS,
  type FollowDeps, type FollowRecord, type FollowStore, type SwitchStore,
} from '../src/lib/market/follows';
import type { Product } from '../src/lib/market/model';
import { Arranger, FOLLOWED_WEIGHT } from '../src/lib/market/rows';
import { suggest, type Candidate, type Signal } from '../src/lib/suggest/rank';
import { FOLLOWED, Suggester } from '../src/lib/suggest/suggestions';
import { Looks, type HistoryStore } from '../src/lib/suggest/history';
import { fakeQuery, sampleProduct, signed } from './helpers/fakes';
import { Catalog, listed, SHOPS_PER_QUESTION } from '../src/lib/market/catalog';
import { Place } from '../src/lib/market/place.svelte';
import { Faces } from '../src/lib/market/faces';
import { MAX_EVENT_CHARS, sizeOf, type Query } from '../src/lib/nostr/query';

const SK = generateSecretKey(), ME = getPublicKey(SK);
const NOW_S = 1_765_000_000, NOW = NOW_S * 1000;
const key = (n: number) => n.toString(16).padStart(64, '0');
const list = (follows: string[], at = NOW_S - 100, sk = SK): NostrEvent => signed(sk, 3, follows.map((k) => ['p', k]), '', at);
/** The same event, with a signature that is someone else's. */
const forged = (ev: NostrEvent): NostrEvent => ({ ...JSON.parse(JSON.stringify(ev)) as NostrEvent, sig: list([], ev.created_at, generateSecretKey()).sig });
const product = (n: number, over: Partial<Product> = {}): Product => sampleProduct({ address: `30402:${key(n)}:${n}`, pubkey: key(n), id: key(1000 + n), d: String(n), title: `Thing ${n}`, ...over });

function memory(kept: unknown = null): FollowStore & { kept: () => unknown } {
  let v = kept === null ? null : JSON.stringify(kept);
  return { load: () => (v === null ? null : JSON.parse(v)), save: (r) => { v = JSON.stringify(r); }, clear: () => { v = null; }, kept: () => (v === null ? null : JSON.parse(v)) };
}
function setting(on = true): SwitchStore & { on: boolean } { const s = { on, load: () => s.on, save: (x: boolean) => { s.on = x; } }; return s; }

function make(over: Partial<FollowDeps> & { events?: NostrEvent[]; sells?: Product[]; complete?: boolean } = {}) {
  const store = over.store ?? memory(), flag = (over.setting ?? setting()) as SwitchStore & { on: boolean };
  let now = over.now?.() ?? NOW;
  const changes: boolean[] = [];
  const read = vi.fn(over.read ?? (async () => over.events ?? []));
  // Like a relay, it may send more than was asked about.
  const sellers = vi.fn(over.sellers ?? (async () => ({ found: over.sells ?? [], complete: over.complete ?? true })));
  const f = new Follows({ store, setting: flag, read, sellers, onChange: (reset) => changes.push(reset), now: () => now, ...(over.stored ? { stored: over.stored } : {}) });
  return { f, store: store as ReturnType<typeof memory>, flag, read, sellers, changes, later: (ms: number) => { now += ms; } };
}

describe('the newest list', () => {
  it('is the latest, and of two from the same second the one with the lower id', () => {
    const old = list([key(1)], NOW_S - 500), mid = list([key(2)], NOW_S - 100), other = list([key(3)], NOW_S - 100);
    expect(newestList([old, mid], ME, NOW)!.id).toBe(mid.id);
    expect(newestList([mid, old], ME, NOW)!.id).toBe(mid.id);
    const low = [mid, other].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!;
    expect(newestList([mid, other], ME, NOW)!.id).toBe(low.id);
    expect(newestList([other, mid], ME, NOW)!.id).toBe(low.id);
  });

  it('is only ever the owner’s own kind 3, and not one dated far ahead', () => {
    const someone = generateSecretKey(), theirs = list([key(1)], NOW_S, someone);
    expect(newestList([theirs], ME, NOW)).toBeNull();
    expect(newestList([signed(SK, 10002, [['p', key(1)]], '', NOW_S)], ME, NOW)).toBeNull();
    const ahead = list([key(9)], NOW_S + AHEAD_S + 60), real = list([key(1)], NOW_S - 1);
    expect(newestList([ahead, real], ME, NOW)!.id).toBe(real.id);
    expect(newestList([list([key(9)], NOW_S + AHEAD_S - 1)], ME, NOW)).not.toBeNull();
  });

  it('rejects a list whose signature doesn’t check out, even a newer one, and even if it was checked before', () => {
    const real = list([key(1)], NOW_S - 100), fake = forged(list([key(2)], NOW_S - 10));
    expect(newestList([fake, real], ME, NOW)!.id).toBe(real.id);
    expect(newestList([fake], ME, NOW)).toBeNull();
    // Changed after signing: the id no longer matches what is in it.
    const tampered = { ...list([key(3)], NOW_S - 5) };
    tampered.tags = [['p', key(4)]];
    expect(newestList([tampered, real], ME, NOW)!.id).toBe(real.id);
    // The library notes on the object that it checked it (finalizeEvent does too): that isn't believed.
    const noted = list([key(5)], NOW_S - 1);
    const lying = Object.assign(noted, { sig: forged(noted).sig });
    expect(newestList([lying, real], ME, NOW)!.id).toBe(real.id);
  });
});

describe('who it follows', () => {
  it('only lower-case hex keys, each once, never the owner, in the list’s order', () => {
    const ev = list([]);
    ev.tags = [['p', key(1)], ['p', key(2)], ['p', key(1)], ['p', ME], ['p', 'AB'.repeat(32)], ['p', 'abc'], ['e', key(4)], ['p'], ['p', key(5), 'wss://relay.example', 'pet'], [] as unknown as string[]];
    expect(followsOf(ev, ME)).toEqual([key(1), key(2), key(5)]);
  });

  it('is capped at 2,000, keeping the newest (the end of the list)', () => {
    const keys = Array.from({ length: 2500 }, (_, i) => key(i + 1));
    const got = followsOf(list(keys), ME);
    expect(got).toHaveLength(MAX_FOLLOWS);
    expect(MAX_FOLLOWS).toBe(2000);
    expect(got[0]).toBe(key(501));
    expect(got.at(-1)).toBe(key(2500));
  });

  it('reads back what is kept through the same rules', () => {
    const good: FollowRecord = { v: 2, owner: ME, list: { id: key(7), at: 5, follows: [key(1), key(2)] }, readAt: 9, shops: [{ pubkey: key(2), market: 'conduit' }], seen: [{ pubkey: key(1), market: 'gamma' }] };
    expect(cleanRecord(good)).toEqual(good);
    expect(cleanRecord({ ...good, shops: [{ pubkey: key(3), market: 'gamma' }, { pubkey: key(2), market: 'ebay' }, null, { pubkey: key(2), market: 'conduit' }, { pubkey: key(2), market: 'gamma' }] })!.shops).toEqual([{ pubkey: key(2), market: 'conduit' }]);
    // One shop is never both.
    expect(cleanRecord({ ...good, seen: [{ pubkey: key(2), market: 'gamma' }, { pubkey: key(1), market: 'gamma' }] })!.seen).toEqual([{ pubkey: key(1), market: 'gamma' }]);
    expect(cleanRecord({ ...good, list: { ...good.list, follows: [key(1), 'nope', ME] } })!.list.follows).toEqual([key(1)]);
    for (const bad of [null, 'x', { ...good, owner: 'short' }, { ...good, list: null }, { ...good, list: { ...good.list, id: 1 } }, { ...good, list: { ...good.list, follows: 'x' } }]) expect(cleanRecord(bad)).toBeNull();
  });
});

describe('shops you follow', () => {
  it('are the followed who sell here, the most recently followed first, and are kept on this TV', async () => {
    const t = make({ events: [list([key(1), key(2), key(3), key(4)])], sells: [product(1), product(3), product(3, { address: `30402:${key(3)}:b`, market: 'conduit', createdAt: 9 }), product(4, { test: true }), product(9)] });
    t.f.start(ME);
    await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.read).toHaveBeenCalledWith(ME);
    expect(t.f.follows).toEqual([key(1), key(2), key(3), key(4)]);
    // 2 lists nothing, 4 only a test listing, 9 isn't followed. 3's newest listing says where it is.
    expect(t.f.shops).toEqual([{ pubkey: key(3), market: 'conduit' }, { pubkey: key(1), market: 'gamma' }]);
    expect((t.store.kept() as FollowRecord).shops.map((s) => s.pubkey)).toEqual([key(3), key(1)]);
    expect(t.changes).toEqual([false]);
    // Another listing of a followed seller, seen anywhere in the app.
    t.f.seen([product(2), product(9), product(4, { test: true })]);
    expect(t.f.shops.map((s) => s.pubkey)).toEqual([key(3), key(2), key(1)]);
    t.f.seen([product(2)]);
    expect(t.changes).toEqual([false, false]);
    // The next start, the same account: at once, from what is kept.
    const again = make({ store: t.store });
    again.f.start(ME);
    expect(again.f.shops.map((s) => s.pubkey)).toEqual([key(3), key(2), key(1)]);
    expect(again.read).not.toHaveBeenCalled();
  });

  it('keep those known to sell when not every relay answered, and drop them when all did', async () => {
    const t = make({ events: [list([key(1), key(2)])], sells: [product(1), product(2)] });
    t.f.start(ME); await t.f.refresh();
    expect(t.f.shops).toHaveLength(2);
    t.sellers.mockImplementation(async () => ({ found: [product(1)], complete: false }));
    t.later(REFRESH_MS); await t.f.refresh();
    expect(t.f.shops.map((s) => s.pubkey)).toEqual([key(2), key(1)]);
    t.sellers.mockImplementation(async () => ({ found: [product(1)], complete: true }));
    t.later(REFRESH_MS); await t.f.refresh();
    expect(t.f.shops.map((s) => s.pubkey)).toEqual([key(1)]);
    // Unfollowed: gone, even with relays missing.
    t.read.mockImplementation(async () => [list([key(2)], NOW_S)]);
    t.sellers.mockImplementation(async () => { throw new Error('nobody'); });
    t.later(REFRESH_MS); await t.f.refresh();
    expect(t.f.shops).toEqual([]);
  });

  it('are read again only once the kept list is old, and an older list never replaces a newer one', async () => {
    const newer = list([key(1)], NOW_S - 10), older = list([key(2)], NOW_S - 1000);
    const t = make({ events: [newer], sells: [product(1), product(2)] });
    t.f.start(ME); await t.f.refresh();
    t.later(REFRESH_MS - 1000); t.f.start(ME); await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.f.stale()).toBe(false);
    t.read.mockImplementation(async () => [older]);
    t.later(1000); await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(t.f.follows).toEqual([key(1)]);
    // Nobody answered: what is kept stays, and it isn't asked again at once.
    t.read.mockImplementation(async () => { throw new Error('down'); });
    t.later(REFRESH_MS); await t.f.refresh(); await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(3);
    expect(t.f.follows).toEqual([key(1)]);
    t.later(RETRY_MS); await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(4);
  });

  it('an account with no list is not asked again and again', async () => {
    const t = make({ events: [] });
    t.f.start(ME); await t.f.refresh();
    t.later(RETRY_MS * 2); await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.f.shops).toEqual([]);
  });
});

describe('what can’t happen behind the viewer’s back', () => {
  it('stops asking about the follows the moment the list is no longer wanted', async () => {
    const asked: boolean[] = [];
    let alive: (() => boolean) | undefined, go!: () => void;
    const t = make({ events: [list([key(1)])], sellers: async (_k, still) => { alive = still; asked.push(still()); await new Promise<void>((r) => { go = r; }); return { found: [], complete: true }; } });
    t.f.start(ME);
    await vi.waitFor(() => expect(alive).toBeDefined());
    expect(alive!()).toBe(true);
    t.f.setOn(false);
    expect(alive!()).toBe(false);
    go();
    // The same for signing out and for another account.
    for (const leave of [(f: Follows) => f.forget(), (f: Follows) => f.start(getPublicKey(generateSecretKey()))]) {
      let still: (() => boolean) | undefined;
      const u = make({ events: [list([key(1)])], sellers: async (_k, a) => { still = a; return new Promise(() => {}); } });
      u.f.start(ME);
      await vi.waitFor(() => expect(still).toBeDefined());
      leave(u.f);
      expect(still!()).toBe(false);
    }
  });

  it('puts nothing back for an account another window has signed out, or with the setting switched off there', async () => {
    let stored = ME;
    const t = make({ events: [list([key(1), key(2)])], sells: [product(1)], stored: () => stored });
    t.f.start(ME); await t.f.refresh();
    expect(t.store.kept()).not.toBeNull();
    // The other window signed out: it cleared storage, and this one hasn't heard yet.
    stored = ''; t.store.clear();
    t.f.seen([product(2)]);
    expect(t.store.kept()).toBeNull();
    expect(t.f.shops).toEqual([]);
    expect(t.changes.at(-1)).toBe(true);
    // Switched off there.
    const flag = setting(), u = make({ setting: flag, events: [list([key(1), key(2)])], sells: [product(1)] });
    u.f.start(ME); await u.f.refresh();
    flag.on = false; u.store.clear();
    u.later(REFRESH_MS); await u.f.refresh(true);
    expect(u.store.kept()).toBeNull();
  });

  it('a seller found only because one of its listings was opened is shown, but not asked about for Home', async () => {
    const t = make({ events: [list([key(1), key(2)])], sells: [product(1)] });
    t.f.start(ME); await t.f.refresh();
    t.f.seen([product(2)]);
    expect(t.f.shops.map((s) => s.pubkey)).toEqual([key(2), key(1)]);
    expect(t.f.discovered.map((s) => s.pubkey)).toEqual([key(1)]);
    // Kept as such, and read back as such.
    const again = make({ store: t.store });
    again.f.start(ME);
    expect(again.f.discovered.map((s) => s.pubkey)).toEqual([key(1)]);
    // Once asking about the whole list finds it, it is one Home asks about too.
    t.sellers.mockImplementation(async () => ({ found: [product(1), product(2)], complete: true }));
    t.later(REFRESH_MS); await t.f.refresh();
    expect(t.f.discovered.map((s) => s.pubkey)).toEqual([key(2), key(1)]);
  });

  it('a kept list dated ahead isn’t believed either, whatever the clock said when it was kept', async () => {
    const record = (at: number): FollowRecord => ({ v: 2, owner: ME, list: { id: key(7), at, follows: [key(1)] }, readAt: NOW, shops: [{ pubkey: key(1), market: 'gamma' }], seen: [] });
    expect(cleanRecord(record(NOW_S + AHEAD_S + 1), NOW)).toBeNull();
    expect(cleanRecord(record(NOW_S + AHEAD_S), NOW)).not.toBeNull();
    // Kept while the clock was a day ahead; the clock is put right; the real list is read.
    const store = memory(record(NOW_S + 86_400));
    const t = make({ store, events: [list([key(2)], NOW_S - 100)], sells: [product(2)] });
    t.f.start(ME);
    await t.f.refresh();
    expect(t.f.follows).toEqual([key(2)]);
    // And one already in memory when the clock is put right is replaced by a forced read.
    const ahead = list([key(3)], NOW_S + 86_400 - 10);
    const u = make({ now: () => NOW + 86_400_000, events: [ahead], sells: [product(3)] });
    u.f.start(ME); await u.f.refresh();
    expect(u.f.follows).toEqual([key(3)]);
    u.later(-86_400_000);
    u.read.mockImplementation(async () => [ahead, list([key(4)], NOW_S - 5)]);
    await u.f.refresh(true);
    expect(u.f.follows).toEqual([key(4)]);
  });
});

describe('signing out, another account, and the setting', () => {
  it('signing out forgets the list here and in storage, and an answer that comes later is ignored', async () => {
    let answer!: (evs: NostrEvent[]) => void;
    const t = make({ read: () => new Promise((r) => { answer = r; }), sells: [product(1)] });
    t.f.start(ME);
    t.f.forget();
    answer([list([key(1)])]);
    await Promise.resolve(); await Promise.resolve();
    expect(t.f.follows).toEqual([]);
    expect(t.store.kept()).toBeNull();
    // Nobody is asked about whom the account that left follows.
    expect(t.sellers).not.toHaveBeenCalled();
    // Nor kept if signing out comes while that is being asked.
    let found!: (v: { found: Product[]; complete: boolean }) => void;
    const v = make({ events: [list([key(1)])], sellers: () => new Promise((r) => { found = r; }) });
    v.f.start(ME);
    await vi.waitFor(() => expect(v.sellers).toHaveBeenCalled());
    v.f.forget();
    found({ found: [product(1)], complete: true });
    await Promise.resolve(); await Promise.resolve();
    expect(v.f.shops).toEqual([]);
    expect(v.store.kept()).toBeNull();
    // Signed in, then out.
    const u = make({ events: [list([key(1)])], sells: [product(1)] });
    u.f.start(ME); await u.f.refresh();
    expect(u.store.kept()).not.toBeNull();
    u.f.forget();
    expect(u.f.shops).toEqual([]);
    expect(u.f.following.size).toBe(0);
    expect(u.store.kept()).toBeNull();
    expect(u.changes.at(-1)).toBe(true);
  });

  it('another account never sees the one before’s list', async () => {
    const t = make({ events: [list([key(1)])], sells: [product(1)] });
    t.f.start(ME); await t.f.refresh();
    const OTHER = getPublicKey(generateSecretKey());
    t.read.mockImplementation(async () => []);
    t.f.start(OTHER);
    expect(t.f.shops).toEqual([]);
    expect(t.changes.at(-1)).toBe(true);
    // And what is kept for ME isn't read back for them.
    const u = make({ store: memory({ owner: ME, list: { id: key(1), at: 1, follows: [key(1)] }, readAt: NOW, shops: [{ pubkey: key(1), market: 'gamma' }] }) });
    u.f.start(OTHER);
    expect(u.f.shops).toEqual([]);
    expect(u.store.kept()).toBeNull();
  });

  it('“Use who I follow on Nostr” is on by default; off forgets and asks nothing; on reads at once', async () => {
    const on = make(); on.f.start(ME);
    expect(on.f.on).toBe(true);
    const t = make({ events: [list([key(1)])], sells: [product(1)] });
    t.f.start(ME); await t.f.refresh();
    t.f.setOn(false);
    expect(t.flag.on).toBe(false);
    expect(t.f.shops).toEqual([]);
    expect(t.store.kept()).toBeNull();
    expect(t.changes.at(-1)).toBe(true);
    t.later(REFRESH_MS * 2); t.f.start(ME); await t.f.refresh(true);
    expect(t.read).toHaveBeenCalledTimes(1);
    // Remembered: the next start asks nothing either.
    const off = make({ setting: t.flag, events: [list([key(1)])] });
    off.f.start(ME); await off.f.refresh();
    expect(off.read).not.toHaveBeenCalled();
    t.f.setOn(true);
    await vi.waitFor(() => expect(t.f.shops).toHaveLength(1));
    expect(t.read).toHaveBeenCalledTimes(2);
  });
});

describe('what following changes', () => {
  it('Home: a followed shop’s listings come up earlier in a shuffled row, and nothing else moves', () => {
    const pool = Array.from({ length: 60 }, (_, i) => product(i + 1));
    const followed = new Set(pool.filter((_, i) => i % 5 === 0).map((p) => p.pubkey));
    const plain = new Arranger('seed', NOW_S).order(pool, { id: 'art' }), ranked = new Arranger('seed', NOW_S, followed).order(pool, { id: 'art' });
    const where = (order: Product[], p: Product) => order.indexOf(p);
    const moved = pool.filter((p) => followed.has(p.pubkey));
    for (const p of moved) expect(where(ranked, p)).toBeLessThanOrEqual(where(plain, p));
    expect(moved.some((p) => where(ranked, p) < where(plain, p))).toBe(true);
    // Among themselves, either kind keeps its order.
    expect(ranked.filter((p) => followed.has(p.pubkey))).toEqual(plain.filter((p) => followed.has(p.pubkey)));
    expect(ranked.filter((p) => !followed.has(p.pubkey))).toEqual(plain.filter((p) => !followed.has(p.pubkey)));
    expect(FOLLOWED_WEIGHT).toBeGreaterThan(1);
    // On average, well ahead.
    const mean = (order: Product[]) => moved.reduce((n, p) => n + where(order, p), 0) / moved.length;
    expect(mean(ranked)).toBeLessThan(mean(plain) - 5);
    // Still at most two of one shop in a row.
    const one = Array.from({ length: 10 }, (_, i) => product(500, { address: `30402:${key(500)}:${i}`, title: `Pot ${i}` }));
    const row = new Arranger('seed', NOW_S, new Set([key(500)])).add([], [...one, ...pool], { id: 'art' });
    expect(row.filter((p) => p.pubkey === key(500))).toHaveLength(2);
  });

  it('suggestions: a followed shop is a weaker sign than a saved one, and says so', () => {
    expect(FOLLOWED).toBeLessThan(0.6);
    const vec = (t: number, n: number) => { const v = new Int8Array(384); v[t] = 100; v[20 + (n % 300)] = 30; return v; };
    let n = 0;
    const sig = (t: number, over: Partial<Signal> = {}): Signal => ({ address: `s${++n}`, title: `T${n}`, shop: `shop${n}`, kind: `k${t}`, weight: 1, at: NOW, vector: vec(t, n), ...over });
    const cands = (t: number, count: number): Candidate[] => Array.from({ length: count }, () => ({ address: `c${++n}`, title: `C${n}`, shop: `cs${n}`, kind: `k${t}`, vector: vec(t, n), wild: false }));
    const pool = [...cands(1, 20), ...cands(2, 20)];
    // The same interest twice over: what is saved outweighs what is followed.
    const out = suggest([sig(3), sig(3), sig(1, { saved: true, weight: 0.6, title: 'Saved Pots' }), sig(2, { saved: true, follow: true, weight: FOLLOWED, title: 'Followed Lamps' })], pool, { seed: 's', now: NOW });
    const because = out.filter((x) => !x.wildcard).map((x) => x.because);
    expect(because[0]).toBe('Because you saved Saved Pots');
    expect(because).toContain('Because you follow Followed Lamps');
  });

  it('suggestions: a followed shop’s health, adult or drug listings are never a sign, nor suggested', async () => {
    const words = ['coffee', 'lamp', 'bike'];
    const vec = (topic: number, n: number) => { const v = new Int8Array(384); v[topic] = 100; v[20 + (n % 300)] = 40; return v; };
    const asked: string[] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const { items } = JSON.parse(String(init!.body)) as { items: { id: string; text: string }[] };
      asked.push(...items.map((i) => i.text));
      return new Response(JSON.stringify({ vectors: items.map((i) => Buffer.from(vec(Math.max(0, words.findIndex((w) => i.text.includes(w))), Number(i.id.slice(-3)) % 300).buffer).toString('base64')) }));
    });
    const memory = (): HistoryStore => { let v: unknown = null; return { load: () => v, save: (x) => { v = x; }, clear: () => { v = null; }, flush: async () => true }; };
    const pool = Array.from({ length: 30 }, (_, i) => product(i + 1, { title: `${words[i % 3]} number ${i}`, images: [{ url: 'https://a.example/1', order: 0 }], createdAt: i + 1 }));
    const shady = [product(80, { title: 'Psilocybin coffee capsules', createdAt: 99 }), product(81, { title: 'CBD oil for pain relief', createdAt: 98 })];
    const looks = new Looks(memory(), NOW);
    const followed = [{ pubkey: key(80), name: 'Shady', addedAt: NOW }, { pubkey: key(81), name: 'Oils', addedAt: NOW }, { pubkey: key(2), name: 'Lamps', addedAt: NOW }, { pubkey: key(3), name: 'Bikes', addedAt: NOW }, { pubkey: key(4), name: 'Coffee', addedAt: NOW }];
    // Follows alone are enough to go on.
    expect(Suggester.enough(looks, [], followed)).toBe(true);
    expect(Suggester.enough(looks, [], [])).toBe(false);
    const got = await new Suggester(fetch).pick(looks, [...pool, ...shady], [], 'a', { now: NOW, followed });
    expect(got.length).toBeGreaterThan(0);
    expect(got.map((g) => g.product.pubkey)).not.toEqual(expect.arrayContaining([key(80)]));
    expect(got.some((g) => [key(80), key(81)].includes(g.product.pubkey))).toBe(false);
    expect(got.some((g) => /Shady|Oils/.test(g.because))).toBe(false);
    expect(asked.join()).not.toMatch(/Psilo|CBD/);
    expect(got.filter((g) => !g.product.title.startsWith('Something')).some((g) => g.because.startsWith('Because you follow'))).toBe(true);
  });
});

describe('after the second review', () => {
  it('a list dated ahead is read again once the clock is put right, without a restart or a forced read', async () => {
    const ahead = list([key(3)], NOW_S + 86_400 - 10);
    const t = make({ now: () => NOW + 86_400_000, events: [ahead], sells: [product(3), product(4)] });
    t.f.start(ME); await t.f.refresh();
    expect(t.f.follows).toEqual([key(3)]);
    t.later(-86_400_000); // the clock is put right; the list still looks freshly read
    t.read.mockImplementation(async () => [ahead, list([key(4)], NOW_S - 5)]);
    await t.f.refresh();
    expect(t.f.follows).toEqual([key(4)]);
    // With only that list on the relays, it goes, here and from storage.
    const u = make({ now: () => NOW + 86_400_000, events: [ahead], sells: [product(3)] });
    u.f.start(ME); await u.f.refresh();
    u.later(-86_400_000);
    await u.f.refresh();
    expect(u.f.follows).toEqual([]);
    expect(u.store.kept()).toBeNull();
    expect(u.changes.at(-1)).toBe(true);
  });

  it('shops seen while browsing never push out the ones found by asking about the whole list', async () => {
    const all = Array.from({ length: 400 }, (_, i) => key(i + 1));
    const t = make({ events: [list(all)], sells: all.slice(0, MAX_FOLLOWED_SHOPS).map((_, i) => product(i + 1)) });
    t.f.start(ME); await t.f.refresh();
    const found = t.f.discovered.map((s) => s.pubkey);
    expect(found).toHaveLength(MAX_FOLLOWED_SHOPS);
    // Opening 150 more, each followed more recently than any found.
    t.f.seen(Array.from({ length: 150 }, (_, i) => product(250 + i)));
    expect(t.f.discovered.map((s) => s.pubkey)).toEqual(found);
    expect(t.f.shops).toHaveLength(MAX_FOLLOWED_SHOPS + 150);
    const kept = t.store.kept() as FollowRecord;
    expect(kept.shops.map((s) => s.pubkey)).toEqual(found);
    expect(kept.seen).toHaveLength(150);
  });

  it('a record kept by an earlier version counts none of its shops as found, and is read again at once', async () => {
    const old = { owner: ME, list: { id: key(7), at: NOW_S - 100, follows: [key(1), key(2)] }, readAt: NOW, shops: [{ pubkey: key(2), market: 'gamma' }, { pubkey: key(1), market: 'conduit', seen: true }] };
    const r = cleanRecord(old, NOW)!;
    expect(r.shops).toEqual([]);
    expect(r.seen.map((s) => s.pubkey)).toEqual([key(2), key(1)]);
    expect(r.readAt).toBe(0);
    const t = make({ store: memory(old), events: [list([key(1), key(2)], NOW_S - 100)], sells: [product(1)] });
    t.f.start(ME);
    expect(t.f.discovered).toEqual([]);
    expect(t.f.shops).toHaveLength(2);
    await t.f.refresh();
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.f.discovered.map((s) => s.pubkey)).toEqual([key(1)]);
    expect(t.f.shops.map((s) => s.pubkey)).toEqual([key(2), key(1)]);
  });

  it('a seller seen while the sellers were being looked for is still there after, when not everyone answered', async () => {
    let answer!: (v: { found: Product[]; complete: boolean }) => void;
    const kept: FollowRecord = { v: 2, owner: ME, list: { id: key(7), at: NOW_S - 100, follows: [key(1), key(2)] }, readAt: 0, shops: [{ pubkey: key(1), market: 'gamma' }], seen: [] };
    const t = make({ store: memory(kept), events: [list([key(1), key(2)], NOW_S - 100)], sellers: () => new Promise((r) => { answer = r; }) });
    t.f.start(ME);
    await vi.waitFor(() => expect(t.sellers).toHaveBeenCalled());
    t.f.seen([product(2)]);
    answer({ found: [], complete: false });
    await vi.waitFor(() => expect((t.store.kept() as FollowRecord).readAt).toBe(NOW));
    expect(t.f.shops.map((s) => s.pubkey)).toEqual([key(2), key(1)]);
    expect(t.f.discovered.map((s) => s.pubkey)).toEqual([key(1)]);
  });

  it('nothing is asked for an account another window has signed out of, or with the setting off there', async () => {
    let stored = ME;
    const t = make({ events: [list([key(1)])], sells: [product(1)], stored: () => stored });
    stored = '';
    t.f.start(ME); await t.f.refresh(true);
    expect(t.read).not.toHaveBeenCalled();
    let alive: (() => boolean) | undefined;
    const flag = setting(), u = make({ setting: flag, events: [list([key(1)])], sellers: async (_k, a) => { alive = a; return new Promise(() => {}); } });
    u.f.start(ME);
    await vi.waitFor(() => expect(alive).toBeDefined());
    expect(alive!()).toBe(true);
    flag.on = false; // in another window: this one hasn't heard
    expect(alive!()).toBe(false);
  });

  it('the catalogue’s look for sellers keeps nothing and tells nobody, and says when a shop may have been crowded out', async () => {
    const sk = generateSecretKey(), shop = getPublicKey(sk), other = getPublicKey(generateSecretKey());
    const listing = (d: string, at = NOW_S - 10, extra: string[][] = []) => signed(sk, 30402, [['d', d], ['title', `Pot ${d}`], ['price', '1000', 'SATS'], ...extra], '', at);
    const gone = listing('gone'), del = signed(sk, 5, [['a', `30402:${shop}:gone`], ['k', '30402']], '', NOW_S);
    const log: Filter[] = [];
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery([listing('a'), listing('a', NOW_S - 500), gone, listing('t', NOW_S, [['test', 'true']]), del], log) });
    const heard = vi.fn();
    c.arrived(heard);
    const r = await c.sellers([other, shop, shop]);
    expect(r.found.map((p) => p.d)).toEqual(['a']);
    expect(r.complete).toBe(true);
    expect(c.held()).toEqual([]);
    expect(c.cached(r.found[0]!.address)).toBeUndefined();
    expect(heard).not.toHaveBeenCalled();
    // One question, about each shop once; and its deletions, about the same shops.
    expect(log.filter((f) => f.kinds?.includes(30402))).toEqual([{ kinds: [30402], authors: [other, shop].sort(), limit: 300 }]);
    expect(log.filter((f) => f.kinds?.includes(5)).map((f) => f.authors)).toEqual([[other, shop].sort()]);
    // As many as were asked for, and none of them would show (a test listing): one that would may be behind it.
    expect((await c.sellers([shop], 1)).complete).toBe(false);
    // As many as were asked for, but the shop is found: nobody else was asked about, so nobody was crowded out.
    expect(await c.sellers([shop], 2)).toEqual({ found: [expect.objectContaining({ d: 'a' })], complete: true });
    expect(SHOPS_PER_QUESTION).toBe(150);
    expect((await c.sellers(Array.from({ length: 200 }, (_, i) => key(i + 1)))).found).toEqual([]);
    expect(log.at(-2)!.authors).toHaveLength(SHOPS_PER_QUESTION);
  });

  it('a contact list may be far bigger than any other event; nothing else may', () => {
    const tags = Array.from({ length: 4000 }, (_, i) => ['p', key(i + 1), 'wss://relay.example.com/', 'a friend']);
    expect(sizeOf({ kind: 3, content: '', tags })).toBeGreaterThan(MAX_EVENT_CHARS);
    expect(sizeOf({ kind: 3, content: '', tags })).toBeLessThan(Infinity);
    expect(sizeOf({ kind: 30402, content: '', tags })).toBe(Infinity);
    expect(sizeOf({ kind: 3, content: '', tags: Array.from({ length: 20_001 }, () => ['p']) })).toBe(Infinity);
  });

  it('a name or picture looked up before the follows epoch changed (a sign-out, in any window) isn’t kept, or asked for again', async () => {
    let answer!: () => void, epoch = 1;
    const saved: unknown[] = [], asked: string[][] = [];
    const faces = new Faces({
      ask: async (pubkeys, found) => { asked.push([...pubkeys]); await new Promise<void>((r) => { answer = r; }); found({ pubkey: pubkeys[0], name: 'Found', picture: '' } as never, 1); },
      store: { load: () => ({}), save: (f) => saved.push(f) },
      epoch: () => epoch,
    });
    vi.useFakeTimers();
    try {
      faces.want([key(3), key(4)]);
      await vi.advanceTimersByTimeAsync(50);
      epoch = 2;
      answer();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(faces.get(key(3)).status).toBe('loading');
      expect(saved.some((f) => Object.keys(f as object).length)).toBe(false);
      expect(asked).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('after the third review', () => {
  it('a list dated ahead goes once the clock is put right, even if no relay answers', async () => {
    const ahead = list([key(3)], NOW_S + 86_400 - 10);
    const t = make({ now: () => NOW + 86_400_000, events: [ahead], sells: [product(3)] });
    t.f.start(ME); await t.f.refresh();
    expect(t.f.follows).toEqual([key(3)]);
    t.later(-86_400_000);
    t.read.mockImplementation(async () => { throw new Error('down'); });
    await t.f.refresh();
    expect(t.f.follows).toEqual([]);
    expect(t.store.kept()).toBeNull();
    expect(t.changes.at(-1)).toBe(true);
  });

  it('which shops sell doesn’t depend on what was opened before: only on what this question was sent', async () => {
    const sk = generateSecretKey(), shop = getPublicKey(sk);
    const older = signed(sk, 30402, [['d', 'a'], ['title', 'Pot'], ['price', '1000', 'SATS']], '', NOW_S - 500);
    const hidden = signed(sk, 30402, [['d', 'a'], ['title', 'Pot'], ['price', '1000', 'SATS'], ['visibility', 'hidden']], '', NOW_S - 10);
    const events: NostrEvent[] = [older];
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery(events) });
    expect((await c.sellers([shop])).found).toHaveLength(1);
    // Its shop's page was opened, where a relay had the newer, hidden version.
    events.push(hidden); await c.byMerchant(shop); events.pop();
    expect((await c.sellers([shop])).found).toHaveLength(1);
    // Sent both, the newer one counts, whatever was opened.
    events.push(hidden);
    expect((await c.sellers([shop])).found).toHaveLength(0);
  });

  it('the shops getter gives the same list until something changes', async () => {
    const t = make({ events: [list([key(1), key(2)])], sells: [product(1)] });
    t.f.start(ME); await t.f.refresh();
    t.f.seen([product(2)]);
    const a = t.f.shops;
    expect(t.f.shops).toBe(a);
    t.f.seen([product(9)]); // not followed: nothing changes
    expect(t.f.shops).toBe(a);
  });
});


describe('signed out in any window: nothing under way asks any more, until the page reloads', () => {
  const sk = generateSecretKey(), shop = getPublicKey(sk);
  const CURATOR_SK = generateSecretKey(), CURATOR = getPublicKey(CURATOR_SK);

  it('signed out while the curator’s mute list is read: no deletion or listing question about the shops followed', async () => {
    for (const how of ['epoch', 'alive'] as const) {
      let epoch = 1, alive = true, release!: () => void;
      const log: Filter[] = [];
      const query: Query = async (_relays, f, options) => {
        log.push(f);
        if (f.kinds?.includes(10000)) await new Promise<void>((r) => { release = r; });
        options?.onDone?.([], [], true, true);
        return [];
      };
      const c = new Catalog({ relays: ['wss://r.invalid'], query, curatorPubkey: CURATOR, epoch: () => epoch });
      const asking = c.sellers([key(1), key(2)], 300, () => alive);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      if (how === 'epoch') epoch = 2; else alive = false;
      release();
      expect(await asking).toEqual({ found: [], complete: false });
      expect(log.filter((f) => f.kinds?.includes(5) || f.kinds?.includes(30402))).toEqual([]);
    }
  });

  it('a variation’s main listing isn’t looked up once what was read is forgotten', async () => {
    let epoch = 1;
    const log: Filter[] = [];
    const child = signed(sk, 30402, [['d', 'small'], ['title', 'Pot, small'], ['price', '1000', 'SATS'], ['type', 'variation'], ['a', `30402:${shop}:pot`]], '', NOW_S - 10);
    const answer = fakeQuery([child], log);
    // Signed out as the answer comes in.
    const query: Query = async (relays, f, options) => { const got = await answer(relays, f, options); if (f.kinds?.includes(30402) && f.authors) epoch = 2; return got; };
    const c = new Catalog({ relays: ['wss://r.invalid'], query, epoch: () => epoch });
    const list = await c.byShops([shop]);
    await list.later?.catch(() => {});
    expect(log.some((f) => f['#d']?.includes('pot'))).toBe(false);
    expect([...list]).toEqual([]);
  });

  it('the shipping survey that ends after a sign-out asks for no shop’s delivery options', async () => {
    vi.useFakeTimers();
    try {
      {
        let epoch = 1, survey!: (all: never[]) => void;
        const shippingOptions = vi.fn(async () => []);
        const place = new Place({ allShipping: () => new Promise((r) => { survey = r; }), shippingOptions, byShops: async () => listed([]) } as never, { load: () => null, save: () => {} }, 'GB', () => epoch);
        place.all([product(1, { shipping: [{ coord: `30406:${key(1)}:post`, extraCost: 0 }] })]);
        epoch = 2;
        survey([]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(shippingOptions).not.toHaveBeenCalled();
      }
    } finally { vi.useRealTimers(); }
  });

  it('a delivery lookup answered after a sign-out asks for no more', async () => {
    vi.useFakeTimers();
    try {
      let epoch = 1;
      const coords = Array.from({ length: 100 }, (_, i) => ({ coord: `30406:${key(1)}:p${i}`, extraCost: 0 }));
      const shippingOptions = vi.fn(async () => { epoch = 2; return []; });
      const place = new Place({ allShipping: async () => [], shippingOptions, byShops: async () => listed([]) } as never, { load: () => null, save: () => {} }, 'GB', () => epoch);
      place.want([product(1, { shipping: coords })]);
      await vi.advanceTimersByTimeAsync(60_000);
      // The first batch of 80 was asked for; the 20 after it never are.
      expect(shippingOptions).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('which follows sell: only the sweep’s own answers count', () => {
  it('a deletion learnt while browsing (a listing opened) makes no difference to who sells', async () => {
    const sk = generateSecretKey(), shop = getPublicKey(sk);
    const pot = signed(sk, 30402, [['d', 'pot'], ['title', 'Pot'], ['price', '1000', 'SATS']], '', NOW_S - 100);
    // Deleted by its address, without saying what kind it was: a question for deletions of listings (#k) doesn't find it.
    const del = signed(sk, 5, [['a', `30402:${shop}:pot`]], '', NOW_S - 10);
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery([pot, del]) });
    const before = await c.sellers([shop]);
    expect(before.found.map((p) => p.d)).toEqual(['pot']);
    await c.check(`30402:${shop}:pot`);
    expect(await c.sellers([shop])).toEqual(before);
  });

  it('a quiet shop crowded out by a busy one is found by asking again without the busy one', async () => {
    const busySk = generateSecretKey(), busy = getPublicKey(busySk), quietSk = generateSecretKey(), quiet = getPublicKey(quietSk);
    const many = Array.from({ length: 300 }, (_, i) => signed(busySk, 30402, [['d', `b${i}`], ['title', `Busy ${i}`], ['price', '1000', 'SATS']], '', NOW_S - i));
    const old = signed(quietSk, 30402, [['d', 'q'], ['title', 'Quiet pot'], ['price', '1000', 'SATS']], '', NOW_S - 10_000);
    const log: Filter[] = [];
    const c = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery([...many, old], log) });
    const r = await c.sellers([busy, quiet]);
    expect(new Set(r.found.map((p) => p.pubkey))).toEqual(new Set([busy, quiet]));
    expect(r.complete).toBe(true);
    expect(log.filter((f) => f.kinds?.includes(30402)).map((f) => f.authors)).toEqual([[busy, quiet].sort(), [quiet]]);
  });
});

describe('a slow look for sellers, and a newer list meanwhile', () => {
  it('a read paused in its seller lookup on [A], with [A, B] taken in meanwhile: the old lookup, ending, changes nothing', async () => {
    const A = key(1), B = key(2);
    const older = list([A], NOW_S - 200), newer = list([A, B], NOW_S - 100);
    let release!: () => void;
    const paused = new Promise<void>((r) => { release = r; });
    let first = true;
    const { f, store } = make({
      events: [older],
      sellers: async (keys) => {
        if (first) { first = false; await paused; return { found: [product(1)], complete: true }; }
        return { found: keys.includes(B) ? [product(2)] : [], complete: true };
      },
    });
    f.start(ME);
    await vi.waitFor(() => expect(first).toBe(false)); // the first read is in its seller lookup, about [A]
    // No record yet: taking [A, B] reads now, which waits for the one under way; so take it once there is one.
    release();
    await f.refresh();
    expect((store.kept() as FollowRecord).list.id).toBe(older.id);
    // Again, with a record: pause the next lookup, take [A, B] meanwhile, then let the old lookup end.
    let again!: () => void;
    const hold = new Promise<void>((r) => { again = r; });
    first = true;
    const { f: g, store: kept } = make({
      store: memory(store.kept()),
      events: [older],
      sellers: async (keys) => {
        if (first) { first = false; await hold; return { found: [product(1)], complete: true }; }
        return { found: keys.includes(B) ? [product(2)] : [], complete: true };
      },
    });
    g.start(ME);
    const reading = g.refresh(true);
    await vi.waitFor(() => expect(first).toBe(false));
    await g.take(ME, newer);
    expect((kept.kept() as FollowRecord).list.id).toBe(newer.id);
    again();
    await reading;
    expect((kept.kept() as FollowRecord).list.id).toBe(newer.id);
    expect(g.follows).toEqual([A, B]);
    expect(g.shops.map((s) => s.pubkey).sort()).toEqual([A, B].sort());
  });
});
