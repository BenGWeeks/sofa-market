<script lang="ts">
  /**
   * One order: what the shop has said, the invoice as a big QR code for a phone wallet, and what
   * the buyer can do next. What an order is waiting for is worked out in lib/market/history
   * (`stepOf`) and all the work is done by lib/market/orders; this only shows it.
   */
  import { onDestroy, onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { statusLabel, type MessageOf, type OrderMessage } from '../lib/market/gamma';
  import { agreedOf, canCancel, claimStands, deliveryOf, ownSay, quietWithdrawal, retrying, stoppedRetrying, undelivered, UNCONFIRMED, WITHDRAWN_SURE, WITHDRAWN_UNSURE, canClose, canReceive, finished, hasWork, mayHaveTold, progress, provenOf, stepOf, sumOf, unresolvedOf, untold, type OrderRecord, type PaymentAttempt } from '../lib/market/history';
  import { looksLikeInvoice } from '../lib/pay/bolt11';
  import { invoiceCode } from '../lib/qr';
  import QrCode from '../components/QrCode.svelte';
  import ShopName from '../components/ShopName.svelte';

  let { orderId }: { orderId: string } = $props();
  /** Undefined for somebody else's order: it isn't even shown to exist. */
  const record = $derived(app.myOrder(orderId));
  let now = $state(Date.now() / 1000);
  /** A timer that setting the TV's clock can't move. */
  let tick = $state(performance.now());
  let checking = $state(false);
  let busy = $state(false);
  let reordering = $state(false);
  /** Why the shop's messages couldn't be read the last time, or ''. */
  let trouble = $state('');
  /** What the shop wrote: kept in memory only, so it is empty after a restart until checked again. */
  let messages = $state.raw<OrderMessage[]>([]);

  const live = $derived(record?.mode === 'live');
  /** Finished for good: no more payment actions, and nothing more for the shop but what it is still owed. */
  const over = $derived(!!record && live && finished(record));
  const step = $derived(record ? stepOf(record, now) : 'waiting');
  const proven = $derived(record ? provenOf(record) : []);
  /** Past a day without getting through, nothing is retried by itself: the page says so, not that it keeps trying. */
  const stopped = $derived(!!record && stoppedRetrying(record, now));
  /** The one invoice to be done with before there can be another. */
  const invoice = $derived(record && live ? unresolvedOf(record)[0] : undefined);
  /** The code to pay, after "Show code to pay" read the inbox: until when, and for which invoice. */
  let shown = $state.raw<{ hash: string; until: number; ends: number } | null>(null);
  const secondsLeft = $derived(shown ? Math.max(0, Math.ceil(Math.min(shown.until - now, (shown.ends - tick) / 1000))) : 0);
  const showing = $derived(!!shown && step === 'pay' && invoice?.hash === shown.hash && secondsLeft > 0);
  /** Counts the presses of "Check for an answer": a reveal from before one of them shows nothing. */
  let checks = 0;
  let revealing = $state(false);
  const request = $derived(record?.request);
  /** This TV can fetch an invoice itself; otherwise the shop has to send a new request. */
  const canRetry = $derived(!!record && (request ? !!request.lightning && !looksLikeInvoice(request.lightning) && (request.expiresAt ?? Infinity) > now : record.pays === 'lightning-address'));
  const shipping = $derived(messages.filter((m): m is MessageOf<'shipping'> => m.type === 'shipping').at(-1));
  // A note that has run out goes with the clock, not only with the next reading.
  const said = $derived(messages.filter((m) => m.note && (m.expiresAt === null || m.expiresAt > now)).at(-1)?.note ?? '');
  /** Every invoice a proof could still turn up for, also those said not to be paid. */
  const unproven = $derived(record && live ? record.attempts.filter((a) => !a.provenAt && !untold(record, a.hash)) : []);
  const clock = (s: number) => new Date(s * 1000).toLocaleString('en-GB', s - now > 12 * 3600 ? { dateStyle: 'medium', timeStyle: 'short' } : { timeStyle: 'short' });

  /** Where "I've paid" is, from its own delivery. */
  const claimSays = (d: ReturnType<typeof deliveryOf>) => d === 'sent' ? 'Its inbox relay accepted your message.' : d === 'unconfirmed' ? `Your message went out. ${UNCONFIRMED}`
    : d === 'waiting' ? 'Your message isn’t in its inbox yet. This TV keeps trying.' : 'You can tell it that you’ve paid.';
  /** In place of a code to pay: where this order is, in words. */
  const view = $derived.by((): { title: string; lines: string[]; good?: boolean } => {
    const other = invoice ? [`This TV also showed an invoice for ${app.satsWithFiat(invoice.amountSats)}. If you paid that too, say so here.`] : [];
    const r = record!, agreed = app.satsWithFiat(agreedOf(r)), paid = app.satsWithFiat(sumOf(proven));
    // Each receipt's own delivery; with more than one, a line each, naming its invoice.
    const receiptSays = (a: PaymentAttempt): string => {
      const d = deliveryOf(r, 'receipt', a.hash);
      return d === 'sent' ? 'The shop’s inbox relay accepted your receipt, with the proof.' : d === 'unconfirmed' ? `Your receipt went out, with the proof. ${UNCONFIRMED}` : 'The receipt isn’t in the shop’s inbox yet. This TV keeps trying.';
    };
    const receipts = proven.length > 1 ? proven.map((a) => `Receipt for ${app.satsWithFiat(a.amountSats)}, payment hash ${shortHash(a)}: ${receiptSays(a)}`) : proven.map(receiptSays);
    switch (step) {
      case 'practice': return { title: 'DRY RUN', lines: ['Nothing was sent. With a real order, the shop’s Lightning invoice appears here as a QR code.'] };
      case 'unclear': return { title: 'Needs checking', lines: ['An older version of this app made this order, and didn’t keep enough to go on with it here.', 'Ask the shop whether it has the order, and look in your wallet for a payment.'] };
      case 'cancelled': return { title: 'Cancelled', lines: [r.cancelled === 'shop' ? 'The shop cancelled this order. Don’t pay for it any more.' : r.cancelNotice === 'sent' ? 'The shop’s inbox relay accepted your cancellation.' : r.cancelNotice ? (deliveryOf(r, 'cancel') === 'unconfirmed' ? `Your cancellation went out. ${UNCONFIRMED}` : 'The shop hasn’t been told yet. This TV keeps trying.') : 'The order never reached the shop, so there was nothing to tell it.', ...(invoice ? ['If you paid its invoice all the same, enter the proof of payment here.'] : [])] };
      case 'cancelled-reported': return { title: 'Payment reported after cancellation', lines: [`${app.satsWithFiat(invoice!.amountSats)}. There is no proof of it here. Look in your wallet, and enter the proof of payment if it has one.`] };
      case 'cancelled-paid': return { title: 'Cancelled, but paid', lines: [`${paid} went through. Only the shop can give it back.`, ...receipts, ...other] };
      case 'paid': return { title: 'Paid ✓', lines: [paid, ...receipts, ...other], good: true };
      case 'paid-other': return { title: 'Paid, but not the agreed amount', lines: [`Paid: ${paid}`, `Agreed: ${agreed}`, 'That is between you and the shop now: this TV shows no more invoices for this order.', ...receipts, ...other] };
      case 'closed': return { title: 'Closed on this TV', lines: ['You closed this order here. The shop wasn’t told.', 'What it says later still shows here when you check, but there is nothing more to pay on this TV.'] };
      case 'received': return { title: 'Received', lines: ['You said you’ve received it. That is kept on this TV only, and the order is finished.'], good: true };
      case 'completed': return { title: 'Completed', lines: ['The shop says the order is completed. There is nothing more to pay on this TV.'], good: true };
      case 'sending': return deliveryOf(r, 'order') === 'unconfirmed'
        ? { title: 'Delivery not confirmed', lines: [`Your order went out. ${UNCONFIRMED} There is nothing to pay until the shop answers.`] }
        : { title: 'Not delivered yet', lines: ['The shop’s inbox hasn’t taken the order so far. This TV keeps trying for a day. There is nothing to pay.'] };
      case 'moved-on': return r.orderStatus === 'confirmed'
        ? { title: 'The shop says it’s paid', lines: ['That’s the shop’s word: this TV has no proof of a payment.'], good: true }
        : { title: `The shop says: ${statusLabel(r.orderStatus!)}`, lines: ['That’s about the order, and not proof of a payment. If the shop still wants paying, it sends a payment request.'], good: true };
      case 'reported': return { title: invoice!.settledAt ? 'The payment provider says it’s paid' : 'You said you’ve paid', good: true, lines: [app.satsWithFiat(invoice!.amountSats), `There is no proof of it here, so the shop has no receipt. ${claimSays(deliveryOf(r, 'paid', invoice!.hash))}`] };
      case 'ran-out': return { title: 'Did you pay?', lines: [`The invoice for ${app.satsWithFiat(invoice!.amountSats)} has run out. Don’t pay it any more.`, 'Look in your wallet before you answer. Until you do, this TV shows no other invoice.'] };
      case 'telling': return { title: 'Telling the shop first', lines: [deliveryOf(r, 'payment-request', invoice!.hash) === 'unconfirmed'
        ? `The invoice is ready, and your message about it went out. ${UNCONFIRMED} It appears here once a relay confirms it. Nothing to pay until then.`
        : 'The invoice is ready, but the shop doesn’t know about it yet. It appears here once the shop’s inbox relay has the message. Nothing to pay until then.'] };
      case 'superseded': return { title: 'Don’t pay the last code', lines: [request && request.amountSats !== invoice!.amountSats ? `The shop now asks for ${app.satsWithFiat(request.amountSats)} instead of ${app.satsWithFiat(invoice!.amountSats)}.` : (request?.expiresAt ?? Infinity) <= now ? 'The shop’s request has run out.' : 'The shop has sent a newer payment request.', `A wallet that scanned the code can still pay it until ${clock(invoice!.expiresAt)}. After that, this TV asks you whether you did, and shows no other code until you answer. If you have paid it, say so now.`] };
      case 'pay': return { title: 'Ready to pay', lines: [app.satsWithFiat(invoice!.amountSats), 'Press “Show code to pay”. This TV first reads the shop’s latest messages, in case it has changed or cancelled the order, and then shows the code for up to 90 seconds.', ...(trouble ? [trouble] : [])] };
      case 'new-price': return { title: 'The shop has another price', lines: [`You agreed to ${agreed}.`, `It asks for ${app.satsWithFiat(request!.amountSats)}.`] };
      case 'declined': return { title: 'You said no to the new price', lines: [`It was ${app.satsWithFiat(request!.amountSats)}. This TV waits for a new request from the shop. You can also cancel.`] };
      case 'stuck': return { title: 'No invoice to pay', lines: [r.problem!] };
      case 'answered': return { title: request ? 'Getting the invoice' : 'The shop has answered', lines: [request ? 'Check for an answer if it doesn’t appear.' : 'It hasn’t asked for payment yet. There is nothing to pay.'] };
      default: return { title: 'Waiting for the shop', lines: ['Your order is in its inbox. Some shops can’t read these orders yet, and this TV can’t tell. There is nothing to pay until it answers.', 'You can wait as long as you like, or cancel.'] };
    }
  });

  async function buyAgain() {
    if (!record) return;
    reordering = true;
    try { await app.buyAgain(record); } finally { reordering = false; }
  }

  /** Run one action: whatever it returns or throws is shown, and the buttons wait for it. */
  /** `say`: a toast once it's done; or, for a message, what its own saved status says then (see ownSay). */
  async function act(job: () => Promise<string | void>, say: string | (() => { text: string; ok: boolean } | null) = '') {
    const same = app.samePerson();
    busy = true;
    try {
      const waiting = await job();
      if (!same()) return;
      const own = typeof say === 'function' ? say() : null, r = app.myOrder(orderId), off = !!r && stoppedRetrying(r, Date.now() / 1000);
      if (own) app.toast(retrying(own.text, off), own.ok ? 'ok' : undefined);
      else if (waiting) app.toast(retrying(waiting, off));
      else if (typeof say === 'string' && say) app.toast(say, 'ok');
    } catch (e) {
      if (same()) app.toast((e as Error).message, 'error');
    } finally {
      busy = false;
    }
  }
  const ACCEPTED = 'The shop’s inbox relay accepted it';

  async function check(quiet = false) {
    // The code goes at once, whatever the check finds: only a new "Show code to pay" brings it back.
    shown = null;
    checks++;
    if (!live || checking) return;
    const same = app.samePerson();
    checking = true;
    try {
      trouble = await app.orders.check(orderId);
      if (!same()) return;
      const r = app.myOrder(orderId);
      messages = r ? app.orders.conversation(orderId) : [];
      if (!quiet && trouble) app.toast(trouble, 'error');
      else if (!quiet && !r?.answered) app.toast('No answer from the shop yet.');
    } catch (e) {
      trouble = `Couldn’t check: ${(e as Error).message}`;
      if (!quiet && same()) app.toast(trouble, 'error');
    } finally {
      checking = false;
    }
  }

  /** Read everything, then show the code for a short while. Nothing is read while it is up. */
  async function reveal() {
    if (revealing) return;
    const same = app.samePerson(), before = checks;
    revealing = true;
    try {
      const r = await app.orders.show(orderId);
      if (!same()) return;
      messages = app.myOrder(orderId) ? app.orders.conversation(orderId) : [];
      trouble = 'problem' in r ? r.problem : '';
      if ('problem' in r) { if (r.problem) app.toast(r.problem, 'error'); }
      else if (before === checks) shown = { hash: r.hash, until: r.until, ends: performance.now() + r.seconds * 1000 };
    } catch (e) {
      if (same()) app.toast((e as Error).message, 'error');
    } finally {
      revealing = false;
    }
  }
  // Once it is gone, it stays gone until it is asked for again.
  $effect(() => { if (shown && !showing) shown = null; });

  let polling = false;
  async function poll() {
    if (polling || step !== 'pay' || !invoice?.verifyUrl) return;
    polling = true;
    try { if (await app.orders.pollPayment(orderId)) app.toast('Paid, and proven', 'ok'); } catch { /* asked again in a moment */ } finally { polling = false; }
  }
  const timers = [setInterval(() => { now = Date.now() / 1000; tick = performance.now(); }, 1000), setInterval(() => void poll(), 5000)];
  const closed = app.orders.pageOpen();
  onMount(() => { if (live && app.signer) void check(true); });
  onDestroy(() => { timers.forEach(clearInterval); closed(); });

  const resend = () => act(async () => {
    await app.orders.work(orderId);
    const r = app.myOrder(orderId);
    if (!r || !hasWork(r)) return '';
    // A correction held for the buyer's answer isn't sent by trying again: answering sends it. Only its shop wrap
    // waits, and its buyer's copy if that shop wrap never left; a copy of one that may have arrived still goes.
    const held = r.attempts.filter((a) => a.reopened && a.correction === 'pending'), heldHash = new Set(held.map((a) => a.hash));
    const heldWraps = new Set(r.outbox.filter((o) => o.to === 'shop' && o.what === 'unpaid' && heldHash.has(o.hash!)).map((o) => o.wrap.id));
    const untried = new Set(r.outbox.filter((o) => heldWraps.has(o.wrap.id) && !o.tried).map((o) => o.wrap.id));
    const copies = r.outbox.some((o) => o.to === 'me' && !(o.of && untried.has(o.of))) || !!r.copiesOwed?.some((c) => !untried.has(c.shopWrap));
    // Each message from its own saved evidence, also one not signed yet: one tried with no answer may well be
    // with the shop already; only one never tried, or clearly refused, isn't.
    const left = undelivered(r, (what, hash) => what === 'unpaid' && heldHash.has(hash));
    const unsure = left.filter((d) => d === 'unconfirmed').length, notYet = left.length - unsure;
    const status = notYet && unsure ? `${notYet === 1 ? 'One of your messages isn’t' : `${notYet} of your messages aren’t`} in the shop’s inbox yet. For ${unsure === 1 ? 'another' : `${unsure} others`}: ${UNCONFIRMED}`
      : notYet ? 'Not through yet. This TV keeps trying.' : unsure ? UNCONFIRMED : '';
    if (!held.length) return status || (copies ? 'Your copy is being sent.' : '');
    const answer = `Answer the question about invoice ${shortHash(held[0]!)} (${app.satsWithFiat(held[0]!.amountSats)}) first.`;
    return [status, copies && !status ? 'Your copy is being sent.' : '', answer].filter(Boolean).join(' ');
  }, 'Nothing is waiting to be sent any more'); // accepted, or no longer needed

  /** Each "I didn't pay" still on its way to the shop, and where it is; one held for an answer has its own question. */
  const corrections = $derived(record && live ? record.attempts.filter((a) => !a.reopened && a.correction === 'pending').map((a) => {
    const about = `Your “I didn’t pay” for ${app.satsWithFiat(a.amountSats)}, payment hash ${shortHash(a)}`;
    return deliveryOf(record, 'unpaid', a.hash) === 'unconfirmed' ? `${about} went out. ${UNCONFIRMED}` : `${about} isn’t in the shop’s inbox yet. This TV keeps trying.`;
  }) : []);
  /** Enough of the payment hash to tell two invoices for the same amount apart in a wallet. */
  const shortHash = (a: PaymentAttempt) => `${a.hash.slice(0, 6)}…${a.hash.slice(-6)}`;
  const which = (a: PaymentAttempt) => `${app.satsWithFiat(a.amountSats)}, payment hash ${shortHash(a)} (find this in your wallet)`;

  // Each dialog is about the invoice that was on screen when it opened, whatever arrives meanwhile.
  function sayPaid(a: PaymentAttempt) {
    // Where nothing new goes to the shop, it says so: no promise of a message.
    const quiet = !!record && quietWithdrawal(record, a);
    const what = !quiet ? 'The shop gets a message from you, not a receipt, and checks its own wallet.'
      : over ? 'This withdraws your “I didn’t pay” for this invoice here. Pressing this sends the shop nothing. If a payment proof arrives later, its receipt still goes to the shop.'
        : 'This withdraws your “I didn’t pay” for this invoice here. The shop already has your message that you’ve paid, so nothing new is sent.';
    app.router.openDialog({
      kind: 'confirm', title: 'Have you paid?',
      body: `Say yes only if your wallet shows that the payment of ${which(a)} went through. ${what} If your wallet shows a proof of payment, you can enter that instead.`,
      // What the confirmed action came to decides the toast, not what was true when the dialog opened: only
      // withdrawn here, its own words; otherwise the claim's delivery.
      confirmLabel: 'Yes, I’ve paid', cancelLabel: 'Not yet', onConfirm: () => {
        let said = '';
        return act(async () => (said = await app.orders.sayPaid(orderId, a.hash)), () => ([WITHDRAWN_SURE, WITHDRAWN_UNSURE].includes(said) ? null : ownSay(app.history.get(orderId), 'paid', a.hash)));
      },
    });
  }
  function enterProof(list: PaymentAttempt[]) {
    const about = list.length === 1 ? `For the payment of ${list[0]!.amountSats.toLocaleString('en')} sats` : 'For any of this order’s payments';
    app.router.openDialog({
      kind: 'keyboard', title: 'Proof of payment', submitLabel: 'Check it',
      hint: `${about}. Your wallet shows it with the payment, as “preimage” or “proof”: 64 letters and numbers.`,
      // The toast is about the invoice this proof turned out to be for, and nothing else.
      onSubmit: (v) => { let hash = ''; return act(async () => { const p = await app.orders.prove(orderId, v); hash = p.hash; return p.waiting; }, () => ownSay(app.history.get(orderId), 'receipt', hash)); },
    });
  }
  function notPaid(a: PaymentAttempt) {
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Sure you haven’t paid?',
      body: `Look in your wallet first. If the payment of ${which(a)} went through, or is still on its way, you’d pay twice. This TV can’t take a payment back.`,
      confirmLabel: 'I haven’t paid', cancelLabel: 'Go back', onConfirm: () => act(() => app.orders.sayNotPaid(orderId, a.hash), () => ownSay(app.history.get(orderId), 'unpaid', a.hash)),
    });
  }
  function cancel() {
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Cancel this order?',
      body: 'The shop is told that you cancelled. If you have already paid, or a payment is on its way, don’t cancel: say that you’ve paid instead.',
      // What is said follows what is saved once it's done, whatever happened while the dialog was open.
      confirmLabel: 'Cancel the order', cancelLabel: 'Keep it', onConfirm: () => act(() => app.orders.cancel(orderId), () => ownSay(app.history.get(orderId), 'cancel')),
    });
  }
  function closeHere() {
    app.router.openDialog({
      kind: 'confirm', title: 'Close this order on this TV?',
      body: 'This only stops waiting here; it tells the shop nothing. Whatever the shop says later is still shown when you check, but no code to pay is shown for it again. Then you can order again.',
      confirmLabel: 'Close it on this TV', cancelLabel: 'Keep waiting', onConfirm: () => act(() => app.orders.closeHere(orderId), 'Closed on this TV. You can order again.'),
    });
  }
  function write() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Message the shop', submitLabel: 'Send',
      hint: 'About this order. Only the shop can read it. Your phone asks you to approve it.',
      onSubmit: (v) => act(() => app.orders.say(orderId, v), ACCEPTED),
    });
  }
  const askForAnother = () => act(() => app.orders.say(orderId, `The payment request for order ${orderId} can’t be paid any more. Please send a new Lightning invoice for ${agreedOf(record!)} sats.`), ACCEPTED);
  /** Paid for a cancelled order, twice, or another amount: the shop is the only one who can put it right. */
  const askToSettle = () => act(() => app.orders.say(orderId, `I paid ${sumOf(proven)} sats for order ${orderId} (payment hash ${proven.map((a) => a.hash).join(', ')}). ${record!.cancelled ? 'The order was cancelled.' : `The agreed total is ${agreedOf(record!)} sats.`} How would you like to settle this?`), ACCEPTED);
</script>

<section class="screen">
  {#if !record}<p class="empty">{app.userPubkey ? 'This account has no such order on this TV.' : 'Sign in with your phone to see your orders.'}</p>
  {:else}
    <h1>Order {record.orderId.slice(0, 8)}</h1>
    <div class="cols">
      <div class="pay">
        {#if showing && invoice}
          <QrCode text={invoiceCode(invoice.invoice)} size="28rem" />
          <p class="price big">{app.satsWithFiat(invoice.amountSats)}</p>
          <p data-key="countdown">The code hides in {secondsLeft} {secondsLeft === 1 ? 'second' : 'seconds'}.</p>
          <p class="warn">If the shop cancels while this is showing, this TV can’t take the code back.</p>
          <p class="small">{invoice.provider ? `Paid to ${invoice.provider.host}, the provider the shop chose. It calls this payment “${invoice.provider.description}”.` : `Invoice sent by the shop, made by the Lightning node ${invoice.payee.slice(0, 8)}…${invoice.payee.slice(-6)}.`} This TV can’t prove that the money reaches the shop.</p>
          <p class="muted">Scan with your phone’s Lightning wallet to pay. {invoice.verifyUrl ? 'This screen updates when it’s paid.' : 'Then press “I’ve paid”: this TV can’t see the payment itself.'}</p>
        {:else}
          <div class="placeholder" class:good={view.good}><strong>{view.title}</strong>{#each [...view.lines, ...corrections].map((l) => retrying(l, stopped)) as l (l)}<span>{l}</span>{/each}</div>
        {/if}
      </div>
      <div class="stack">
        <span class="mode-label" class:live>{live ? 'LIVE order' : step === 'unclear' ? 'From an older version' : 'DRY RUN: never sent'}</span>
        <p><ShopName pubkey={record.merchant} /></p>
        {#each record.lines as l (l.address)}<p>{l.quantity} × {l.title}</p>{/each}
        <p>Total <span class="price">{app.satsWithFiat(agreedOf(record))}</span></p>
        <p>Status: <strong>{progress(record, now)}</strong></p>
        {#if record.orderStatus && (record.shippingStatus || over)}<p class="small muted" data-key="shop-word">The shop’s latest word on the order: {statusLabel(record.orderStatus)}</p>{/if}
        {#if shipping?.tracking}<p>Tracking: {shipping.carrier ? `${shipping.carrier} ` : ''}{shipping.tracking}</p>{/if}
        {#if shipping?.eta}<p>Expected by {new Date(shipping.eta * 1000).toLocaleDateString('en-GB', { dateStyle: 'medium' })}</p>{/if}
        {#if said}<p class="muted">Shop says: “{said}”</p>{/if}
        {#if over}<p data-key="nostr-app">This order is finished. To write to the shop, use your Nostr app.</p>{/if}
        <!-- Whatever the order's step or state: the correction waits for this answer, and nothing else can give it. -->
        {#if live}
          {#each record.attempts.filter((x) => x.reopened && !x.provenAt) as a (a.hash)}
            <div class="stack" data-key="reopened">
              <p>The payment provider now says the invoice for {which(a)} was paid, after you said you hadn’t paid it. Did you pay this invoice?</p>
              <div class="row">
                <button class="btn" data-focusable data-key="reopened-paid" disabled={busy} onclick={() => sayPaid(a)}>I’ve paid</button>
                <button class="btn" data-focusable data-key="reopened-not-paid" disabled={busy} onclick={() => notPaid(a)}>I didn’t pay it</button>
              </div>
            </div>
          {/each}
          <!-- Each claim of payment that stands can be taken back, whatever the order's step or state. -->
          {#each record.attempts.filter((x) => claimStands(x) && x.expiresAt <= now && x.hash !== invoice?.hash) as a (a.hash)}
            <div class="stack" data-key="claimed">
              <p>You said you’ve paid the invoice for {which(a)}.</p>
              <div class="row"><button class="btn" data-focusable data-key="claim-not-paid" disabled={busy} onclick={() => notPaid(a)}>I didn’t pay it</button></div>
            </div>
          {/each}
        {/if}
        <div class="row">
          {#if step === 'pay' && !showing}<button class="btn primary" data-focusable data-key="show" disabled={busy || revealing} onclick={reveal}>{revealing ? 'Reading the shop’s messages…' : 'Show code to pay'}</button>{/if}
          {#if step === 'new-price' && request}
            <button class="btn primary" data-focusable data-key="accept" disabled={busy} onclick={() => act(() => app.orders.answerPrice(orderId, request.id, 'agreed'))}>Accept {request.amountSats.toLocaleString('en')} sats</button>
            <button class="btn" data-focusable data-key="decline" disabled={busy} onclick={() => act(() => app.orders.answerPrice(orderId, request.id, 'declined'))}>Don’t accept</button>
          {/if}
          {#if invoice && !invoice.reopened && invoice.expiresAt <= now && (claimStands(invoice) || (over ? mayHaveTold(invoice) && !invoice.correction : ['ran-out', 'reported', 'moved-on'].includes(step)))}<button class="btn" class:primary={step === 'ran-out'} data-focusable data-key="not-paid" disabled={busy} onclick={() => notPaid(invoice)}>I didn’t pay it</button>{/if}
          {#if step === 'stuck' && canRetry}<button class="btn primary" data-focusable data-key="retry" disabled={busy} onclick={() => act(() => app.orders.retry(orderId))}>Try again</button>
          {:else if step === 'stuck'}<button class="btn primary" data-focusable data-key="ask-again" disabled={busy} onclick={askForAnother}>Ask the shop for a new one</button>{/if}
          {#if invoice && !invoice.reopened && !over && step !== 'telling' && !invoice.saidPaidAt}<button class="btn" data-focusable data-key="paid" disabled={busy} onclick={() => sayPaid(invoice)}>{invoice.settledAt ? 'Tell the shop I’ve paid' : 'I’ve paid'}</button>{/if}
          {#if unproven.length}<button class="btn" data-focusable data-key="proof" disabled={busy} onclick={() => enterProof(unproven)}>Enter proof of payment</button>{/if}
          {#if !over && (step === 'paid-other' || step === 'cancelled-paid')}<button class="btn" data-focusable data-key="settle" disabled={busy} onclick={askToSettle}>Ask the shop to put it right</button>{/if}
          {#if live && !over}<button class="btn" data-focusable data-key="write" disabled={busy} onclick={write}>Message the shop</button>{/if}
          {#if live && hasWork(record)}<button class="btn" data-focusable data-key="resend" disabled={busy} onclick={resend}>{busy ? 'Sending…' : 'Send again now'}</button>{/if}
          <!-- Never disabled: the highlight starts here, and must not slide on to a button that does something. -->
          {#if live}<button class="btn" data-focusable data-autofocus data-key="check" aria-busy={checking} onclick={() => check()}>{checking ? 'Checking…' : 'Check for an answer'}</button>{/if}
          {#if live && canReceive(record)}<button class="btn" data-focusable data-key="received" disabled={busy} onclick={() => act(() => app.orders.received(orderId), 'Marked as received. You can order again.')}>I’ve received it</button>{/if}
          {#if live && canClose(record, now)}<button class="btn" data-focusable data-key="close-here" disabled={busy} onclick={closeHere}>Close this order on this TV</button>{/if}
          {#if canCancel(record, now)}<button class="btn" data-focusable data-key="cancel" disabled={busy} onclick={cancel}>Cancel order</button>{/if}
          <button class="btn" data-focusable data-key="buy-again" disabled={reordering || !record.lines.length} onclick={buyAgain}>{reordering ? 'Checking the shop…' : 'Buy again'}</button>
          <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'orders' })}>All orders</button>
          {#if step === 'practice'}<button class="btn" data-focusable data-key="delete" onclick={() => act(async () => { app.history.remove(record.orderId); app.historyChanged(); app.router.tabTo({ name: 'orders' }); })}>Delete practice order</button>{/if}
        </div>
      </div>
    </div>
  {/if}
</section>

<style>
  .cols { display: grid; grid-template-columns: auto 1fr; gap: 4rem; align-items: start; }
  .pay { display: grid; gap: 1rem; justify-items: center; max-width: 44rem; }
  .placeholder { width: 36rem; min-height: 36rem; background: var(--surface); border-radius: calc(var(--radius) * 1.5); display: grid; place-content: center; gap: 1rem; padding: 3rem; text-align: center; color: var(--muted); }
  .placeholder strong { font-size: 2.6rem; color: var(--dry); }
  .placeholder.good strong { color: var(--fg); }
  .big { font-size: 2.4rem; }
  .warn { color: var(--warn); }
</style>
