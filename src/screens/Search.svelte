<script lang="ts">
  /** Search by keyboard or by voice; also opened by a ?q= deep link from Sofa. */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Product } from '../lib/market/model';
  import Keyboard from '../components/Keyboard.svelte';
  import Loading from '../components/Loading.svelte';
  import Mic from '../components/Mic.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let { initial = '' }: { initial?: string } = $props();
  let value = $state('');
  let searched = $state('');
  let results = $state<Product[]>([]);
  let loading = $state(false);
  let typing = $state(true);
  let latest = 0;
  let down = $state(false);
  let partial = $state.raw<Promise<boolean>>();

  async function run(q: string) {
    const query = q.trim().slice(0, 120);
    if (!query) return;
    const mine = ++latest;
    value = searched = query;
    // Kept with the page, so coming Back from a product shows these results again.
    const here = app.router.current.screen;
    if (here.name === 'search') here.query = query;
    loading = true;
    down = false;
    typing = false;
    // Let go of the button that started this, so the first result can take focus.
    (document.activeElement as HTMLElement | null)?.blur();
    try {
      const found = await app.catalog.search(query);
      if (mine !== latest) return;
      partial = found.partial;
      results = found;
    } catch {
      if (mine === latest) down = true;
    } finally {
      if (mine === latest) loading = false;
    }
  }

  const speak = () => app.router.openDialog({ kind: 'listening', onText: (text) => void run(text) });

  onMount(() => {
    void app.refreshDictation();
    value = initial;
    if (initial) void run(initial);
  });
</script>

{#snippet mic()}
  {#if app.dictation}
    <button class="btn speak" data-focusable data-key="search-mic" data-autofocus={typing ? '' : undefined} onclick={speak}><Mic />Speak</button>
  {/if}
{/snippet}

<section class="screen">
  <div class="top">
    <h1>Search</h1>
    {#if !typing}
      <button class="btn" data-focusable data-key="search-edit" onclick={() => (typing = true)}>“{searched}” · Change search</button>
      {@render mic()}
    {/if}
  </div>
  {#if typing}
    <div class="kb"><Keyboard bind:value submitLabel="Search" onsubmit={run} keyPrefix="search" beside={mic} /></div>
  {/if}
  {#if loading}<Loading text="Searching listings…" />
  {:else if down && !typing}<Unreachable onretry={() => run(searched)} />
  {:else if searched && !typing}
    {#if results.length}
      <div class="headline"><p class="muted">{results.length} result{results.length === 1 ? '' : 's'}</p><Incomplete {partial} onretry={() => run(searched)} /></div>
      <ProductGrid products={results} autofocus />
    {:else}<p class="empty">Nothing matched “{searched}”.</p><Incomplete {partial} onretry={() => run(searched)} />{/if}
  {/if}
</section>

<style>
  .top { display: flex; gap: 2rem; align-items: center; }
  .kb { max-width: 90rem; }
  .speak { font-weight: 800; }
  .kb .speak { min-height: 5rem; padding: 0 2.4rem; font-size: 1.9rem; }
</style>
