<script lang="ts">
  /**
   * One order: what the shop has said, the invoice as a big QR code for a phone wallet, and what
   * the buyer can do next. All the work is done by lib/market/orders; this only shows it.
   */
  import { onDestroy, onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { MessageOf, OrderMessage } from '../lib/market/gamma';
  import { progress } from '../lib/market/history';
  import { looksLikeInvoice } from '../lib/pay/bolt11';
  import QrCode from '../components/QrCode.svelte';
  import ShopName from '../components/ShopName.svelte';

  let { orderId }: { orderId: string } = $props();
  const record = $derived((app.historyTick, app.history.get(orderId)));
  let now = $state(Date.now() / 1000);
  let checking = $state(false);
  let busy = $state(false);
  let reordering = $state(false);
  /** What the shop wrote: kept in memory only, so it is empty after a restart until checked again. */
  let messages = $state.raw<OrderMessage[]>([]);

  const live = $derived(record?.mode === 'live');
  const open = $derived(live && !record?.paidAt && !record?.cancelled);
  const payment = $derived(open && record?.payment && record.payment.expiresAt > now ? record.payment : null);
  const ranOut = $derived(open && !!record?.payment && record.payment.expiresAt <= now);
  /** The shop asks for another amount than the one agreed at checkout. */
  const changed = $derived(open && record?.request && !record.request.agreed ? record.request : null);
  /** This TV can fetch a new invoice itself; otherwise the shop has to send one. */
  const canRenew = $derived(!!record && (record.request
    ? !!record.request.lightning && !looksLikeInvoice(record.request.lightning) && !(record.request.expiresAt !== null && record.request.expiresAt <= now)
    : record.pays === 'lightning-address'));
  const stuck = $derived(ranOut || (open && !payment && !changed && !!record?.problem));
  const shipping = $derived(messages.filter((m): m is MessageOf<'shipping'> => m.type === 'shipping').at(-1));
  const said = $derived(messages.filter((m) => m.note).at(-1)?.note ?? '');
  const minutesLeft = $derived(payment ? Math.max(1, Math.round((payment.expiresAt - now) / 60)) : 0);

  async function buyAgain() {
    if (!record) return;
    reordering = true;
    try { await app.buyAgain(record); } finally { reordering = false; }
  }

  /** Run one action: whatever it returns or throws is shown, and the buttons wait for it. */
  async function act(job: () => Promise<string | void>, ok = '') {
    busy = true;
    try {
      const waiting = await job();
      if (waiting) app.toast(waiting);
      else if (ok) app.toast(ok, 'ok');
    } catch (e) {
      app.toast((e as Error).message, 'error');
    } finally {
      busy = false;
    }
  }

  async function check(quiet = false) {
    if (!live || checking) return;
    checking = true;
    try {
      const problem = await app.orders.check();
      const r = app.history.get(orderId);
      if (r) messages = app.orders.reader.about(r);
      if (!quiet && problem) app.toast(problem, 'error');
      else if (!quiet && !r?.answered) app.toast('No answer from the shop yet.');
    } catch (e) {
      if (!quiet) app.toast(`Couldn’t check: ${(e as Error).message}`, 'error');
    } finally {
      checking = false;
    }
  }

  let polling = false;
  async function poll() {
    if (polling || !open || !record?.payment?.verifyUrl) return;
    polling = true;
    try { if (await app.orders.pollPayment(orderId)) app.toast('Payment received', 'ok'); } catch { /* asked again in a moment */ } finally { polling = false; }
  }
  const timers = [setInterval(() => { now = Date.now() / 1000; }, 1000), setInterval(() => void poll(), 5000)];
  onMount(() => { if (live && app.signer) void check(true); });
  onDestroy(() => timers.forEach(clearInterval));

  const resend = () => act(async () => {
    await app.orders.work(orderId);
    const r = app.history.get(orderId);
    return r && (r.stage === 'sending' || r.receipt === 'pending' || r.cancelNotice === 'pending') ? 'Not through yet. This TV keeps trying.' : '';
  }, 'Sent');

  function sayPaid() {
    app.router.openDialog({
      kind: 'confirm', title: 'Have you paid?',
      body: 'Say yes only if your wallet shows the payment went through. The shop gets a receipt without proof of payment, and checks its own wallet.',
      confirmLabel: 'Yes, I’ve paid', cancelLabel: 'Not yet', onConfirm: () => act(() => app.orders.sayPaid(orderId), 'Receipt sent to the shop'),
    });
  }
  function cancel() {
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Cancel this order?',
      body: 'The shop is told that you cancelled. If you have already paid, don’t cancel: write to the shop instead.',
      confirmLabel: 'Cancel the order', cancelLabel: 'Keep it', onConfirm: () => act(() => app.orders.cancel(orderId), 'The shop has been told'),
    });
  }
  const askAgain = () => act(() => app.orders.say(orderId, `The payment request for order ${orderId} can’t be paid any more. Please send a new Lightning invoice for ${record?.request?.agreed ? record.request.amountSats : record?.totalSats} sats.`), 'The shop has been asked for a new one');
</script>

<section class="screen">
  {#if !record}<p class="empty">Order not found.</p>
  {:else}
    <h1>Order {record.orderId.slice(0, 8)}</h1>
    <div class="cols">
      <div class="pay">
        {#if !live}
          <div class="placeholder"><strong>DRY RUN</strong><span>Nothing was sent. With a real order, the shop’s Lightning invoice appears here as a QR code.</span></div>
        {:else if record.cancelled}
          <div class="placeholder"><strong>Cancelled</strong><span>{record.cancelled === 'shop' ? record.paidAt ? 'The shop cancelled this order after you paid. Ask it for your money back.' : 'The shop cancelled this order. Nothing has been paid.' : record.cancelNotice === 'sent' ? 'The shop has been told.' : 'The shop hasn’t been told yet. This TV keeps trying.'}</span></div>
        {:else if record.paidAt}
          <div class="placeholder paid"><strong>{record.paidHow === 'buyer' ? 'You said you’ve paid' : 'Paid ✓'}</strong><span>{app.satsWithFiat(record.payment?.amountSats ?? record.totalSats)}</span><span>{record.receipt === 'sent' ? 'The shop has your receipt.' : 'Receipt pending: the shop hasn’t got it yet. This TV keeps trying.'}</span></div>
        {:else if changed}
          <div class="placeholder"><strong>The shop changed the amount</strong><span>You agreed to {app.satsWithFiat(record.totalSats)}.</span><span>It now asks for {app.satsWithFiat(changed.amountSats)}.</span><span>Nothing has been paid.</span></div>
        {:else if payment}
          <QrCode text={`lightning:${payment.invoice}`.toUpperCase()} size="33rem" />
          <p class="price big">{app.satsWithFiat(payment.amountSats)}</p>
          <p class="muted">Scan with your phone’s Lightning wallet to pay. {payment.verifyUrl ? 'This screen updates when it’s paid.' : 'Then press “I’ve paid”: this TV can’t see the payment itself.'} About {minutesLeft} {minutesLeft === 1 ? 'minute' : 'minutes'} left.</p>
        {:else if stuck}
          <div class="placeholder"><strong>{ranOut ? 'The invoice has run out' : 'No invoice to pay'}</strong><span>{ranOut ? 'Don’t pay it any more. If you already have, press “I’ve paid”.' : `${record.problem} Nothing has been paid.`}</span></div>
        {:else if record.stage === 'sending'}
          <div class="placeholder"><strong>Not delivered yet</strong><span>The shop’s inbox hasn’t taken the order so far. This TV keeps trying for a day. Nothing has been paid.</span></div>
        {:else if record.answered}
          <div class="placeholder"><strong>The shop has answered</strong><span>It hasn’t asked for payment yet. Nothing has been paid.</span></div>
        {:else}
          <div class="placeholder"><strong>Waiting for the shop</strong><span>Your order is in its inbox. If it doesn’t answer, it may not be able to read these orders yet. Nothing has been paid.</span></div>
        {/if}
      </div>
      <div class="stack">
        <span class="mode-label" class:live>{live ? 'LIVE order' : 'DRY RUN: never sent'}</span>
        <p><ShopName pubkey={record.merchant} /></p>
        {#each record.lines as l (l.address)}<p>{l.quantity} × {l.title}</p>{/each}
        <p>Total <span class="price">{app.satsWithFiat(record.request?.agreed ? record.request.amountSats : record.totalSats)}</span></p>
        <p>Status: <strong>{progress(record, now)}</strong></p>
        {#if shipping?.tracking}<p>Tracking: {shipping.carrier ? `${shipping.carrier} ` : ''}{shipping.tracking}</p>{/if}
        {#if shipping?.eta}<p>Expected by {new Date(shipping.eta * 1000).toLocaleDateString('en-GB', { dateStyle: 'medium' })}</p>{/if}
        {#if said}<p class="muted">Shop says: “{said}”</p>{/if}
        <div class="row">
          {#if changed}
            <button class="btn primary" data-focusable data-key="accept" disabled={busy} onclick={() => act(() => app.orders.acceptAmount(orderId, changed.id))}>Accept {changed.amountSats.toLocaleString('en')} sats</button>
            <button class="btn" data-focusable data-key="decline" disabled={busy} onclick={() => act(() => app.orders.declineAmount(orderId, changed.id))}>Don’t accept</button>
          {/if}
          {#if stuck}
            {#if canRenew}<button class="btn primary" data-focusable data-key="renew" disabled={busy} onclick={() => act(() => app.orders.renewInvoice(orderId))}>Get a new invoice</button>
            {:else}<button class="btn primary" data-focusable data-key="ask-again" disabled={busy} onclick={askAgain}>Ask the shop for a new one</button>{/if}
          {/if}
          {#if payment || ranOut}<button class="btn" data-focusable data-key="paid" disabled={busy} onclick={sayPaid}>I’ve paid</button>{/if}
          {#if live && (record.stage === 'sending' || record.receipt === 'pending' || record.cancelNotice === 'pending')}<button class="btn" data-focusable data-key="resend" disabled={busy} onclick={resend}>{busy ? 'Sending…' : 'Send again now'}</button>{/if}
          <!-- Never disabled: the highlight starts here, and must not slide on to a button that does something. -->
          {#if live}<button class="btn" data-focusable data-autofocus data-key="check" aria-busy={checking} onclick={() => check()}>{checking ? 'Checking…' : 'Check for an answer'}</button>{/if}
          {#if open}<button class="btn" data-focusable data-key="cancel" disabled={busy} onclick={cancel}>Cancel order</button>{/if}
          <button class="btn" data-focusable data-key="buy-again" disabled={reordering || !record.lines.length} onclick={buyAgain}>{reordering ? 'Checking the shop…' : 'Buy again'}</button>
          <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'orders' })}>All orders</button>
          {#if !live}<button class="btn" data-focusable onclick={() => { app.history.remove(record.orderId); app.historyChanged(); app.router.tabTo({ name: 'orders' }); }}>Delete practice order</button>{/if}
        </div>
        {#if live && !app.userPubkey}<p class="warn">Sign in with your phone to read the shop’s answer.</p>{/if}
      </div>
    </div>
  {/if}
</section>

<style>
  .cols { display: grid; grid-template-columns: auto 1fr; gap: 4rem; align-items: start; }
  .pay { display: grid; gap: 1.2rem; justify-items: center; max-width: 44rem; }
  .placeholder { width: 36rem; height: 36rem; background: var(--surface); border-radius: calc(var(--radius) * 1.5); display: grid; place-content: center; gap: 1rem; padding: 3rem; text-align: center; color: var(--muted); }
  .placeholder strong { font-size: 2.6rem; color: var(--dry); }
  .placeholder.paid strong { color: var(--fg); }
  .big { font-size: 2.4rem; }
  .warn { color: var(--warn); }
</style>
