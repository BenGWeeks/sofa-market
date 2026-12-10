<script lang="ts">
  import type { Product } from '../lib/market/model';
  import ProductCard from './ProductCard.svelte';
  let { products, names = new Map(), columns = 5, autofocus = false }: { products: Product[]; names?: Map<string, string>; columns?: number; autofocus?: boolean } = $props();
</script>

<div class="grid" style:--cols={columns}>
  {#each products as p, i (p.address)}
    <ProductCard product={p} shopName={names.size ? (names.get(p.pubkey) ?? '') : undefined} autofocus={autofocus && i === 0} />
  {/each}
</div>

<style>
  .grid { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 2rem; }
</style>
