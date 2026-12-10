<script lang="ts" module>
  import type { PairingAttempt } from '../lib/nostr/signer';
  /**
   * The one sign-in attempt that may still count. It lives here, not in the dialog, because the
   * dialog is taken down while the bunker:// keyboard is over it and put up again after.
   */
  let current: PairingAttempt | null = null;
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
   * while this dialog is the one on top. Anything else is let go, and closes no other dialog.
   */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { ORDERING } from '../lib/ordering';
  import { PairingAttempt as Attempt, type Paired } from '../lib/nostr/signer';
  import QrCode from './QrCode.svelte';
  import Frame from './Frame.svelte';

  /** This dialog, as the router holds it. */
  const me = app.router.dialogs.at(-1);
  const onTop = () => app.router.dialogs.at(-1) === me;

  let uri = $state('');
  let status = $state('Scan this with your signer app (for example Amber), then approve on your phone.');
  let failed = $state(false);

  /** Make `a` the attempt that counts (cancelling any other), and act on its answer. */
  function track(a: PairingAttempt): void {
    if (current !== a) current?.cancel();
    current = a;
    a.result.then((got) => done(a, got), (e: Error) => {
      if (a !== current || a.cancelled) return;
      current = null;
      if (a.kind === 'bunker' || /invalid key/.test(e.message)) fail(e.message, true);
      else fail('No answer from a signer. Try again, or use a bunker:// link.');
    });
  }
  function done(a: PairingAttempt, got: Paired): void {
    if (a !== current || a.cancelled || !onTop()) { void a.release(); return; }
    current = null;
    if (ORDERING) app.adopt(a.keep(), got.saved);
    else if (!app.adoptIdentity(got.pubkey)) { void a.release(); fail('That signer sent an invalid key.', true); return; }
    app.toast('Signed in with your phone', 'ok');
    void app.router.closeDialog();
  }
  function fail(message: string, loud = false) {
    failed = true;
    status = message;
    if (loud) app.toast(message, 'error');
  }

  function begin() {
    failed = false;
    status = 'Scan this with your signer app (for example Amber), then approve on your phone.';
    try {
      const a = Attempt.qr({ relays: app.config.signerRelays, identityOnly: !ORDERING });
      uri = a.uri;
      track(a);
    } catch (e) {
      failed = true;
      status = (e as Error).message;
    }
  }
  /** Leaving: whatever is under way stops now, not when the dialog has gone. */
  function stop() { current?.cancel(); current = null; }

  onMount(() => {
    // Back from the bunker:// keyboard with a link being tried: that is the attempt, not a new QR.
    if (current?.kind === 'bunker' && !current.cancelled) status = 'Connecting to your signer…';
    else begin();
    return stop;
  });
  // Back cancels at once, before the page has gone back: keydown comes before the browser moves.
  // That includes Alt+Left, which is how Sofa sends the remote's Back and which the browser itself
  // acts on (so it is listened to here, in the capture phase, and left for the browser to do).
  function onKey(e: KeyboardEvent) {
    const back = ['Escape', 'BrowserBack', 'GoBack', 'Backspace'].includes(e.key) || (e.altKey && e.key === 'ArrowLeft');
    if (back && onTop()) stop();
  }

  function cancel() { stop(); void app.router.closeDialog(); }

  function useBunker() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Enter a bunker:// link', submitLabel: 'Connect', secret: true,
      hint: 'From your signer app: “bunker://…”. Never enter your nsec (private key): it will be refused.',
      // The keyboard has closed by now, so this sign-in is on top again.
      onSubmit: (value) => { if (onTop()) track(Attempt.bunker(value, !ORDERING)); },
    });
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<Frame title="Sign in with your phone" wide>
  <div class="pair">
    {#if uri}<QrCode text={uri} size="30rem" />{/if}
    <div class="stack">
      <p class:muted={!failed}>{status}</p>
      {#if ORDERING}
        <p class="muted small">Your key stays on your phone. Sofa Market only asks it to sign orders, payment receipts and notes you choose to share, and to encrypt your delivery details for the shop.</p>
      {:else}
        <p class="muted small">Sign in with your phone to show your name and picture. The TV never signs or posts anything.</p>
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
