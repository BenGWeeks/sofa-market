<script lang="ts">
  /**
   * Sign in with a NIP-46 remote signer only: scan the nostrconnect:// QR with the signer app on
   * the phone (e.g. Amber), or type/paste a bunker:// link. An nsec is refused outright.
   */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { connectBunker, startPairing, type Pairing } from '../lib/nostr/signer';
  import QrCode from './QrCode.svelte';
  import Frame from './Frame.svelte';

  let pairing = $state<Pairing | null>(null);
  let status = $state('Scan this with your signer app (for example Amber), then approve on your phone.');
  let failed = $state(false);

  function begin() {
    failed = false;
    try {
      pairing = startPairing({ relays: app.config.signerRelays });
    } catch (e) {
      failed = true;
      status = (e as Error).message;
      return;
    }
    pairing.session.then(({ signer, saved }) => {
      app.adopt(signer, saved);
      app.toast('Signed in with your phone', 'ok');
      app.router.closeDialog();
    }).catch(() => {
      failed = true;
      status = 'No answer from a signer. Try again, or use a bunker:// link.';
    });
  }
  onMount(() => {
    begin();
    return () => pairing?.cancel();
  });

  function useBunker() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Enter a bunker:// link', submitLabel: 'Connect', secret: true,
      hint: 'From your signer app: “bunker://…”. Never enter your nsec (private key): it will be refused.',
      onSubmit: async (value) => {
        try {
          const { signer, saved } = await connectBunker(value);
          pairing?.cancel();
          app.adopt(signer, saved);
          app.toast('Signed in with your phone', 'ok');
          app.router.closeDialog();
        } catch (e) {
          app.toast((e as Error).message, 'error');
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
      <p class="muted small">Your key stays on your phone. Sofa Market asks it to lock your order messages so only the shop can read them, to open the shop’s answers, and to sign notes you choose to share.</p>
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
