<script lang="ts">
  /** A QR code to carry on with a listing on your phone. Nothing is signed, sent or paid here. */
  import { app } from '../lib/app.svelte';
  import type { Dialog } from '../lib/nav/router.svelte';
  import Frame from './Frame.svelte';
  import QrCode from './QrCode.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'phone' }> } = $props();
</script>

<Frame title={dialog.marketplace ? `Open it on ${dialog.marketplace}` : 'Open it in a Nostr app'} wide>
  <div class="two">
    <QrCode text={dialog.text} size="30rem" />
    <div class="stack">
      <p class="name">{dialog.product}</p>
      {#if dialog.marketplace}
        <p>Point your phone’s camera at the code. It opens this listing on {dialog.marketplace}’s own website, where you can buy it.</p>
        <p class="small muted">{new URL(dialog.text).host}</p>
      {:else}
        <p>This shop doesn’t say which marketplace it uses, so this is a Nostr link, not a web page.</p>
        <p>Your phone needs a Nostr app that shows listings, such as Amethyst. Scan the code with that app, or with the camera if the app is installed.</p>
      {/if}
      <p class="small muted">Your TV doesn’t order or pay for anything.</p>
      <div class="row"><button class="btn" data-focusable onclick={() => app.router.back()}>Done</button></div>
    </div>
  </div>
</Frame>

<style>
  .two { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .stack { gap: 1.6rem; font-size: 1.6rem; }
  .name { font-size: 1.9rem; font-weight: 700; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
</style>
