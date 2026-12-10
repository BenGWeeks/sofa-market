<script lang="ts">
  /**
   * Sign in with a NIP-46 remote signer only: scan the nostrconnect:// QR with the signer app on
   * the phone (e.g. Amber), or type/paste a bunker:// link. An nsec is refused outright.
   *
   * With ordering off, signing in only says who you are: only the public key is asked for, the
   * signer is let go as soon as it has answered, and only the key is kept (see `app.adoptIdentity`).
   *
   * An answer counts only if this sign-in is still the dialog on screen. One that comes after
   * Cancel, Back or a new attempt is thrown away and its signer let go: nothing is adopted, and
   * no other dialog is closed.
   */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { ORDERING } from '../lib/ordering';
  import { bunkerIdentity, connectBunker, pairIdentity, release, startPairing, type RemoteSigner, type SavedSession } from '../lib/nostr/signer';
  import QrCode from './QrCode.svelte';
  import Frame from './Frame.svelte';

  type Signed = { signer: RemoteSigner; saved: SavedSession } | { pubkey: string };
  /** This dialog, as the router holds it: still there, and on top, or the answer is too late. */
  const me = app.router.dialogs.at(-1);
  const current = () => app.router.dialogs.at(-1) === me;

  let pairing = $state<{ uri: string; cancel(): void } | null>(null);
  let status = $state('Scan this with your signer app (for example Amber), then approve on your phone.');
  let failed = $state(false);
  let attempt = 0, alive = true;

  /** Use what a signer gave, if it still may be; otherwise let it go. */
  function finish(got: Signed, valid: boolean): void {
    if (!valid || !current()) { if ('signer' in got) void release(got.signer); return; }
    if ('signer' in got) app.adopt(got.signer, got.saved); else app.adoptIdentity(got.pubkey);
    app.toast('Signed in with your phone', 'ok');
    void app.router.closeDialog();
  }

  function begin() {
    failed = false;
    pairing?.cancel();
    const mine = ++attempt, valid = () => alive && mine === attempt;
    try {
      if (ORDERING) {
        const p = startPairing({ relays: app.config.signerRelays });
        pairing = p;
        p.session.then((got) => finish(got, valid()), () => { if (valid()) fail(); });
      } else {
        const p = pairIdentity({ relays: app.config.signerRelays });
        pairing = p;
        p.pubkey.then((pubkey) => finish({ pubkey }, valid()), () => { if (valid()) fail(); });
      }
    } catch (e) {
      failed = true;
      status = (e as Error).message;
    }
  }
  function fail() {
    failed = true;
    status = 'No answer from a signer. Try again, or use a bunker:// link.';
  }
  onMount(() => {
    begin();
    return () => { alive = false; attempt++; pairing?.cancel(); };
  });

  function useBunker() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Enter a bunker:// link', submitLabel: 'Connect', secret: true,
      hint: 'From your signer app: “bunker://…”. Never enter your nsec (private key): it will be refused.',
      // The keyboard has closed by now, so this sign-in is on top again (as another copy of this dialog).
      onSubmit: async (value) => {
        try {
          finish(ORDERING ? await connectBunker(value) : { pubkey: await bunkerIdentity(value) }, true);
        } catch (e) {
          if (current()) app.toast((e as Error).message, 'error');
        }
      },
    });
  }
</script>

<Frame title="Sign in with your phone" wide>
  <div class="pair">
    {#if pairing}<QrCode text={pairing.uri} size="30rem" />{/if}
    <div class="stack">
      <p class:muted={!failed}>{status}</p>
      {#if ORDERING}
        <p class="muted small">Your key stays on your phone. Sofa Market only asks it to sign orders, payment receipts and notes you choose to share, and to encrypt your delivery details for the shop.</p>
      {:else}
        <p class="muted small">Sign in with your phone to show your name and picture. The TV never signs or posts anything.</p>
      {/if}
      <div class="row">
        <button class="btn" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Cancel</button>
        {#if failed}<button class="btn" data-focusable onclick={begin}>Try again</button>{/if}
        <button class="btn" data-focusable onclick={useBunker}>Use bunker://</button>
      </div>
    </div>
  </div>
</Frame>

<style>
  .pair { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
</style>
