<script lang="ts">
  import { tick } from 'svelte';
  import { app, shortKey } from './lib/app.svelte';
  import type { Tab } from './lib/nav/router.svelte';
  import { focusInitial, moveFocus, topScope } from './lib/nav/focus';
  import ConfirmDialog from './components/ConfirmDialog.svelte';
  import KeyboardDialog from './components/KeyboardDialog.svelte';
  import PairDialog from './components/PairDialog.svelte';
  import PreviewDialog from './components/PreviewDialog.svelte';
  import Toasts from './components/Toasts.svelte';
  import Home from './screens/Home.svelte';
  import Shops from './screens/Shops.svelte';
  import ShopPage from './screens/ShopPage.svelte';
  import Categories from './screens/Categories.svelte';
  import Category from './screens/Category.svelte';
  import Search from './screens/Search.svelte';
  import ProductPage from './screens/ProductPage.svelte';
  import CartScreen from './screens/Cart.svelte';
  import Checkout from './screens/Checkout.svelte';
  import Orders from './screens/Orders.svelte';
  import OrderPage from './screens/OrderPage.svelte';
  import Settings from './screens/Settings.svelte';

  const tabs: { name: Tab; label: string }[] = [
    { name: 'home', label: 'Home' },
    { name: 'shops', label: 'Shops' },
    { name: 'categories', label: 'Categories' },
    { name: 'search', label: 'Search' },
    { name: 'cart', label: 'Cart' },
    { name: 'orders', label: 'Orders' },
    { name: 'settings', label: 'Settings' },
  ];

  const screen = $derived(app.router.current.screen);
  const top = $derived(app.router.dialogs[app.router.dialogs.length - 1]?.dialog);
  const cartCount = $derived((app.cartTick, app.cart.count));

  // After every navigation, put focus somewhere sensible (restored if we came back).
  $effect(() => {
    void app.router.current;
    void app.router.dialogs.length;
    void tick().then(() => {
      const active = document.activeElement as HTMLElement | null;
      const scope = topScope();
      if (active && active !== document.body && scope.contains(active)) return;
      focusInitial(scope, app.router.restoreKey);
      app.router.restoreKey = null;
    });
  });

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (moveFocus(e.key)) { e.preventDefault(); return; }
    if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack' || e.key === 'Backspace') {
      e.preventDefault();
      app.router.back();
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="shell" inert={!!top}>
  <nav class="rail" aria-label="Sections">
    <div class="brand"><span class="mark">◆</span><span>Sofa<br />Market</span></div>
    {#each tabs as t (t.name)}
      <button class="tab" class:on={app.router.tab === t.name} data-focusable data-key="tab-{t.name}" onclick={() => app.router.tabTo({ name: t.name })}>
        {t.label}{#if t.name === 'cart' && cartCount}<span class="count">{cartCount}</span>{/if}
      </button>
    {/each}
    <div class="status">
      <span class="mode" class:live={app.mode === 'live'}>{app.mode === 'live' ? 'LIVE' : 'DRY RUN'}</span>
      <span class="small muted">{app.userPubkey ? `Signed in ${shortKey(app.userPubkey)}` : 'Browsing (not signed in)'}</span>
    </div>
  </nav>

  <main class="content">
    {#key screen}
      {#if screen.name === 'home'}<Home />
      {:else if screen.name === 'shops'}<Shops />
      {:else if screen.name === 'shop'}<ShopPage pubkey={screen.pubkey} />
      {:else if screen.name === 'categories'}<Categories />
      {:else if screen.name === 'category'}<Category tag={screen.tag} />
      {:else if screen.name === 'search'}<Search initial={screen.query ?? ''} />
      {:else if screen.name === 'product'}<ProductPage address={screen.address} />
      {:else if screen.name === 'cart'}<CartScreen />
      {:else if screen.name === 'checkout'}<Checkout merchant={screen.merchant} />
      {:else if screen.name === 'orders'}<Orders />
      {:else if screen.name === 'order'}<OrderPage orderId={screen.orderId} />
      {:else if screen.name === 'settings'}<Settings />
      {/if}
    {/key}
  </main>
</div>

{#if top}
  {#key top}
    {#if top.kind === 'keyboard'}<KeyboardDialog dialog={top} />
    {:else if top.kind === 'confirm'}<ConfirmDialog dialog={top} />
    {:else if top.kind === 'pair'}<PairDialog />
    {:else if top.kind === 'preview'}<PreviewDialog dialog={top} />
    {/if}
  {/key}
{/if}

<Toasts />

<style>
  .shell { display: grid; grid-template-columns: 17rem 1fr; height: 100%; }
  .rail { display: flex; flex-direction: column; gap: 0.6rem; padding: 3rem 1.6rem; background: rgba(5, 12, 10, 0.6); border-right: 0.1rem solid var(--line); }
  .brand { display: flex; gap: 0.8rem; align-items: center; font-weight: 800; font-size: 1.7rem; line-height: 1.05; margin-bottom: 2.4rem; letter-spacing: -0.02em; }
  .mark { color: var(--accent); font-size: 2.6rem; }
  .tab { display: flex; justify-content: space-between; align-items: center; padding: 1rem 1.4rem; border-radius: var(--radius); font-size: 1.7rem; font-weight: 600; color: var(--muted); }
  .tab.on { color: var(--fg); background: var(--surface-2); }
  .tab:focus { background: var(--accent); color: var(--accent-ink); }
  .count { min-width: 2.4rem; padding: 0 0.6rem; border-radius: 999rem; background: var(--brass); color: #231800; font-size: var(--text-min); text-align: center; }
  .status { margin-top: auto; display: grid; gap: 0.8rem; }
  .mode { justify-self: start; padding: 0.4rem 1.2rem; border-radius: 999rem; border: 0.15rem solid var(--dry); color: var(--dry); font-weight: 800; font-size: var(--text-min); letter-spacing: 0.08em; }
  .mode.live { border-color: var(--live); background: var(--live); color: #200; }
  .content { overflow-y: auto; padding: 3.2rem 4rem 0; scrollbar-width: none; }
</style>
