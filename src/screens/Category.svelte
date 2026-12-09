<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Product } from '../lib/market/model';
  import { shopNames } from '../lib/load';
  import Loading from '../components/Loading.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let { tag }: { tag: string } = $props();
  let products = $state<Product[]>([]);
  let names = $state(new Map<string, string>());
  let loading = $state(true);
  onMount(async () => {
    try {
      products = await app.catalog.byTag(tag);
      names = await shopNames(products);
    } finally { loading = false; }
  });
</script>

<section class="screen">
  <h1 class="cap">{tag}</h1>
  {#if loading}<Loading />
  {:else if products.length}<ProductGrid {products} {names} />
  {:else}<p class="empty">Nothing in this category right now.</p>{/if}
</section>

<style>.cap { text-transform: capitalize; }</style>
