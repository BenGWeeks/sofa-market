/** The gate everything leaves through, in a build that can order. */
import { describe, expect, it, vi } from 'vitest';
import { decrypt, getConversationKey } from 'nostr-tools/nip44';
import type { EventTemplate } from 'nostr-tools/core';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { Dispatcher, SafetyError } from '../src/lib/market/dispatch';
import { createRumor, giftWrap, unwrap } from '../src/lib/nostr/giftwrap';
import type { Mailbox } from '../src/lib/nostr/mailbox';
import { MERCHANT, MERCHANT_SK, fakeSigner, signed } from './helpers/fakes';

const buyerSk = generateSecretKey(), buyer = fakeSigner(buyerSk);
const order = { kind: 16, created_at: 5, content: 'hi', tags: [['p', MERCHANT], ['type', '1'], ['address', '1 Test Street']] };
const parties = { buyer: buyer.pubkey, shop: MERCHANT };
const to = { recipient: MERCHANT, buyer: buyer.pubkey, relays: ['wss://r.example'] };
const mailbox = () => ({ ask: vi.fn(), ownInbox: vi.fn(), put: vi.fn(async () => ({ accepted: ['wss://r.example'], refused: [] })) }) satisfies Mailbox;
const live = () => { const d = new Dispatcher(true); d.goLive(true); return d; };

describe('Dispatcher', () => {
  it('starts in dry run, and only goes live on an explicit true', () => {
    const d = new Dispatcher(true);
    expect(d.mode).toBe('dry-run');
    expect(d.goLive(false)).toBe(false);
    expect(d.goLive('yes' as unknown as boolean)).toBe(false);
    expect(d.goLive(true)).toBe(true);
    d.goDryRun();
    expect(d.mode).toBe('dry-run');
  });

  it('a practice order is never wrapped or delivered, even in live mode', async () => {
    const signer = fakeSigner(), box = mailbox();
    await expect(live().wrap(order, parties, signer, 'dry-run')).rejects.toThrow(/practice order/);
    const { shop } = await live().wrap(order, parties, buyer, 'live');
    await expect(live().deliver(shop, to, box, 'dry-run')).rejects.toThrow(SafetyError);
    expect(signer.calls).toEqual([]);
    expect(box.put).not.toHaveBeenCalled();
  });

  it('wraps an order once for the shop and once for the buyer, each readable by that one only', async () => {
    const { shop, me } = await live().wrap(order, parties, buyer, 'live');
    expect([shop.kind, me.kind]).toEqual([1059, 1059]);
    expect([shop.tags, me.tags]).toEqual([[['p', MERCHANT]], [['p', buyer.pubkey]]]);
    expect(shop.pubkey).not.toBe(me.pubkey);
    const seal = JSON.parse(decrypt(shop.content, getConversationKey(MERCHANT_SK, shop.pubkey)));
    expect(seal).toMatchObject({ kind: 13, pubkey: buyer.pubkey, tags: [] });
    expect(verifyEvent(seal)).toBe(true);
    const rumor = JSON.parse(decrypt(seal.content, getConversationKey(MERCHANT_SK, buyer.pubkey)));
    expect(rumor).toMatchObject({ ...order, pubkey: buyer.pubkey });
    expect(rumor).not.toHaveProperty('sig');
    expect((await unwrap(me, buyer)).id).toBe(rumor.id); // the same message
    await expect(unwrap(shop, buyer)).rejects.toThrow();
  });

  it('wraps order messages only', async () => {
    for (const kind of [0, 1, 4, 13, 1059, 30402]) await expect(live().wrap({ ...order, kind }, parties, buyer, 'live')).rejects.toThrow(SafetyError);
    await expect(live().wrap(order, { buyer: buyer.pubkey, shop: buyer.pubkey }, buyer, 'live')).rejects.toThrow(/own shop/);
  });

  it('delivers nothing but a kind 1059 wrap for that recipient', async () => {
    const box = mailbox(), d = live();
    const { shop, me } = await d.wrap(order, parties, buyer, 'live');
    const good = { ...shop };
    const oneOff = generateSecretKey();
    for (const bad of [
      signed(oneOff, 16, [['p', MERCHANT]], good.content), // a public order
      signed(oneOff, 17, [['p', MERCHANT]], good.content), // a public receipt
      signed(oneOff, 14, [['p', MERCHANT]], good.content),
      signed(oneOff, 1, [], 'note'),
      me, // somebody else's
      signed(oneOff, 1059, [['p', MERCHANT]], JSON.stringify(order)), // not encrypted
      signed(oneOff, 1059, [['p', MERCHANT], ['order', 'o1']], good.content), // says too much
      signed(oneOff, 1059, [['p', MERCHANT, 'x']], good.content),
      signed(MERCHANT_SK, 1059, [['p', MERCHANT]], good.content), // signed by one of the two
      JSON.parse(JSON.stringify({ ...good, created_at: good.created_at + 1 })), // signature doesn't fit
    ]) await expect(d.deliver(bad, to, box, 'live')).rejects.toThrow(SafetyError);
    expect(box.put).not.toHaveBeenCalled();
    await d.deliver(good, to, box, 'live');
    expect(box.put).toHaveBeenCalledExactlyOnceWith(to.relays, good, undefined);
  });

  it('shares public notes, and nothing else, and only when live', async () => {
    const publish = vi.fn(async () => ({ ok: 2, failed: 0 })), note = { kind: 1, created_at: 1, content: 'A mug', tags: [] };
    expect(await new Dispatcher(true).shareNote(note, buyer, publish, ['wss://n.example'])).toEqual({ mode: 'dry-run', ok: 0 });
    expect(publish).not.toHaveBeenCalled();
    await expect(live().shareNote(order, buyer, publish, [])).rejects.toThrow(/Only a kind 1/);
    await expect(live().shareNote(note, null, publish, [])).rejects.toThrow(/Sign in/);
    await expect(live().shareNote(note, buyer, publish, [])).rejects.toThrow(/Sign in/); // no account to sign as
    expect(await live().shareNote(note, buyer, publish, ['wss://n.example'], buyer.pubkey)).toEqual({ mode: 'live', ok: 2 });
    expect(publish).toHaveBeenCalledOnce();
  });

  it('publishes a note only if it is exactly the one asked for, signed by the signed-in account', async () => {
    const publish = vi.fn(async () => ({ ok: 2, failed: 0 })), note = { kind: 1, created_at: 1, content: 'A mug', tags: [] };
    // The phone has moved to another account: a good signature, by the wrong author.
    const other = fakeSigner();
    await expect(live().shareNote(note, other, publish, ['wss://n.example'], buyer.pubkey)).rejects.toThrow(SafetyError);
    // The phone signs something else, correctly: changed content.
    const changed = { ...fakeSigner(buyerSk), signEvent: async (t: EventTemplate) => finalizeEvent({ ...t, content: 'Buy this instead' }, buyerSk) };
    await expect(live().shareNote(note, changed, publish, ['wss://n.example'], buyer.pubkey)).rejects.toThrow(SafetyError);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('gift wrap round trip through a remote-style signer', () => {
  it('unwraps what the shop sends back, and rejects a forged author', async () => {
    const shop = fakeSigner(MERCHANT_SK);
    const reply = createRumor({ kind: 16, created_at: 5, content: '', tags: [['type', '3'], ['order', 'o1'], ['status', 'confirmed']] }, MERCHANT);
    const wrap = await giftWrap(reply, buyer.pubkey, shop);
    expect((await unwrap(wrap, buyer)).tags).toContainEqual(['status', 'confirmed']);
    const forged = createRumor({ kind: 16, created_at: 5, content: '', tags: [] }, getPublicKey(generateSecretKey()));
    await expect(giftWrap(forged, buyer.pubkey, shop)).rejects.toThrow(SafetyError);
  });
  it('wraps only a seal that is exactly the one asked for, signed by the buyer', async () => {
    const rumor = createRumor({ kind: 16, created_at: 5, content: '', tags: [['order', 'o1']] }, buyer.pubkey);
    // Signed by another account, as if the phone had switched; then the right key, but a changed seal.
    const wrongAuthor = { ...buyer, signEvent: (t: EventTemplate) => fakeSigner().signEvent(t) };
    const changed = { ...buyer, signEvent: async (t: EventTemplate) => finalizeEvent({ ...t, content: t.content.slice(0, -4) + 'AAA=' }, buyerSk) };
    const later = { ...buyer, signEvent: async (t: EventTemplate) => finalizeEvent({ ...t, created_at: t.created_at + 1 }, buyerSk) };
    for (const bad of [wrongAuthor, changed, later]) await expect(giftWrap(rumor, MERCHANT, bad)).rejects.toThrow(/other than what it was asked to sign/);
    expect((await giftWrap(rumor, MERCHANT, buyer)).kind).toBe(1059);
  });
  it('hides the time: seal and wrap are dated up to two days back, separately', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { shop } = await live().wrap(order, parties, buyer, 'live');
    const seal = JSON.parse(decrypt(shop.content, getConversationKey(MERCHANT_SK, shop.pubkey)));
    for (const at of [shop.created_at, seal.created_at]) { expect(at).toBeLessThanOrEqual(now + 1); expect(at).toBeGreaterThan(now - 2 * 86400 - 5); }
    expect(shop.created_at).not.toBe(seal.created_at);
  });
});
