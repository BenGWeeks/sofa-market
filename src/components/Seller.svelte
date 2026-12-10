<script lang="ts">
  /** Whose listing this is. Anyone can copy a shop's name and picture, but not its key. */
  import { app } from '../lib/app.svelte';
  import { keyFragment } from '../lib/market/faces';
  import Heart from './Heart.svelte';
  import ShopName from './ShopName.svelte';
  let { pubkey, known = '' }: { pubkey: string; known?: string } = $props();
  const saved = $derived((app.favouriteTick, app.favourites.has(pubkey)));
</script>
<p class="seller small muted">
  <span>Sold by <bdi><ShopName {pubkey} {known} /></bdi></span>
  {#if saved}<span class="saved"><Heart filled />Saved shop</span>{/if}
  <span>Key {keyFragment(pubkey)}</span>
</p>
<style>
  .seller { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 1.6rem; }
  .saved { display: inline-flex; align-items: center; gap: 0.5rem; color: var(--fg); font-weight: 700; }
</style>
