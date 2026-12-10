<script lang="ts">
  /** A QR code to carry on with a listing on your phone. Nothing is signed, sent or paid here. */
  import { onMount, tick } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { inStock } from '../lib/market/model';
  import { focusInitial } from '../lib/nav/focus';
  import type { Dialog } from '../lib/nav/router.svelte';
  import Frame from './Frame.svelte';
  import QrCode from './QrCode.svelte';
  import Seller from './Seller.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'phone' }> } = $props();
  let gone = $state(false);
  /** What the latest check found, once there has been one since this opened. */
  let news = $state.raw<{ product: string; unchecked: boolean; soldOut: boolean; text: string; marketplace: string | null }>();
  const now = $derived(news ?? dialog);
  // It was for sale a moment ago. While the code is up it follows the listing: a newer version gets
  // a new code, a check that fails says so, and if the shop takes it down the code goes too.
  onMount(() => app.catalog.watch(dialog.address, (c) => {
    if (c && !c.product) gone = true;
    else news = c?.product ? { product: c.product.title, unchecked: !c.sure, soldOut: !inStock(c.product), ...app.phoneLink(c.product) } : { product: now.product, text: now.text, marketplace: now.marketplace, soldOut: now.soldOut, unchecked: true };
  }));
  $effect(() => { if (gone) void tick().then(() => focusInitial()); });
</script>

<Frame title={gone ? 'No longer for sale' : now.marketplace ? `Open it on ${now.marketplace}` : 'Open it in a Nostr app'} wide>
  {#if gone}
    <div class="stack">
      <p class="name"><bdi>{now.product}</bdi></p>
      <p role="status">The shop has just taken this listing down, so there is nothing to open on your phone.</p>
      <div class="row"><button class="btn" data-focusable data-autofocus onclick={() => app.router.back()}>Done</button></div>
    </div>
  {:else}
  <div class="two">
    <QrCode text={now.text} size="30rem" />
    <div class="stack">
      <div>
        <p class="name"><bdi>{now.product}</bdi></p>
        <Seller pubkey={dialog.pubkey} />
      </div>
      {#if now.unchecked}<p class="warn">We couldn’t check whether this is still for sale.</p>{/if}
      {#if now.soldOut}<p class="warn" role="status">It’s sold out, so for now you can only look at it.</p>{/if}
      {#if now.marketplace}
        <p>Point your phone’s camera at the code. It opens this listing on {now.marketplace}’s own website{now.soldOut ? '' : ', where you can buy it'}.</p>
        <p class="small muted">{new URL(now.text).host}</p>
      {:else}
        <p>This shop doesn’t say which marketplace it uses, so this is a Nostr link, not a web page.</p>
        <p>Your phone needs a Nostr app that shows listings, such as Amethyst. Scan the code with that app, or with the camera if the app is installed.</p>
      {/if}
      <p class="small muted">Your TV doesn’t order or pay for anything.</p>
      <div class="row"><button class="btn" data-focusable onclick={() => app.router.back()}>Done</button></div>
    </div>
  </div>
  {/if}
</Frame>

<style>
  .two { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .stack { gap: 1.6rem; font-size: 1.6rem; }
  .warn { color: var(--warn); }
  .name { font-size: 1.9rem; font-weight: 700; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
</style>
