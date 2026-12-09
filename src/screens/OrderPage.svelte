<script lang="ts">
  /**
   * One order: the invoice as a big QR code for a phone wallet, payment detection (LUD-21, no
   * wallet access), and the shop's status updates in either dialect.
   */
  import { onDestroy, onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { statusLabel, summarise, type OrderSummary } from '../lib/market/adapters';
  import { pollPayment } from '../lib/market/checkout';
  import { privateUpdates, publicUpdates } from '../lib/market/updates';
  import { queryRelays } from '../lib/nostr/relays';
  import { invoiceAmountMsats } from '../lib/pay/bolt11';
  import QrCode from '../components/QrCode.svelte';

  let { orderId }: { orderId: string } = $props();
  const record = $derived((app.historyTick, app.history.get(orderId)));
  let summary = $state<OrderSummary | null>(null);
  let checking = $state(false);
  let reordering = $state(false);
  async function buyAgain() {
    if (!record) return;
    reordering = true;
    try { await app.buyAgain(record); } finally { reordering = false; }
  }
  let timer: ReturnType<typeof setInterval> | undefined;

  const invoice = $derived(summary?.invoice && !record?.invoice ? summary.invoice : record?.invoice);
  const paid = $derived(!!record?.paid || !!summary?.paid);
  /** An invoice the shop sent itself: check it asks for the order total before showing it. */
  const amountOk = $derived(!invoice || !record || invoiceAmountMsats(invoice) === record.totalSats * 1000);

  async function poll() {
    const r = app.history.get(orderId);
    if (!r || r.mode !== 'live' || r.paid || !r.verifyUrl) return;
    try {
      const res = await pollPayment(r, app.checkoutDeps(r.market));
      if (res.paid) {
        app.historyChanged();
        app.toast('Payment received', 'ok');
        if (res.sent?.some((s) => s.error)) app.toast('Paid, but the receipt could not be sent to the shop yet.', 'error');
      }
    } catch { /* keep polling */ }
  }

  onMount(() => {
    if (record?.mode === 'live' && record.verifyUrl && !record.paid) timer = setInterval(poll, 4000);
  });
  onDestroy(() => clearInterval(timer));

  async function checkUpdates() {
    const r = record;
    if (!r || r.mode !== 'live') return;
    checking = true;
    try {
      const relays = [...new Set([...app.config.readRelays, ...app.config.gammaOrderRelays, ...app.config.conduitOrderRelays])];
      let updates = await publicUpdates(queryRelays, relays, r.buyer);
      if (r.market === 'conduit') {
        if (!app.signer) { app.toast('Sign in with your phone to read the shop’s private replies.'); }
        else updates = [...updates, ...(await privateUpdates(queryRelays, relays, r.buyer, app.signer))];
      }
      summary = summarise(updates.filter((u) => u.orderId === r.orderId), r.merchant, r.buyer);
      app.history.update(r.orderId, { status: summary.status, ...(summary.paid ? { paid: true } : {}) });
      app.historyChanged();
    } catch (e) {
      app.toast(`Couldn’t check: ${(e as Error).message}`, 'error');
    } finally {
      checking = false;
    }
  }
</script>

<section class="screen">
  {#if !record}<p class="empty">Order not found.</p>
  {:else}
    <h1>Order {record.orderId.slice(0, 8)}</h1>
    <div class="cols">
      <div class="pay">
        {#if record.mode === 'dry-run'}
          <div class="placeholder"><strong>DRY RUN</strong><span>No invoice was created. In LIVE mode the shop’s Lightning invoice appears here as a QR code.</span></div>
        {:else if paid}
          <div class="placeholder paid"><strong>Paid ✓</strong><span>{app.satsWithFiat(record.totalSats)}</span></div>
        {:else if invoice && !amountOk}
          <div class="placeholder"><strong>Invoice amount mismatch</strong><span>The shop’s invoice is not for {record.totalSats.toLocaleString('en')} sats, so it isn’t shown. Contact the shop.</span></div>
        {:else if invoice}
          <QrCode text={`lightning:${invoice}`.toUpperCase()} size="36rem" />
          <p class="price big">{app.satsWithFiat(record.totalSats)}</p>
          <p class="muted">Scan with your phone’s Lightning wallet to pay.{record.verifyUrl ? ' This screen updates when it’s paid.' : ''}</p>
        {:else}
          <div class="placeholder"><strong>Waiting for an invoice</strong><span>This shop sends its own invoice. Use “Check for updates”.</span></div>
        {/if}
      </div>
      <div class="stack">
        <span class="tag" class:live={record.mode === 'live'}>{record.mode === 'live' ? 'LIVE order' : 'DRY RUN: never sent'}</span>
        {#each record.lines as l (l.address)}<p>{l.quantity} × {l.title}</p>{/each}
        <p>Total <span class="price">{record.totalSats.toLocaleString('en')} sats</span></p>
        <p>Status: <strong>{record.mode === 'dry-run' ? 'Not sent' : statusLabel(summary?.status ?? record.status ?? 'pending')}</strong></p>
        {#if summary?.tracking}<p>Tracking: {summary.carrier ? `${summary.carrier} ` : ''}{summary.tracking}</p>{/if}
        {#if summary?.lastNote}<p class="muted">Shop says: “{summary.lastNote}”</p>{/if}
        <p class="small muted">Order format: {app.marketLabel(record.market)}</p>
        <div class="row">
          {#if record.mode === 'live'}<button class="btn primary" data-focusable data-autofocus disabled={checking} onclick={checkUpdates}>{checking ? 'Checking…' : 'Check for updates'}</button>{/if}
          <button class="btn" data-focusable data-key="buy-again" disabled={reordering || !record.lines.length} onclick={buyAgain}>{reordering ? 'Checking the shop…' : 'Buy again'}</button>
          <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'orders' })}>All orders</button>
          {#if record.mode === 'dry-run'}<button class="btn" data-focusable onclick={() => { app.history.remove(record.orderId); app.historyChanged(); app.router.tabTo({ name: 'orders' }); }}>Delete practice order</button>{/if}
        </div>
      </div>
    </div>
  {/if}
</section>

<style>
  .cols { display: grid; grid-template-columns: auto 1fr; gap: 4rem; align-items: start; }
  .pay { display: grid; gap: 1.2rem; justify-items: center; }
  .placeholder { width: 36rem; height: 36rem; border: 0.3rem dashed var(--line); border-radius: calc(var(--radius) * 1.5); display: grid; place-content: center; gap: 1rem; padding: 3rem; text-align: center; color: var(--muted); }
  .placeholder strong { font-size: 2.6rem; color: var(--dry); }
  .placeholder.paid strong { color: var(--ok); }
  .big { font-size: 2.4rem; }
  .tag { justify-self: start; padding: 0.3rem 1rem; border-radius: 999rem; border: 0.12rem solid var(--dry); color: var(--dry); font-weight: 700; font-size: var(--text-min); }
  .tag.live { border-color: var(--live); color: var(--live); }
</style>
