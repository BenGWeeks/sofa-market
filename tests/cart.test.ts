import { describe, expect, it } from 'vitest';
import { Cart, MAX_QTY, type CartLine } from '../src/lib/market/cart';
import { OTHER_WINDOW } from '../src/lib/market/lock';
import { MERCHANT, sampleProduct } from './helpers/fakes';

const OTHER = 'b'.repeat(64);
/** This window has the lock. */
const HERE = { held: true };

describe('Cart', () => {
  it('groups lines per merchant', () => {
    const cart = new Cart();
    cart.add(sampleProduct());
    cart.add(sampleProduct({ address: `30402:${OTHER}:x`, pubkey: OTHER, d: 'x' }), 2);
    expect([...cart.byMerchant().keys()]).toHaveLength(2);
    expect(cart.count).toBe(3);
  });

  it('caps quantity at listed stock, and refuses out-of-stock items', () => {
    const cart = new Cart();
    expect(cart.add(sampleProduct({ stock: 2 }), 5)).toBe(2);
    expect(cart.add(sampleProduct({ address: 'x', stock: 0 }))).toBe(0);
    expect(cart.add(sampleProduct({ address: 'y', stock: 0, visibility: 'pre-order' }))).toBe(1);
    expect(cart.add(sampleProduct({ address: 'z', stock: null }), 500)).toBe(MAX_QTY);
  });

  it('"Buy now" puts one in, however often it is pressed', () => {
    const cart = new Cart();
    expect([cart.ensure(sampleProduct()), cart.ensure(sampleProduct())]).toEqual([1, 1]);
    cart.setQuantity(sampleProduct().address, 3);
    expect(cart.ensure(sampleProduct())).toBe(3);
  });

  it('never lets the quantity past the stock, even when it sells out in the cart', () => {
    const cart = new Cart();
    const p = sampleProduct({ stock: 2 });
    cart.add(p);
    cart.setQuantity(p.address, 50);
    expect(cart.count).toBe(2);
    expect(cart.add({ ...p, stock: 0 })).toBe(0);
    expect(cart.lines).toEqual([]);
  });

  it('removes a line when quantity hits zero, and clears one merchant only', () => {
    const cart = new Cart();
    const p = sampleProduct();
    cart.add(p);
    cart.add(sampleProduct({ address: `30402:${OTHER}:x`, pubkey: OTHER }));
    cart.setQuantity(p.address, 0);
    expect(cart.lines).toHaveLength(1);
    cart.clearOrdered(OTHER, cart.revision(OTHER));
    expect(cart.lines).toHaveLength(0);
  });

  it('is another version only after a real change, and only the version that was ordered is emptied', () => {
    const cart = new Cart(), p = sampleProduct({ stock: 5 }), rev = () => cart.revision(MERCHANT);
    cart.add(p);
    const first = rev();
    for (const nothing of [() => cart.ensure(p), () => cart.ensure(structuredClone(p)), () => cart.add(p, 0), () => cart.setQuantity(p.address, 1), () => cart.remove('something else')]) { nothing(); expect(rev()).toBe(first); }
    const seen = new Set([first]);
    for (const change of [() => cart.add(p), () => cart.setQuantity(p.address, 5), () => cart.ensure({ ...p, price: { ...p.price, amount: 1 } }), () => cart.ensure({ ...p, stock: 4 }), () => cart.add(sampleProduct({ address: `30402:${MERCHANT}:y` }))]) { change(); seen.add(rev()); }
    expect(seen.size).toBe(6);
    expect(new Set(cart.lines.map((l) => l.rev)).size).toBe(1);
    expect(cart.clearOrdered(MERCHANT, first)).toBe(false);
    expect(cart.lines).toHaveLength(2);
    expect(cart.clearOrdered(MERCHANT, rev())).toBe(true);
    expect(cart.lines).toEqual([]);
  });

  it('persists catalogue facts only, and drops corrupt stored lines', () => {
    let saved: CartLine[] = [];
    const store = { load: () => [{ junk: true }, null], save: (l: CartLine[]) => { saved = l; } };
    const cart = new Cart(store).open(HERE);
    expect(cart.lines).toEqual([]);
    cart.add(sampleProduct());
    expect(Object.keys(saved[0]!).sort()).toEqual(['address', 'format', 'image', 'merchant', 'price', 'quantity', 'rev', 'shipping', 'stock', 'title']);
  });

  it('is empty and takes nothing until this window has the lock, and stops if it loses it', () => {
    let saves = 0;
    const p = sampleProduct(), first = new Cart(); first.add(p);
    const cart = new Cart({ load: () => first.lines, save: () => { saves++; } }), lock = { held: false };
    const refuses = () => { for (const job of [() => cart.add(p), () => cart.ensure(p), () => cart.setQuantity(p.address, 2), () => cart.remove(p.address), () => cart.clearOrdered(MERCHANT, cart.revision(MERCHANT))]) expect(job).toThrow(OTHER_WINDOW); };
    expect(() => cart.open(lock)).toThrow(OTHER_WINDOW);
    expect(cart.count).toBe(0);
    refuses();
    lock.held = true;
    expect(cart.open(lock).count).toBe(1);
    lock.held = false;
    refuses();
    expect([cart.count, saves]).toEqual([1, 0]);
  });

  it('gives each shop’s cart a revision that is new after every change, and survives a reload', () => {
    let saved: CartLine[] = [];
    const store = { load: () => saved, save: (l: CartLine[]) => { saved = structuredClone(l); } };
    const cart = new Cart(store).open(HERE), p = sampleProduct(), q = sampleProduct({ address: 'q' }), other = sampleProduct({ address: 'x', pubkey: OTHER });
    expect(cart.revision(MERCHANT)).toBe('');
    const seen: string[] = [];
    const note = () => { const r = cart.revision(MERCHANT); expect(seen).not.toContain(r); seen.push(r); };
    cart.add(p); note();
    cart.add(q); note();
    expect(new Set(cart.forMerchant(MERCHANT).map((l) => l.rev)).size).toBe(1);
    cart.setQuantity(p.address, 2); note();
    cart.remove(q.address); note();
    cart.add(other);
    expect(cart.revision(MERCHANT)).toBe(seen.at(-1));
    expect(new Cart(store).open(HERE).revision(MERCHANT)).toBe(seen.at(-1));
    // Saved by an older version, without one: it gets one, and keeps it.
    saved = saved.map(({ rev: _, ...l }) => l as CartLine);
    const first = new Cart(store).open(HERE).revision(MERCHANT);
    expect(first).toBeTruthy();
    expect(new Cart(store).open(HERE).revision(MERCHANT)).toBe(first);
  });
});
