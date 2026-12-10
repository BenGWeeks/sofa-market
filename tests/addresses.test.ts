import { describe, expect, it, vi } from 'vitest';
import { AddressBook, KEY_PREFIX, addressSummary, looksLikeNip44, unlockForCheckout, type AddressStore, type SavedAddress } from '../src/lib/market/addresses';
import { Cart } from '../src/lib/market/cart';
import { placeOrder, type CheckoutDeps } from '../src/lib/market/checkout';
import { Dispatcher, SafetyError } from '../src/lib/market/dispatch';
import { OrderHistory } from '../src/lib/market/history';
import { buildDraft, emptyDelivery } from '../src/lib/market/order';
import { MERCHANT, delivery, fakeSigner, sampleProduct, ship } from './helpers/fakes';

/** An in-memory store that keeps every value ever written, so nothing can slip past the check. */
function memoryStore() {
  const map = new Map<string, string>();
  const writes: string[] = [];
  const store: AddressStore = {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => { writes.push(`${k}=${v}`); map.set(k, v); },
    remove: (k) => { map.delete(k); },
  };
  return { store, map, writes, dump: () => JSON.stringify([...map]) + writes.join('\n') };
}

const home: SavedAddress = { nickname: 'Home sweet home', delivery: { ...delivery } };
const work: SavedAddress = { nickname: 'Office', delivery: { ...emptyDelivery(), name: 'Work Person', street: '9 Office Lane', city: 'Worktown', postcode: 'WK9 9OF', country: 'DE', phone: '+44 7000 000000' } };
const PLAINTEXT = ['Test Buyer', 'Test Street', 'Testville', 'TE1 1ST', 'buyer@example.com', 'Home sweet home', 'Office', 'Work Person', 'Office Lane', 'Worktown', 'WK9 9OF', '7000 000000'];

describe('saved addresses (locked to the Nostr key, on this TV)', () => {
  it('round-trips through the phone: encrypted to the user\'s own key, decrypted by it', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    const id = await book.save(me.pubkey, me, home);
    expect(me.calls).toEqual(['nip44Encrypt']);
    const back = await book.unlock(me.pubkey, me, id);
    expect(me.calls).toEqual(['nip44Encrypt', 'nip44Decrypt']);
    expect(back.nickname).toBe('Home sweet home');
    expect(back.delivery).toMatchObject({ name: 'Test Buyer', street: '1 Test Street', city: 'Testville', postcode: 'TE1 1ST', country: 'GB', email: 'buyer@example.com' });
  });

  it('encrypts to the user\'s own pubkey (not to the shop or anyone else)', async () => {
    const me = fakeSigner();
    const enc = vi.spyOn(me, 'nip44Encrypt');
    await new AddressBook(memoryStore().store).save(me.pubkey, me, home);
    expect(enc).toHaveBeenCalledWith(me.pubkey, expect.any(String));
  });

  it('stores ciphertext only: no name, street, postcode, email or nickname anywhere in storage', async () => {
    const me = fakeSigner();
    const mem = memoryStore();
    const book = new AddressBook(mem.store);
    await book.save(me.pubkey, me, home);
    await book.save(me.pubkey, me, work);
    const dump = mem.dump();
    for (const s of PLAINTEXT) expect(dump).not.toContain(s);
    // Exactly one key, for this pubkey, holding {v, entries:[{id, ct}]} and nothing else.
    expect([...mem.map.keys()]).toEqual([`${KEY_PREFIX}${me.pubkey}`]);
    const stored = JSON.parse(mem.map.get(`${KEY_PREFIX}${me.pubkey}`)!) as { v: number; entries: Record<string, string>[] };
    expect(Object.keys(stored).sort()).toEqual(['entries', 'v']);
    expect(stored.entries).toHaveLength(2);
    for (const e of stored.entries) {
      expect(Object.keys(e).sort()).toEqual(['ct', 'id']);
      expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(looksLikeNip44(e.ct)).toBe(true);
    }
  });

  it('shows neutral placeholders until unlocked', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    await book.save(me.pubkey, me, home);
    await book.save(me.pubkey, me, work);
    expect(book.list(me.pubkey).map((e) => e.label)).toEqual(['Saved address 1', 'Saved address 2']);
  });

  it('refuses to store anything a signer returns that is not a NIP-44 payload (e.g. plaintext)', async () => {
    const me = fakeSigner();
    me.nip44Encrypt = async (_peer, pt) => pt;
    const mem = memoryStore();
    const book = new AddressBook(mem.store);
    await expect(book.save(me.pubkey, me, home)).rejects.toThrow(/did not return encrypted data/);
    expect(mem.writes).toEqual([]);
  });

  it('a different pubkey sees no addresses, and its phone cannot open them', async () => {
    const me = fakeSigner();
    const other = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    const id = await book.save(me.pubkey, me, home);
    expect(book.list(other.pubkey)).toEqual([]);
    expect(book.count(other.pubkey)).toBe(0);
    expect(book.list('not-a-pubkey')).toEqual([]);
    await expect(book.unlock(other.pubkey, other, id)).rejects.toThrow(/no longer on this TV/);
    // Even pointed at my entry, the other key's signer cannot decrypt it.
    await expect(book.unlock(me.pubkey, other, id)).rejects.toThrow(/did not unlock/);
  });

  it('deletes one, then all (only for this key)', async () => {
    const me = fakeSigner();
    const other = fakeSigner();
    const mem = memoryStore();
    const book = new AddressBook(mem.store);
    const a = await book.save(me.pubkey, me, home);
    await book.save(me.pubkey, me, work);
    await book.save(other.pubkey, other, home);
    book.remove(me.pubkey, a);
    expect(book.count(me.pubkey)).toBe(1);
    expect((await book.unlockAll(me.pubkey, me)).unlocked.map((u) => u.nickname)).toEqual(['Office']);
    book.clear(me.pubkey);
    expect(book.count(me.pubkey)).toBe(0);
    expect(mem.map.has(`${KEY_PREFIX}${me.pubkey}`)).toBe(false);
    expect(book.count(other.pubkey)).toBe(1);
  });

  it('ignores corrupt or tampered storage', () => {
    const mem = memoryStore();
    const pk = fakeSigner().pubkey;
    mem.map.set(`${KEY_PREFIX}${pk}`, JSON.stringify({ v: 1, entries: [{ id: 'x', ct: 'Test Buyer, 1 Test Street' }, null, 5] }));
    expect(new AddressBook(mem.store).list(pk)).toEqual([]);
    mem.map.set(`${KEY_PREFIX}${pk}`, '{not json');
    expect(new AddressBook(mem.store).list(pk)).toEqual([]);
  });
});

describe('checkout with a saved address', () => {
  const cartLines = () => { const c = new Cart(); c.add(sampleProduct()); return c.lines; };

  it('one saved address: the phone unlocks it and it fills a valid, still-editable checkout form', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    await book.save(me.pubkey, me, home);
    const r = await unlockForCheckout(book, me.pubkey, me);
    expect(r.kind).toBe('filled');
    if (r.kind !== 'filled') return;
    expect(r.nickname).toBe('Home sweet home');
    const form = r.delivery;
    form.street = '2 Test Street'; // the buyer edits the prefilled form
    expect((await book.unlock(me.pubkey, me, book.list(me.pubkey)[0]!.id)).delivery.street).toBe('1 Test Street');
    const d = buildDraft({ orderId: 'o1', merchant: MERCHANT, buyer: me.pubkey, lines: cartLines(), shippingOption: ship, rates: {}, delivery: form, now: 1 });
    expect(d.delivery).toMatchObject({ name: 'Test Buyer', street: '2 Test Street', country: 'GB' });
  });

  it('several saved addresses: unlocked once, then offered as a choice by nickname', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    await book.save(me.pubkey, me, home);
    await book.save(me.pubkey, me, work);
    const r = await unlockForCheckout(book, me.pubkey, me);
    expect(r.kind).toBe('choose');
    if (r.kind !== 'choose') return;
    expect(r.options.map((o) => o.nickname)).toEqual(['Home sweet home', 'Office']);
    expect(addressSummary(r.options[1]!)).toBe('Work Person, 9 Office Lane, Worktown, WK9 9OF, DE');
  });

  it('the phone declines: no crash, a plain message, and the buyer types the address as before', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    await book.save(me.pubkey, me, home);
    await book.save(me.pubkey, me, work);
    const decrypt = vi.fn(async () => { throw new Error('user rejected'); });
    me.nip44Decrypt = decrypt;
    const r = await unlockForCheckout(book, me.pubkey, me);
    expect(r).toEqual({ kind: 'failed', message: 'Your phone did not unlock the address. You can type the address instead.' });
    expect(decrypt).toHaveBeenCalledTimes(1); // not asked again for the second address
    expect(book.count(me.pubkey)).toBe(2); // nothing lost
  });

  it('the phone never answers: times out and degrades to typing', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store, 20);
    await book.save(me.pubkey, me, home);
    me.nip44Decrypt = () => new Promise(() => {});
    const r = await unlockForCheckout(book, me.pubkey, me);
    expect(r.kind).toBe('failed');
  });

  it('not signed in: offers nothing to unlock', async () => {
    expect((await unlockForCheckout(new AddressBook(memoryStore().store), '', null)).kind).toBe('failed');
  });

  it('the order history still refuses any record carrying an address, and stores none from a saved-address order', async () => {
    const me = fakeSigner();
    const book = new AddressBook(memoryStore().store);
    await book.save(me.pubkey, me, home);
    const r = await unlockForCheckout(book, me.pubkey, me);
    if (r.kind !== 'filled') throw new Error('expected a filled form');
    const history = new OrderHistory();
    const draft = buildDraft({ orderId: 'o2', merchant: MERCHANT, buyer: me.pubkey, lines: cartLines(), shippingOption: ship, rates: {}, delivery: r.delivery, now: 1 });
    const deps: CheckoutDeps = {
      dispatcher: new Dispatcher(true), ctx: { signer: me, buyer: me.pubkey, publish: vi.fn(), relaysFor: () => [] }, history,
      freshLud16: async () => '', requestInvoice: vi.fn(), checkSettled: vi.fn(),
    };
    const placed = await placeOrder(draft, deps); // DRY RUN, as always at start
    expect(placed.mode).toBe('dry-run');
    expect(deps.ctx.publish).not.toHaveBeenCalled();
    const stored = JSON.stringify(history.records);
    for (const s of PLAINTEXT) expect(stored).not.toContain(s);
    expect(() => history.add({ ...history.records[0]!, address: r.delivery } as never)).toThrow(/must not store address/);
    expect(() => history.add({ ...history.records[0]!, delivery: r.delivery } as never)).toThrow(/must not store delivery/);
    // And the Dispatcher still refuses public events carrying personal tags.
    await expect(new Dispatcher(true).send([{ label: 'x', audience: 'public', personal: false, template: { kind: 16, tags: [['address', r.delivery.street]], content: '', created_at: 1 } }], deps.ctx)).rejects.toThrow(SafetyError);
  });
});
