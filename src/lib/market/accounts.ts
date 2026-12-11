/**
 * The accounts signed in on this TV (ordering off): up to MAX_PAIRED keys, each signed in with the
 * phone once. Exactly one is active: the one in `sofa-market:identity`, which stays the truth for
 * every window. This list says who else may be switched to, when each was last used, whether "Use
 * who I follow on Nostr" was on for them, and, for Follow (FOLLOWING), how to reach their phone.
 *
 * That last is the pairing's session: this TV's own throwaway client key for that pairing, and the
 * phone signer's public key and relays (as Sofa Live keeps it). Never the person's secret, and never
 * the pairing's one-time secret. Nothing is signed with it but a follow list, and only after Follow is
 * confirmed on the TV and approved on the phone (see ../follow/change.ts). An account signed in
 * before this build has none: Follow asks for the phone to be paired again. Signing out of an
 * account forgets its session with it.
 */
import { isPublicKey } from '../nostr/keys';

/** Who is signed in now (ordering off): one key, in every window. */
export const IDENTITY_KEY = 'sofa-market:identity';

export const PAIRED_KEY = 'sofa-market:paired';
/** Kept on this TV at most: a fifth needs one of them signed out first. */
export const MAX_PAIRED = 4;

/** How this TV reaches one pairing's phone (no secret of the person's in here). */
export interface PhoneSession {
  /** This pairing's own throwaway key (hex): it only identifies the TV to the phone. */
  clientSecret: string;
  /** The phone signer: its key, and the relays they talk over. */
  bunker: { pubkey: string; relays: string[] };
}

/**
 * `usedAt`: when it was last the active one (ms). `follows`: the follows switch, as it was left for it.
 * With a session (paired by this build or later): `pairedAt` (ms, tells one pairing from the next),
 * `session`, and `silent`: a signature asked of this phone went unanswered ("Phone not answering",
 * cleared by the next one it signs, or by pairing again).
 */
export interface Paired { pubkey: string; usedAt: number; follows: boolean; pairedAt?: number; session?: PhoneSession; silent?: boolean }

const HEX64 = /^[0-9a-f]{64}$/;
/** A session as stored, read back strictly; null if it isn't one. */
export function cleanSession(v: unknown): PhoneSession | null {
  const s = v as PhoneSession | null;
  if (!s || typeof s !== 'object' || typeof s.clientSecret !== 'string' || !HEX64.test(s.clientSecret)) return null;
  const b = s.bunker;
  if (!b || typeof b !== 'object' || !isPublicKey(b.pubkey) || !Array.isArray(b.relays)) return null;
  // wss:// only, no credentials, each once, at most 8 (as relays are read anywhere here). (Not ../nostr/relays: that loads the relay pool.)
  const relays: string[] = [];
  for (const r of b.relays) {
    if (typeof r !== 'string' || relays.length >= 8) continue;
    try { const u = new URL(r); if (u.protocol === 'wss:' && u.hostname && !u.username && !u.password && !relays.includes(r)) relays.push(r); } catch { /* not a URL */ }
  }
  return relays.length ? { clientSecret: s.clientSecret, bunker: { pubkey: b.pubkey, relays } } : null;
}

/** What is kept, read back strictly: real keys, once each, the most recently used first, at most MAX_PAIRED. */
export function cleanPaired(value: unknown): Paired[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), out: Paired[] = [];
  for (const v of value as unknown[]) {
    if (!v || typeof v !== 'object') continue;
    const { pubkey, usedAt, follows, pairedAt, session, silent } = v as Record<string, unknown>;
    if (typeof pubkey !== 'string' || !isPublicKey(pubkey) || seen.has(pubkey)) continue;
    seen.add(pubkey);
    const phone = cleanSession(session);
    out.push({
      pubkey, usedAt: typeof usedAt === 'number' && Number.isFinite(usedAt) ? usedAt : 0, follows: follows === true,
      ...(phone ? { pairedAt: typeof pairedAt === 'number' && Number.isSafeInteger(pairedAt) && pairedAt > 0 ? pairedAt : 0, session: phone, silent: silent === true } : {}),
    });
  }
  return byUse(out).slice(0, MAX_PAIRED);
}

const byUse = (list: Paired[]): Paired[] => [...list].sort((a, b) => b.usedAt - a.usedAt || (a.pubkey < b.pubkey ? -1 : 1));

export function loadPaired(storage: Pick<Storage, 'getItem'> = localStorage): Paired[] {
  try { return cleanPaired(JSON.parse(storage.getItem(PAIRED_KEY) ?? '[]')); } catch { return []; }
}
/** False if storage wouldn't keep it. */
export function savePaired(list: readonly Paired[]): boolean {
  try {
    if (list.length) localStorage.setItem(PAIRED_KEY, JSON.stringify(byUse([...list])));
    else localStorage.removeItem(PAIRED_KEY);
    return true;
  } catch { return false; }
}

/** `pubkey` in the list (added if it isn't), as used now; its follows switch as given, if it is. Its session (if any) stays. */
export function withPaired(list: readonly Paired[], pubkey: string, now: number, follows?: boolean): Paired[] {
  const had = list.find((p) => p.pubkey === pubkey);
  return byUse([...list.filter((p) => p.pubkey !== pubkey), { ...had, pubkey, usedAt: now, follows: follows ?? had?.follows ?? true }]);
}
/** `pubkey` paired (again) just now, through `session`: in place of any session before (and its "Phone not answering"). It must be listed. */
export function withSession(list: readonly Paired[], pubkey: string, session: PhoneSession, pairedAt: number): Paired[] {
  return list.map((p) => (p.pubkey === pubkey ? { ...p, pairedAt, session: { clientSecret: session.clientSecret, bunker: { pubkey: session.bunker.pubkey, relays: [...session.bunker.relays] } }, silent: false } : p));
}

/** The account Follow acts for: the active one, as storage says now, with its pairing's session (null: none, as for one signed in before this build). */
export interface FollowAccount { pubkey: string; pairedAt: number; session: PhoneSession | null }

/** Who is signed in now, as this TV's storage says, and through which pairing; null if nobody (or storage can't be read). */
export function loadAccount(storage: Pick<Storage, 'getItem'> = localStorage): FollowAccount | null {
  let who: string | null;
  try { who = storage.getItem(IDENTITY_KEY); } catch { return null; }
  if (!isPublicKey(who)) return null;
  const p = loadPaired(storage).find((x) => x.pubkey === who);
  return { pubkey: who, pairedAt: p?.pairedAt ?? 0, session: p?.session ?? null };
}
export const withoutPaired = (list: readonly Paired[], pubkey: string): Paired[] => list.filter((p) => p.pubkey !== pubkey);
/** The one to go on with once `leaving` has gone: the most recently used of the rest, or null. */
export const nextPaired = (list: readonly Paired[], leaving: string): Paired | null => byUse(withoutPaired(list, leaving))[0] ?? null;
