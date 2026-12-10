<script lang="ts">
  /** "Save shop" / "Saved". Kept on this TV only (see lib/market/favourites). */
  import { app } from '../lib/app.svelte';
  import type { Market } from '../lib/market/model';
  import Heart from './Heart.svelte';
  let { pubkey, market, name = '', picture = '' }: { pubkey: string; market: Market; name?: string; picture?: string } = $props();
  const saved = $derived((app.favouriteTick, app.favourites.has(pubkey, market)));
</script>
<button class="btn" class:saved data-focusable data-key="favourite" aria-pressed={saved} onclick={() => app.toggleFavourite({ pubkey, market, name, picture })}>
  <Heart filled={saved} />{saved ? 'Saved' : 'Save shop'}
</button>
<style>
  .saved:not(:focus) { color: var(--accent); border-color: var(--accent); }
</style>
