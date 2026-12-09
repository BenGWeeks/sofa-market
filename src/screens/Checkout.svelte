<script lang="ts">
  /**
   * Checkout with one shop. Delivery details are typed with the on-screen keyboard and held
   * ONLY in this component's memory: never written to storage, wiped when the screen closes,
   * and sent only inside a gift wrap encrypted to the shop (see lib/market/adapters).
   */
  import { onDestroy, onMount } from 'svelte';
  import { app, PREVIEW_BUYER } from '../lib/app.svelte';
  import { adapterFor } from '../lib/market/adapters';
  import { placeOrder } from '../lib/market/checkout';
  import { redact } from '../lib/market/dispatch';
  import type { MerchantProfile, ShippingOption } from '../lib/market/model';
  import { buildDraft, commonShippingCoords, emptyDelivery, needsDelivery, type Delivery, type OrderDraft } from '../lib/market/order';
  import { formatListed } from '../lib/market/price';
  import Loading from '../components/Loading.svelte';

  let { merchant }: { merchant: string } = $props();

  const lines = $derived((app.cartTick, app.cart.forMerchant(merchant)));
  const physical = $derived(needsDelivery(lines));
  let profile = $state<MerchantProfile | undefined>();
  let options = $state<ShippingOption[]>([]);
  let chosen = $state<ShippingOption | null>(null);
  let loading = $state(true);
  let delivery = $state<Delivery>(emptyDelivery());
  let note = $state('');
  let step = $state<'details' | 'review'>('details');
  let busy = $state(false);
  const orderId = crypto.randomUUID();

  onMount(async () => {
    try {
      const coords = commonShippingCoords(lines);
      [profile, options] = await Promise.all([app.catalog.profile(merchant), coords.length ? app.catalog.shippingOptions(coords) : Promise.resolve([])]);
      if (options.length === 1) chosen = options[0]!;
    } finally {
      loading = false;
    }
  });
  // Forget the delivery details as soon as checkout closes.
  onDestroy(() => { delivery = emptyDelivery(); note = ''; });

  const draft = $derived.by((): { ok: OrderDraft } | { error: string } => {
    try {
      return { ok: buildDraft({ orderId, merchant, buyer: app.userPubkey || PREVIEW_BUYER, lines, shippingOption: physical ? chosen : null, rates: app.rates, delivery: physical ? delivery : null, note, now: Date.now() / 1000 }) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  });

  const fields: { key: keyof Delivery; label: string; hint?: string; optional?: boolean }[] = [
    { key: 'name', label: 'Name' },
    { key: 'street', label: 'Street address' },
    { key: 'extra', label: 'Flat, building', optional: true },
    { key: 'city', label: 'Town or city' },
    { key: 'state', label: 'County or state', optional: true },
    { key: 'postcode', label: 'Postcode' },
    { key: 'country', label: 'Country code', hint: 'Two letters, e.g. GB, US, DE' },
    { key: 'email', label: 'Email', optional: true, hint: 'Optional: lets the shop contact you' },
    { key: 'phone', label: 'Phone', optional: true },
  ];

  function edit(f: (typeof fields)[number]) {
    app.router.openDialog({
      kind: 'keyboard', title: f.label, value: delivery[f.key], submitLabel: 'Done',
      hint: `${f.hint ?? ''}${f.hint ? ' · ' : ''}Only sent encrypted to the shop. Never stored on this TV.`,
      onSubmit: (v) => { delivery[f.key] = v.slice(0, 120); },
    });
  }
  function editNote() {
    app.router.openDialog({ kind: 'keyboard', title: 'Note for the shop', value: note, hint: 'Optional', onSubmit: (v) => { note = v.slice(0, 500); } });
  }

  function showEvents(d: OrderDraft) {
    const planned = adapterFor(d.market).orderEvents(d, profile?.lud16 ?? '');
    const json = planned.map((p) => `// ${p.label}${p.audience === 'private' ? ' → gift-wrapped (NIP-17) to the shop' : ' → public'}\n${JSON.stringify(redact(p.template), null, 2)}`).join('\n\n');
    app.router.openDialog({ kind: 'preview', title: 'What will be sent', body: 'Delivery details are shown redacted here; in the real message they are encrypted so only the shop can read them.', json });
  }

  async function send(d: OrderDraft) {
    busy = true;
    try {
      const r = await placeOrder(d, app.checkoutDeps(d.market));
      app.historyChanged();
      if (r.mode === 'dry-run') {
        const json = r.sent.map((s) => `// ${s.label} (${s.audience})\n${JSON.stringify(s.preview, null, 2)}`).join('\n\n');
        app.router.push({ name: 'order', orderId: d.orderId });
        app.router.openDialog({ kind: 'preview', title: 'DRY RUN: order not sent', body: 'Nothing was signed, encrypted or sent, and no invoice was created. Switch to LIVE in Settings to place real orders.', json });
        return;
      }
      if (r.error) { app.toast(`Order not sent: ${r.error}`, 'error'); return; }
      app.cart.clearMerchant(merchant);
      app.cartChanged();
      if (r.notice) app.toast(r.notice);
      app.router.push({ name: 'order', orderId: d.orderId });
    } finally {
      busy = false;
    }
  }

  function place() {
    if (!('ok' in draft)) return;
    const d = draft.ok;
    if (app.mode === 'live') {
      if (!app.signer) { app.router.openDialog({ kind: 'pair' }); return; }
      app.router.openDialog({
        kind: 'confirm', danger: true, title: 'Place a real order?',
        body: `This sends a real order to ${profile?.name || 'the shop'} for ${app.satsWithFiat(d.totalSats)}, signed on your phone.\nYou then pay the invoice with your phone wallet. The TV never pays anything itself.`,
        confirmLabel: 'Place real order', onConfirm: () => send(d),
      });
    } else void send(d);
  }
</script>

<section class="screen">
  <header class="row spread">
    <h1>Checkout · {profile?.name || 'Shop'}</h1>
    <span class="mode" class:live={app.mode === 'live'}>{app.mode === 'live' ? 'LIVE: real order' : 'DRY RUN: nothing will be sent'}</span>
  </header>

  {#if loading}<Loading />
  {:else if !lines.length}<p class="empty">Nothing in the cart for this shop.</p>
  {:else if step === 'details'}
    <div class="cols">
      <div class="stack">
        {#if physical}
          <h2>Shipping</h2>
          {#if options.length}
            {#each options as o (o.coord)}
              <button class="opt" class:on={chosen?.coord === o.coord} data-focusable data-key="ship-{o.coord}" onclick={() => (chosen = o)}>
                <span>{o.title}{#if o.duration} · {o.duration}{/if}</span><span class="price">{formatListed(o.price)}</span>
              </button>
            {/each}
          {:else}<p class="muted">This shop lists no shipping option that covers everything in your cart, so it can’t be ordered from here yet.</p>{/if}

          <h2>Deliver to</h2>
          <div class="fields">
            {#each fields as f (f.key)}
              <button class="field" data-focusable data-key="f-{f.key}" onclick={() => edit(f)}>
                <span class="small muted">{f.label}{f.optional ? ' (optional)' : ''}</span>
                <span class="val">{delivery[f.key] || '—'}</span>
              </button>
            {/each}
          </div>
        {:else}<p class="muted">Digital items: no delivery address needed.</p>{/if}
        <button class="field" data-focusable onclick={editNote}><span class="small muted">Note for the shop (optional)</span><span class="val">{note || '—'}</span></button>
      </div>
      <aside class="panel stack">
        <h2>Summary</h2>
        {#each lines as l (l.address)}<p>{l.quantity} × {l.title}</p>{/each}
        {#if 'ok' in draft}
          <p>Items <span class="price">{draft.ok.subtotalSats.toLocaleString('en')} sats</span></p>
          <p>Shipping <span class="price">{draft.ok.shippingSats.toLocaleString('en')} sats</span></p>
          <p class="total">Total <span class="price">{app.satsWithFiat(draft.ok.totalSats)}</span></p>
          <button class="btn primary" data-focusable data-key="review" onclick={() => (step = 'review')}>Review order</button>
        {:else}<p class="warn">{draft.error}</p>{/if}
      </aside>
    </div>
  {:else if 'ok' in draft}
    {@const d = draft.ok}
    <div class="cols">
      <div class="panel stack">
        <h2>Review</h2>
        {#each d.lines as l (l.address)}<p>{l.quantity} × {l.title} · <span class="price">{(l.unitSats * l.quantity).toLocaleString('en')} sats</span></p>{/each}
        {#if d.shipping}<p>Shipping: {d.shipping.title} · <span class="price">{d.shippingSats.toLocaleString('en')} sats</span></p>{/if}
        {#if d.delivery}<p class="muted">Delivering to {d.delivery.name}, {d.delivery.city}, {d.delivery.country} (sent encrypted to the shop only).</p>{/if}
        <p class="total">Total <span class="price">{app.satsWithFiat(d.totalSats)}</span></p>
        <p class="small muted">Order format: {app.marketLabel(d.market)}. {d.market === 'gamma' ? 'The order and payment receipt are public Nostr events (items and amount, no personal details), as Plebeian Market expects; your delivery details are encrypted to the shop.' : 'Every message is encrypted to the shop (NIP-17).'}</p>
        <p class="small muted">Payment: {profile?.lud16 ? `an invoice from the shop’s lightning address, shown as a QR code to scan with your phone wallet.` : 'this shop has no lightning address; it will send you an invoice.'}</p>
      </div>
      <aside class="stack">
        <button class="btn primary" data-focusable data-autofocus disabled={busy} onclick={place}>{app.mode === 'live' ? 'Place order' : 'Place order (dry run)'}</button>
        <button class="btn" data-focusable onclick={() => showEvents(d)}>Show what will be sent</button>
        <button class="btn" data-focusable onclick={() => (step = 'details')}>Change details</button>
        {#if app.mode === 'live' && !app.userPubkey}<p class="warn">Sign in with your phone to place a live order.</p>{/if}
      </aside>
    </div>
  {:else}
    <p class="warn">{draft.error}</p>
    <button class="btn" data-focusable onclick={() => (step = 'details')}>Back to details</button>
  {/if}
</section>

<style>
  .spread { justify-content: space-between; }
  .mode { padding: 0.5rem 1.4rem; border-radius: 999rem; border: 0.15rem solid var(--dry); color: var(--dry); font-weight: 700; font-size: var(--text-min); }
  .mode.live { background: var(--live); border-color: var(--live); color: #200; }
  .cols { display: grid; grid-template-columns: 1.4fr 1fr; gap: 3rem; align-items: start; }
  .opt { display: flex; justify-content: space-between; padding: 1.3rem 1.8rem; border-radius: var(--radius); background: var(--surface); border: 0.15rem solid var(--line); }
  .opt.on { border-color: var(--accent); }
  .fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.2rem; }
  .field { display: grid; gap: 0.3rem; padding: 1.1rem 1.4rem; border-radius: var(--radius); background: var(--surface); border: 0.1rem solid var(--line); }
  .val { font-size: 1.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .total { font-size: 2rem; font-weight: 700; }
  .warn { color: var(--brass); }
</style>
