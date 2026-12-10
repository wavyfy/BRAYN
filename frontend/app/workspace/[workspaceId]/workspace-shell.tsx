'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ComponentType, type SVGProps } from 'react';
import { AccountMenu } from '@/components/account-menu';
import { cn } from '@/lib/utils';
import { canViewAutomations, canViewCustomers } from '@/lib/access';
import { ThemeToggle } from '@/components/theme';
import { Dialog } from '@/components/ui/dialog';
import {
  AutomationsIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  CustomersIcon,
  DashboardIcon,
  IntegrationsIcon,
  KnowledgeIcon,
  AskIcon,
  MenuIcon,
  CloseIcon,
  PanelLeftIcon,
  SettingsIcon,
  ShieldIcon,
} from '@/components/ui/icons';

type WorkspaceSummary = { id: string; name: string; role: string };
type NavItem = {
  label: string;
  href: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  exact?: boolean;
};
type NavGroup = { label: string; items: NavItem[] };

function BraynMark() {
  return (
    <span
      aria-hidden
      className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-ink font-display text-[16px] font-medium leading-none text-ink-foreground shadow-panel"
    >
      B
    </span>
  );
}

/** Switch between the workspaces this user actually belongs to. A native disclosure; browsers do not close it on Escape, so that is handled here. */
function WorkspaceSwitcher({
  current,
  workspaces,
}: {
  current: WorkspaceSummary | undefined;
  workspaces: WorkspaceSummary[];
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const pathname = usePathname();

  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [pathname]);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (ref.current?.open && !ref.current.contains(event.target as Node))
        ref.current.open = false;
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  return (
    <details
      ref={ref}
      className="group relative"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !ref.current?.open) return;
        ref.current.open = false;
        ref.current.querySelector('summary')?.focus();
      }}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2.5 rounded-lg border border-border bg-surface px-2.5 py-2 shadow-panel transition-colors hover:border-accent/50 group-open:border-accent/60 group-open:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold text-foreground">
            {current?.name ?? 'Workspace'}
          </span>
          {current?.role && (
            <span className="block text-xs capitalize text-muted-foreground">{current.role}</span>
          )}
        </span>
        <ChevronsUpDownIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-colors group-open:text-accent" />
      </summary>
      <div className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border bg-surface-elevated p-1 shadow-raised">
        <p className="px-2 pb-1 pt-1.5 text-xs text-muted-foreground">Workspaces</p>
        {workspaces.map((workspace) => (
          <Link
            key={workspace.id}
            href={`/workspace/${workspace.id}`}
            className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-foreground transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
          >
            <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
            {workspace.id === current?.id && (
              <CheckIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
            )}
          </Link>
        ))}
        <div className="my-1 border-t border-border" />
        <Link
          href="/"
          className="block rounded-md px-2 py-1.5 text-[13px] text-muted-foreground hover:bg-accent-soft hover:text-foreground"
        >
          All workspaces
        </Link>
      </div>
    </details>
  );
}

const COLLAPSE_KEY = 'brayn.sidebar.collapsed';

/** Desktop sidebar state, remembered per browser. Starts expanded and reads storage after mount so server and client markup agree. */
function useSidebarCollapsed() {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSE_KEY) === '1');
    } catch {
      // Storage blocked: the sidebar simply is not remembered.
    }
  }, []);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
    } catch {
      // See above.
    }
  };
  return [collapsed, toggle] as const;
}

const iconButtonClass =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:h-11 max-md:w-11';

/** The grouped destinations. `collapsed` keeps each link's name for assistive tech and as a tooltip, and shows only the icon. */
function NavGroups({
  groups,
  isActive,
  collapsed = false,
  onNavigate,
}: {
  groups: NavGroup[];
  isActive: (item: NavItem) => boolean;
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  return (
    <>
      {groups.map((group) => (
        <div key={group.label}>
          <p
            className={cn(
              'px-2 pb-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground',
              collapsed && 'sr-only',
            )}
          >
            {group.label}
          </p>
          <ul className="divide-y divide-foreground/[0.07]">
            {group.items.map((item) => {
              const active = isActive(item);
              return (
                <li key={item.href} className="py-0.5 first:pt-0 last:pb-0">
                  <Link
                    href={item.href}
                    title={collapsed ? item.label : undefined}
                    onClick={onNavigate}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'group relative flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors duration-150 max-md:min-h-11',
                      collapsed && 'justify-center',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
                      active
                        ? 'bg-primary font-semibold text-primary-foreground shadow-panel'
                        : 'text-foreground/65 hover:bg-foreground/[0.04] hover:text-foreground',
                    )}
                  >
                    <item.icon
                      className={cn(
                        'h-4 w-4 shrink-0',
                        active
                          ? 'text-primary-foreground'
                          : 'text-muted-foreground group-hover:text-foreground/80',
                      )}
                    />
                    <span className={cn(collapsed && 'sr-only')}>{item.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </>
  );
}

/**
 * Persistent workspace shell: brand, workspace switcher, grouped navigation
 * and account — the only navigation on every workspace page. Only links to
 * routes that actually exist (doc24's IA lists more areas than are built;
 * those stay out of nav until they are). AI Actions stays owner/admin-only,
 * matching the page's own permission.
 */
export function WorkspaceShell({
  workspaceId,
  workspaces,
  children,
}: {
  workspaceId: string;
  workspaces: WorkspaceSummary[];
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const current = workspaces.find((workspace) => workspace.id === workspaceId);
  const canManage = current?.role === 'owner' || current?.role === 'admin';
  const base = `/workspace/${workspaceId}`;

  const groups: NavGroup[] = [
    {
      label: 'Workspace',
      items: [
        { label: 'Dashboard', href: base, icon: DashboardIcon, exact: true },
        ...(canViewCustomers(current?.role)
          ? [{ label: 'Customers', href: `${base}/customers`, icon: CustomersIcon }]
          : []),
      ],
    },
    {
      label: 'Intelligence',
      items: [
        ...(canViewAutomations(current?.role)
          ? [{ label: 'Automations', href: `${base}/automations`, icon: AutomationsIcon }]
          : []),
        // Open to every role, like the backend endpoint (Doc28: all roles may use the Merchant Business Analyst).
        { label: 'Ask BRAYN', href: `${base}/analyst`, icon: AskIcon },
        { label: 'Knowledge', href: `${base}/knowledge`, icon: KnowledgeIcon },
        ...(canManage
          ? [{ label: 'AI Actions', href: `${base}/ai-actions`, icon: ShieldIcon }]
          : []),
      ],
    },
    {
      label: 'Data',
      items: [{ label: 'Integrations', href: `${base}/integrations`, icon: IntegrationsIcon }],
    },
    // Open to every role: the team list and appearance are not role-gated; management inside is.
    {
      label: 'Manage',
      items: [{ label: 'Settings', href: `${base}/settings`, icon: SettingsIcon }],
    },
  ];

  function isActive(item: NavItem) {
    if (!pathname) return false;
    return item.exact
      ? pathname === item.href
      : pathname === item.href || pathname.startsWith(`${item.href}/`);
  }

  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => setDrawerOpen(false), [pathname]);

  return (
    <div className="min-h-screen md:flex">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-raised focus:ring-2 focus:ring-focus"
      >
        Skip to content
      </a>
      <aside
        className={cn(
          'hidden shrink-0 md:sticky md:top-0 md:flex md:h-screen md:flex-col md:py-3 md:transition-[width] md:duration-150',
          collapsed ? 'md:w-[60px] md:px-2' : 'md:w-[232px] md:px-3',
        )}
      >
        <div
          className={cn(
            'flex items-center',
            collapsed ? 'flex-col gap-2' : 'justify-between gap-1',
          )}
        >
          <Link
            href="/"
            aria-label={collapsed ? 'All workspaces' : undefined}
            className="flex items-center gap-2 rounded-lg px-2 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            <BraynMark />
            {!collapsed && (
              <span className="font-display text-[19px] font-medium tracking-[0.04em] text-foreground">
                BRAYN
              </span>
            )}
          </Link>
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            aria-controls="workspace-sidebar-nav"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className={iconButtonClass}
          >
            <PanelLeftIcon className="h-4 w-4" />
          </button>
        </div>

        {!collapsed && (
          <div className="mt-3">
            <WorkspaceSwitcher current={current} workspaces={workspaces} />
          </div>
        )}

        <nav
          id="workspace-sidebar-nav"
          aria-label="Workspace"
          className="mt-4 flex-1 space-y-5 overflow-y-auto"
        >
          <NavGroups groups={groups} isActive={isActive} collapsed={collapsed} />
        </nav>

        {!collapsed && (
          <div className="mt-3 flex items-center gap-2 px-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">Theme</span>
            <ThemeToggle className="min-w-0 flex-1" />
          </div>
        )}

        <div
          className={cn(
            'mt-3 min-w-0 border-t border-border pt-3',
            collapsed ? 'flex justify-center' : 'flex items-center gap-1 overflow-hidden rounded-lg px-2 transition-colors hover:bg-accent-soft',
          )}
        >
          <AccountMenu
            placeholderClassName={collapsed ? 'h-7 w-7' : 'h-8 w-full'}
            showName={!collapsed}
            appearance={
              collapsed
                ? undefined
                : {
                    elements: {
                      rootBox: 'w-full min-w-0',
                      userButtonTrigger: 'w-full min-w-0 rounded-lg focus:shadow-none',
                      userButtonBox: 'flex-row-reverse gap-2 min-w-0 w-full justify-end',
                      userButtonOuterIdentifier:
                        'min-w-0 truncate pl-0 text-[13px] font-medium text-foreground',
                    },
                  }
            }
          />
          {!collapsed && <ChevronsUpDownIcon aria-hidden className="pointer-events-none h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
        </div>
      </aside>

      <div className="min-w-0 flex-1 md:py-2 md:pr-2">
        {/* Small screens: a compact bar; the navigation opens as a drawer so the page keeps the full width. */}
        <div className="flex items-center gap-1 border-b border-border bg-surface px-2 py-1 md:hidden">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation"
            aria-haspopup="dialog"
            aria-expanded={drawerOpen}
            className={iconButtonClass}
          >
            <MenuIcon className="h-5 w-5" />
          </button>
          <span className="min-w-0 flex-1 truncate font-display text-[16px] font-medium text-foreground">
            {current?.name ?? 'Workspace'}
          </span>
          <AccountMenu placeholderClassName="h-7 w-7" />
        </div>

        {drawerOpen && (
          <Dialog
            title="Navigation"
            onClose={() => setDrawerOpen(false)}
            className="brayn-drawer m-0 mr-auto h-dvh max-h-dvh w-72 max-w-[85vw] overflow-y-auto rounded-none rounded-r-xl p-4"
          >
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label="Close navigation"
              className={cn(iconButtonClass, 'absolute right-2 top-2')}
            >
              <CloseIcon className="h-5 w-5" />
            </button>
            <div className="mt-3">
              <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">Workspaces</p>
              <ul className="space-y-px">
                {workspaces.map((workspace) => (
                  <li key={workspace.id}>
                    <Link
                      href={`/workspace/${workspace.id}`}
                      onClick={() => setDrawerOpen(false)}
                      aria-current={workspace.id === workspaceId ? 'true' : undefined}
                      className="flex min-h-11 items-center gap-2 rounded-lg px-2 text-[13px] text-foreground hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
                      {workspace.id === workspaceId && (
                        <CheckIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
                      )}
                    </Link>
                  </li>
                ))}
                <li>
                  <Link
                    href="/"
                    onClick={() => setDrawerOpen(false)}
                    className="flex min-h-11 items-center rounded-lg px-2 text-[13px] text-muted-foreground hover:bg-accent-soft hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    All workspaces
                  </Link>
                </li>
              </ul>
            </div>
            <nav aria-label="Workspace" className="mt-4 space-y-5">
              <NavGroups
                groups={groups}
                isActive={isActive}
                onNavigate={() => setDrawerOpen(false)}
              />
            </nav>
            <div className="mt-4 flex items-center gap-2 px-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">Theme</span>
              <ThemeToggle className="min-w-0 flex-1" />
            </div>
          </Dialog>
        )}

        <div
          id="main-content"
          tabIndex={-1}
          className="min-h-[calc(100vh-1rem)] overflow-clip bg-canvas md:rounded-2xl md:border md:border-border md:shadow-raised"
        >
          {children}
        </div>
      </div>
    </div>
  );
}
