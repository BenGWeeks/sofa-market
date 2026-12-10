<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { app, shortKey } from './lib/app.svelte';
  import type { Tab } from './lib/nav/router.svelte';
  import { bringBack, focusEl, focusables, focusInitial, moveFocus, preferred, scrollPane, topScope } from './lib/nav/focus';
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
  import logoUrl from '../assets/brand/logo.svg';
  import robotUrl from '../assets/brand/knowall-robot-mist.png';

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

  let content = $state<HTMLElement>();

  // Focus we placed for the user, not one they moved to. Pages load their listings after they
  // open, so for a while (relays can be slow) content that arrives later can still take it: the item we came
  // back to, a page's data-autofocus button, or else its first listing. Any key press ends it.
  const FOCUS_WAIT_MS = 30_000;
  let pending: { key: string | null; until: number; placed: HTMLElement | null } | null = null;

  function settle(): void {
    if (!pending || !content) return;
    if (top || Date.now() > pending.until) { pending = null; return; }
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && active !== pending.placed && active.isConnected) { pending = null; return; }
    const list = focusables(content);
    const key = pending.key;
    const byKey = key ? list.find((el) => el.dataset.key === key) : undefined;
    const target = byKey ?? preferred(list);
    if (!target) return;
    if (target !== active) focusEl(target, true);
    pending.placed = target;
    if (byKey) pending = null;
  }

  // A new page starts at its top. (The scrolling element outlives the page inside it.)
  $effect(() => {
    void screen;
    if (content) scrollPane(content, 0, true);
  });

  // After every navigation, put focus somewhere sensible (restored if we came back).
  $effect(() => {
    void app.router.current;
    void app.router.dialogs.length;
    const key = app.router.restoreKey;
    app.router.restoreKey = null;
    void tick().then(() => {
      const active = document.activeElement as HTMLElement | null;
      const scope = topScope();
      if (top) {
        if (!active || !scope.contains(active)) focusInitial(scope);
        return;
      }
      // Still on something the user chose (say, moving along the menu)? Leave it there.
      if (active && active !== document.body && active.isConnected && active !== pending?.placed && scope.contains(active)) return;
      // (If we placed the current focus ourselves, it's still ours to move.)
      pending = { key, until: Date.now() + FOCUS_WAIT_MS, placed: active && active === pending?.placed ? active : null };
      settle();
    });
  });

  // When focus is lost (the focused thing re-rendered or went away) or content arrives, settle.
  onMount(() => {
    if (!content) return;
    const watch = new MutationObserver(() => {
      const active = document.activeElement;
      if (!pending && !top && (!active || active === document.body)) pending = { key: null, until: Date.now() + FOCUS_WAIT_MS, placed: null };
      settle();
    });
    watch.observe(content, { childList: true, subtree: true });
    return () => watch.disconnect();
  });

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    pending = null;
    if (moveFocus(e.key)) { e.preventDefault(); return; }
    // OK never presses something that has been scrolled out of sight: it shows it first.
    if ((e.key === 'Enter' || e.key === ' ') && bringBack()) { e.preventDefault(); return; }
    if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack' || e.key === 'Backspace') {
      e.preventDefault();
      app.router.back();
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="shell" inert={!!top}>
  <nav class="rail" aria-label="Sections">
    <div class="brand"><img class="logo" src={logoUrl} alt="" /><span>Sofa Market</span></div>
    {#each tabs as t (t.name)}
      <button class="tab" class:on={app.router.tab === t.name} data-focusable data-key="tab-{t.name}" onclick={() => app.router.tabTo({ name: t.name })}>
        {t.label}{#if t.name === 'cart' && cartCount}<span class="count">{cartCount}</span>{/if}
      </button>
    {/each}
    <div class="status">
      <span class="mode" class:live={app.mode === 'live'}>{app.mode === 'live' ? 'LIVE' : 'DRY RUN'}</span>
      <span class="small muted">{app.userPubkey ? `Signed in ${shortKey(app.userPubkey)}` : 'Browsing (not signed in)'}</span>
      <span class="by"><img src={robotUrl} alt="" />by KnowAll AI</span>
    </div>
  </nav>

  <main class="content" bind:this={content} data-focus-home>
    {#key screen}
      {#if screen.name === 'home'}<Home />
      {:else if screen.name === 'shops'}<Shops />
      {:else if screen.name === 'shop'}<ShopPage pubkey={screen.pubkey} market={screen.market} />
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
  .shell { display: grid; grid-template-columns: 19rem 1fr; height: 100%; }
  .rail { display: flex; flex-direction: column; gap: 0.6rem; padding: 2.6rem 1.6rem 2.4rem; background: rgba(26, 32, 39, 0.72); border-right: 0.1rem solid var(--line); }
  .brand { display: flex; gap: 0.9rem; align-items: center; font-weight: 900; font-size: 1.75rem; line-height: 1; white-space: nowrap; margin: 0 0 2.4rem 0.4rem; letter-spacing: -0.02em; }
  .logo { width: 3.8rem; height: 3.8rem; flex: none; border-radius: 0.9rem; box-shadow: 0 0 1.6rem rgba(157, 254, 10, 0.22); }
  /* Active (the section you're in): lime bar and lime text. Focused (where the remote is): solid lime. */
  .tab { position: relative; display: flex; justify-content: space-between; align-items: center; padding: 1rem 1.4rem; border-radius: var(--radius); font-size: 1.7rem; font-weight: 700; color: var(--muted); }
  .tab.on { color: var(--accent); background: var(--surface-2); }
  .tab.on::before { content: ''; position: absolute; left: -1.6rem; top: 0.9rem; bottom: 0.9rem; width: 0.45rem; border-radius: 0 0.4rem 0.4rem 0; background: var(--accent); }
  .tab:focus { background: var(--accent); color: var(--accent-ink); transform: scale(1.04); }
  .count { min-width: 2.4rem; padding: 0 0.6rem; border-radius: 999rem; background: var(--accent); color: var(--accent-ink); font-weight: 800; font-size: var(--text-min); text-align: center; }
  .tab:focus .count { background: var(--accent-ink); color: var(--accent); }
  .status { margin-top: auto; display: grid; gap: 0.8rem; }
  .mode { justify-self: start; padding: 0.4rem 1.2rem; border-radius: 0.6rem; border: 0.15rem dashed var(--dry); color: var(--dry); font-weight: 900; font-size: var(--text-min); letter-spacing: 0.08em; }
  .mode.live { border-style: solid; border-color: var(--live); background: var(--live); color: #200; }
  .by { display: flex; align-items: center; gap: 0.6rem; margin-top: 0.8rem; color: var(--muted); font-size: var(--text-min); font-weight: 600; opacity: 0.8; }
  .by img { height: 1.6rem; width: auto; }
  .content { overflow-y: auto; padding: 2.4rem 4rem 0; scrollbar-width: none; }
</style>
