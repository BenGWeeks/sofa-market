/**
 * Shops' names and pictures for lists. They come from a different place than the listings (each
 * seller's Nostr profile), so they always arrive later. To keep "who is this?" short:
 *  - every name and picture is remembered on this TV and shown at once, then refreshed quietly;
 *  - all the shops on screen are asked for together, and each shows as soon as any relay answers;
 *  - until we know, a shop is "loading" (a soft placeholder), never "unnamed". Only after the
 *    lookup ends without a name does it get a short stand-in made from its public key;
 *  - a name that didn't come is asked for again, after longer and longer waits.
 */
import { npubEncode } from 'nostr-tools/nip19';
import type { MerchantProfile } from './model';
import { Bounded } from '../bounded';
import { safeUrl } from './parse';

export interface Face { status: 'loading' | 'known' | 'none'; name: string; picture: string }
interface Saved { name: string; picture: string; at: number; seen: number }

export interface FaceStore { load(): unknown; save(faces: Record<string, Saved>): void }
export const localFaceStore = (key = 'sofa-market:shop-faces'): FaceStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '{}'); } catch { return {}; } },
  save: (faces) => { try { localStorage.setItem(key, JSON.stringify(faces)); } catch { /* full: names just load again next time */ } },
});

/** Look shops up, calling `found` for each profile as it arrives. */
export type AskProfiles = (pubkeys: string[], found: (p: MerchantProfile, createdAt: number) => void) => Promise<void>;

export const MAX_FACES = 800;
/** Kept in memory: more than are stored, as names come and go while browsing. */
const MAX_LIVE = 3000;
/** How long to wait before asking again for a name that didn't come. Only the first few happen by themselves. */
export const RETRY_MS = [5_000, 30_000, 180_000, 900_000];
const BATCH = 150;
const GATHER_MS = 30;
const SAVE_MS = 1000;

/** "Shop npub1abcd…": something to tell two nameless shops apart by. */
export const standInName = (pubkey: string): string => `Shop ${npubEncode(pubkey).slice(0, 9)}…`;

/** "npub1abcde…uvwxyz": a piece of the seller's key, the same wherever it is shown. */
export const keyFragment = (pubkey: string): string => { const n = npubEncode(pubkey); return `${n.slice(0, 10)}…${n.slice(-6)}`; };

export class Faces {
  #known = new Bounded<string, Saved>(MAX_LIVE);
  /** Every shop asked about: how many times, when it may be asked again, and whether a lookup has ended. */
  #asked = new Bounded<string, { tries: number; next: number; ended: boolean }>(MAX_LIVE);
  #queue = new Set<string>();
  #gather: ReturnType<typeof setTimeout> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #saving: ReturnType<typeof setTimeout> | undefined;
  /** Bumped by `forget`; with when each shop was last forgotten, so an answer to an older lookup doesn't bring it back. */
  #forgets = 0;
  #forgotten = new Bounded<string, number>(MAX_LIVE);

  constructor(private readonly opts: { ask: AskProfiles; store?: FaceStore; onChange?: () => void; now?: () => number }) {
    const loaded = opts.store?.load();
    if (!loaded || typeof loaded !== 'object') return;
    for (const [pubkey, v] of Object.entries(loaded as Record<string, Partial<Saved> | null>)) {
      if (!/^[0-9a-f]{64}$/.test(pubkey) || typeof v?.name !== 'string') continue;
      this.#known.set(pubkey, { name: v.name.slice(0, 60), picture: safeUrl(v.picture), at: Number(v.at) || 0, seen: Number(v.seen) || 0 });
    }
  }

  get(pubkey: string): Face {
    const k = this.#known.get(pubkey);
    if (k?.name) return { status: 'known', name: k.name, picture: k.picture };
    const ended = !!this.#asked.get(pubkey)?.ended;
    return { status: ended ? 'none' : 'loading', name: ended ? standInName(pubkey) : '', picture: k?.picture ?? '' };
  }

  /** These shops are on screen. Each is looked up once per visit (more if it wasn't found), together with the others. */
  want(pubkeys: Iterable<string>): void {
    const now = this.#now();
    for (const p of pubkeys) {
      const a = this.#asked.get(p);
      if (a && a.next > now) continue;
      this.#asked.set(p, { tries: (a?.tries ?? 0) + 1, next: Infinity, ended: !!a?.ended });
      this.#queue.add(p);
    }
    if (this.#queue.size) this.#gather ??= setTimeout(() => void this.#flush(), GATHER_MS);
  }

  /** A profile somebody else fetched (a shop's own page) is just as good. */
  learn(p: Pick<MerchantProfile, 'pubkey' | 'name' | 'picture'>, createdAt = 0): void {
    const had = this.#known.get(p.pubkey);
    if (had && had.at > createdAt) return;
    this.#known.set(p.pubkey, { name: p.name, picture: p.picture, at: createdAt, seen: this.#now() });
    if (had?.name === p.name && had.picture === p.picture) return;
    this.opts.onChange?.();
    if (this.opts.store) this.#saving ??= setTimeout(() => this.#save(), SAVE_MS);
  }

  /** Forget these shops' names and pictures, here and on this TV (they were looked up for someone who has signed out). */
  forget(pubkeys: readonly string[]): void {
    if (!pubkeys.length) return;
    this.#forgets++;
    let had = false;
    for (const p of pubkeys) {
      had ||= !!this.#known.get(p);
      this.#known.delete(p);
      this.#asked.delete(p);
      this.#queue.delete(p);
      this.#forgotten.set(p, this.#forgets);
    }
    if (!had) return;
    this.opts.onChange?.();
    clearTimeout(this.#saving);
    if (this.opts.store) this.#save();
  }

  async #flush(): Promise<void> {
    this.#gather = undefined;
    const asked = this.#forgets, gone = (p: string) => (this.#forgotten.get(p) ?? 0) > asked;
    const all = [...this.#queue].sort();
    this.#queue.clear();
    const batches: string[][] = [];
    for (let i = 0; i < all.length; i += BATCH) batches.push(all.slice(i, i + BATCH));
    await Promise.all(batches.map(async (batch) => {
      const missed = new Set(batch);
      try {
        await this.opts.ask(batch, (p, at) => { missed.delete(p.pubkey); if (!gone(p.pubkey)) this.learn(p, at); });
      } catch { /* nobody answered: the same as not found, for now */ }
      for (const p of batch) {
        if (gone(p)) continue;
        const tries = this.#asked.get(p)?.tries ?? 1;
        this.#asked.set(p, { tries, ended: true, next: missed.has(p) ? this.#now() + RETRY_MS[Math.min(tries, RETRY_MS.length) - 1]! : Infinity });
      }
      this.opts.onChange?.();
    }));
    this.#planRetry();
  }

  #now(): number { return (this.opts.now ?? Date.now)(); }

  /** Ask again by itself for the missing, a few times; after that only when the shop is on screen again. */
  #planRetry(): void {
    clearTimeout(this.#retry);
    const due = this.#asked.entries().filter(([p, a]) => a.next !== Infinity && a.tries < RETRY_MS.length && !this.#known.get(p)?.name);
    if (!due.length) return;
    const at = Math.min(...due.map(([, a]) => a.next));
    this.#retry = setTimeout(() => { const now = this.#now(); this.want(due.filter(([, a]) => a.next <= now).map(([p]) => p)); this.#planRetry(); }, Math.max(50, at - this.#now() + 5));
  }

  #save(): void {
    this.#saving = undefined;
    const newest = this.#known.entries().sort((a, b) => b[1].seen - a[1].seen).slice(0, MAX_FACES);
    this.opts.store?.save(Object.fromEntries(newest));
  }
}
