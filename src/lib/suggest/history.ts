/**
 * What was looked at on this TV, to suggest more like it. It is kept here and nowhere else: never
 * published, never sent anywhere, and separate from orders. Nothing about adult, drug, weapon or
 * health listings is ever written down, whichever part of the listing says what it is. With "Suggestions" off, nothing is written at all.
 */
import { categoryLabel, categoryOf, meansSomething } from '../market/curate';
import { sensitive, sensitiveText } from '../market/unfit';
import type { Product } from '../market/model';

export const MAX_LOOKS = 200, MAX_REFUSED = 200;
export const KEEP_MS = 90 * 86_400_000;
/** Going straight back out isn't interest. */
export const MIN_LOOK_MS = 3000;
const LONG_LOOK_MS = 12_000;
const ADDRESS = /^30402:[0-9a-f]{64}:[^\0]{0,200}$/, ID = /^[0-9a-f]{64}$/;
export const TEXT_MAX = 320;

/** One listing looked at. `how`: 1 a look, 2 a long one, 3 its phone code was opened. */
export interface Look { address: string; id: string; title: string; text: string; at: number; how: 1 | 2 | 3 }
/** "Not interested". The text is kept so that others just like it stay away too. */
export type Refused = Omit<Look, 'how'>;

/** A stranger's words, cut to a fixed length: data for the model, and nothing else. */
export function describe(p: Product): string {
  const kind = categoryOf(p), about = (p.summary || p.description).replace(/\s+/g, ' ').trim();
  return [p.title, kind === 'other' ? '' : categoryLabel(kind), p.tags.filter(meansSomething).slice(0, 8).join(', '), about]
    .filter(Boolean).join('. ').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, TEXT_MAX).trim();
}
export const learnable = (p: Product): boolean => !p.test && !p.contentWarning && !sensitive(p);

/**
 * `flush`: once what was written so far is safely kept, whether it now is. `kept`: on this TV, not just
 * for this session. `heard`: told how each newest write went (true: what is kept is what is here).
 */
export interface HistoryStore { load(): unknown; save(v: unknown): void; clear(): void; flush(): Promise<boolean>; kept?: boolean; heard?(tell: (ok: boolean) => void): void }
/** Kept for this session only. */
export const memoryHistory = (value: unknown = null): HistoryStore => ({ load: () => value, save: (v) => { value = v; }, clear: () => { value = null; }, flush: async () => true, kept: false });

const DB = 'sofa-market', STORE = 'kv', KEY = 'looked-at', LEGACY = 'sofa-market:looked-at';
/** Waited for at most this long: a stalled database is treated as none, for this run. */
export const OPEN_MS = 1500;
function openDb(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
/** Settles once the transaction has committed (or failed), not merely once the request is answered. */
function run<T>(db: IDBDatabase, mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    const t = db.transaction(STORE, mode), r = act(t.objectStore(STORE));
    t.oncomplete = () => ok(r.result);
    t.onerror = t.onabort = () => no(t.error ?? new Error('not kept'));
  });
}
const parse = (v: unknown): unknown => { try { return typeof v === 'string' ? JSON.parse(v) : null; } catch { return null; } };
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((ok, no) => {
    const timer = setTimeout(() => no(new Error('timed out')), ms);
    p.then((v) => { clearTimeout(timer); ok(v); }, (e: unknown) => { clearTimeout(timer); no(e); });
  });
}

/**
 * What was looked at, in IndexedDB: in localStorage it would share room with last time's shelf, the
 * filters, saved shops and shop names, so how much was looked at could decide which of those are kept.
 * If IndexedDB can't be had within `OPEN_MS`, it is kept for this session only. Nothing public waits
 * for any of this (see `AppState.remember`).
 */
export async function openHistory(ms = OPEN_MS): Promise<HistoryStore> {
  // Only development builds ever kept this in localStorage (none reached a TV): whatever is left there goes, unread.
  try { localStorage.removeItem(LEGACY); } catch { /* none */ }
  let db: IDBDatabase, value: unknown;
  try {
    db = await within(openDb(), ms);
    value = parse(await within(run(db, 'readonly', (s) => s.get(KEY)), ms));
  } catch { return memoryHistory(); }
  // One chain of writes, one at a time, each of the whole record as it is now (or its deletion), so the
  // newest always wins: nothing older is ever written after it. A failure is put right by writing what
  // is here now again, at the next change or flush, never by repeating an old write.
  let wanted = 0, tried = 0, ok = true, chain: Promise<void> | null = null, tell = (_: boolean) => {};
  async function drain(): Promise<void> {
    while (tried < wanted) {
      tried = wanted;
      const json = value === null ? null : JSON.stringify(value);
      try { await run(db, 'readwrite', (s): IDBRequest => (json === null ? s.delete(KEY) : s.put(json, KEY))); ok = true; } catch { ok = false; }
      if (tried === wanted) tell(ok);
    }
    chain = null;
  }
  const write = (): Promise<void> => { wanted++; return (chain ??= drain()); };
  return {
    load: () => value,
    save: (v) => { value = v; void write(); },
    clear: () => { value = null; void write(); },
    flush: async () => {
      if (chain) await chain;
      if (!ok) await write(); // once more, with what is here now
      return ok;
    },
    kept: true,
    heard: (t) => { tell = t; },
  };
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
function entry(v: unknown, now: number): Refused | null {
  const e = v as Record<string, unknown> | null;
  if (!e || typeof e !== 'object' || typeof e.address !== 'string' || !ADDRESS.test(e.address) || typeof e.id !== 'string' || !ID.test(e.id)) return null;
  if (typeof e.at !== 'number' || !(e.at <= now + 60_000) || now - e.at > KEEP_MS) return null;
  const title = str(e.title, 200), text = str(e.text, TEXT_MAX);
  // Judged again: the rules may have become stricter since it was written down.
  return title && text && !sensitiveText(`${title} , ${text}`) ? { address: e.address, id: e.id, title, text, at: e.at } : null;
}
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, 500) : []);

export class Looks {
  on = true;
  /** The latest first. */
  looks: Look[] = [];
  refused: Refused[] = [];
  constructor(private readonly store: HistoryStore, now = Date.now()) {
    const s = store.load() as { on?: unknown; looks?: unknown; refused?: unknown } | null;
    if (!s || typeof s !== 'object') return;
    this.on = s.on !== false;
    for (const v of list(s.looks)) { const e = entry(v, now), how = (v as { how?: unknown } | null)?.how; if (e) this.looks.push({ ...e, how: how === 3 ? 3 : how === 2 ? 2 : 1 }); }
    for (const v of list(s.refused)) { const e = entry(v, now); if (e) this.refused.push(e); }
    this.#trim(now);
  }
  #trim(now: number): void {
    const fresh = <T extends Refused>(l: T[], max: number) => l.filter((e) => now - e.at <= KEEP_MS).sort((a, b) => b.at - a.at).slice(0, max);
    this.looks = fresh(this.looks, MAX_LOOKS);
    this.refused = fresh(this.refused, MAX_REFUSED);
  }
  #save(now: number): void { this.#trim(now); this.store.save({ on: this.on, looks: this.looks, refused: this.refused }); }

  #note(p: Product, how: Look['how'], now: number): void {
    if (!this.on || !learnable(p)) return;
    const had = this.looks.find((l) => l.address === p.address);
    this.looks = [{ address: p.address, id: p.id, title: p.title.slice(0, 200), text: describe(p), at: now, how: had && had.how > how ? had.how : how }, ...this.looks.filter((l) => l !== had)];
    this.#save(now);
  }
  /** Its page was open for this long. */
  looked(p: Product, ms: number, now = Date.now()): void { if (ms >= MIN_LOOK_MS) this.#note(p, ms >= LONG_LOOK_MS ? 2 : 1, now); }
  /** They opened its phone code. */
  wanted(p: Product, now = Date.now()): void { this.#note(p, 3, now); }

  refuse(p: Product, now = Date.now()): void {
    if (!this.on || !learnable(p)) return;
    this.refused = [{ address: p.address, id: p.id, title: p.title.slice(0, 200), text: describe(p), at: now }, ...this.refused.filter((r) => r.address !== p.address)];
    this.#save(now);
  }
  unrefuse(address: string, now = Date.now()): void { this.refused = this.refused.filter((r) => r.address !== address); this.#save(now); }

  set(on: boolean, now = Date.now()): void { this.on = on; this.#save(now); }
  /** Once what was written so far is kept, whether it now is. */
  saved(): Promise<boolean> { return this.store.flush(); }
  /** Everything that was remembered is gone; only whether suggestions are on is kept. */
  /** True once that is kept, false if it couldn't be. */
  clear(now = Date.now()): Promise<boolean> { this.looks = []; this.refused = []; this.store.clear(); if (!this.on) this.#save(now); return this.store.flush(); }
}
