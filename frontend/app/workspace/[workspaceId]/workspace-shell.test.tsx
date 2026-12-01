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
const always = ['Dashboard', 'Knowledge', 'Integrations'];

describe('WorkspaceShell', () => {
  afterEach(cleanup);

  it.each([
    ['owner', ['Customers', 'Automations', 'AI Actions']],
    ['admin', ['Customers', 'Automations', 'AI Actions']],
    ['marketing', ['Automations']],
    ['analyst', ['Automations']],
    ['support', [] as string[]],
  ])('shows %s only the destinations the backend allows, in both navigations', (role, extra) => {
    renderAs(role);

    const navs = screen.getAllByRole('navigation', { name: 'Workspace' });
    expect(navs).toHaveLength(2);
    for (const nav of navs) {
      const labels = within(nav).getAllByRole('link').map((link) => link.textContent);
      expect([...labels].sort()).toEqual([...always, ...extra].sort());
    }
    // Conversations is not deliverable yet and has no destination.
    expect(screen.queryByRole('link', { name: /Conversations/ })).toBeNull();
  });

  it('offers a skip link that targets the focusable content region', () => {
    const { container } = renderAs('owner');

    expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe('#main-content');
    expect(container.querySelector('#main-content')?.getAttribute('tabindex')).toBe('-1');
  });

  it('closes the workspace switcher on Escape and returns focus to it', () => {
    const { container } = renderAs('owner');
    const details = container.querySelector('details')!;
    details.open = true;

    fireEvent.keyDown(within(details).getByRole('link', { name: 'All workspaces', hidden: true }), { key: 'Escape' });

    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(details.querySelector('summary'));
  });
});
