/**
 * Who is signed in, as their Nostr profile (kind 0) says: shown in the menu and on the Account
 * screen. Asked for only for the signed-in key, from the relays already read, at most once a
 * session; kept on this TV per key, so it shows at once next time. Everything in it is the
 * profile owner's own say-so, so it is cleaned like any listing: short plain text, and a picture
 * only from a public https address (the same rules as every other picture).
 */
import { npubEncode } from 'nostr-tools/nip19';
import type { NostrEvent } from 'nostr-tools/core';
import { KIND } from './model';
import { clean, cleanBlock, safeUrl } from './parse';

export interface Account { displayName: string; name: string; picture: string; nip05: string; about: string; /** The profile's created_at. */ at: number }

export function parseAccount(ev: NostrEvent): Account | null {
  if (ev.kind !== KIND.PROFILE || ev.content.length > 64_000) return null;
  let meta: unknown;
  try { meta = JSON.parse(ev.content); } catch { return null; }
  if (!meta || typeof meta !== 'object') return null;
  const m = meta as Record<string, unknown>, nip05 = clean(m.nip05, 120);
  return {
    displayName: clean(m.display_name, 60) || clean(m.displayName, 60),
    name: clean(m.name, 60),
    picture: safeUrl(m.picture),
    nip05: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(nip05) ? nip05.replace(/^_@/, '') : '',
    about: cleanBlock(m.about, 600),
    at: ev.created_at,
  };
}

/** npub1abcd…wxyz: enough to recognise, short enough for the menu. */
export const shortNpub = (pubkey: string): string => { const n = npubEncode(pubkey); return `${n.slice(0, 10)}…${n.slice(-6)}`; };
/** Their display name, else their name, else their key, shortened. */
export const accountName = (pubkey: string, a: Account | null | undefined): string => a?.displayName || a?.name || shortNpub(pubkey);

/** At most this many keys' profiles are kept: someone who signs in and out with several. */
export const MAX_ACCOUNTS = 4;
const KEY = 'sofa-market:accounts';

/**
 * Kept for a key whose profile was looked for and not found, so it isn't looked for again and again.
 * Its own shape, not an empty profile: a real profile can be dated at any time, even 0.
 */
export interface NoProfile { miss: true }
export const NO_PROFILE: NoProfile = Object.freeze({ miss: true });
export type Kept = Account | NoProfile;
export const isProfile = (k: unknown): k is Account => typeof k === 'object' && k !== null && !('miss' in k);

/** `keys`: whose profiles are kept now (a lookup that found none is kept too, as NO_PROFILE). */
export interface AccountStore { load(pubkey: string): Kept | null; save(pubkey: string, a: Kept): void; keys(): string[] }
export const localAccountStore = (): AccountStore => {
  const all = (): Record<string, Partial<Account> & { miss?: unknown; seen?: number }> => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown; return v && typeof v === 'object' ? v as Record<string, Account> : {}; } catch { return {}; } };
  return {
    keys: () => Object.keys(all()),
    load: (pubkey) => {
      const a = all()[pubkey];
      if (!a || typeof a !== 'object') return null;
      if (a.miss === true) return NO_PROFILE;
      // Read back through the same rules: what is kept here is never trusted more than what came.
      const p: Account = { displayName: clean(a.displayName, 60), name: clean(a.name, 60), picture: safeUrl(a.picture), nip05: clean(a.nip05, 120), about: cleanBlock(a.about, 600), at: Number(a.at) || 0 };
      // An earlier test build kept "no profile" as an empty one dated 0: that is a miss too.
      return !p.at && !p.displayName && !p.name && !p.picture && !p.nip05 && !p.about ? NO_PROFILE : p;
    },
    save: (pubkey, a) => {
      const kept = Object.entries({ ...all(), [pubkey]: { ...a, seen: Date.now() } }).sort(([, x], [, y]) => (y.seen ?? 0) - (x.seen ?? 0)).slice(0, MAX_ACCOUNTS);
      try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept))); } catch { /* full: shown for this session only */ }
    },
  };
};
