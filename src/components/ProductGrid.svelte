<script lang="ts">
  import type { Product } from '../lib/market/model';
  import ProductCard from './ProductCard.svelte';
  let { products, names = new Map(), columns = 5 }: { products: Product[]; names?: Map<string, string>; columns?: number } = $props();
</script>

<div class="grid" style:--cols={columns}>
  {#each products as p (p.address)}
    <ProductCard product={p} shopName={names.get(p.pubkey) ?? ''} />
  {/each}
</div>

<style>
  .grid { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 2rem; }
</style>
