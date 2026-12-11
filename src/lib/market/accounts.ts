/**
 * The accounts signed in on this TV (ordering off): up to MAX_PAIRED keys, each signed in with the
 * phone once. With ordering off, signing in only says who you are, so an account is just its public
 * key, kept as the one signed-in key always was (no secret, nothing of the phone's). Exactly one is
 * active: the one in `sofa-market:identity`, which stays the truth for every window. This list only
 * says who else may be switched to, when each was last used, and whether "Use who I follow on Nostr"
 * was on for them.
 */
import { isPublicKey } from '../nostr/keys';

export const PAIRED_KEY = 'sofa-market:paired';
/** Kept on this TV at most: a fifth needs one of them signed out first. */
export const MAX_PAIRED = 4;

/** `usedAt`: when it was last the active one (ms). `follows`: the follows switch, as it was left for it. */
export interface Paired { pubkey: string; usedAt: number; follows: boolean }

/** What is kept, read back strictly: real keys, once each, the most recently used first, at most MAX_PAIRED. */
export function cleanPaired(value: unknown): Paired[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), out: Paired[] = [];
  for (const v of value as unknown[]) {
    if (!v || typeof v !== 'object') continue;
    const { pubkey, usedAt, follows } = v as Record<string, unknown>;
    if (typeof pubkey !== 'string' || !isPublicKey(pubkey) || seen.has(pubkey)) continue;
    seen.add(pubkey);
    out.push({ pubkey, usedAt: typeof usedAt === 'number' && Number.isFinite(usedAt) ? usedAt : 0, follows: follows === true });
  }
  return byUse(out).slice(0, MAX_PAIRED);
}

const byUse = (list: Paired[]): Paired[] => [...list].sort((a, b) => b.usedAt - a.usedAt || (a.pubkey < b.pubkey ? -1 : 1));

export function loadPaired(): Paired[] {
  try { return cleanPaired(JSON.parse(localStorage.getItem(PAIRED_KEY) ?? '[]')); } catch { return []; }
}
/** False if storage wouldn't keep it. */
export function savePaired(list: readonly Paired[]): boolean {
  try {
    if (list.length) localStorage.setItem(PAIRED_KEY, JSON.stringify(byUse([...list])));
    else localStorage.removeItem(PAIRED_KEY);
    return true;
  } catch { return false; }
}

/** `pubkey` in the list (added if it isn't), as used now; its follows switch as given, if it is. */
export function withPaired(list: readonly Paired[], pubkey: string, now: number, follows?: boolean): Paired[] {
  const had = list.find((p) => p.pubkey === pubkey);
  return byUse([...list.filter((p) => p.pubkey !== pubkey), { pubkey, usedAt: now, follows: follows ?? had?.follows ?? true }]);
}
export const withoutPaired = (list: readonly Paired[], pubkey: string): Paired[] => list.filter((p) => p.pubkey !== pubkey);
/** The one to go on with once `leaving` has gone: the most recently used of the rest, or null. */
export const nextPaired = (list: readonly Paired[], leaving: string): Paired | null => byUse(withoutPaired(list, leaving))[0] ?? null;
