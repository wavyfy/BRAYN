/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({ usePathname: () => '/workspace/ws_1' }));
vi.mock('@clerk/nextjs', () => ({ UserButton: () => null }));

import { WorkspaceShell } from './workspace-shell';

const renderAs = (role: string) =>
  render(
    <WorkspaceShell workspaceId="ws_1" workspaces={[{ id: 'ws_1', name: 'Acme', role }]}>
      <p>page</p>
    </WorkspaceShell>,
  );
const always = ['Dashboard', 'Ask BRAYN', 'Knowledge', 'Integrations', 'Settings'];

describe('WorkspaceShell', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it.each([
    ['owner', ['Customers', 'Automations', 'AI Actions']],
    ['admin', ['Customers', 'Automations', 'AI Actions']],
    ['marketing', ['Automations']],
    ['analyst', ['Automations']],
    ['support', [] as string[]],
  ])(
    'shows %s only the destinations the backend allows, in the sidebar and the mobile drawer',
    (role, extra) => {
      renderAs(role);
      fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));

      const navs = screen.getAllByRole('navigation', { name: 'Workspace', hidden: true });
      expect(navs).toHaveLength(2);
      for (const nav of navs) {
        const labels = within(nav)
          .getAllByRole('link', { hidden: true })
          .map((link) => link.textContent);
        expect([...labels].sort()).toEqual([...always, ...extra].sort());
      }
      // Conversations is not deliverable yet and has no destination.
      expect(screen.queryByRole('link', { name: /Conversations/, hidden: true })).toBeNull();
    },
  );

  it('collapses the sidebar to icons, keeps every link named, and remembers the choice', () => {
    localStorage.clear();
    const first = renderAs('owner');
    const sidebar = () => first.container.querySelector('aside')!;
    const toggle = () => within(sidebar()).getByRole('button', { name: /sidebar/ });

    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle());

    expect(toggle().getAttribute('aria-label')).toBe('Expand sidebar');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(within(sidebar()).getByRole('link', { name: 'Customers' }).getAttribute('title')).toBe(
      'Customers',
    );
    expect(within(sidebar()).queryByLabelText('Theme')).toBeNull();
    expect(localStorage.getItem('brayn.sidebar.collapsed')).toBe('1');

    cleanup();
    const second = renderAs('owner');
    expect(
      within(second.container.querySelector('aside')!).getByRole('button', {
        name: 'Expand sidebar',
      }),
    ).toBeTruthy();
  });

  it('opens the mobile navigation as a labelled drawer and closes it with Escape, returning focus', async () => {
    renderAs('owner');
    const opener = screen.getByRole('button', { name: 'Open navigation' });
    opener.focus();
    fireEvent.click(opener);

    const drawer = screen.getByRole('dialog', { name: 'Navigation' });
    expect(within(drawer).getByRole('link', { name: 'Dashboard' })).toBeTruthy();
    expect(within(drawer).getByRole('link', { name: 'All workspaces' })).toBeTruthy();
    expect(within(drawer).getByRole('link', { name: /Acme/ }).getAttribute('aria-current')).toBe(
      'true',
    );

    fireEvent.keyDown(drawer, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('closes the drawer when a destination is chosen', () => {
    renderAs('owner');
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('link', { name: 'Knowledge' }));

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offers a skip link that targets the focusable content region', () => {
    const { container } = renderAs('owner');

    expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe(
      '#main-content',
    );
    expect(container.querySelector('#main-content')?.getAttribute('tabindex')).toBe('-1');
  });

  it('closes the workspace switcher on Escape and returns focus to it', () => {
    const { container } = renderAs('owner');
    const details = container.querySelector('details')!;
    details.open = true;

    fireEvent.keyDown(within(details).getByRole('link', { name: 'All workspaces', hidden: true }), {
      key: 'Escape',
    });

    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(details.querySelector('summary'));
  });
});
