/** Builds properly signed BOLT 11 invoices for a preimage we know, from a made-up node. */
import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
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
  /** The node's key: 32 bytes, hex. */
  node?: string;
  /** Name a node in the `n` field, whoever signs. */
  names?: string;
  /** At least this many characters of fields nobody knows. */
  filler?: number;
}

export const DEFAULT_PREIMAGE = '11'.repeat(32);
export const NODE_KEY = '44'.repeat(32);
export const nodeId = (key = NODE_KEY): string => Buffer.from(secp256k1.getPublicKey(bytes(key), true)).toString('hex');

export function makeInvoice({ sats = 1000, preimage = DEFAULT_PREIMAGE, metadata, at = 1_765_000_000, expiry = 3600, network = 'bc', without = [], twice = [], node = NODE_KEY, names, filler = 0 }: InvoiceSpec = {}): string {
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
  if (names) words.push(...field(19, bech32.toWords(bytes(names))));
  for (let left = filler; left > 0; left -= 100) words.push(...field(31, Array.from({ length: 100 }, () => 0)));
  const prefix = `ln${network}${sats === null ? '' : `${sats * 10}n`}`;
  const bits = words.map((w) => w.toString(2).padStart(5, '0')).join('');
  const data = (bits.match(/.{1,8}/g) ?? []).map((b) => parseInt(b.padEnd(8, '0'), 2));
  const digest = Buffer.from(sha256(Uint8Array.from([...Buffer.from(prefix), ...data])), 'hex');
  const [recovery, ...signature] = secp256k1.sign(digest, bytes(node), { prehash: false, format: 'recovered' });
  return bech32.encode(prefix, [...words, ...bech32.toWords(Uint8Array.from([...signature, recovery!]))], false);
}
