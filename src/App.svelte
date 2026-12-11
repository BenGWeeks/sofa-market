<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { app } from './lib/app.svelte';
  import { accountName } from './lib/market/account';
  import ShopAvatar from './components/ShopAvatar.svelte';
  import Account from './screens/Account.svelte';
  import type { Tab, View } from './lib/nav/router.svelte';
  import { ORDERING } from './lib/ordering';
  import { OkPress } from './lib/typing';
  import { bringBack, chosen, focusEl, focusables, focusAgain, focusInitial, moveFocus, preferred, scrollPane, topScope } from './lib/nav/focus';
  import ConfirmDialog from './components/ConfirmDialog.svelte';
  import CountryDialog from './components/CountryDialog.svelte';
  import KeyboardDialog from './components/KeyboardDialog.svelte';
  import ListeningDialog from './components/ListeningDialog.svelte';
  import PairDialog from './components/PairDialog.svelte';
  import PhoneDialog from './components/PhoneDialog.svelte';
  import PreviewDialog from './components/PreviewDialog.svelte';
  import Toasts from './components/Toasts.svelte';
  import Home from './screens/Home.svelte';
  import List from './screens/List.svelte';
  import Shops from './screens/Shops.svelte';
  import ShopPage from './screens/ShopPage.svelte';
  import Categories from './screens/Categories.svelte';
  import Category from './screens/Category.svelte';
  import Search from './screens/Search.svelte';
  import ProductPage from './screens/ProductPage.svelte';
  import AlreadyOpen from './screens/AlreadyOpen.svelte';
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
    ...(ORDERING ? [{ name: 'cart', label: 'Cart' }, { name: 'orders', label: 'Orders' }] as const : []),
    { name: 'settings', label: 'Settings' },
  ];

  const screen = $derived(app.router.current.screen);
  /** The cart, checkout and orders, in a window that doesn't have them. */
  const elsewhere = $derived(app.ordersHere !== 'yes' && ['cart', 'checkout', 'orders', 'order'].includes(screen.name));
  const top = $derived(app.router.dialogs[app.router.dialogs.length - 1]?.dialog);
  const cartCount = $derived((app.cartTick, app.cart.count));

  let content = $state<HTMLElement>();

  // Focus we placed for the user, not one they moved to. Pages load their listings after they
  // open, so for a while (relays can be slow) content that arrives later can still take it: the item we came
  // back to, a page's data-autofocus button, or else its first listing. Any key press ends it.
  const FOCUS_WAIT_MS = 30_000;
  let pending: { key: string | null; view?: View | null; until: number; placed: HTMLElement | null } | null = null;
  /** What last had the focus on the page: if it is drawn again elsewhere (a shop moving to another group), it gets it back. */
  let lastKey = '';

  function settle(): void {
    if (!pending || !content) return;
    if (top || Date.now() > pending.until) { pending = null; return; }
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && active !== pending.placed && active.isConnected) { pending = null; return; }
    const list = focusables(content);
    const key = pending.key;
    // Never back onto a card about the viewer, nor first onto one: see `chosen`.
    const byKey = key ? list.find((el) => el.dataset.key === key && chosen(el)) : undefined;
    const target = byKey ?? preferred(list);
    if (!target) return;
    // Already on one of the page's own things? Rows that fill in above it don't take the focus from it.
    if (!key && active && active === pending.placed && !active.hasAttribute('data-focus-last') && content.contains(active) && !target.hasAttribute('data-autofocus')) return;
    if (byKey && pending.view) focusAgain(byKey, pending.view);
    else if (target !== active) focusEl(target, true);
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
    const key = app.router.restoreKey, view = app.router.restoreView;
    app.router.restoreKey = app.router.restoreView = null;
    // A new page: what had the focus on the one before is nothing to go back to here.
    lastKey = '';
    void tick().then(() => {
      const active = document.activeElement as HTMLElement | null;
      const scope = topScope();
      if (top) {
        if (!active || !scope.contains(active)) focusInitial(scope);
        return;
      }
      // Search is for typing or speaking, so opening it from the menu goes straight there.
      const opened = screen.name === 'search' && active?.dataset.key === 'tab-search';
      // Still on something the user chose (say, moving along the menu)? Leave it there.
      if (!opened && active && active !== document.body && active.isConnected && active !== pending?.placed && scope.contains(active)) return;
      // (If we placed the current focus ourselves, it's still ours to move.)
      pending = { key, view, until: Date.now() + FOCUS_WAIT_MS, placed: active && (opened || active === pending?.placed) ? active : null };
      settle();
    });
  });

  // When focus is lost (the focused thing re-rendered or went away) or content arrives, settle.
  onMount(() => {
    if (!content) return;
    const page = content;
    const remember = (e: FocusEvent) => { lastKey = (e.target as HTMLElement | null)?.dataset?.key ?? ''; };
    page.addEventListener('focusin', remember);
    const watch = new MutationObserver(() => {
      const active = document.activeElement;
      if (!pending && !top && (!active || active === document.body)) {
        // Back onto the same thing if it is still there (now in another place), else the page's first.
        const again = lastKey && focusables(page).some((el) => el.dataset.key === lastKey && chosen(el)) ? lastKey : null;
        pending = { key: again, until: Date.now() + FOCUS_WAIT_MS, placed: null };
      }
      settle();
    });
    watch.observe(page, { childList: true, subtree: true });
    return () => { watch.disconnect(); page.removeEventListener('focusin', remember); };
  });

  const ok = new OkPress();

  function onKey(e: KeyboardEvent) {
    // With Alt held it's the browser's: Sofa sends the remote's Back as Alt+Left, and relies on the
    // browser going back. So those are never cancelled or acted on here.
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter' && ok.ignore(e.repeat, document.activeElement, !!document.activeElement?.matches('.key'))) { e.preventDefault(); return; }
    pending = null;
    if (moveFocus(e.key)) { e.preventDefault(); return; }
    // OK never presses something that has been scrolled out of sight: it shows it first.
    if ((e.key === 'Enter' || e.key === ' ') && bringBack()) { e.preventDefault(); return; }
    if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack' || e.key === 'Backspace') {
      e.preventDefault();
      // Holding it down goes back once, not all the way out.
      if (!e.repeat) app.router.back();
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="shell" inert={!!top}>
  <nav class="rail" aria-label="Sections">
    <div class="brand"><img class="logo" src={logoUrl} alt="" /><span>Sofa Market</span></div>
    {#each tabs as t (t.name)}
      <button class="tab fill" class:on={app.router.tab === t.name} data-focusable data-key="tab-{t.name}" onclick={() => app.router.tabTo({ name: t.name })}>
        {t.label}{#if t.name === 'cart' && cartCount}<span class="count">{cartCount}</span>{/if}
      </button>
    {/each}
    <div class="status">
      <!-- Who is signed in, at the foot of the menu: OK opens the Account page, or (signed out) signs in. -->
      {#if app.userPubkey}
        {@const name = accountName(app.userPubkey, app.account)}
        <button class="tab fill account signed" class:on={app.router.tab === 'account'} data-focusable data-key="tab-account" onclick={() => app.router.tabTo({ name: 'account' })}>
          <ShopAvatar picture={app.account?.picture ?? ''} {name} size="3.2rem" /><span class="who">{name}</span>
        </button>
      {:else}
        <button class="tab fill account" data-focusable data-key="tab-account" onclick={() => app.router.openDialog({ kind: 'pair' })}>Sign in</button>
      {/if}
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
      {:else if screen.name === 'list'}<List id={screen.id} />
      {:else if screen.name === 'search'}<Search initial={screen.query ?? ''} />
      {:else if screen.name === 'product'}<ProductPage address={screen.address} />
      {:else if ORDERING && elsewhere}<AlreadyOpen />
      {:else if ORDERING && screen.name === 'cart'}<CartScreen />
      {:else if ORDERING && screen.name === 'checkout'}<Checkout merchant={screen.merchant} />
      {:else if ORDERING && screen.name === 'orders'}<Orders />
      {:else if ORDERING && screen.name === 'order'}<OrderPage orderId={screen.orderId} />
      {:else if screen.name === 'settings'}<Settings />
      {:else if screen.name === 'account'}<Account />
      {/if}
    {/key}
  </main>
</div>

{#if top}
  {#key top}
    {#if top.kind === 'keyboard'}<KeyboardDialog dialog={top} />
    {:else if top.kind === 'confirm'}<ConfirmDialog dialog={top} />
    {:else if top.kind === 'pair'}<PairDialog />
    {:else if top.kind === 'country'}<CountryDialog />
    {:else if top.kind === 'phone'}<PhoneDialog dialog={top} />
    {:else if top.kind === 'listening'}<ListeningDialog dialog={top} />
    {:else if ORDERING && top.kind === 'preview'}<PreviewDialog dialog={top} />
    {/if}
  {/key}
{/if}

<Toasts />

<style>
  .shell { display: grid; grid-template-columns: 19rem 1fr; height: 100%; }
  .rail { display: flex; flex-direction: column; gap: 0.6rem; padding: 2.6rem 1.6rem 2.4rem; background: var(--surface); }
  .brand { display: flex; gap: 0.9rem; align-items: center; font-weight: 900; font-size: 1.75rem; line-height: 1; white-space: nowrap; margin: 0 0 2.4rem 0.4rem; letter-spacing: -0.02em; }
  .logo { width: 3.8rem; height: 3.8rem; flex: none; border-radius: 0.9rem; }
  /* The section you're in: a lighter panel. Where the remote is: lime (see app.css). */
  .tab { display: flex; justify-content: space-between; align-items: center; padding: 1rem 1.4rem; border-radius: var(--radius); font-size: 1.7rem; font-weight: 700; color: var(--muted); }
  .tab.on { color: var(--fg); background: var(--raised); }
  .count { min-width: 2.4rem; padding: 0 0.6rem; border-radius: 999rem; background: var(--raised); color: var(--fg); font-weight: 800; font-size: var(--text-min); text-align: center; }
  .tab.on .count { background: var(--bg); }
  .tab:focus .count { background: var(--focus-ink); color: var(--focus); }
  .status { margin-top: auto; display: grid; gap: 0.8rem; }
  .account { justify-content: flex-start; min-width: 0; }
  .account.signed { gap: 1rem; padding: 0.7rem 1.4rem 0.7rem 0.8rem; }
  .who { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .by { display: flex; align-items: center; gap: 0.6rem; margin-top: 0.8rem; color: var(--muted); font-size: var(--text-min); font-weight: 600; opacity: 0.8; }
  .by img { height: 1.6rem; width: auto; }
  .content { overflow-y: auto; padding: 2.4rem 4rem 0; scrollbar-width: none; }
</style>
