<script lang="ts">
  /** Search with the on-screen keyboard; also opened by a ?q= deep link from Sofa. */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Product } from '../lib/market/model';
  import { shopNames } from '../lib/load';
  import Keyboard from '../components/Keyboard.svelte';
  import Loading from '../components/Loading.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let { initial = '' }: { initial?: string } = $props();
  let value = $state('');
  let searched = $state('');
  let results = $state<Product[]>([]);
  let names = $state(new Map<string, string>());
  let loading = $state(false);
  let typing = $state(true);

  async function run(q: string) {
    const query = q.trim().slice(0, 120);
    if (!query) return;
    searched = query;
    loading = true;
    typing = false;
    try {
      results = await app.catalog.search(query);
      names = await shopNames(results);
    } catch {
      app.toast('Search failed: the relays did not answer.', 'error');
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    value = initial;
    if (initial) void run(initial);
  });
</script>

<section class="screen">
  <div class="top">
    <h1>Search</h1>
    {#if !typing}
      <button class="btn" data-focusable data-key="search-edit" onclick={() => (typing = true)}>“{searched}” · Change search</button>
    {/if}
  </div>
  {#if typing}
    <div class="kb"><Keyboard bind:value submitLabel="Search" onsubmit={run} keyPrefix="search" /></div>
  {/if}
  {#if loading}<Loading text="Searching listings…" />
  {:else if searched && !typing}
    {#if results.length}
      <p class="muted">{results.length} result{results.length === 1 ? '' : 's'}</p>
      <ProductGrid products={results} {names} autofocus />
    {:else}<p class="empty">Nothing matched “{searched}”.</p>{/if}
  {/if}
</section>

<style>
  .top { display: flex; gap: 2rem; align-items: center; }
  .kb { max-width: 90rem; }
</style>
