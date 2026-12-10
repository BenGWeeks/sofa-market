/**
 * Decides whether anything is signed and sent. Starts in DRY RUN, every time the app starts:
 * events are built and shown, but nothing is signed (so the phone is never prompted), nothing
 * is encrypted, and nothing reaches a relay. Going LIVE needs an explicit, confirmed action.
 *
 * Unless this is a build with ordering switched on (../ordering), it refuses to do anything at all.
 *
 * Hard rules, enforced here whatever the caller asks:
 *  - an event marked `personal`, or carrying name/address/email/phone tags, is NEVER published
 *    as a public event: it can only leave inside a gift wrap to its recipient;
 *  - gift wraps are sealed and signed by the phone (NIP-46); this app holds no user key.
 */
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { createRumor, giftWrap, type WrapDeps } from '../nostr/giftwrap';
import type { Publish } from '../nostr/relays';
import type { RemoteSigner } from '../nostr/signer';
import { ORDERING, OrderingOffError } from '../ordering';
import type { PlannedEvent } from './adapters/types';

export type Mode = 'dry-run' | 'live';

export interface SentEvent {
  label: string;
  audience: PlannedEvent['audience'];
  mode: Mode;
  /** What was (or in dry run, would be) sent; personal fields redacted for display. */
  preview: EventTemplate;
  /** The id of the published event (signed event, or the outer gift wrap). */
  id?: string;
  ok?: number;
  failed?: number;
  error?: string;
}

export const PERSONAL_TAGS = new Set(['name', 'address', 'email', 'phone']);
export const REDACTED = '‹encrypted for the shop›';

export class SafetyError extends Error {}

/** A copy safe to show on screen or log: delivery details replaced. */
export function redact(t: EventTemplate): EventTemplate {
  const tags = t.tags.map((tag) => (PERSONAL_TAGS.has(tag[0] ?? '') ? [tag[0]!, REDACTED] : [...tag]));
  let content = t.content;
  try {
    const json = JSON.parse(t.content) as Record<string, unknown>;
    if (json && typeof json === 'object' && ('shippingAddress' in json || 'note' in json || 'guestContact' in json)) {
      for (const k of ['shippingAddress', 'note', 'guestContact']) if (k in json) json[k] = REDACTED;
      content = JSON.stringify(json, null, 2);
    }
  } catch { /* not JSON */ }
  return { ...t, tags, content };
}

export function assertPublicSafe(p: PlannedEvent): void {
  if (p.audience !== 'public') return;
  if (p.personal || p.template.tags.some((t) => PERSONAL_TAGS.has(t[0] ?? ''))) {
    throw new SafetyError(`Refusing to publish "${p.label}" publicly: it carries delivery details.`);
  }
  if (/shippingAddress/.test(p.template.content)) throw new SafetyError(`Refusing to publish "${p.label}" publicly: it carries an address.`);
}

export interface SendContext {
  signer: RemoteSigner | null;
  buyer: string;
  publish: Publish;
  /** Relays for a public event, or for a gift wrap to `recipient`. */
  relaysFor(p: PlannedEvent): Promise<string[]> | string[];
  wrapDeps?: WrapDeps;
}

export class Dispatcher {
  mode: Mode = 'dry-run';

  constructor(private readonly ordering: boolean = ORDERING) {}

  /** Switch to LIVE. `confirmed` must come from the user answering a confirmation dialog. */
  goLive(confirmed: boolean): boolean {
    if (this.ordering && confirmed === true) this.mode = 'live';
    return this.mode === 'live';
  }

  goDryRun(): void {
    this.mode = 'dry-run';
  }

  /**
   * Send planned events in order. Stops at the first failure in live mode (e.g. don't publish
   * a public order if the encrypted delivery details could not be delivered).
   */
  async send(planned: PlannedEvent[], ctx: SendContext): Promise<SentEvent[]> {
    if (!this.ordering) throw new OrderingOffError();
    planned.forEach(assertPublicSafe);
    const out: SentEvent[] = [];
    for (const p of planned) {
      const base = { label: p.label, audience: p.audience, preview: redact(p.template) };
      if (this.mode !== 'live') {
        out.push({ ...base, mode: 'dry-run' });
        continue;
      }
      try {
        if (!ctx.signer) throw new Error('Sign in with your phone first.');
        let event: NostrEvent;
        if (p.audience === 'public') {
          event = await ctx.signer.signEvent(p.template);
        } else {
          if (!p.recipient || !/^[0-9a-f]{64}$/.test(p.recipient)) throw new SafetyError('A private event needs a recipient.');
          event = await giftWrap(createRumor(p.template, ctx.buyer), p.recipient, ctx.signer, ctx.wrapDeps);
        }
        const relays = await ctx.relaysFor(p);
        if (!relays.length) throw new Error('No relays to send to.');
        const { ok, failed } = await ctx.publish(relays, event);
        const sent: SentEvent = { ...base, mode: 'live', id: event.id, ok, failed };
        if (ok === 0) sent.error = 'No relay accepted it.';
        out.push(sent);
        if (ok === 0) break;
      } catch (e) {
        out.push({ ...base, mode: 'live', error: (e as Error).message || String(e) });
        break;
      }
    }
    return out;
  }
}

export const allSent = (results: SentEvent[], planned: number): boolean =>
  results.length === planned && results.every((r) => r.mode === 'live' && !r.error);
