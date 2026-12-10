<script lang="ts">
  /**
   * One order: what the shop has said, the invoice as a big QR code for a phone wallet, and what
   * the buyer can do next. All the work is done by lib/market/orders; this only shows it.
   */
  import { onDestroy, onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { statusLabel, type MessageOf, type OrderMessage } from '../lib/market/gamma';
  import { currentOf, hasWork, inDoubt, isOpen, payable, progress, provenOf, reportedOf, shopSaysPaid, untold, type PaymentAttempt } from '../lib/market/history';
  import { looksLikeInvoice } from '../lib/pay/bolt11';
  import QrCode from '../components/QrCode.svelte';
  import ShopName from '../components/ShopName.svelte';

  let { orderId }: { orderId: string } = $props();
  /** Undefined for somebody else's order: it isn't even shown to exist. */
  const record = $derived(app.myOrder(orderId));
  let now = $state(Date.now() / 1000);
  let checking = $state(false);
  let busy = $state(false);
  let reordering = $state(false);
  /** What the shop wrote: kept in memory only, so it is empty after a restart until checked again. */
  let messages = $state.raw<OrderMessage[]>([]);

  const live = $derived(record?.mode === 'live');
  const open = $derived(!!record && isOpen(record));
  const proven = $derived(record ? provenOf(record) : []);
  const reported = $derived(record ? reportedOf(record) : []);
  const current = $derived(record ? currentOf(record) : undefined);
  /** The one invoice to show, if any: every reason not to is in lib/market/history. */
  const payment = $derived(record ? payable(record, now) : null);
  const ranOut = $derived(open && !!current && !current.saidPaidAt && !current.settledAt && current.expiresAt <= now);
  const telling = $derived(open && !!record && !!current && current.expiresAt > now && untold(record, current.hash));
  /** The shop asks for another amount than the one agreed to last. */
  const changed = $derived(open && record?.request && !record.request.agreed ? record.request : null);
  /** Earlier invoices that may have been paid: no new one is shown before the buyer has said. */
  const doubts = $derived(open && record && !payment && !telling ? inDoubt(record, now) : []);
  /** This TV can fetch a new invoice itself; otherwise the shop has to send one. */
  const canRenew = $derived(!!record && (record.request
    ? !!record.request.lightning && !looksLikeInvoice(record.request.lightning) && !(record.request.expiresAt !== null && record.request.expiresAt <= now)
    : record.pays === 'lightning-address'));
  const stuck = $derived(ranOut || (open && !payment && !telling && !changed && !doubts.length && !!record?.problem));
  /** A next invoice, or a request for one, waits for the buyer's word about these earlier ones. */
  const earlier = $derived(open && record && !payment && !telling && !changed && (current ? current.expiresAt > now && !reported.includes(current) : record.request) ? inDoubt(record, now, current?.hash) : []);
  const askedAgain = $derived(earlier.length > 0);
  const shipping = $derived(messages.filter((m): m is MessageOf<'shipping'> => m.type === 'shipping').at(-1));
  const said = $derived(messages.filter((m) => m.note).at(-1)?.note ?? '');
  const minutesLeft = $derived(payment ? Math.max(1, Math.round((payment.expiresAt - now) / 60)) : 0);
  /** Paid for after all, although the order was cancelled. */
  const owed = $derived(!!record?.cancelled && (proven.length > 0 || reported.length > 0));
  /** The invoice "I've paid" and the proof are about: the one on screen, else the latest that might have been paid. */
  const about = $derived(record && live && !proven.length && !telling ? payment ?? reported.at(-1) ?? (ranOut ? current : undefined) ?? inDoubt(record, now).at(-1) : undefined);
  const sum = (list: PaymentAttempt[]) => list.reduce((n, a) => n + a.amountSats, 0);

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
      const r = app.myOrder(orderId);
      messages = r ? app.orders.conversation(orderId) : [];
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
    if (polling || !payment?.verifyUrl) return;
    polling = true;
    try { if (await app.orders.pollPayment(orderId)) app.toast('Paid, and proven', 'ok'); } catch { /* asked again in a moment */ } finally { polling = false; }
  }
  const timers = [setInterval(() => { now = Date.now() / 1000; }, 1000), setInterval(() => void poll(), 5000)];
  onMount(() => { if (live && app.signer) void check(true); });
  onDestroy(() => timers.forEach(clearInterval));

  const resend = () => act(async () => {
    await app.orders.work(orderId);
    const r = app.myOrder(orderId);
    return r && hasWork(r) ? 'Not through yet. This TV keeps trying.' : '';
  }, 'Sent');

  // Each dialog is about the invoice that was on screen when it opened, whatever arrives meanwhile.
  function sayPaid(a: PaymentAttempt) {
    app.router.openDialog({
      kind: 'confirm', title: 'Have you paid?',
      body: `Say yes only if your wallet shows that ${app.satsWithFiat(a.amountSats)} went through. The shop gets a message from you, not a receipt, and checks its own wallet. If your wallet shows a proof of payment, you can enter that instead.`,
      confirmLabel: 'Yes, I’ve paid', cancelLabel: 'Not yet', onConfirm: () => act(() => app.orders.sayPaid(orderId, a.hash), 'The shop has your message'),
    });
  }
  function enterProof(a: PaymentAttempt) {
    app.router.openDialog({
      kind: 'keyboard', title: 'Proof of payment', submitLabel: 'Check it',
      hint: `For the payment of ${a.amountSats.toLocaleString('en')} sats. Your wallet shows it with the payment, as “preimage” or “proof”: 64 letters and numbers.`,
      onSubmit: (v) => act(() => app.orders.prove(orderId, a.hash, v), 'That’s right. The shop has your receipt.'),
    });
  }
  function notPaid(list: PaymentAttempt[]) {
    const hashes = list.map((a) => a.hash);
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Sure you haven’t paid?',
      body: `Look in your wallet first. If the earlier payment of ${app.satsWithFiat(sum(list))} went through, or is still on its way, you’d pay twice. This TV can’t take a payment back.`,
      confirmLabel: 'I haven’t paid', cancelLabel: 'Go back', onConfirm: () => act(() => app.orders.sayNotPaid(orderId, hashes)),
    });
  }
  function notPaidThenAccept(list: PaymentAttempt[], requestId: string) {
    const hashes = list.map((a) => a.hash);
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Sure you haven’t paid?',
      body: `The earlier invoice was for ${app.satsWithFiat(sum(list))}. If that payment went through, or is still on its way, accepting this means paying twice. This TV can’t take a payment back.`,
      confirmLabel: 'I haven’t paid: accept', cancelLabel: 'Go back', onConfirm: () => act(async () => { await app.orders.sayNotPaid(orderId, hashes); await app.orders.acceptAmount(orderId, requestId); }),
    });
  }
  function cancel() {
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Cancel this order?',
      body: 'The shop is told that you cancelled. If you have already paid, or a payment is on its way, don’t cancel: say that you’ve paid instead.',
      confirmLabel: 'Cancel the order', cancelLabel: 'Keep it', onConfirm: () => act(() => app.orders.cancel(orderId), 'The shop has been told'),
    });
  }
  /** Paid for a cancelled order, or twice: the shop is the only one who can give it back. */
  const overpaid = $derived(owed && proven.length ? proven : proven.slice(1));
  const askBack = () => act(() => app.orders.say(orderId, `${owed ? `Order ${orderId} was cancelled, but its payment went through` : `I paid twice for order ${orderId}`}. Please send ${sum(overpaid)} sats back to me. Payment hash: ${overpaid.map((a) => a.hash).join(', ')}`), 'The shop has been asked');
  const askAgain = () => act(() => app.orders.say(orderId, `The payment request for order ${orderId} can’t be paid any more. Please send a new Lightning invoice for ${record?.agreedSats ?? record?.totalSats} sats.`), 'The shop has been asked for a new one');
</script>

<section class="screen">
  {#if !record}<p class="empty">{app.userPubkey ? 'This account has no such order on this TV.' : 'Sign in with your phone to see your orders.'}</p>
  {:else}
    <h1>Order {record.orderId.slice(0, 8)}</h1>
    <div class="cols">
      <div class="pay">
        {#if !live}
          <div class="placeholder"><strong>DRY RUN</strong><span>Nothing was sent. With a real order, the shop’s Lightning invoice appears here as a QR code.</span></div>
        {:else if owed}
          <div class="placeholder"><strong>Cancelled, but paid</strong><span>{proven.length ? 'This was paid after all.' : 'This may have been paid after all.'} {app.satsWithFiat(sum(proven.length ? proven : reported))}</span><span>Ask the shop for your money back.{proven.some((a) => a.receipt === 'sent') ? ' It has the proof that you paid.' : ''}</span></div>
        {:else if record.cancelled}
          <div class="placeholder"><strong>Cancelled</strong><span>{record.cancelled === 'shop' ? 'The shop cancelled this order. Don’t pay for it any more.' : record.cancelNotice === 'sent' ? 'The shop’s inbox has been told.' : 'The shop hasn’t been told yet. This TV keeps trying.'}</span></div>
        {:else if proven.length}
          <div class="placeholder paid"><strong>Paid ✓</strong><span>{app.satsWithFiat(sum(proven))}</span><span>{proven.every((a) => a.receipt === 'sent') ? 'The shop’s inbox has your receipt, with the proof.' : 'The receipt isn’t with the shop yet. This TV keeps trying.'}</span>{#if proven.length > 1}<span>You paid {proven.length} invoices for this order. Ask the shop to return what it got twice.</span>{/if}</div>
        {:else if shopSaysPaid(record)}
          <div class="placeholder paid"><strong>The shop says it’s paid</strong><span>That’s the shop’s word: this TV has no proof of a payment.</span></div>
        {:else if changed}
          <div class="placeholder"><strong>{record.quote && !record.agreedSats ? 'The shop has named its price' : 'The shop changed the amount'}</strong><span>You agreed to {record.quote && !record.agreedSats ? 'at least ' : ''}{app.satsWithFiat(record.agreedSats ?? record.totalSats)}.</span><span>It now asks for {app.satsWithFiat(changed.amountSats)}.</span>{#if doubts.length}<span class="warn">The earlier invoice may still have been paid. Only accept if you haven’t paid it.</span>{/if}</div>
        {:else if askedAgain}
          <div class="placeholder"><strong>Did you pay the last one?</strong><span>There is another invoice for this order. The earlier one, for {app.satsWithFiat(sum(earlier))}, may have been paid{earlier.some((a) => a.settledAt) ? ': the payment provider says so' : ''}.</span><span>Check your wallet, so you don’t pay twice.</span></div>
        {:else if reported.length}
          <div class="placeholder paid"><strong>{reported.some((a) => a.settledAt) ? 'The payment provider says it’s paid' : 'You said you’ve paid'}</strong><span>{app.satsWithFiat(sum(reported))}</span><span>There is no proof of it here, so the shop has no receipt. {reported.some((a) => a.notice === 'sent') ? 'It has your message.' : reported.some((a) => a.notice === 'pending') ? 'Your message isn’t with the shop yet. This TV keeps trying.' : 'You can tell it that you’ve paid.'}</span></div>
        {:else if payment}
          <QrCode text={`lightning:${payment.invoice}`.toUpperCase()} size="28rem" />
          <p class="price big">{app.satsWithFiat(payment.amountSats)}</p>
          <p class="small">{payment.provider ? `Paid to ${payment.provider.host}, the provider the shop chose. It calls this payment “${payment.provider.description}”.` : `Invoice sent by the shop, made by the Lightning node ${payment.payee.slice(0, 8)}…${payment.payee.slice(-6)}.`} This TV can’t prove that the money reaches the shop.</p>
          <p class="muted">Scan with your phone’s Lightning wallet to pay. {payment.verifyUrl ? 'This screen updates when it’s paid.' : 'Then press “I’ve paid”: this TV can’t see the payment itself.'} About {minutesLeft} {minutesLeft === 1 ? 'minute' : 'minutes'} left.</p>
        {:else if telling}
          <div class="placeholder"><strong>Telling the shop first</strong><span>The invoice is ready, but the shop doesn’t know about it yet. It appears here once the shop’s inbox has the message. Nothing to pay until then.</span></div>
        {:else if stuck}
          <div class="placeholder"><strong>{ranOut ? 'The invoice has run out' : 'No invoice to pay'}</strong><span>{ranOut ? 'Don’t pay it any more. If you already have, say so below.' : record.problem}</span></div>
        {:else if record.stage === 'sending'}
          <div class="placeholder"><strong>Not delivered yet</strong><span>The shop’s inbox hasn’t taken the order so far. This TV keeps trying for a day. There is nothing to pay.</span></div>
        {:else if record.answered}
          <div class="placeholder"><strong>The shop has answered</strong><span>It hasn’t asked for payment yet. There is nothing to pay.</span></div>
        {:else}
          <div class="placeholder"><strong>Waiting for the shop</strong><span>Your order is in its inbox. Some shops can’t read these orders yet, and this TV can’t tell. There is nothing to pay until it answers.</span><span>You can wait as long as you like, or cancel.</span></div>
        {/if}
      </div>
      <div class="stack">
        <span class="mode-label" class:live>{live ? 'LIVE order' : 'DRY RUN: never sent'}</span>
        <p><ShopName pubkey={record.merchant} /></p>
        {#each record.lines as l (l.address)}<p>{l.quantity} × {l.title}</p>{/each}
        <p>Total <span class="price">{record.quote && !record.agreedSats ? 'at least ' : ''}{app.satsWithFiat(record.agreedSats ?? record.totalSats)}</span></p>
        <p>Status: <strong>{progress(record, now)}</strong></p>
        {#if record.orderStatus && record.shippingStatus}<p class="small muted">The shop’s word on the order: {statusLabel(record.orderStatus)}</p>{/if}
        {#if shipping?.tracking}<p>Tracking: {shipping.carrier ? `${shipping.carrier} ` : ''}{shipping.tracking}</p>{/if}
        {#if shipping?.eta}<p>Expected by {new Date(shipping.eta * 1000).toLocaleDateString('en-GB', { dateStyle: 'medium' })}</p>{/if}
        {#if said}<p class="muted">Shop says: “{said}”</p>{/if}
        <div class="row">
          {#if changed}
            <button class="btn primary" data-focusable data-key="accept" disabled={busy} onclick={() => act(async () => { if (doubts.length) notPaidThenAccept(doubts, changed.id); else await app.orders.acceptAmount(orderId, changed.id); })}>Accept {changed.amountSats.toLocaleString('en')} sats</button>
            <button class="btn" data-focusable data-key="decline" disabled={busy} onclick={() => act(() => app.orders.declineAmount(orderId, changed.id))}>Don’t accept</button>
          {/if}
          {#if askedAgain || (ranOut && canRenew)}<button class="btn primary" data-focusable data-key="not-paid" disabled={busy} onclick={() => notPaid(askedAgain ? earlier : doubts.length ? doubts : [current!])}>I haven’t paid: show a new invoice</button>
          {:else if stuck && canRenew}<button class="btn primary" data-focusable data-key="renew" disabled={busy} onclick={() => act(() => app.orders.renewInvoice(orderId))}>Try again</button>
          {:else if stuck}<button class="btn primary" data-focusable data-key="ask-again" disabled={busy} onclick={askAgain}>Ask the shop for a new one</button>{/if}
          {#if about}
            {#if !about.saidPaidAt}<button class="btn" data-focusable data-key="paid" disabled={busy} onclick={() => sayPaid(about)}>{about.settledAt ? 'Tell the shop I’ve paid' : 'I’ve paid'}</button>{/if}
            <button class="btn" data-focusable data-key="proof" disabled={busy} onclick={() => enterProof(about)}>Enter proof of payment</button>
          {/if}
          {#if overpaid.length}<button class="btn" data-focusable data-key="ask-back" disabled={busy} onclick={askBack}>Ask for the money back</button>{/if}
          {#if live && hasWork(record)}<button class="btn" data-focusable data-key="resend" disabled={busy} onclick={resend}>{busy ? 'Sending…' : 'Send again now'}</button>{/if}
          <!-- Never disabled: the highlight starts here, and must not slide on to a button that does something. -->
          {#if live}<button class="btn" data-focusable data-autofocus data-key="check" aria-busy={checking} onclick={() => check()}>{checking ? 'Checking…' : 'Check for an answer'}</button>{/if}
          {#if open && !reported.length}<button class="btn" data-focusable data-key="cancel" disabled={busy} onclick={cancel}>Cancel order</button>{/if}
          <button class="btn" data-focusable data-key="buy-again" disabled={reordering || !record.lines.length} onclick={buyAgain}>{reordering ? 'Checking the shop…' : 'Buy again'}</button>
          <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'orders' })}>All orders</button>
          {#if !live}<button class="btn" data-focusable onclick={() => { app.history.remove(record.orderId); app.historyChanged(); app.router.tabTo({ name: 'orders' }); }}>Delete practice order</button>{/if}
        </div>
      </div>
    </div>
  {/if}
</section>

<style>
  .cols { display: grid; grid-template-columns: auto 1fr; gap: 4rem; align-items: start; }
  .pay { display: grid; gap: 1rem; justify-items: center; max-width: 44rem; }
  .placeholder { width: 36rem; height: 36rem; background: var(--surface); border-radius: calc(var(--radius) * 1.5); display: grid; place-content: center; gap: 1rem; padding: 3rem; text-align: center; color: var(--muted); }
  .placeholder strong { font-size: 2.6rem; color: var(--dry); }
  .placeholder.paid strong { color: var(--fg); }
  .big { font-size: 2.4rem; }
  .warn { color: var(--warn); }
</style>
