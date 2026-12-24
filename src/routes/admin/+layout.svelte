<script lang="ts">
  import type { Snippet } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import Logo from '$lib/components/ui/Logo.svelte';
  import EarlyAccessBadge from '$lib/components/ui/EarlyAccessBadge.svelte';
  import ThemeToggle from '$lib/components/ui/ThemeToggle.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import { ADMIN_NAV } from '$lib/config';
  import { userStore, shopStore, supportStore } from '$lib/stores';
  import { signOutUser } from '$lib/firebase/auth';

  interface Props { children: Snippet; }
  let { children }: Props = $props();

  const currentPath = $derived(page.url.pathname);
  const user        = $derived(userStore.user);

  $effect(() => {
    if (!userStore.loading && !userStore.isAdmin) {
      goto('/studio', { replaceState: true });
    }
  });

  const NAV_ICONS: Record<string, string> = {
    'layout-dashboard': 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
    'users':            'M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75',
    'vector-bezier':    'M3 3l4 4 10-10 4 4-10 10-4-4zM3 17v4h4l10-10-4-4L3 17z',
    'upload':           'M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12',
    'book-open':        'M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2zM22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z',
    'printer':          'M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2M6 14h12v8H6z',
    'alert-triangle':   'M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0zM12 9v4M12 17h.01',
    'chart-bar':        'M18 20V10M12 20V4M6 20v-6',
    'flask':            'M9 3h6M10 3v6.5L4.5 19a2 2 0 001.7 3h11.6a2 2 0 001.7-3L14 9.5V3M7.5 15h9',
    'package':          'M16.5 9.4L7.55 4.24M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 002 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16zM3.27 6.96L12 12.01l8.73-5.05M12 22.08V12',
    'dollar':           'M12 1v22M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6',
    'receipt':          'M4 2h16a1 1 0 011 1v18l-3-2-2 2-2-2-2 2-2-2-3 2V3a1 1 0 011-1zM8 9h8M8 13h6',
    'tag':              'M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01',
    'flag':             'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7',
    'mail':             'M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2zM22 6l-10 7L2 6',
    'message':          'M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z',
    'settings':         'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z',
  };

  // ─── Support badge ────────────────────────────
  // Tickets where staff owes the next move (new, or the customer replied).
  $effect(() => {
    if (!userStore.isAdmin) return;
    return supportStore.watch('admin');
  });

  function navBadge(href: string): { count: number; urgent: boolean; label: string } | null {
    if (href !== '/admin/support' || !supportStore.admin.needsReply) return null;
    const { needsReply, urgent } = supportStore.admin;
    return {
      count: needsReply,
      urgent: urgent > 0,
      label: `${needsReply} ticket${needsReply === 1 ? '' : 's'} need${needsReply === 1 ? 's' : ''} a reply${urgent ? ` (${urgent} urgent)` : ''}`,
    };
  }

  // ─── Avatar dropdown ──────────────────────────
  let menuOpen  = $state(false);
  let menuRef   = $state<HTMLElement | null>(null);
  let avatarBtn = $state<HTMLButtonElement | null>(null);
  let menuTop   = $state(0);
  let menuRight = $state(0);

  $effect(() => {
    if (!menuOpen) return;
    function handleClick(e: MouseEvent) {
      if (menuRef && !menuRef.contains(e.target as Node)) menuOpen = false;
    }
    window.addEventListener('mousedown', handleClick);
    return () => window.removeEventListener('mousedown', handleClick);
  });

  function openMenu() {
    if (avatarBtn) {
      const rect = avatarBtn.getBoundingClientRect();
      menuTop   = rect.bottom + 8;
      menuRight = window.innerWidth - rect.right;
    }
    menuOpen = !menuOpen;
  }

  function closeMenu() { menuOpen = false; }

  // ─── Sidebar collapse ─────────────────────────
  let sidebarCollapsed = $state(false);

  // ─── Mobile nav drawer ─────────────────────────
  let mobileNavOpen = $state(false);
  // The icon-only collapsed state is a desktop-only affordance — a mobile
  // drawer that opens with no labels defeats the point of a drawer.
  const showLabels = $derived(!sidebarCollapsed || mobileNavOpen);

  $effect(() => {
    currentPath;
    mobileNavOpen = false;
  });
</script>

{#if userStore.loading}
  <div class="auth-gate" aria-label="Loading">
    <span class="auth-gate__spinner"></span>
  </div>
{:else if userStore.isAdmin}
<div class="admin-shell" class:admin-shell--collapsed={sidebarCollapsed}>
  <!-- Mobile drawer backdrop -->
  {#if mobileNavOpen}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="admin-sidebar-backdrop animate-fade-in" onclick={() => (mobileNavOpen = false)}></div>
  {/if}

  <!-- Sidebar -->
  <aside class="admin-sidebar" class:admin-sidebar--mobile-open={mobileNavOpen}>
    <div class="admin-sidebar__header">
      <div class="admin-sidebar__brand">
        <Logo size={26} />
        {#if showLabels}<EarlyAccessBadge />{/if}
      </div>
    </div>

    <button
      class="admin-sidebar__collapse-btn"
      onclick={() => (sidebarCollapsed = !sidebarCollapsed)}
      aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
    >
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        {#if sidebarCollapsed}
          <path d="M9 18l6-6-6-6"/>
        {:else}
          <path d="M15 18l-6-6 6-6"/>
        {/if}
      </svg>
    </button>

    <nav class="admin-nav" aria-label="Admin navigation">
      {#each ADMIN_NAV as item}
        {@const badge = navBadge(item.href)}
        <a
          href={item.href}
          class="admin-nav-item"
          class:active={currentPath === item.href || (item.href !== '/admin' && currentPath.startsWith(item.href))}
          aria-current={currentPath === item.href ? 'page' : undefined}
          title={!showLabels ? (badge?.label ?? item.label) : badge?.label}
        >
          <span class="admin-nav-item__icon">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d={NAV_ICONS[item.icon] ?? ''} />
            </svg>
            {#if badge && !showLabels}
              <span class="admin-nav-dot" class:admin-nav-dot--urgent={badge.urgent} aria-hidden="true"></span>
            {/if}
          </span>
          {#if showLabels}
            <span class="admin-nav-item__label">{item.label}</span>
            {#if badge}
              <span class="admin-nav-count" class:admin-nav-count--urgent={badge.urgent} aria-label={badge.label}>{badge.count}</span>
            {/if}
          {/if}
        </a>
      {/each}
    </nav>

    <div class="admin-sidebar__footer">
      <a href="/" class="admin-back-link" title={!showLabels ? 'Back to app' : undefined}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
        {#if showLabels}Back to app{/if}
      </a>
    </div>
  </aside>

  <!-- Main -->
  <div class="admin-main">
    <header class="admin-topbar">
      <button
        class="admin-topbar__menu-btn"
        onclick={() => (mobileNavOpen = !mobileNavOpen)}
        aria-label="Toggle admin navigation"
        aria-expanded={mobileNavOpen}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          {#if mobileNavOpen}
            <path d="M18 6L6 18M6 6l12 12" />
          {:else}
            <path d="M3 12h18M3 6h18M3 18h18" />
          {/if}
        </svg>
      </button>
      <div class="admin-topbar__breadcrumb">
        <span class="admin-topbar__section">Admin</span>
        <span class="admin-topbar__sep" aria-hidden="true">/</span>
        <span class="admin-topbar__page">{currentPath.replace(/\/+$/, '') === '/admin' ? 'Overview' : currentPath.split('/').pop()}</span>
      </div>
      <div class="admin-topbar__right">
        <Badge variant="danger" size="sm">Admin</Badge>
        <ThemeToggle />
        <div class="avatar-wrap" bind:this={menuRef}>
          <button
            class="avatar"
            class:avatar--open={menuOpen}
            aria-label="Account menu"
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            bind:this={avatarBtn}
            onclick={openMenu}
          >
            {#if user?.photoURL}
              <img src={user.photoURL} alt={user.displayName ?? "Avatar"} class="avatar__img" />
            {:else}
              <span class="avatar__initials" aria-hidden="true">
                {(user?.displayName ?? user?.email ?? "A").slice(0, 2).toUpperCase()}
              </span>
            {/if}
          </button>

          {#if menuOpen}
            <div
              class="user-menu"
              role="menu"
              style:top="{menuTop}px"
              style:right="{menuRight}px"
            >
              <div class="user-menu__header">
                <div class="user-menu__avatar">
                  {#if user?.photoURL}
                    <img src={user.photoURL} alt="" class="user-menu__avatar-img" />
                  {:else}
                    <span class="user-menu__avatar-initials">
                      {(user?.displayName ?? user?.email ?? "A").slice(0, 2).toUpperCase()}
                    </span>
                  {/if}
                </div>
                <div class="user-menu__identity">
                  <span class="user-menu__name">{user?.displayName || "Admin"}</span>
                  {#if user?.email}
                    <span class="user-menu__email">{user.email}</span>
                  {/if}
                  <div class="user-menu__badges">
                    <Badge variant="danger" size="sm">Admin</Badge>
                    {#if shopStore.shop}
                      <span class="user-menu__shop-chip">{shopStore.shop.name}</span>
                    {/if}
                  </div>
                </div>
              </div>

              <hr class="user-menu__sep" />

              <a href="/dashboard" role="menuitem" class="user-menu__item" onclick={closeMenu}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>
                Overview
              </a>
              <a href="/studio"   role="menuitem" class="user-menu__item" onclick={closeMenu}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"/></svg>
                Back to Studio
              </a>
              <a href="/settings" role="menuitem" class="user-menu__item" onclick={closeMenu}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
                Settings
              </a>

              <hr class="user-menu__sep" />

              <button role="menuitem" class="user-menu__item user-menu__item--danger" onclick={signOutUser}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/></svg>
                Sign out
              </button>
            </div>
          {/if}
        </div>
      </div>
    </header>

    <div class="admin-content">
      {@render children()}
    </div>
  </div>
</div>
{/if}

<style>
  .auth-gate {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100vh;
    height: 100dvh;
    background: var(--bg-base);
  }
  .auth-gate__spinner {
    width: 28px;
    height: 28px;
    border: 2px solid var(--border-default);
    border-top-color: var(--color-brand);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  .admin-shell {
    display: grid;
    grid-template-columns: 220px 1fr;
    height: 100vh;
    height: 100dvh;
    overflow: hidden;
    background: var(--bg-base);
    transition: grid-template-columns 0.16s var(--ease-smooth);
  }

  .admin-shell--collapsed { grid-template-columns: 60px 1fr; }

  .admin-sidebar {
    position: relative;
    background: var(--bg-surface);
    border-right: 1px solid var(--border-subtle);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .admin-sidebar__collapse-btn {
    position: absolute;
    top: 50%;
    right: -10px;
    transform: translateY(-50%);
    width: 20px; height: 20px;
    display: flex; align-items: center; justify-content: center;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    border-radius: 50%;
    color: var(--text-tertiary);
    cursor: pointer;
    z-index: 10;
    transition: color 0.12s, border-color 0.12s, background 0.12s;
  }
  .admin-sidebar__collapse-btn:hover {
    color: var(--text-primary);
    background: var(--interactive-hover);
    border-color: var(--border-strong, var(--border-default));
  }

  .admin-sidebar__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 14px;
    border-bottom: 1px solid var(--border-subtle);
    flex-shrink: 0;
  }

  .admin-sidebar__brand {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .admin-nav {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 12px 8px;
    overflow-y: auto;
  }

  .admin-nav-item {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 8px 10px;
    border-radius: var(--radius-md);
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--text-tertiary);
    text-decoration: none;
    transition: background 0.12s, color 0.12s;
  }

  .admin-nav-item__icon  { position: relative; display: flex; flex-shrink: 0; }
  .admin-nav-item__label { flex: 1; min-width: 0; }

  .admin-nav-count {
    min-width: 18px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 0.6875rem;
    font-weight: 700;
    font-family: var(--font-mono);
    text-align: center;
    background: var(--color-warning, #f59e0b);
    color: #000;
  }
  .admin-nav-count--urgent { background: var(--color-danger); color: #fff; }

  .admin-nav-dot {
    position: absolute;
    top: -3px;
    right: -4px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--color-warning, #f59e0b);
    box-shadow: 0 0 0 2px var(--bg-surface);
  }
  .admin-nav-dot--urgent { background: var(--color-danger); }

  .admin-nav-item:hover  { background: var(--interactive-hover); color: var(--text-primary); }
  .admin-nav-item.active { background: var(--bg-surface-3); color: var(--text-primary); }

  .admin-shell--collapsed .admin-nav-item { justify-content: center; padding: 8px; }
  .admin-shell--collapsed .admin-sidebar__header { justify-content: center; padding: 16px 8px; }
  .admin-shell--collapsed .admin-back-link { justify-content: center; padding: 6px; }

  .admin-sidebar__footer {
    padding: 12px 8px;
    border-top: 1px solid var(--border-subtle);
    flex-shrink: 0;
  }

  .admin-back-link {
    display: flex; align-items: center; gap: 6px;
    font-size: 0.8125rem; color: var(--text-tertiary);
    text-decoration: none; padding: 6px 10px;
    border-radius: var(--radius-md);
    transition: color 0.12s, background 0.12s;
  }

  .admin-back-link:hover { color: var(--text-primary); background: var(--interactive-hover); }

  .admin-main { display: flex; flex-direction: column; overflow: hidden; }

  .admin-topbar {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 24px;
    height: 52px;
    background: var(--bg-surface);
    border-bottom: 1px solid var(--border-subtle);
    flex-shrink: 0;
  }

  .admin-topbar__menu-btn {
    display: none;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    border-radius: var(--radius-md);
    border: 1px solid var(--border-default);
    background: transparent;
    color: var(--text-secondary);
    cursor: pointer;
  }
  .admin-topbar__menu-btn:hover { background: var(--interactive-hover); color: var(--text-primary); }

  .admin-topbar__breadcrumb {
    display: flex; align-items: center; gap: 8px;
    font-size: 0.875rem;
    flex: 1;
    min-width: 0;
    overflow: hidden;
  }

  .admin-topbar__section { color: var(--text-tertiary); flex-shrink: 0; }
  .admin-topbar__sep     { color: var(--text-tertiary); opacity: 0.4; flex-shrink: 0; }
  .admin-topbar__page    {
    color: var(--text-primary); font-weight: 500; text-transform: capitalize;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }

  .admin-topbar__right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }

  .admin-sidebar-backdrop {
    display: none;
  }

  /* ─── Avatar dropdown ────── */
  .avatar-wrap { position: relative; }

  .avatar {
    width: 30px; height: 30px; border-radius: 50%; overflow: hidden;
    background: var(--color-danger);
    display: flex; align-items: center; justify-content: center;
    border: 2px solid transparent; cursor: pointer; flex-shrink: 0;
    transition: border-color 0.15s, opacity 0.15s;
  }
  .avatar:hover     { opacity: 0.85; }
  .avatar--open     { border-color: var(--color-danger); }
  .avatar__img      { width: 100%; height: 100%; object-fit: cover; }
  .avatar__initials { font-family: var(--font-display); font-size: 0.6875rem; font-weight: 700; color: #fff; }

  .user-menu {
    position: fixed; width: 240px;
    background: var(--bg-surface); border: 1px solid var(--border-default);
    border-radius: var(--radius-lg); box-shadow: var(--shadow-lg);
    padding: 6px; z-index: 500;
    animation: menu-in 0.12s var(--ease-smooth);
  }
  @keyframes menu-in {
    from { opacity: 0; transform: translateY(-4px) scale(0.98); }
    to   { opacity: 1; transform: translateY(0)    scale(1); }
  }

  .user-menu__header { display: flex; align-items: flex-start; gap: 10px; padding: 10px 10px 8px; }
  .user-menu__avatar {
    width: 36px; height: 36px; border-radius: 50%; flex-shrink: 0;
    background: var(--color-danger);
    display: flex; align-items: center; justify-content: center; overflow: hidden;
  }
  .user-menu__avatar-img      { width: 100%; height: 100%; object-fit: cover; }
  .user-menu__avatar-initials { font-family: var(--font-display); font-size: 0.75rem; font-weight: 700; color: #fff; }
  .user-menu__identity  { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .user-menu__name      { font-size: 0.875rem; font-weight: 600; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .user-menu__email     { font-size: 0.6875rem; color: var(--text-tertiary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .user-menu__badges    { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
  .user-menu__shop-chip {
    display: inline-flex; align-items: center; gap: 3px;
    padding: 2px 7px; background: var(--bg-surface-3); border: 1px solid var(--border-default);
    border-radius: 10px; font-size: 0.625rem; font-weight: 600; font-family: var(--font-mono);
    color: var(--text-secondary); white-space: nowrap;
  }
  .user-menu__sep { border: none; border-top: 1px solid var(--border-subtle); margin: 4px 0; }

  .user-menu__item {
    display: flex; align-items: center; gap: 8px; width: 100%;
    padding: 7px 10px; border-radius: var(--radius-sm);
    font-size: 0.8125rem; font-family: var(--font-body); font-weight: 500;
    color: var(--text-secondary); text-decoration: none;
    background: none; border: none; cursor: pointer; text-align: left;
    transition: background 0.1s, color 0.1s;
  }
  .user-menu__item svg  { flex-shrink: 0; opacity: 0.7; }
  .user-menu__item:hover { background: var(--interactive-hover); color: var(--text-primary); }
  .user-menu__item:hover svg { opacity: 1; }
  .user-menu__item--danger       { color: var(--color-danger); }
  .user-menu__item--danger svg   { opacity: 1; color: var(--color-danger); }
  .user-menu__item--danger:hover { background: color-mix(in srgb, var(--color-danger) 10%, transparent); }

  .admin-content { flex: 1; overflow-y: auto; }

  /* Tablet: still enough room for the fixed sidebar, but tighten it up */
  @media (max-width: 1024px) {
    .admin-shell { grid-template-columns: 190px 1fr; }
    .admin-shell--collapsed { grid-template-columns: 56px 1fr; }
    .admin-topbar { padding: 0 16px; }
  }

  /* Below tablet the sidebar becomes a slide-in drawer instead of a fixed
     column, toggled from the topbar hamburger — a collapsed *and* hidden
     nav would leave the whole admin area unnavigable on phones. */
  @media (max-width: 768px) {
    .admin-shell,
    .admin-shell--collapsed {
      grid-template-columns: 1fr;
    }

    .admin-topbar__menu-btn { display: flex; }

    .admin-sidebar {
      position: fixed;
      top: 0;
      left: 0;
      bottom: 0;
      width: 260px;
      max-width: 82vw;
      z-index: 210;
      transform: translateX(-100%);
      transition: transform 0.18s var(--ease-smooth, ease);
      box-shadow: var(--shadow-lg);
    }
    .admin-sidebar--mobile-open { transform: translateX(0); }

    /* The drawer always shows full labels via showLabels in script, but
       back up the collapsed-only CSS in case sidebarCollapsed lingers true. */
    .admin-shell--collapsed .admin-nav-item,
    .admin-shell--collapsed .admin-sidebar__header,
    .admin-shell--collapsed .admin-back-link {
      justify-content: flex-start;
    }
    .admin-shell--collapsed .admin-nav-item { padding: 8px 10px; }
    .admin-shell--collapsed .admin-sidebar__header { padding: 16px 14px; }
    .admin-shell--collapsed .admin-back-link { padding: 6px 10px; }

    .admin-sidebar__collapse-btn { display: none; }

    .admin-sidebar-backdrop {
      display: block;
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.5);
      z-index: 200;
    }

    .admin-topbar { padding: 0 16px; gap: 10px; }
  }

  @media (max-width: 480px) {
    .admin-topbar { padding: 0 12px; gap: 8px; }
    .admin-topbar__section,
    .admin-topbar__sep {
      display: none;
    }
    .admin-topbar__right { gap: 6px; }
    .admin-sidebar { width: 240px; }
  }
</style>
