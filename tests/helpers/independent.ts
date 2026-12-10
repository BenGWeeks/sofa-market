/**
 * A second opinion on what we send: NIP-44 v2, NIP-01 ids and BIP-340 signatures, read with
 * node:crypto and the formulas in the specs. Nothing here comes from the app or from nostr-tools,
 * so a mistake they share can't hide itself. (mailbox.test.ts holds it to the specs' own examples.)
 */
import { createDecipheriv, createECDH, createHash, createHmac, timingSafeEqual } from 'node:crypto';

const sha256 = (...parts: Uint8Array[]) => { const h = createHash('sha256'); parts.forEach((p) => h.update(p)); return h.digest(); };
const hmac = (key: Uint8Array, ...parts: Uint8Array[]) => { const h = createHmac('sha256', key); parts.forEach((p) => h.update(p)); return h.digest(); };

/** "shared_x" is the bare x coordinate, which is what createECDH gives. */
export function conversationKey(secret: Uint8Array, peer: string): Buffer {
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(secret);
  return hmac(Buffer.from('nip44-v2'), ecdh.computeSecret(Buffer.from(`02${peer}`, 'hex')));
}

export function open44(payload: string, key: Buffer): string {
  const data = Buffer.from(payload, 'base64');
  if (data[0] !== 2) throw new Error('not version 2');
  const nonce = data.subarray(1, 33), text = data.subarray(33, -32), mac = data.subarray(-32);
  const blocks: Buffer[] = [];
  for (let i = 1; blocks.length * 32 < 76; i++) blocks.push(hmac(key, ...(blocks.length ? [blocks.at(-1)!] : []), nonce, Buffer.from([i])));
  const keys = Buffer.concat(blocks);
  if (!timingSafeEqual(hmac(keys.subarray(44, 76), nonce, text), mac)) throw new Error('bad MAC');
  // OpenSSL's ChaCha20 takes the block counter (0) in front of the nonce.
  const padded = createDecipheriv('chacha20', keys.subarray(0, 32), Buffer.concat([Buffer.alloc(4), keys.subarray(32, 44)])).update(text);
  const length = padded.readUInt16BE(0);
  if (!length || length > padded.length - 2 || padded.subarray(2 + length).some((b) => b)) throw new Error('bad padding');
  return padded.subarray(2, 2 + length).toString('utf8');
}

const P = 2n ** 256n - 2n ** 32n - 977n, N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
type Point = [bigint, bigint] | null;
const G: Point = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const mod = (a: bigint, m = P) => ((a % m) + m) % m;
const pow = (b: bigint, e: bigint) => { let r = 1n; for (b = mod(b); e; e >>= 1n, b = mod(b * b)) if (e & 1n) r = mod(r * b); return r; };
function add(a: Point, b: Point): Point {
  if (!a || !b) return a ?? b;
  if (a[0] === b[0] && a[1] !== b[1]) return null;
  const slope = a[0] === b[0] ? mod(3n * a[0] * a[0] * pow(2n * a[1], P - 2n)) : mod((b[1] - a[1]) * pow(b[0] - a[0], P - 2n));
  const x = mod(slope * slope - a[0] - b[0]);
  return [x, mod(slope * (a[0] - x) - a[1])];
}
const times = (p: Point, n: bigint) => { let r: Point = null; for (; n; n >>= 1n, p = add(p, p)) if (n & 1n) r = add(r, p); return r; };
const num = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).toString('hex')}`);

/** BIP-340 "Verify(pk, m, sig)". */
export function schnorrOk(pubkey: string, message: Uint8Array, signature: string): boolean {
  const pk = Buffer.from(pubkey, 'hex'), sig = Buffer.from(signature, 'hex'), x = num(pk), r = num(sig.subarray(0, 32)), s = num(sig.subarray(32));
  const square = mod(x ** 3n + 7n), y = pow(square, (P + 1n) / 4n);
  if (sig.length !== 64 || x >= P || mod(y * y) !== square || r >= P || s >= N) return false;
  const tag = sha256(Buffer.from('BIP0340/challenge'));
  const e = mod(num(sha256(tag, tag, sig.subarray(0, 32), pk, message)), N);
  const point = add(times(G, s), times([x, y & 1n ? P - y : y], N - e));
  return !!point && !(point[1] & 1n) && point[0] === r;
}

interface Ev { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig?: string }
export const eventId = (e: Ev): string => sha256(Buffer.from(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]))).toString('hex');
const signedWell = (e: Ev): boolean => eventId(e) === e.id && schnorrOk(e.pubkey, Buffer.from(e.id, 'hex'), e.sig ?? '');

/** Open a gift wrap with the recipient's key, checking every layer as NIP-59 and NIP-17 say. */
export function openIndependently(wrap: Ev, secret: Uint8Array): { from: string; seal: Ev; rumor: Ev } {
  if (wrap.kind !== 1059 || !signedWell(wrap)) throw new Error('bad wrap');
  const seal = JSON.parse(open44(wrap.content, conversationKey(secret, wrap.pubkey))) as Ev;
  if (seal.kind !== 13 || seal.tags.length || !signedWell(seal)) throw new Error('bad seal');
  const rumor = JSON.parse(open44(seal.content, conversationKey(secret, seal.pubkey))) as Ev;
  if ('sig' in rumor || rumor.pubkey !== seal.pubkey || eventId(rumor) !== rumor.id) throw new Error('bad rumor');
  return { from: seal.pubkey, seal, rumor };
}
