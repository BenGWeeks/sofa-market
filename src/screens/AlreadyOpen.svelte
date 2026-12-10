<script lang="ts">
  /** Instead of the cart, checkout and orders, in every window but the one that has them (see lib/market/lock). */
  import { app } from '../lib/app.svelte';
  import Loading from '../components/Loading.svelte';
</script>

<section class="screen">
  {#if app.ordersHere === 'asking'}<Loading />
  {:else}
    <h1>Sofa Market is already open</h1>
    <p>The cart, orders and payments are shown in one window at a time, so that nothing is ordered or paid twice. Use the other window, or close it and try again here.</p>
    <div class="row"><button class="btn primary" data-focusable data-autofocus data-key="reload" onclick={() => location.reload()}>Try again</button></div>
  {/if}
</section>
