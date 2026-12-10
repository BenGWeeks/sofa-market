/**
 * Finding the phone after it scanned the pairing QR code (NIP-46 nostrconnect://), done here rather than by
 * nostr-tools' `fromURI`, so that one answer, and only the first, counts: the QR's secret is on screen, so
 * anybody who saw it can answer too, and a second answer must never replace the first while the listening
 * winds down. The caller then talks to the phone that answered, pinned to its key from the start.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { decrypt, getConversationKey } from 'nostr-tools/nip44';
import { getPublicKey, verifyEvent } from 'nostr-tools/pure';

/** NIP-46 requests and answers. */
export const NOSTR_CONNECT_KIND = 24133;

/** Just what discovery needs from a relay pool (nostr-tools' SimplePool has it). */
export interface ListeningPool {
  subscribe(relays: string[], filter: { kinds: number[]; '#p': string[]; limit: number }, params: { onevent(ev: NostrEvent): void; onclose?(reasons: string[]): void }): { close(): void };
}

/**
 * Resolves with the key of the first signer that answers with exactly `secret`, sealed to this client key
 * and correctly signed. From that moment nothing else counts (a synchronous one-shot flag, set before
 * anything else happens) and the listening is closed. Rejects when `signal` aborts or every relay closes.
 */
export function discoverSigner(clientSecret: Uint8Array, secret: string, relays: string[], signal: AbortSignal, pool: ListeningPool): Promise<string> {
  const me = getPublicKey(clientSecret);
  return new Promise((resolve, reject) => {
    let done = false;
    let sub: { close(): void } | undefined;
    const finish = (end: () => void): void => {
      if (done) return;
      done = true; // first, before anything else can run
      signal.removeEventListener('abort', stop);
      try { sub?.close(); } catch { /* closed anyway */ }
      end();
    };
    const stop = (): void => finish(() => reject(new Error('subscription closed before connection was established.')));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop);
    sub = pool.subscribe(relays, { kinds: [NOSTR_CONNECT_KIND], '#p': [me], limit: 0 }, {
      onevent: (ev) => {
        if (ev.kind !== NOSTR_CONNECT_KIND || !ev.tags.some((t) => t[0] === 'p' && t[1] === me)) return;
        // A plain copy, so a mark left by the pool's own check isn't trusted.
        if (!verifyEvent(JSON.parse(JSON.stringify(ev)) as NostrEvent)) return;
        let answer: unknown;
        try { answer = JSON.parse(decrypt(ev.content, getConversationKey(clientSecret, ev.pubkey))); } catch { return; }
        if (!answer || typeof answer !== 'object' || (answer as { result?: unknown }).result !== secret) return;
        const pubkey = ev.pubkey;
        finish(() => resolve(pubkey));
      },
      onclose: () => stop(),
    });
    if (done) { try { sub.close(); } catch { /* closed anyway */ } }
  });
}
