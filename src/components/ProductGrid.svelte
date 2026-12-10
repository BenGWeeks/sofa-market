<script lang="ts">
  import type { Product } from '../lib/market/model';
  import ProductCard from './ProductCard.svelte';
  /** `shops`: show whose each product is (not needed on a shop's own page). */
  let { products, shops = true, columns = 5, autofocus = false }: { products: Product[]; shops?: boolean; columns?: number; autofocus?: boolean } = $props();
</script>

<div class="grid" style:--cols={columns}>
  {#each products as p, i (p.address)}
    <ProductCard product={p} {shops} autofocus={autofocus && i === 0} />
  {/each}
</div>

<style>
  .grid { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 2rem; }
</style>
