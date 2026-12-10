/** Builds BOLT 11 invoices that decode properly, for a preimage we know. Unsigned: no wallet would pay one. */
import { createHash } from 'node:crypto';
import { bech32 } from '@scure/base';

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));

export interface InvoiceSpec {
  sats?: number | null;
  preimage?: string;
  /** Hash of this text goes in `h`; otherwise a plain description goes in `d`. */
  metadata?: string;
  at?: number;
  expiry?: number;
  network?: string;
  /** Leave these fields out, or put them in twice. */
  without?: ('p' | 's' | 'd')[];
  twice?: ('p' | 's')[];
}

export function makeInvoice({ sats = 1000, preimage = '11'.repeat(32), metadata, at = 1_765_000_000, expiry = 3600, network = 'bc', without = [], twice = [] }: InvoiceSpec = {}): string {
  const number = (n: number, words: number) => Array.from({ length: words }, (_, i) => Math.floor(n / 32 ** (words - 1 - i)) % 32);
  const field = (type: number, data: number[]) => [type, ...number(data.length, 2), ...data];
  const hash = (hex: string) => bech32.toWords(bytes(hex));
  const words = number(at, 7);
  const add = (name: 'p' | 's' | 'd', f: number[]) => { if (!without.includes(name)) words.push(...f); if ((twice as string[]).includes(name)) words.push(...f); };
  add('p', field(1, hash(sha256(bytes(preimage)))));
  add('s', field(16, hash('22'.repeat(32))));
  if (metadata === undefined) add('d', field(13, bech32.toWords(new TextEncoder().encode('An order'))));
  else words.push(...field(23, hash(sha256(metadata))));
  words.push(...field(6, number(expiry, 3)));
  return bech32.encode(`ln${network}${sats === null ? '' : `${sats * 10}n`}`, [...words, ...new Array<number>(104).fill(0)], false);
}
