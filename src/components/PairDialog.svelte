<script lang="ts" module>
  import { app } from '../lib/app.svelte';
  import { ORDERING } from '../lib/ordering';
  import type { PairingAttempt, Paired } from '../lib/nostr/signer';

  /**
   * The one sign-in attempt that may still count, and the dialog now on screen to tell about it.
   * Both live here, not in a dialog, because the dialog is taken down while the bunker:// keyboard is
   * over it and put up again after: an answer goes to whichever copy is showing then.
   */
  let current: PairingAttempt | null = null;
  interface View { onTop(): boolean; show(state: { status: string; failed: boolean; qr?: string }): void }
  let view: View | null = null;

  const SCAN = 'Scan this with your signer app (for example Amber), then approve on your phone.';
  const FULL = 'This TV already has 4 accounts. Sign out of one on the Account page, then add this one.';

  /** Make `a` the attempt that counts (cancelling any other), and act on its answer. */
  function track(a: PairingAttempt): void {
    if (current !== a) current?.cancel();
    current = a;
    if (a.kind === 'bunker') view?.show({ status: 'Connecting to your signer…', failed: false, qr: '' });
    a.result.then((got) => done(a, got), (e: Error) => {
      if (a !== current || a.cancelled) return;
      current = null;
      if (a.kind === 'bunker' || /invalid key/.test(e.message)) fail(e.message, true);
      else fail('No answer from a signer. Try again, or use a bunker:// link.');
    });
  }
  function done(a: PairingAttempt, got: Paired): void {
    if (a !== current || a.cancelled || !view?.onTop()) { void a.release(); return; }
    current = null;
    if (ORDERING) app.adopt(a.keep(), got.saved);
    else {
      // Another account, added: refused if this TV already has as many as it keeps.
      const full = app.accountsFull(got.pubkey);
      // How to reach the phone for Follow (never a secret of theirs) is kept with the account.
      const again = got.pubkey === app.userPubkey;
      if (full || !app.adoptIdentity(got.pubkey, got.saved)) { void a.release(); fail(full ? FULL : 'That signer sent an invalid key.', true); return; }
      if (again) { app.toast('Paired again', 'ok'); app.pairedForFollow(app.router.closeDialog()); return; }
    }
    app.toast('Signed in with your phone', 'ok');
    const closed = app.router.closeDialog();
    if (!ORDERING) app.pairedForFollow(closed);
  }
  /** It didn't work: say why, with Try again (a fresh QR) beside it. */
  function fail(message: string, loud = false) {
    view?.show({ status: message, failed: true, qr: '' });
    if (loud) app.toast(message, 'error');
  }
  /** Leaving: whatever is under way stops now, not when the dialog has gone. */
  function stop() { current?.cancel(); current = null; }
</script>

<script lang="ts">
  /**
   * Sign in with a NIP-46 remote signer only: scan the nostrconnect:// QR with the signer app on
   * the phone (e.g. Amber), or type/paste a bunker:// link. An nsec is refused outright.
   *
   * With ordering off, signing in only says who you are: only the public key is asked for, the
   * attempt lets go of everything as soon as it has answered, and only the key is kept.
   *
   * Each try is a PairingAttempt that owns all it opens. Starting another, Cancel, Back or closing
   * the dialog cancels it at once; an answer counts only from the current attempt, not cancelled,
   * while this dialog is the one on top. Anything else is let go, and closes no other dialog. A try
   * that fails, or is replaced while this shows, leaves Try again (a fresh QR) on screen.
   */
  import { onMount } from 'svelte';
  import { PairingAttempt as Attempt } from '../lib/nostr/signer';
  import QrCode from './QrCode.svelte';
  import Frame from './Frame.svelte';

  /** This dialog, as the router holds it. */
  const me = app.router.dialogs.at(-1);
  const onTop = () => app.router.dialogs.at(-1) === me;
  /** Opened to pair the signed-in account's phone again (Follow, or the Account page's Pair again). */
  const again = !ORDERING && !!app.userPubkey && me?.dialog.kind === 'pair' && !!me.dialog.again;

  let uri = $state('');
  let status = $state(SCAN);
  let failed = $state(false);
  const mine: View = { onTop, show: (s) => { status = s.status; failed = s.failed; if (s.qr !== undefined) uri = s.qr; } };

  function begin() {
    mine.show({ status: SCAN, failed: false });
    try {
      const a = Attempt.qr({ relays: app.config.signerRelays, identityOnly: !ORDERING });
      uri = a.uri;
      track(a);
    } catch (e) {
      mine.show({ status: (e as Error).message, failed: true, qr: '' });
    }
  }

  onMount(() => {
    view = mine;
    // Back from the bunker:// keyboard with a link being tried: that is the attempt, not a new QR.
    if (current?.kind === 'bunker' && !current.cancelled) mine.show({ status: 'Connecting to your signer…', failed: false, qr: '' });
    else begin();
    // Gone without pairing (Cancel, Back): a Follow that was waiting for it goes too. Not when the
    // bunker:// keyboard is only over it: this sign-in is still there, under it, and comes back.
    return () => { if (view === mine) view = null; stop(); if (!app.router.dialogs.includes(me!)) app.pairingGivenUp(); };
  });
  // Back cancels at once, before the page has gone back: keydown comes before the browser moves.
  // That includes Alt+Left, which is how Sofa sends the remote's Back and which the browser itself
  // acts on (so it is listened to here, in the capture phase, and left for the browser to do).
  // Only the exact keys the app itself takes as Back: Alt+Left alone, the others with no Alt, Ctrl or
  // Meta (App ignores those, so they'd cancel a QR that stays on screen).
  // A held key's repeats are not a new Back (the one that closed the keyboard may still be repeating);
  // a repeated Alt+Left is the browser's, so it is stopped here: one Back per press, never a second.
  function onKey(e: KeyboardEvent) {
    const altLeft = e.key === 'ArrowLeft' && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey;
    const back = altLeft || (['Escape', 'BrowserBack', 'GoBack', 'Backspace'].includes(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey);
    if (e.repeat) { if (altLeft) e.preventDefault(); return; }
    if (back && onTop()) stop();
  }

  function cancel() { stop(); void app.router.closeDialog(); }

  function useBunker() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Enter a bunker:// link', submitLabel: 'Connect', secret: true,
      hint: 'From your signer app: “bunker://…”. Never enter your nsec (private key): it will be refused.',
      // The keyboard has closed by now, so this sign-in is on top again (as another copy of this dialog).
      onSubmit: (value) => { if (onTop()) track(Attempt.bunker(value, !ORDERING)); },
    });
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<Frame title={again ? 'Pair your phone again' : app.userPubkey && !ORDERING ? 'Add an account' : 'Sign in with your phone'} wide>
  <div class="pair">
    {#if uri}<QrCode text={uri} size="30rem" />{/if}
    <div class="stack">
      <p class:muted={!failed}>{status}</p>
      {#if ORDERING}
        <p class="muted small">Your key stays on your phone. Sofa Market asks it to lock your order messages so only the shop (and your own copy) can read them, and your saved addresses so only you can, to open the shop’s answers, and to log in to your own inbox relays when they ask. It doesn’t ask to sign anything public.</p>
      {:else}
        <p class="muted small">Sign in with your phone to show your name and picture, and to follow shops. The TV asks your phone to sign only a change to your follow list, when you press Follow, and posts nothing else.</p>
      {/if}
      <div class="row">
        <button class="btn" data-focusable data-autofocus onclick={cancel}>Cancel</button>
        {#if failed}<button class="btn" data-focusable onclick={begin}>Try again</button>{/if}
        <button class="btn" data-focusable onclick={useBunker}>Use bunker://</button>
      </div>
    </div>
  </div>
</Frame>

<style>
  .pair { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
</style>
