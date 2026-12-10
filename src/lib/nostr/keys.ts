/**
 * Is this a Nostr public key: 64 lower-case hex characters that name a point on secp256k1, as
 * BIP-340's lift_x says (x below the field size, and x³ + 7 a square)? A signer that sends anything
 * else is not believed.
 */
const P = 2n ** 256n - 2n ** 32n - 977n;

function power(base: bigint, exp: bigint): bigint {
  let result = 1n;
  base %= P;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % P;
    base = (base * base) % P;
    exp >>= 1n;
  }
  return result;
}

export function isPublicKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) return false;
  const x = BigInt(`0x${value}`);
  if (x === 0n || x >= P) return false;
  const c = (power(x, 3n) + 7n) % P;
  const y = power(c, (P + 1n) / 4n);
  return (y * y) % P === c;
}
